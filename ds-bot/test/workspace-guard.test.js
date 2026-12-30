import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  PROJECT_STAGE_DIRS,
  IMMUTABLE_SOURCE_DIR,
  LOCKED_OUTPUT_DIR,
  TRASH_DIR_NAME,
  ensureWorkspaceRootTiers,
  companyDirFor,
  userDirFor,
  projectDirFor,
  classifyWorkspacePath,
  authorizeWorkspaceAction,
  softDeleteToTrash,
  listTrashItems,
  restoreFromTrash,
  purgeFromTrash,
  archiveChatAttachments,
  install as installWorkspaceGuard,
} from '../src/host/workspace-guard.js'
import { canViewRoom, isAdmin } from '../src/host/team-auth.js'

const admin = { id: 'u_admin', name: 'Max', role: 'admin' }
const lead = { id: 'u_lead', name: 'Chen', role: 'lead' }
const member = { id: 'u_mem', name: 'Liu', role: 'member' }
const outsider = { id: 'u_out', name: 'Outsider', role: 'member' }

test('3-tier layout, 4-stage project dirs, path confinement, and symlink escape protection', (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tt-ws-guard-'))
  const outside = mkdtempSync(join(tmpdir(), 'tt-ws-outside-'))
  t.after(() => {
    rmSync(root, { recursive: true, force: true })
    rmSync(outside, { recursive: true, force: true })
  })

  const ws = ensureWorkspaceRootTiers(join(root, 'workspace'))
  const projDir = projectDirFor(ws, { id: 'room-nutcracker' })
  for (const stage of PROJECT_STAGE_DIRS) {
    assert.equal(existsSync(join(projDir, stage)), true, `missing stage dir ${stage}`)
  }

  assert.equal(classifyWorkspacePath(ws, join(ws, 'company', 'sop.md')).tier, 'company')
  assert.equal(classifyWorkspacePath(ws, join(projDir, IMMUTABLE_SOURCE_DIR, 'photo.jpg')).stageDir, IMMUTABLE_SOURCE_DIR)
  assert.equal(classifyWorkspacePath(ws, join(ws, 'users', member.id, 'notes.md')).ownerId, member.id)
  assert.equal(classifyWorkspacePath(ws, join(ws, '..', 'outside.txt')).tier, 'outside')
  assert.equal(classifyWorkspacePath(ws, join(ws, TRASH_DIR_NAME, 'x')).tier, 'trash')

  // Symlink inside workspace pointing outside must be classified as outside and rejected.
  writeFileSync(join(outside, 'secret.txt'), 'secret')
  const escapeLink = join(ws, 'company', 'escape-link')
  symlinkSync(outside, escapeLink)
  assert.equal(classifyWorkspacePath(ws, join(escapeLink, 'secret.txt')).tier, 'outside')
  assert.throws(
    () => authorizeWorkspaceAction({ actor: admin, workspaceRoot: ws, targetPath: join(escapeLink, 'secret.txt'), action: 'read', isAdmin }),
    err => err?.code === 'bot/forbidden',
  )
})

