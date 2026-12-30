// TradeTeam 3-tier server-side workspace guard (/workspace/{company,projects,users}),
// 4-stage project folder initialization, 3 anti-deletion iron rules, and 30-day .trash recycle bin.
import { randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isTradeTeamEdition } from '../shared/edition.js'

export const PROJECT_STAGE_DIRS = Object.freeze([
  '01-原始资料',
  '02-在制初稿',
  '03-待审核',
  '04-正式成果',
])

export const IMMUTABLE_SOURCE_DIR = '01-原始资料'
export const LOCKED_OUTPUT_DIR = '04-正式成果'
export const TRASH_DIR_NAME = '.trash'
export const TRASH_RETENTION_DAYS = 30
export const TRASH_RETENTION_MS = TRASH_RETENTION_DAYS * 24 * 60 * 60 * 1000
export const MAX_UPLOAD_BYTES = 16 * 1024 * 1024

const forbidden = (message) => Object.assign(new Error(message), { code: 'bot/forbidden' })
const invalid = (message) => Object.assign(new Error(message), { code: 'bot/invalid' })
const notFound = (message) => Object.assign(new Error(message), { code: 'bot/not-found' })

function realOrLexical(p) {
  try {
    return realpathSync.native(p)
  } catch {
    // Walk up until an existing ancestor resolves so symlinked parent dirs (e.g. /var -> /private/var on macOS) match.
    const abs = resolve(p)
    const parts = []
    let cur = abs
    while (true) {
      try {
        const real = realpathSync.native(cur)
        return parts.length > 0 ? join(real, ...parts.reverse()) : real
      } catch {
        const parent = dirname(cur)
        if (parent === cur) return abs
        parts.push(basename(cur))
        cur = parent
      }
    }
  }
}

export function withinDirectory(root, target) {
  const realRoot = realOrLexical(root)
  const realTarget = realOrLexical(target)
  const rel = relative(realRoot, realTarget)
  if (rel === '') return true
  if (rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) return false
  return true
}

