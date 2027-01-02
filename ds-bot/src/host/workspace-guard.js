// TradeTeam 3-tier server-side workspace guard (/workspace/{company,projects,users}),
// 4-stage project folder initialization, 3 anti-deletion iron rules, and 30-day .trash recycle bin.
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync } from 'node:fs'
import { chmod, copyFile, cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isTradeTeamEdition } from '../shared/edition.js'

export const PROJECT_STAGE_DIRS = Object.freeze([
  '01-原始资料',
  '02-在制初稿',
  '03-待审核',
  '04-正式成果',
])

export const IMMUTABLE_SOURCE_DIR = '01-原始资料'
export const REVIEW_STAGE_DIR = '03-待审核'
export const LOCKED_OUTPUT_DIR = '04-正式成果'
export const ARTIFACTS_FILE = 'artifacts.json'
export const TRASH_DIR_NAME = '.trash'
export const TRASH_RETENTION_DAYS = 30
export const TRASH_RETENTION_MS = TRASH_RETENTION_DAYS * 24 * 60 * 60 * 1000
export const MAX_UPLOAD_BYTES = 16 * 1024 * 1024
const MAX_HASH_BYTES = 32 * 1024 * 1024

const forbidden = (message) => Object.assign(new Error(message), { code: 'bot/forbidden' })
const invalid = (message) => Object.assign(new Error(message), { code: 'bot/invalid' })
const notFound = (message) => Object.assign(new Error(message), { code: 'bot/not-found' })
const conflict = (message, details) => Object.assign(new Error(message), {
  code: 'bot/conflict',
  ...(details !== undefined ? { details } : {}),
})

export async function hashFileSha256(filePath) {
  const info = await stat(filePath)
  if (!info.isFile()) throw invalid('目标不是文件')
  if (info.size > MAX_HASH_BYTES) throw invalid('文件超过版本校验上限（32 MB）')
  const bytes = await readFile(filePath)
  const hash = createHash('sha256').update(bytes).digest('hex')
  return { hash, shortHash: hash.slice(0, 8), size: info.size, mtimeMs: Math.round(info.mtimeMs) }
}

async function readArtifactsLedger(projectDir) {
  const ledgerPath = join(projectDir, ARTIFACTS_FILE)
  try {
    const parsed = JSON.parse(await readFile(ledgerPath, 'utf8'))
    if (parsed && Array.isArray(parsed.items)) return parsed
  } catch {
    return { version: 1, items: [] }
  }
  return { version: 1, items: [] }
}

async function writeArtifactsLedger(projectDir, ledger) {
  const ledgerPath = join(projectDir, ARTIFACTS_FILE)
  const tmpPath = join(projectDir, `.${ARTIFACTS_FILE}.${randomUUID().slice(0, 8)}.tmp`)
  await writeFile(tmpPath, JSON.stringify(ledger, null, 2), 'utf8')
  await rename(tmpPath, ledgerPath)
}

function nextOfficialDestPath(outputDir, rawName) {
  const safeName = sanitizeSegment(rawName, 'deliverable')
  const ext = extname(safeName)
  const stem = ext ? safeName.slice(0, -ext.length) : safeName
  const first = join(outputDir, safeName)
  if (!existsSync(first)) return { destPath: first, destName: safeName }
  for (let i = 2; i < 1000; i += 1) {
    const candidateName = `${stem}-v${i}${ext}`
    const candidatePath = join(outputDir, candidateName)
    if (!existsSync(candidatePath)) return { destPath: candidatePath, destName: candidateName }
  }
  const fallbackName = `${stem}-${randomUUID().slice(0, 6)}${ext}`
  return { destPath: join(outputDir, fallbackName), destName: fallbackName }
}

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
    if (info.relPath === ARTIFACTS_FILE && !approvedArchive) {
      throw forbidden('铁律拦截：artifacts.json 由服务端审批归档流程独占维护，禁止直接修改或删除')
    }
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