test('3-tier RBAC and 3 anti-deletion iron rules enforce company RO, personal privacy, 01 immutable, 04 locked, and .trash lifecycle', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tt-ws-rules-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const ws = ensureWorkspaceRootTiers(join(root, 'workspace'))
  const companyDir = companyDirFor(ws)
  const memberDir = userDirFor(ws, member.id)
  const room = { id: 'room-1', ownerId: admin.id, humanMembers: [admin.id, lead.id, member.id] }
  const projDir = projectDirFor(ws, room)

  // Company tier: member/lead read-only, admin writable.
  assert.doesNotThrow(() => authorizeWorkspaceAction({ actor: member, workspaceRoot: ws, targetPath: join(companyDir, 'sop.md'), action: 'read', isAdmin }))
  assert.throws(() => authorizeWorkspaceAction({ actor: member, workspaceRoot: ws, targetPath: join(companyDir, 'sop.md'), action: 'upload', isAdmin }), err => err?.code === 'bot/forbidden')
  assert.throws(() => authorizeWorkspaceAction({ actor: lead, workspaceRoot: ws, targetPath: join(companyDir, 'sop.md'), action: 'delete', isAdmin }), err => err?.code === 'bot/forbidden')
  assert.doesNotThrow(() => authorizeWorkspaceAction({ actor: admin, workspaceRoot: ws, targetPath: join(companyDir, 'sop.md'), action: 'upload', isAdmin }))

  // Personal tier: strictly private to owner (even admin blocked!).
  assert.doesNotThrow(() => authorizeWorkspaceAction({ actor: member, workspaceRoot: ws, targetPath: join(memberDir, 'a.txt'), action: 'upload', isAdmin }))
  assert.throws(() => authorizeWorkspaceAction({ actor: admin, workspaceRoot: ws, targetPath: join(memberDir, 'a.txt'), action: 'read', isAdmin }), err => err?.code === 'bot/forbidden')
  assert.throws(() => authorizeWorkspaceAction({ actor: lead, workspaceRoot: ws, targetPath: join(memberDir, 'a.txt'), action: 'read', isAdmin }), err => err?.code === 'bot/forbidden')

  // Project tier whitelist: outsider blocked even on read.
  assert.throws(
    () => authorizeWorkspaceAction({ actor: outsider, workspaceRoot: ws, targetPath: join(projDir, '02-在制初稿', 'a.md'), action: 'read', room, canViewRoom, isAdmin }),
    err => err?.code === 'bot/forbidden',
  )

  // Iron Rule 1: 01-原始资料 allows new upload, forbids overwrite & delete.
  const rawEvidence = join(projDir, IMMUTABLE_SOURCE_DIR, 'customer-spec.pdf')
  assert.doesNotThrow(() => authorizeWorkspaceAction({ actor: member, workspaceRoot: ws, targetPath: rawEvidence, action: 'upload', room, canViewRoom, isAdmin, targetExists: false }))
  writeFileSync(rawEvidence, 'original-evidence')
  assert.throws(() => authorizeWorkspaceAction({ actor: member, workspaceRoot: ws, targetPath: rawEvidence, action: 'upload', room, canViewRoom, isAdmin, targetExists: true }), err => err?.code === 'bot/forbidden')
  assert.throws(() => authorizeWorkspaceAction({ actor: admin, workspaceRoot: ws, targetPath: rawEvidence, action: 'delete', room, canViewRoom, isAdmin, targetExists: true }), err => err?.code === 'bot/forbidden')
  assert.throws(() => authorizeWorkspaceAction({ actor: admin, workspaceRoot: ws, targetPath: join(projDir, IMMUTABLE_SOURCE_DIR), action: 'delete', room, canViewRoom, isAdmin, targetExists: true }), err => err?.code === 'bot/forbidden')

  // Iron Rule 2: 04-正式成果 is read-only locked for direct upload/write/mkdir/delete.
  const lockedFile = join(projDir, LOCKED_OUTPUT_DIR, 'quote-v1.pdf')
  assert.throws(() => authorizeWorkspaceAction({ actor: member, workspaceRoot: ws, targetPath: lockedFile, action: 'upload', room, canViewRoom, isAdmin }), err => err?.code === 'bot/forbidden')
  assert.throws(() => authorizeWorkspaceAction({ actor: admin, workspaceRoot: ws, targetPath: lockedFile, action: 'delete', room, canViewRoom, isAdmin }), err => err?.code === 'bot/forbidden')
  assert.doesNotThrow(() => authorizeWorkspaceAction({ actor: admin, workspaceRoot: ws, targetPath: lockedFile, action: 'write', room, canViewRoom, isAdmin, approvedArchive: true }))

  // Iron Rule 3: soft delete to .trash/, restore with collision safety, and purge RBAC.
  const draftFile = join(projDir, '02-在制初稿', 'supplier-list.md')
  writeFileSync(draftFile, '# Supplier List v1')
  const trashed = await softDeleteToTrash({ actor: member, workspaceRoot: ws, targetPath: draftFile, room, canViewRoom, isAdmin })
  assert.equal(existsSync(draftFile), false)
  assert.equal(trashed.tier, 'project')
  assert.equal(trashed.deletedBy, member.id)

  const roomOf = id => (id === room.id ? room : undefined)
  const visibleToMember = await listTrashItems({ actor: member, workspaceRoot: ws, roomOf, canViewRoom, isAdmin })
  assert.equal(visibleToMember.length, 1)
  assert.equal(visibleToMember[0].canPurge, false)

  const visibleToOutsider = await listTrashItems({ actor: outsider, workspaceRoot: ws, roomOf, canViewRoom, isAdmin })
  assert.equal(visibleToOutsider.length, 0)

  // Member cannot purge project trash; admin can.
  await assert.rejects(() => purgeFromTrash({ actor: member, workspaceRoot: ws, trashId: trashed.id, isAdmin }), err => err?.code === 'bot/forbidden')

  // Restore succeeds and recreates file cleanly.
  const restored = await restoreFromTrash({ actor: member, workspaceRoot: ws, trashId: trashed.id, roomOf, canViewRoom, isAdmin })
  assert.equal(restored.restoredPath, '02-在制初稿/supplier-list.md')
  assert.equal(readFileSync(draftFile, 'utf8'), '# Supplier List v1')

  // Soft-delete again, create collision file at original path, restore renames safely without overwriting.
  const trashed2 = await softDeleteToTrash({ actor: member, workspaceRoot: ws, targetPath: draftFile, room, canViewRoom, isAdmin })
  writeFileSync(draftFile, '# Newer file')
  const restored2 = await restoreFromTrash({ actor: lead, workspaceRoot: ws, trashId: trashed2.id, roomOf, canViewRoom, isAdmin })
  assert.match(restored2.restoredPath, /^02-在制初稿\/supplier-list-restored-\d+\.md$/)
  assert.equal(readFileSync(draftFile, 'utf8'), '# Newer file')

  // Personal trash: owner can soft-delete & purge; admin cannot see or purge.
  const myNote = join(memberDir, 'note.txt')
  writeFileSync(myNote, 'personal')
  const pTrash = await softDeleteToTrash({ actor: member, workspaceRoot: ws, targetPath: myNote, isAdmin })
  const adminPersonalTrash = await listTrashItems({ actor: admin, workspaceRoot: ws, tier: 'personal', roomOf, canViewRoom, isAdmin })
  assert.equal(adminPersonalTrash.length, 0)
  await assert.rejects(() => purgeFromTrash({ actor: admin, workspaceRoot: ws, trashId: pTrash.id, isAdmin }), err => err?.code === 'bot/forbidden')
  const purged = await purgeFromTrash({ actor: member, workspaceRoot: ws, trashId: pTrash.id, isAdmin })
  assert.equal(purged.purged, true)
})