export function sanitizeSegment(raw, fallback = 'item') {
  const cleaned = String(raw ?? '')
    .replace(/[\0\r\n\t]/g, '')
    .replace(/[/\\:<>|"?*]/g, '_')
    .trim()
  if (cleaned === '' || cleaned === '.' || cleaned === '..') return fallback
  return cleaned.slice(0, 120)
}

export function ensureWorkspaceRootTiers(workspaceRoot) {
  const root = resolve(workspaceRoot)
  mkdirSync(join(root, 'company'), { recursive: true })
  mkdirSync(join(root, 'projects'), { recursive: true })
  mkdirSync(join(root, 'users'), { recursive: true })
  mkdirSync(join(root, TRASH_DIR_NAME), { recursive: true })
  return realOrLexical(root)
}

export function companyDirFor(workspaceRoot) {
  const root = ensureWorkspaceRootTiers(workspaceRoot)
  return join(root, 'company')
}

export function userDirFor(workspaceRoot, userId) {
  const root = ensureWorkspaceRootTiers(workspaceRoot)
  const safeUser = sanitizeSegment(userId, '')
  if (safeUser === '') throw invalid('Invalid user id')
  const dir = join(root, 'users', safeUser)
  mkdirSync(dir, { recursive: true })
  return realOrLexical(dir)
}

export function ensureProjectStages(projectDir) {
  mkdirSync(projectDir, { recursive: true })
  for (const stage of PROJECT_STAGE_DIRS) {
    mkdirSync(join(projectDir, stage), { recursive: true })
  }
  return realOrLexical(projectDir)
}

export function projectDirFor(workspaceRoot, room) {
  const root = ensureWorkspaceRootTiers(workspaceRoot)
  const projectsBase = join(root, 'projects')
  if (typeof room?.workDir === 'string' && room.workDir.trim() !== '') {
    const existing = realOrLexical(room.workDir)
    if (withinDirectory(projectsBase, existing) && existing !== realOrLexical(projectsBase)) {
      return ensureProjectStages(existing)
    }
  }
  const safeId = sanitizeSegment(typeof room === 'string' ? room : room?.id, 'project')
  return ensureProjectStages(join(projectsBase, safeId))
}

export function classifyWorkspacePath(workspaceRoot, targetPath) {
  const root = realOrLexical(workspaceRoot)
  const target = realOrLexical(targetPath)
  const rel = relative(root, target)
  if (rel === '' || rel === '..' || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    return { tier: 'outside', relPath: '', stageDir: null, isStageRoot: false }
  }
  const parts = rel.split(sep).filter(Boolean)
  const top = parts[0]
  if (top === 'company') {
    return {
      tier: 'company',
      relPath: parts.slice(1).join('/'),
      stageDir: null,
      isStageRoot: false,
    }
  }
  if (top === 'projects' && parts.length >= 2) {
    const projectId = parts[1]
    const subParts = parts.slice(2)
    const stageDir = subParts.length > 0 && PROJECT_STAGE_DIRS.includes(subParts[0]) ? subParts[0] : null
    return {
      tier: 'project',
      projectId,
      relPath: subParts.join('/'),
      stageDir,
      isStageRoot: stageDir !== null && subParts.length === 1,
    }
  }
  if (top === 'users' && parts.length >= 2) {
    return {
      tier: 'personal',
      ownerId: parts[1],
      relPath: parts.slice(2).join('/'),
      stageDir: null,
      isStageRoot: false,
    }
  }
  if (top === TRASH_DIR_NAME) {
    return { tier: 'trash', relPath: parts.slice(1).join('/'), stageDir: null, isStageRoot: false }
  }
  return { tier: 'outside', relPath: '', stageDir: null, isStageRoot: false }
}

/**
 * Enforce 3-tier access control and the 3 anti-deletion iron rules.
 * Actions: 'read' | 'write' | 'upload' | 'mkdir' | 'delete' | 'restore' | 'purge'
 */
export function authorizeWorkspaceAction({
  actor,
  workspaceRoot,
  targetPath,
  action,
  room = null,
  canViewRoom = () => false,
  isAdmin = a => a?.role === 'admin',
  targetExists = false,
  approvedArchive = false,
}) {
  if (!actor) throw forbidden('Authentication required')
  const info = classifyWorkspacePath(workspaceRoot, targetPath)
  if (info.tier === 'outside' || info.tier === 'trash') {
    throw forbidden('Access outside the authorized TradeTeam workspace is forbidden')
  }

  const admin = isAdmin(actor)

  if (info.tier === 'company') {
    if (action === 'read') return info
    if (!admin) throw forbidden('公司区为只读共享区，仅管理员可新增、修改或删除文件')
    if (info.relPath === '' && (action === 'delete')) throw forbidden('不能删除公司区根目录')
    return info
  }

  if (info.tier === 'personal') {
    if (info.ownerId !== actor.id) {
      throw forbidden('个人区仅本人可见和操作')
    }
    if (info.relPath === '' && action === 'delete') throw forbidden('不能删除个人区根目录')
    return info
  }

  if (info.tier === 'project') {
    if (!admin && (!room || !canViewRoom(actor, room))) {
      throw forbidden('你不在该项目群的白名单中，无权访问此项目区')
    }
    if (action === 'read') return info
    if (info.relPath === '' && action === 'delete') throw forbidden('不能删除项目区根目录')
    if (info.isStageRoot && action === 'delete') {
      throw forbidden('不能删除项目标准阶段目录（01-原始资料 / 02-在制初稿 / 03-待审核 / 04-正式成果）')
    }
    // Iron Rule 1: 01-原始资料 forbids delete and overwrite of existing original evidence.
    if (info.stageDir === IMMUTABLE_SOURCE_DIR) {
      if (action === 'delete') {
        throw forbidden('铁律拦截：01-原始资料为客户与工厂原始证据，禁止删除')
      }
      if ((action === 'write' || action === 'upload') && targetExists) {
        throw forbidden('铁律拦截：01-原始资料禁止覆盖已有原始文件，请另存新文件名')
      }
    }
    // Iron Rule 2: 04-正式成果 is read-only locked (only approved archive flow may write).
    if (info.stageDir === LOCKED_OUTPUT_DIR && !approvedArchive) {
      throw forbidden('铁律拦截：04-正式成果已只读锁定，禁止直接修改、上传或删除')
    }
    return info
  }

  throw forbidden('Unauthorized workspace action')
}

async function moveEntry(src, dest) {
  await mkdir(dirname(dest), { recursive: true })
  try {
    await rename(src, dest)
  } catch (error) {
    if (error?.code !== 'EXDEV') throw error
    await cp(src, dest, { recursive: true })
    await rm(src, { recursive: true, force: true })
  }
}

export async function softDeleteToTrash({
  actor,
  workspaceRoot,
  targetPath,
  room = null,
  canViewRoom = () => false,
  isAdmin = a => a?.role === 'admin',
}) {
  const realTarget = realOrLexical(targetPath)
  const info = authorizeWorkspaceAction({
    actor,
    workspaceRoot,
    targetPath: realTarget,
    action: 'delete',
    room,
    canViewRoom,
    isAdmin,
    targetExists: true,
  })
  let stats
  try {
    stats = await stat(realTarget)
  } catch {
    throw notFound('Target file or folder does not exist')
  }
  const now = Date.now()
  const trashId = `tr_${now}_${randomUUID().slice(0, 8)}`
  const trashBase = join(ensureWorkspaceRootTiers(workspaceRoot), TRASH_DIR_NAME, trashId)
  const payloadName = sanitizeSegment(basename(realTarget), 'item')
  const payloadPath = join(trashBase, payloadName)
  await mkdir(trashBase, { recursive: true })
  await moveEntry(realTarget, payloadPath)
  const meta = {
    id: trashId,
    name: basename(realTarget),
    payloadName,
    isDir: stats.isDirectory(),
    size: stats.isDirectory() ? 0 : stats.size,
    tier: info.tier,
    projectId: info.projectId ?? null,
    roomId: room?.id ?? info.projectId ?? null,
    ownerId: info.ownerId ?? null,
    originalRelPath: info.relPath,
    originalPath: realTarget,
    deletedBy: actor.id,
    deletedByName: actor.name,
    deletedAt: now,
    expiresAt: now + TRASH_RETENTION_MS,
  }
  await writeFile(join(trashBase, 'meta.json'), JSON.stringify(meta, null, 2), 'utf8')
  return meta
}

export async function listTrashItems({
  actor,
  workspaceRoot,
  tier = '',
  projectId = '',
  roomOf = () => undefined,
  canViewRoom = () => false,
  isAdmin = a => a?.role === 'admin',
}) {
  if (!actor) throw forbidden('Authentication required')
  const trashRoot = join(ensureWorkspaceRootTiers(workspaceRoot), TRASH_DIR_NAME)
  const entries = await readdir(trashRoot, { withFileTypes: true }).catch(() => [])
  const now = Date.now()
  const admin = isAdmin(actor)
  const out = []
  for (const entry of entries) {
    if (!entry.isDirectory()) continue
    const itemDir = join(trashRoot, entry.name)
    let meta
    try {
      meta = JSON.parse(await readFile(join(itemDir, 'meta.json'), 'utf8'))
    } catch {
      continue
    }
    if (Number.isFinite(meta.expiresAt) && meta.expiresAt <= now) {
      await rm(itemDir, { recursive: true, force: true }).catch(() => {})
      continue
    }
    if (tier && meta.tier !== tier) continue
    if (projectId && meta.projectId !== projectId && meta.roomId !== projectId) continue
    // Scope visibility strictly by tier & actor.
    let visible = false
    if (meta.tier === 'personal') {
      visible = meta.ownerId === actor.id
    } else if (meta.tier === 'company') {
      visible = admin
    } else if (meta.tier === 'project') {
      const room = roomOf(meta.roomId) ?? roomOf(meta.projectId)
      visible = admin || (room !== undefined && canViewRoom(actor, room))
    }
    if (!visible) continue
    const canPurge = meta.tier === 'personal' ? meta.ownerId === actor.id : admin
    out.push({
      id: meta.id,
      name: meta.name,
      isDir: meta.isDir === true,
      size: meta.size ?? 0,
      tier: meta.tier,
      projectId: meta.projectId ?? null,
      originalRelPath: meta.originalRelPath ?? meta.name,
      deletedBy: meta.deletedBy,
      deletedByName: meta.deletedByName ?? '',
      deletedAt: meta.deletedAt,
      expiresAt: meta.expiresAt,
      canPurge,
    })
  }
  out.sort((a, b) => (b.deletedAt ?? 0) - (a.deletedAt ?? 0))
  return out
}

export async function restoreFromTrash({
  actor,
  workspaceRoot,
  trashId,
  roomOf = () => undefined,
  canViewRoom = () => false,
  isAdmin = a => a?.role === 'admin',
}) {
  if (!actor) throw forbidden('Authentication required')
  const safeId = sanitizeSegment(trashId, '')
  if (safeId === '') throw invalid('Invalid trash id')
  const root = ensureWorkspaceRootTiers(workspaceRoot)
  const itemDir = join(root, TRASH_DIR_NAME, safeId)
  if (!withinDirectory(join(root, TRASH_DIR_NAME), itemDir)) throw forbidden('Invalid trash path')
  let meta
  try {
    meta = JSON.parse(await readFile(join(itemDir, 'meta.json'), 'utf8'))
  } catch {
    throw notFound('Trash item not found')
  }
  const admin = isAdmin(actor)
  if (meta.tier === 'personal' && meta.ownerId !== actor.id) throw forbidden('无权还原他人个人区文件')
  if (meta.tier === 'company' && !admin) throw forbidden('仅管理员可还原公司区文件')
  if (meta.tier === 'project') {
    const room = roomOf(meta.roomId) ?? roomOf(meta.projectId)
    if (!admin && (!room || !canViewRoom(actor, room))) throw forbidden('无权还原该项目区文件')
  }
  const payloadPath = join(itemDir, meta.payloadName || meta.name)
  if (!existsSync(payloadPath)) throw notFound('Trash payload is missing')

  let baseDir
  if (meta.tier === 'company') baseDir = companyDirFor(root)
  else if (meta.tier === 'personal') baseDir = userDirFor(root, meta.ownerId)
  else baseDir = projectDirFor(root, roomOf(meta.roomId) ?? meta.projectId)

  let dest = resolve(baseDir, meta.originalRelPath || meta.name)
  if (!withinDirectory(baseDir, dest)) dest = join(baseDir, sanitizeSegment(meta.name, 'restored'))
  if (existsSync(dest)) {
    const ext = meta.isDir ? '' : extname(dest)
    const stem = ext ? dest.slice(0, -ext.length) : dest
    dest = `${stem}-restored-${Date.now()}${ext}`
  }
  await moveEntry(payloadPath, dest)
  await rm(itemDir, { recursive: true, force: true }).catch(() => {})
  return {
    restoredPath: relative(baseDir, dest).split(sep).join('/'),
    tier: meta.tier,
    name: basename(dest),
  }
}

export async function purgeFromTrash({
  actor,
  workspaceRoot,
  trashId,
  isAdmin = a => a?.role === 'admin',
}) {
  if (!actor) throw forbidden('Authentication required')
  const safeId = sanitizeSegment(trashId, '')
  if (safeId === '') throw invalid('Invalid trash id')
  const root = ensureWorkspaceRootTiers(workspaceRoot)
  const itemDir = join(root, TRASH_DIR_NAME, safeId)
  if (!withinDirectory(join(root, TRASH_DIR_NAME), itemDir)) throw forbidden('Invalid trash path')
  let meta
  try {
    meta = JSON.parse(await readFile(join(itemDir, 'meta.json'), 'utf8'))
  } catch {
    throw notFound('Trash item not found')
  }
  const admin = isAdmin(actor)
  if (meta.tier === 'personal') {
    if (meta.ownerId !== actor.id) throw forbidden('仅本人可彻底清理个人回收站')
  } else if (!admin) {
    throw forbidden('仅管理员可彻底清理公司区或项目区回收站')
  }
  await rm(itemDir, { recursive: true, force: true })
  return { purged: true, id: safeId }
}

function findRoomByProjectId(rt, projectId) {
  if (!projectId) return undefined
  const direct = rt.roomOf?.(projectId)
  if (direct) return direct
  const root = rt.teamAuth?.workspaceRoot
  if (!root) return undefined
  const targetDir = realOrLexical(join(root, 'projects', projectId))
  for (const room of Object.values(rt.state?.rooms ?? {})) {
    if (room?.workDir && realOrLexical(room.workDir) === targetDir) return room
  }
  return undefined
}

const MIME_TO_EXT = Object.freeze({
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
})

function formatStamp(now) {
  const d = new Date(now)
  const pad = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}

function splitNameExt(fileName) {
  const ext = extname(fileName)
  if (!ext || ext === fileName) return [fileName, '']
  return [fileName.slice(0, -ext.length), ext]
}

async function writeUniqueExclusive(dir, desiredName, buf) {
  const clean = sanitizeSegment(desiredName, 'attachment')
  const [stem, ext] = splitNameExt(clean)
  for (let i = 1; i <= 999; i += 1) {
    const candidate = i === 1 ? `${stem}${ext}` : `${stem}-${i}${ext}`
    const target = join(dir, candidate)
    try {
      await writeFile(target, buf, { flag: 'wx' })
      return { name: candidate, target }
    } catch (error) {
      if (error?.code === 'EEXIST') continue
      throw error
    }
  }
  const fallback = `${stem}-${randomUUID().slice(0, 8)}${ext}`
  const target = join(dir, fallback)
  await writeFile(target, buf, { flag: 'wx' })
  return { name: fallback, target }
}

export async function archiveChatAttachments({ workspaceRoot, room, images = [], files = [], now = Date.now() }) {
  if (!room) return []
  const projDir = projectDirFor(workspaceRoot, room)
  const rawDir = join(projDir, IMMUTABLE_SOURCE_DIR)
  await mkdir(rawDir, { recursive: true })
  const stamp = formatStamp(now)
  const saved = []
  let imgIdx = 0
  for (const img of images) {
    if (!img || typeof img.data !== 'string' || img.data === '') continue
    imgIdx += 1
    const buf = Buffer.from(img.data, 'base64')
    if (buf.byteLength === 0 || buf.byteLength > MAX_UPLOAD_BYTES) continue
    const ext = MIME_TO_EXT[String(img.mediaType ?? '').toLowerCase()] ?? '.png'
    const rawName = typeof img.name === 'string' && img.name.trim() !== ''
      ? img.name.trim()
      : `chat-image-${stamp}${imgIdx > 1 ? `-${imgIdx}` : ''}${ext}`
    const finalName = extname(rawName) ? rawName : `${rawName}${ext}`
    const written = await writeUniqueExclusive(rawDir, finalName, buf)
    saved.push({
      path: `${IMMUTABLE_SOURCE_DIR}/${written.name}`,
      name: written.name,
      size: buf.byteLength,
    })
  }
  for (const file of files) {
    if (!file) continue
    const buf = Buffer.isBuffer(file.bytes)
      ? file.bytes
      : (file.bytes instanceof Uint8Array ? Buffer.from(file.bytes) : null)
    if (!buf || buf.byteLength > MAX_UPLOAD_BYTES) continue
    const rawName = typeof file.name === 'string' && file.name.trim() !== ''
      ? file.name.trim()
      : `chat-file-${stamp}`
    const written = await writeUniqueExclusive(rawDir, rawName, buf)
    saved.push({
      path: `${IMMUTABLE_SOURCE_DIR}/${written.name}`,
      name: written.name,
      size: buf.byteLength,
    })
  }
  return saved
}

export function install(rt) {
  if (!isTradeTeamEdition(rt.config)) {
    rt.workspaceGuard = null
    return
  }

  const getRoot = () => {
    const root = rt.teamAuth?.workspaceRoot
    if (!root) throw forbidden('Workspace root is not initialized')
    return ensureWorkspaceRootTiers(root)
  }

  const resolveTierRootsForSession = (sessionId, actor) => {
    if (!actor || rt.teamAuth?.enforceHttpAuth !== true) return null
    const workspaceRoot = getRoot()
    const admin = rt.teamAuth.isAdmin(actor)
    const companyPath = companyDirFor(workspaceRoot)
    const personalPath = userDirFor(workspaceRoot, actor.id)

    const room = rt.roomOf?.(sessionId) ?? rt.roomOf?.(rt.pastOwners?.get?.(sessionId)?.roomId)
    if (room !== undefined) {
      if (!admin && !rt.teamAuth.canViewRoom(actor, room)) {
        throw forbidden('You do not have access to this project group')
      }
      const projectPath = projectDirFor(workspaceRoot, room)
      return [
        { path: projectPath, name: '项目区', tier: 'project', projectId: basename(projectPath), roomId: room.id, writable: true, primary: true },
        { path: companyPath, name: '公司区', tier: 'company', writable: admin, primary: false },
        { path: personalPath, name: '个人区', tier: 'personal', ownerId: actor.id, writable: true, primary: false },
      ]
    }

    const bot = rt.botOf?.(rt.selfOf?.(sessionId) ?? sessionId)
    if (bot !== undefined && bot.scope === 'personal') {
      if (bot.ownerId !== actor.id) throw forbidden('You do not have access to this personal workspace')
      return [
        { path: personalPath, name: '个人区', tier: 'personal', ownerId: actor.id, writable: true, primary: true },
        { path: companyPath, name: '公司区', tier: 'company', writable: admin, primary: false },
      ]
    }

    // Company Agent DM (Admin) or empty workspace state: company + personal.
    return [
      { path: companyPath, name: '公司区', tier: 'company', writable: admin, primary: true },
      { path: personalPath, name: '个人区', tier: 'personal', ownerId: actor.id, writable: true, primary: false },
    ]
  }

  const resolveActiveTierRoot = (sessionId, requestedRoot, actor) => {
    const roots = resolveTierRootsForSession(sessionId, actor)
    if (!roots || roots.length === 0) throw forbidden('No authorized workspace roots')
    const wanted = typeof requestedRoot === 'string' ? requestedRoot.trim() : ''
    if (wanted === '') return { selected: roots[0], roots }
    const realWanted = realOrLexical(wanted)
    const matched = roots.find(entry => realOrLexical(entry.path) === realWanted || entry.tier === wanted)
    if (!matched) throw forbidden('Requested workspace folder is outside your authorized tiers')
    return { selected: matched, roots }
  }

  const roomForPath = (workspaceRoot, targetPath, fallbackRoomId = '') => {
    const info = classifyWorkspacePath(workspaceRoot, targetPath)
    if (info.tier !== 'project') return null
    return findRoomByProjectId(rt, info.projectId) ?? (fallbackRoomId ? rt.roomOf?.(fallbackRoomId) : undefined) ?? null
  }

  const resolveTargetInsideRoot = (rootPath, relInput = '') => {
    const raw = String(relInput ?? '').trim()
    if (raw.includes('\0')) throw invalid('Invalid path')
    const target = raw === '' ? rootPath : resolve(rootPath, raw)
    if (!withinDirectory(rootPath, target)) throw forbidden('Path escapes authorized workspace tier')
    return realOrLexical(target)
  }

  const handleEndpoint = async (name, body = {}, meta = {}) => {
    const actor = meta?.actor ?? null
    if (!actor) throw forbidden('Authentication required')
    const workspaceRoot = getRoot()
    const sessionId = typeof body.sessionId === 'string' ? body.sessionId : ''
    const requestedRoot = typeof body.root === 'string' ? body.root : ''

    if (name === 'mkdir') {
      const { selected } = resolveActiveTierRoot(sessionId, requestedRoot, actor)
      const parentDir = resolveTargetInsideRoot(selected.path, body.path ?? '')
      const folderName = sanitizeSegment(body.name, '')
      if (folderName === '' || folderName.startsWith('.')) throw invalid('请输入合法的文件夹名称')
      const target = join(parentDir, folderName)
      if (!withinDirectory(selected.path, target)) throw forbidden('Path escapes authorized workspace tier')
      const room = roomForPath(workspaceRoot, target, selected.roomId)
      authorizeWorkspaceAction({
        actor,
        workspaceRoot,
        targetPath: target,
        action: 'mkdir',
        room,
        canViewRoom: rt.teamAuth.canViewRoom,
        isAdmin: rt.teamAuth.isAdmin,
        targetExists: existsSync(target),
      })
      await mkdir(target, { recursive: true })
      return {
        created: true,
        path: relative(selected.path, target).split(sep).join('/'),
        name: folderName,
        root: selected.path,
      }
    }

    if (name === 'upload') {
      const { selected } = resolveActiveTierRoot(sessionId, requestedRoot, actor)
      const parentDir = resolveTargetInsideRoot(selected.path, body.path ?? '')
      const fileName = sanitizeSegment(body.name, '')
      if (fileName === '' || fileName.startsWith('.')) throw invalid('请输入合法的文件名')
      const rawB64 = typeof body.data === 'string' ? body.data : ''
      const buf = Buffer.from(rawB64, 'base64')
      if (buf.byteLength > MAX_UPLOAD_BYTES) throw invalid('单个文件最大支持 16 MB')
      const target = join(parentDir, fileName)
      if (!withinDirectory(selected.path, target)) throw forbidden('Path escapes authorized workspace tier')
      const room = roomForPath(workspaceRoot, target, selected.roomId)
      authorizeWorkspaceAction({
        actor,
        workspaceRoot,
        targetPath: target,
        action: 'upload',
        room,
        canViewRoom: rt.teamAuth.canViewRoom,
        isAdmin: rt.teamAuth.isAdmin,
        targetExists: existsSync(target),
      })
      await mkdir(parentDir, { recursive: true })
      await writeFile(target, buf)
      return {
        uploaded: true,
        path: relative(selected.path, target).split(sep).join('/'),
        name: fileName,
        size: buf.byteLength,
        root: selected.path,
      }
    }

    if (name === 'delete') {
      const { selected } = resolveActiveTierRoot(sessionId, requestedRoot, actor)
      const rel = String(body.path ?? '').trim()
      if (rel === '') throw forbidden('不能删除根目录')
      const target = resolveTargetInsideRoot(selected.path, rel)
      const room = roomForPath(workspaceRoot, target, selected.roomId)
      const trashed = await softDeleteToTrash({
        actor,
        workspaceRoot,
        targetPath: target,
        room,
        canViewRoom: rt.teamAuth.canViewRoom,
        isAdmin: rt.teamAuth.isAdmin,
      })
      return { trashed }
    }

    if (name === 'trash-list') {
      const items = await listTrashItems({
        actor,
        workspaceRoot,
        tier: typeof body.tier === 'string' ? body.tier : '',
        projectId: typeof body.projectId === 'string' ? body.projectId : '',
        roomOf: id => findRoomByProjectId(rt, id),
        canViewRoom: rt.teamAuth.canViewRoom,
        isAdmin: rt.teamAuth.isAdmin,
      })
      return { items, retentionDays: TRASH_RETENTION_DAYS }
    }

    if (name === 'trash-restore') {
      const restored = await restoreFromTrash({
        actor,
        workspaceRoot,
        trashId: String(body.trashId ?? ''),
        roomOf: id => findRoomByProjectId(rt, id),
        canViewRoom: rt.teamAuth.canViewRoom,
        isAdmin: rt.teamAuth.isAdmin,
      })
      return { restored }
    }

    if (name === 'trash-purge') {
      const result = await purgeFromTrash({
        actor,
        workspaceRoot,
        trashId: String(body.trashId ?? ''),
        isAdmin: rt.teamAuth.isAdmin,
      })
      return result
    }

    throw notFound(`Unknown workspace-guard endpoint: ${name}`)
  }

  const archivedRequests = new Set()
  const archiveForRoom = async ({ room, requestId, images = [], files = [] }) => {
    if (!room || (images.length === 0 && files.length === 0)) return []
    if (typeof requestId === 'string' && requestId !== '') {
      if (archivedRequests.has(requestId)) return []
      if (archivedRequests.size >= 512) {
        const oldest = archivedRequests.values().next().value
        if (oldest !== undefined) archivedRequests.delete(oldest)
      }
      archivedRequests.add(requestId)
    }
    return archiveChatAttachments({ workspaceRoot: getRoot(), room, images, files })
  }

  rt.workspaceGuard = {
    PROJECT_STAGE_DIRS,
    IMMUTABLE_SOURCE_DIR,
    LOCKED_OUTPUT_DIR,
    TRASH_RETENTION_DAYS,
    getRoot,
    companyDirFor: () => companyDirFor(getRoot()),
    userDirFor: userId => userDirFor(getRoot(), userId),
    projectDirFor: room => projectDirFor(getRoot(), room),
    resolveTierRootsForSession,
    resolveActiveTierRoot,
    classifyPath: p => classifyWorkspacePath(getRoot(), p),
    authorizeAction: opts => authorizeWorkspaceAction({
      workspaceRoot: getRoot(),
      canViewRoom: rt.teamAuth.canViewRoom,
      isAdmin: rt.teamAuth.isAdmin,
      ...opts,
    }),
    archiveChatAttachments: archiveForRoom,
    handleEndpoint,
  }
}