const PATH_ARG_KEYS = [
  'file_path', 'path', 'file', 'target', 'target_path',
  'source', 'src', 'dest', 'destination',
  'dir', 'cwd', 'directory', 'workdir', 'working_directory',
]
const PATH_ARRAY_KEYS = ['paths', 'files', 'targets']
const SHELL_ARG_KEYS = ['command', 'cmd', 'script', 'input', 'code']
const MUTATING_TOOL_RE = /(?:write|edit|patch|replace|delete|remove|unlink|rm|move|mv|rename|copy|cp|mkdir|touch|create|save|append|truncate|chmod)/i
const SHELL_TOOL_RE = /(?:bash|shell|exec|terminal|run_code|command|sh|zsh|powershell|python|node)/i
const SHELL_MUTATE_RE = /(?:\b(?:rm|rmdir|unlink|mv|cp|tee|touch|chmod|chown|truncate|dd|install|ln)\b|>{1,2}|sed\s+-i|perl\s+-i|writeFile|write_text|open\s*\([^)]*['"][wax+]|os\.remove|os\.unlink|shutil\.(?:rmtree|move|copy)|fs\.(?:rm|unlink|write|append|rename|cp|copyFile))/i

function extractShellTokens(text) {
  const out = []
  const str = String(text ?? '')
  if (str.trim() === '') return out
  const quotedRe = /(['"])((?:\\.|(?!\1).)+)\1/g
  let m
  while ((m = quotedRe.exec(str)) !== null) {
    out.push(m[2])
  }
  const bareRe = /[^\s'"`|&;()<>]+/g
  while ((m = bareRe.exec(str)) !== null) {
    out.push(m[0])
  }
  return out
}

export function evaluateBotToolBoundary({
  workspaceRoot,
  currentProjectId = null,
  currentOwnerId = null,
  isPersonalBot = false,
  toolName = '',
  args = {},
  baseDir = '',
}) {
  if (!workspaceRoot || (!currentProjectId && !isPersonalBot)) return { allowed: true }
  const root = realOrLexical(workspaceRoot)
  const projectsRoot = realOrLexical(join(root, 'projects'))
  const usersRoot = realOrLexical(join(root, 'users'))
  const cwd = baseDir ? realOrLexical(baseDir) : (currentProjectId ? join(projectsRoot, currentProjectId) : root)
  const name = String(toolName ?? '')
  const isShellTool = SHELL_TOOL_RE.test(name)
  const isDirectMutateTool = MUTATING_TOOL_RE.test(name)

  const candidates = []
  const argObj = args && typeof args === 'object' ? args : {}
  for (const key of PATH_ARG_KEYS) {
    if (typeof argObj[key] === 'string' && argObj[key].trim() !== '') {
      candidates.push({ raw: argObj[key].trim(), mutating: isDirectMutateTool || (isShellTool && key !== 'cwd') })
    }
  }
  for (const key of PATH_ARRAY_KEYS) {
    if (Array.isArray(argObj[key])) {
      for (const item of argObj[key]) {
        if (typeof item === 'string' && item.trim() !== '') {
          candidates.push({ raw: item.trim(), mutating: isDirectMutateTool })
        }
      }
    }
  }
  for (const key of SHELL_ARG_KEYS) {
    if (typeof argObj[key] !== 'string' || argObj[key].trim() === '') continue
    const cmdText = argObj[key]
    const cmdMutating = SHELL_MUTATE_RE.test(cmdText)
    const isSimpleCpOnly = /^\s*cp\s+(?:-[a-zA-Z]+\s+)*/.test(cmdText) && !/[;&|><`]|\$\(/.test(cmdText)
    const tokens = extractShellTokens(cmdText)
    const pathTokens = []
    for (const token of tokens) {
      if (token.startsWith('-') && !token.includes('/')) continue
      if (
        token.includes('/') || token.includes('\\') || token.startsWith('..')
        || token.includes(ARTIFACTS_FILE) || token.includes(LOCKED_OUTPUT_DIR)
        || token.includes(IMMUTABLE_SOURCE_DIR) || token.includes(TRASH_DIR_NAME)
      ) {
        pathTokens.push(token)
      }
    }
    for (let i = 0; i < pathTokens.length; i += 1) {
      const token = pathTokens[i]
      const isCpSource = isSimpleCpOnly && pathTokens.length >= 2 && i < pathTokens.length - 1
      candidates.push({ raw: token, mutating: cmdMutating && !isCpSource })
    }
  }

  for (const cand of candidates) {
    const cleaned = cand.raw.replace(/^[`'"]+|[`'",;:]+$/g, '')
    if (cleaned === '' || /^[a-z]+:\/\//i.test(cleaned)) continue
    const resolved = isAbsolute(cleaned) ? realOrLexical(cleaned) : realOrLexical(resolve(cwd, cleaned))

    if (resolved === root || resolved === projectsRoot || resolved === usersRoot) {
      return {
        allowed: false,
        reason: '跨项目隔离拦截：禁止枚举工作区根目录或遍历其他项目与成员目录，请仅在当前项目区或公司共享区内操作。',
      }
    }

    const info = classifyWorkspacePath(root, resolved)
    if (info.tier === 'trash') {
      return {
        allowed: false,
        reason: '铁律拦截：禁止 Agent 直接访问或清理 .trash 回收站目录。',
      }
    }

    if (currentProjectId) {
      if (info.tier === 'project' && info.projectId !== currentProjectId) {
        return {
          allowed: false,
          reason: `跨项目隔离拦截：当前项目会话只能访问本项目区和公司共享区，禁止读取或操作其他项目（${info.projectId}）的文件。如需跨项目复用经验，请先将其沉淀至公司区（company/）。`,
        }
      }
      if (info.tier === 'personal') {
        return {
          allowed: false,
          reason: '权限隔离拦截：项目群会话禁止访问员工个人区文件。',
        }
      }
    } else if (isPersonalBot) {
      if (info.tier === 'personal' && currentOwnerId && info.ownerId !== currentOwnerId) {
        return {
          allowed: false,
          reason: '权限隔离拦截：个人 Agent 禁止访问其他成员的个人区文件。',
        }
      }
      if (info.tier === 'project') {
        return {
          allowed: false,
          reason: '权限隔离拦截：个人私聊会话禁止直接访问项目区文件，请在对应项目群内协作。',
        }
      }
    }

    if (cand.mutating) {
      if (info.tier === 'company') {
        return {
          allowed: false,
          reason: '铁律拦截：公司共享区（company/）对 Agent 只读，仅管理员可维护。',
        }
      }
      if (info.tier === 'project') {
        if (info.relPath === ARTIFACTS_FILE) {
          return {
            allowed: false,
            reason: '铁律拦截：artifacts.json 由服务端审批归档流程独占维护，Agent 禁止直接修改。',
          }
        }
        if (info.stageDir === LOCKED_OUTPUT_DIR) {
          return {
            allowed: false,
            reason: '铁律拦截：04-正式成果已只读锁定，Agent 禁止写入、修改或删除，必须由负责人在右侧审批归档。',
          }
        }
        if (info.stageDir === IMMUTABLE_SOURCE_DIR && (info.isStageRoot || existsSync(resolved) || /\b(?:rm|mv|unlink|truncate)\b|delete|remove/i.test(`${name} ${JSON.stringify(argObj)}`))) {
          return {
            allowed: false,
            reason: '铁律拦截：01-原始资料为不可变原始证据，Agent 禁止删除或覆盖已有文件。',
          }
        }
      }
    }
  }

  return { allowed: true }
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

    if (name === 'artifacts') {
      const { selected } = resolveActiveTierRoot(sessionId, requestedRoot, actor)
      if (selected.tier !== 'project') return { items: [] }
      const ledger = await readArtifactsLedger(selected.path)
      return { items: ledger.items }
    }

    if (name === 'approve' || name === 'reject') {
      const role = actor.role
      if (role !== 'admin' && role !== 'lead') {
        throw forbidden(name === 'approve'
          ? '权限不足：仅管理员或项目负责人可批准正式放行归档'
          : '权限不足：仅管理员或项目负责人可退回审核稿')
      }
      const { selected } = resolveActiveTierRoot(sessionId, requestedRoot, actor)
      if (selected.tier !== 'project') {
        throw forbidden('仅项目区的 03-待审核 文件支持正式审批流程')
      }
      const rel = String(body.path ?? '').trim()
      if (rel === '') throw invalid('请指定待审核文件路径')
      const target = resolveTargetInsideRoot(selected.path, rel)
      const room = roomForPath(workspaceRoot, target, selected.roomId)
      const info = authorizeWorkspaceAction({
        actor,
        workspaceRoot,
        targetPath: target,
        action: 'read',
        room,
        canViewRoom: rt.teamAuth.canViewRoom,
        isAdmin: rt.teamAuth.isAdmin,
        targetExists: existsSync(target),
      })
      if (info.stageDir !== REVIEW_STAGE_DIR || info.isStageRoot) {
        throw invalid('仅 03-待审核 目录内的文件可发起审批或退回')
      }
      if (!existsSync(target)) throw notFound('待审核文件不存在')
      const current = await hashFileSha256(target)
      const expectedHash = typeof body.expectedHash === 'string' ? body.expectedHash.trim().toLowerCase() : ''
      if (expectedHash === '' || expectedHash !== current.hash) {
        const shownExpected = expectedHash ? expectedHash.slice(0, 8) : '未知'
        throw conflict(
          `版本不匹配：当前文件版本（${current.shortHash}）已变化，与你预览的版本（${shownExpected}）不一致。已拦截操作，请刷新查看最新版本后再处理。`,
          { expectedHash, actualHash: current.hash, actualShortHash: current.shortHash, mtimeMs: current.mtimeMs, size: current.size },
        )
      }
      const comment = String(body.comment ?? '').replace(/\s+/g, ' ').trim().slice(0, 500)
      if (name === 'reject' && comment === '') {
        throw invalid('请填写退回修改原因')
      }
      const ledger = await readArtifactsLedger(selected.path)
      if (name === 'approve') {
        const existingApproved = ledger.items.find(
          item => item.status === 'approved' && item.sourcePath === info.relPath && item.versionHash === current.hash,
        )
        if (existingApproved && existingApproved.archivedPath && existsSync(join(selected.path, existingApproved.archivedPath))) {
          return {
            approved: true,
            alreadyArchived: true,
            archivedPath: existingApproved.archivedPath,
            record: existingApproved,
          }
        }
        const outputDir = join(selected.path, LOCKED_OUTPUT_DIR)
        await mkdir(outputDir, { recursive: true })
        const { destPath, destName } = nextOfficialDestPath(outputDir, basename(target))
        authorizeWorkspaceAction({
          actor,
          workspaceRoot,
          targetPath: destPath,
          action: 'write',
          room,
          canViewRoom: rt.teamAuth.canViewRoom,
          isAdmin: rt.teamAuth.isAdmin,
          targetExists: existsSync(destPath),
          approvedArchive: true,
        })
        await copyFile(target, destPath)
        await chmod(destPath, 0o444).catch(() => {})
        const archivedPath = `${LOCKED_OUTPUT_DIR}/${destName}`
        const record = {
          id: `art_${Date.now()}_${randomUUID().slice(0, 8)}`,
          status: 'approved',
          sourcePath: info.relPath,
          archivedPath,
          fileName: destName,
          versionHash: current.hash,
          shortHash: current.shortHash,
          size: current.size,
          mtimeMs: current.mtimeMs,
          actorId: actor.id,
          actorName: actor.name,
          actorRole: actor.role,
          comment,
          at: Date.now(),
        }
        ledger.items.push(record)
        await writeArtifactsLedger(selected.path, ledger)
        return { approved: true, alreadyArchived: false, archivedPath, record }
      }
      const record = {
        id: `art_${Date.now()}_${randomUUID().slice(0, 8)}`,
        status: 'rejected',
        sourcePath: info.relPath,
        archivedPath: null,
        fileName: basename(target),
        versionHash: current.hash,
        shortHash: current.shortHash,
        size: current.size,
        mtimeMs: current.mtimeMs,
        actorId: actor.id,
        actorName: actor.name,
        actorRole: actor.role,
        comment,
        at: Date.now(),
      }
      ledger.items.push(record)
      await writeArtifactsLedger(selected.path, ledger)
      return { rejected: true, record }
    }

    throw notFound(`Unknown workspace-guard endpoint: ${name}`)
  }

  const describeReviewFile = async ({ targetPath, rootPath, actor = null, fileSize = 0 }) => {
    const workspaceRoot = getRoot()
    const info = classifyWorkspacePath(workspaceRoot, targetPath)
    if (info.tier !== 'project' || !info.stageDir) return null
    if (info.stageDir !== REVIEW_STAGE_DIR && info.stageDir !== LOCKED_OUTPUT_DIR) {
      return { artifactStage: info.stageDir }
    }
    const projectDir = rootPath || join(workspaceRoot, 'projects', info.projectId)
    let versionHash = null
    let shortHash = null
    if (Number.isFinite(fileSize) && fileSize <= MAX_HASH_BYTES) {
      const hashed = await hashFileSha256(targetPath).catch(() => null)
      if (hashed) {
        versionHash = hashed.hash
        shortHash = hashed.shortHash
      }
    }
    const ledger = await readArtifactsLedger(projectDir)
    const items = ledger.items ?? []
    let latestRecord = null
    let alreadyApproved = false
    if (info.stageDir === REVIEW_STAGE_DIR) {
      const matching = items.filter(item => item.sourcePath === info.relPath)
      latestRecord = matching.at(-1) ?? null
      alreadyApproved = Boolean(
        versionHash && matching.some(item => item.status === 'approved' && item.versionHash === versionHash),
      )
    } else if (info.stageDir === LOCKED_OUTPUT_DIR) {
      latestRecord = [...items].reverse().find(
        item => item.archivedPath === info.relPath || (versionHash && item.versionHash === versionHash && item.status === 'approved'),
      ) ?? null
      alreadyApproved = true
    }
    const canApprove = Boolean(
      actor && (actor.role === 'admin' || actor.role === 'lead') && info.stageDir === REVIEW_STAGE_DIR && versionHash,
    )
    return {
      artifactStage: info.stageDir,
      versionHash,
      shortHash,
      canApprove,
      alreadyApproved,
      artifact: latestRecord,
    }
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

  rt.ctx?.on?.('tools/execute', async (exec, next) => {
    const sid = exec.agent?.session?.id ?? exec.agent?.id
    const groupOwner = sid ? rt.groupOwners?.get?.(sid) : undefined
    const botId = groupOwner?.botId ?? (sid ? rt.selfOf?.(sid) : undefined)
    const bot = botId ? rt.botOf?.(botId) : undefined
    if (!groupOwner && !bot) return next()
    let workspaceRoot
    try {
      workspaceRoot = getRoot()
    } catch {
      return next()
    }
    const room = groupOwner ? rt.roomOf?.(groupOwner.roomId) : undefined
    const currentProjectId = room ? basename(projectDirFor(workspaceRoot, room)) : null
    const isPersonalBot = !room && bot?.scope === 'personal'
    if (!currentProjectId && !isPersonalBot) return next()
    const baseDir = rt.sessionFolder?.(exec.agent?.session ?? exec.agent) ?? ''
    const verdict = evaluateBotToolBoundary({
      workspaceRoot,
      currentProjectId,
      currentOwnerId: bot?.ownerId ?? null,
      isPersonalBot,
      toolName: exec.name,
      args: exec.arguments ?? {},
      baseDir,
    })
    if (!verdict.allowed) {
      throw new Error(verdict.reason)
    }
    return next()
  })

  rt.workspaceGuard = {
    PROJECT_STAGE_DIRS,
    IMMUTABLE_SOURCE_DIR,
    REVIEW_STAGE_DIR,
    LOCKED_OUTPUT_DIR,
    ARTIFACTS_FILE,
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
    describeReviewFile,
    handleEndpoint,
  }
}