test('workspaceGuard.handleEndpoint handles mkdir, upload, delete, trash-list, restore, purge end-to-end', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tt-ws-ep-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const workspaceRoot = join(root, 'workspace')
  const room = { id: 'room-42', name: '胡桃夹子', ownerId: admin.id, humanMembers: [admin.id, member.id] }
  const rt = {
    config: { edition: 'trade-team' },
    state: { rooms: { 'room-42': room }, bots: {} },
    roomOf: id => (id === 'room-42' ? room : undefined),
    botOf: () => undefined,
    selfOf: id => id,
    teamAuth: {
      enforceHttpAuth: true,
      workspaceRoot,
      isAdmin,
      canViewRoom,
    },
  }
  installWorkspaceGuard(rt)
  assert.ok(rt.workspaceGuard)

  // Member resolves 3 roots in project group: project (writable), company (read-only), personal (writable).
  const roots = rt.workspaceGuard.resolveTierRootsForSession('room-42', member)
  assert.deepEqual(roots.map(r => [r.tier, r.writable]), [['project', true], ['company', false], ['personal', true]])

  // Member uploads into 02-在制初稿, creates subfolder, soft-deletes, restores.
  const uploaded = await rt.workspaceGuard.handleEndpoint('upload', {
    sessionId: 'room-42',
    root: roots[0].path,
    path: '02-在制初稿',
    name: 'quote.txt',
    data: Buffer.from('USD 12.50').toString('base64'),
  }, { actor: member })
  assert.equal(uploaded.uploaded, true)
  assert.equal(uploaded.path, '02-在制初稿/quote.txt')

  // Member cannot upload to company tier (403).
  await assert.rejects(() => rt.workspaceGuard.handleEndpoint('upload', {
    sessionId: 'room-42',
    root: roots[1].path,
    path: '',
    name: 'hack.txt',
    data: Buffer.from('no').toString('base64'),
  }, { actor: member }), err => err?.code === 'bot/forbidden')

  // Member creates folder in personal tier.
  const mk = await rt.workspaceGuard.handleEndpoint('mkdir', {
    sessionId: 'room-42',
    root: roots[2].path,
    path: '',
    name: '采购笔记',
  }, { actor: member })
  assert.equal(mk.created, true)
  assert.equal(mk.path, '采购笔记')

  // Soft-delete project draft and verify trash list + restore.
  const del = await rt.workspaceGuard.handleEndpoint('delete', {
    sessionId: 'room-42',
    root: roots[0].path,
    path: '02-在制初稿/quote.txt',
  }, { actor: member })
  assert.ok(del.trashed.id)

  const listed = await rt.workspaceGuard.handleEndpoint('trash-list', { tier: 'project', projectId: 'room-42' }, { actor: member })
  assert.equal(listed.items.length, 1)

  const restored = await rt.workspaceGuard.handleEndpoint('trash-restore', { trashId: del.trashed.id }, { actor: member })
  assert.equal(restored.restored.restoredPath, '02-在制初稿/quote.txt')
})

test('folders.cleanWorkDir allows TradeTeam workspace/users and workspace/projects inside DSH_HOME while keeping DSH data guarded', async (t) => {
  const { mkdirSync } = await import('node:fs')
  const { install: installFolders } = await import('../src/host/folders.js')
  const dshHome = mkdtempSync(join(tmpdir(), 'tt-folders-guard-'))
  t.after(() => rmSync(dshHome, { recursive: true, force: true }))

  const botHome = join(dshHome, 'bot')
  mkdirSync(botHome, { recursive: true })
  const wsRoot = ensureWorkspaceRootTiers(join(dshHome, 'workspace'))
  const userDir = userDirFor(wsRoot, member.id)
  const projDir = projectDirFor(wsRoot, { id: 'room-99' })

  const rt = {
    dshHome,
    home: botHome,
    config: {},
    state: { workspaceId: 'ws-team' },
    ctx: { workspaceRegistry: { get: () => ({ path: join(botHome, 'workspace') }) } },
    roomOf: () => undefined,
    botOf: () => undefined,
    workspaceGuard: { getRoot: () => wsRoot },
  }
  installFolders(rt)

  // TradeTeam personal & project directories inside DSH_HOME/workspace must be accepted as Bot workDirs.
  assert.equal(await rt.cleanWorkDir(userDir), userDir)
  assert.equal(await rt.cleanWorkDir(projDir), projDir)

  // DSH_HOME itself and bot data directory must remain strictly guarded.
  await assert.rejects(() => rt.cleanWorkDir(dshHome), /DeepSeek Harness data/)
  await assert.rejects(() => rt.cleanWorkDir(botHome), /DeepSeek Harness data/)
})

test('archiveChatAttachments saves images and Office files to 01-原始资料 without overwriting and deduplicates requestId', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'tt-chat-archive-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const ws = ensureWorkspaceRootTiers(join(root, 'workspace'))
  const room = { id: 'room-archive' }

  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
  const xlsxBytes = Buffer.from('PK-xlsx-v1')
  const xlsxBytesV2 = Buffer.from('PK-xlsx-v2')

  const first = await archiveChatAttachments({
    workspaceRoot: ws,
    room,
    now: Date.UTC(2026, 11, 30, 3, 30, 0),
    images: [
      { mediaType: 'image/png', data: pngBytes.toString('base64'), name: 'sample.png' },
      { mediaType: 'image/jpeg', data: pngBytes.toString('base64') },
    ],
    files: [
      { name: 'quote.xlsx', bytes: xlsxBytes },
      { name: 'spec.pdf', bytes: Buffer.from('%PDF-1.4') },
      { name: 'pack.docx', bytes: Buffer.from('PK-docx') },
    ],
  })
  assert.equal(first.length, 5)
  assert.equal(first[0].path, '01-原始资料/sample.png')
  assert.match(first[1].path, /^01-原始资料\/chat-image-\d{8}-\d{6}-2\.jpg$/)
  assert.equal(first[2].path, '01-原始资料/quote.xlsx')
  assert.equal(first[3].path, '01-原始资料/spec.pdf')
  assert.equal(first[4].path, '01-原始资料/pack.docx')

  const collision = await archiveChatAttachments({
    workspaceRoot: ws,
    room,
    files: [{ name: 'quote.xlsx', bytes: xlsxBytesV2 }],
  })
  assert.equal(collision[0].path, '01-原始资料/quote-2.xlsx')
  const rawDir = join(projectDirFor(ws, room), IMMUTABLE_SOURCE_DIR)
  assert.equal(readFileSync(join(rawDir, 'quote.xlsx'), 'utf8'), 'PK-xlsx-v1')
  assert.equal(readFileSync(join(rawDir, 'quote-2.xlsx'), 'utf8'), 'PK-xlsx-v2')

  const rt = {
    dshHome: root,
    home: join(root, 'bot'),
    config: { edition: 'trade-team' },
    rooms: () => [room],
    roomOf: id => (id === room.id ? room : undefined),
    teamAuth: { workspaceRoot: ws, canViewRoom: () => true, isAdmin },
  }
  installWorkspaceGuard(rt)
  const run1 = await rt.workspaceGuard.archiveChatAttachments({
    room,
    requestId: 'req-same-1',
    files: [{ name: 'dup.pdf', bytes: Buffer.from('%PDF-dup') }],
  })
  const run2 = await rt.workspaceGuard.archiveChatAttachments({
    room,
    requestId: 'req-same-1',
    files: [{ name: 'dup.pdf', bytes: Buffer.from('%PDF-dup') }],
  })
  assert.equal(run1.length, 1)
  assert.equal(run2.length, 0)
})

test('workspace-panel watch emits workspace-changed for TradeTeam project files inside DSH_HOME', async (t) => {
  const { mkdirSync } = await import('node:fs')
  const { install: installFolders } = await import('../src/host/folders.js')
  const { install: installWorkspacePanel } = await import('../src/host/workspace-panel.js')
  const dshHome = mkdtempSync(join(tmpdir(), 'tt-watch-live-'))
  t.after(() => rmSync(dshHome, { recursive: true, force: true }))

  const botHome = join(dshHome, 'bot')
  mkdirSync(botHome, { recursive: true })
  const wsRoot = ensureWorkspaceRootTiers(join(dshHome, 'workspace'))
  const room = { id: 'room-watch', ownerId: admin.id, humanMembers: [admin.id, member.id] }
  const projDir = projectDirFor(wsRoot, room)
  room.workDir = projDir

  const published = []
  let watchCallback = null
  const rt = {
    dshHome,
    home: botHome,
    config: { edition: 'trade-team' },
    state: { workspaceId: 'ws-team', rooms: { [room.id]: room }, bots: {} },
    ctx: { workspaceRegistry: { get: () => ({ path: join(botHome, 'workspace') }) } },
    load: async () => {},
    rooms: () => [room],
    roomOf: id => (id === room.id ? room : undefined),
    botOf: () => undefined,
    selfOf: () => undefined,
    teamAuth: { workspaceRoot: wsRoot, canViewRoom, isAdmin },
    publishLocalFeed: (event, data) => published.push({ event, data }),
    watchPlatform: 'darwin',
    workspaceWatchDebounceMs: 10,
    workspaceWatchMaxWaitMs: 20,
    watchWorkspaceDir: (_dir, _opts, cb) => {
      watchCallback = cb
      return { on() {}, close() {} }
    },
  }
  installWorkspaceGuard(rt)
  installFolders(rt)
  installWorkspacePanel(rt)
  t.after(() => rt.terminalDispose?.())

  const watched = await rt.workspaceEndpoint('watch', { sessionId: room.id, root: projDir, dirs: ['01-原始资料'] }, { actor: admin })
  assert.ok(watched.watchId)
  assert.equal(typeof watchCallback, 'function')

  watchCallback('rename', '01-原始资料/live-quote.xlsx')
  await new Promise(resolve => setTimeout(resolve, 60))

  const changed = published.filter(item => item.event === 'workspace-changed')
  assert.equal(changed.length, 1)
  assert.deepEqual(changed[0].data.paths, ['01-原始资料/live-quote.xlsx'])
})
