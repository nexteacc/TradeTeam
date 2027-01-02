import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import * as tasksMod from '../src/host/tasks.js'
import { computeTradeQuote, install as installTradeQuoteTool } from '../src/host/trade-quote-tool.js'
import {
  ARTIFACTS_FILE,
  evaluateBotToolBoundary,
  hashFileSha256,
  install as installWorkspaceGuard,
  projectDirFor,
} from '../src/host/workspace-guard.js'

test('P0-1: TradeTeam auto task board lifecycle syncs start, progress, completion, pass cleanup, and manual override', () => {
  const room = { id: 'room-1', name: '胡桃夹子', members: ['chief', 'sourcing'], tasks: {} }
  const bots = {
    chief: { id: 'chief', name: 'Chief' },
    sourcing: { id: 'sourcing', name: 'Sourcing' },
  }
  let saves = 0
  const rt = {
    config: { edition: 'trade-team' },
    teamTools: [],
    groupOwners: new Map(),
    roomOf: id => (id === room.id ? room : undefined),
    botOf: id => bots[id],
    selfOf: id => id,
    isMain: id => id === 'chief',
    isAdminOf: () => false,
    save: async () => { saves += 1 },
  }
  tasksMod.install(rt)

  const started = rt.syncAutoTaskStart(room.id, 'sourcing', '@Sourcing 请核算 1200 件报价并写入 02-在制初稿', { delegatedBy: 'Chief', explicit: true })
  assert.ok(started)
  assert.equal(started.auto, true)
  assert.equal(started.status, 'active')
  assert.equal(started.goal, '请核算 1200 件报价并写入 02-在制初稿')
  assert.equal(started.progress, '来自 Chief 派单')
  assert.equal(tasksMod.openTasksOf(room).length, 1)

  rt.syncAutoTaskProgress(room.id, 'sourcing', '执行工具：calculate_trade_quote')
  assert.equal(room.tasks[started.id].progress, '执行工具：calculate_trade_quote')

  rt.syncAutoTaskDone(room.id, 'sourcing', '已完成 **1,200 件** 报价底稿 [v4.md](02-在制初稿/v4.md)', { explicitPassOnly: false })
  assert.equal(tasksMod.openTasksOf(room).length, 0)
  assert.equal(room.tasks[started.id].status, 'done')
  assert.match(room.tasks[started.id].result, /1,200 件/)

  const passTask = rt.syncAutoTaskStart(room.id, 'chief', '静默检查')
  assert.equal(tasksMod.openTasksOf(room).length, 1)
  rt.syncAutoTaskDone(room.id, 'chief', '', { explicitPassOnly: true })
  assert.equal(room.tasks[passTask.id], undefined)
  assert.ok(saves >= 3)
})

test('P0-2 & P0-3: version-checked 03->04 approval archive, 409 stale conflict, 403 member block, and rejection audit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'tt-p0-approve-'))
  try {
    const workspaceRoot = join(dir, 'workspace')
    const room = { id: 'room-qa', name: 'QA 项目', members: ['chief'], humanMembers: ['u_admin', 'u_lead', 'u_member'] }
    const projDir = projectDirFor(workspaceRoot, room)
    const reviewFile = join(projDir, '03-待审核', '报价审核稿.md')
    writeFileSync(reviewFile, '# 报价 v1\n总额：15,750 元\n', 'utf8')
    const v1Hash = (await hashFileSha256(reviewFile)).hash

    const admin = { id: 'u_admin', name: 'Max', role: 'admin' }
    const lead = { id: 'u_lead', name: '李姐', role: 'lead' }
    const member = { id: 'u_member', name: '小王', role: 'member' }

    const rt = {
      config: { edition: 'trade-team' },
      ctx: { on: () => {} },
      state: { rooms: { [room.id]: room } },
      roomOf: id => (id === room.id ? room : undefined),
      botOf: () => undefined,
      selfOf: () => undefined,
      teamAuth: {
        enforceHttpAuth: true,
        workspaceRoot,
        isAdmin: actor => actor?.role === 'admin',
        canViewRoom: (actor, r) => actor?.role === 'admin' || r.humanMembers.includes(actor?.id),
      },
    }
    installWorkspaceGuard(rt)

    const metaMember = await rt.workspaceGuard.describeReviewFile({ targetPath: reviewFile, rootPath: projDir, actor: member, fileSize: 32 })
    assert.equal(metaMember.artifactStage, '03-待审核')
    assert.equal(metaMember.versionHash, v1Hash)
    assert.equal(metaMember.canApprove, false)

    await assert.rejects(
      () => rt.workspaceGuard.handleEndpoint('approve', { sessionId: room.id, path: '03-待审核/报价审核稿.md', expectedHash: v1Hash }, { actor: member }),
      err => err.code === 'bot/forbidden',
    )

    writeFileSync(reviewFile, '# 报价 v2\n总额：18,500 元\n', 'utf8')
    const v2Hash = (await hashFileSha256(reviewFile)).hash
    assert.notEqual(v1Hash, v2Hash)

    await assert.rejects(
      () => rt.workspaceGuard.handleEndpoint('approve', { sessionId: room.id, path: '03-待审核/报价审核稿.md', expectedHash: v1Hash }, { actor: lead }),
      err => err.code === 'bot/conflict' && err.details?.actualHash === v2Hash,
    )

    const rejected = await rt.workspaceGuard.handleEndpoint('reject', {
      sessionId: room.id,
      path: '03-待审核/报价审核稿.md',
      expectedHash: v2Hash,
      comment: '请补齐 B 厂木箱包装费口径',
    }, { actor: lead })
    assert.equal(rejected.rejected, true)
    assert.equal(rejected.record.actorName, '李姐')

    const approved = await rt.workspaceGuard.handleEndpoint('approve', {
      sessionId: room.id,
      path: '03-待审核/报价审核稿.md',
      expectedHash: v2Hash,
      comment: '核对无误，同意放行',
    }, { actor: admin })
    assert.equal(approved.approved, true)
    assert.equal(approved.alreadyArchived, false)
    assert.equal(approved.archivedPath, '04-正式成果/报价审核稿.md')
    assert.equal(existsSync(join(projDir, '04-正式成果', '报价审核稿.md')), true)

    const repeat = await rt.workspaceGuard.handleEndpoint('approve', {
      sessionId: room.id,
      path: '03-待审核/报价审核稿.md',
      expectedHash: v2Hash,
    }, { actor: admin })
    assert.equal(repeat.alreadyArchived, true)

    const ledger = JSON.parse(readFileSync(join(projDir, ARTIFACTS_FILE), 'utf8'))
    assert.equal(ledger.items.length, 2)
    assert.equal(ledger.items[1].versionHash, v2Hash)

    await assert.rejects(
      () => rt.workspaceGuard.handleEndpoint('delete', { sessionId: room.id, path: ARTIFACTS_FILE }, { actor: admin }),
      err => err.code === 'bot/forbidden',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('P0-4A: deterministic calculate_trade_quote matches QA30 math, redlines, and draft discrepancy checks', () => {
  const q1000 = computeTradeQuote({ quantity: 1000, unit_cost: 11, shipping_cost: 1600, margin_rate: 0.2, deposit_rate: 0.3 })
  assert.equal(q1000.goods_cost, 11000)
  assert.equal(q1000.total_cost, 12600)
  assert.equal(q1000.quote_total, 15750)
  assert.equal(q1000.deposit_amount, 4725)
  assert.equal(q1000.balance_amount, 11025)
  assert.equal(q1000.checks.redline_ok, true)

  const q1200 = computeTradeQuote({ quantity: 1200, unit_cost: 11, shipping_cost: 1600, margin_rate: 0.2, deposit_rate: 0.3, expected_quote_total: 15750 })
  assert.equal(q1200.goods_cost, 13200)
  assert.equal(q1200.total_cost, 14800)
  assert.equal(q1200.quote_total, 18500)
  assert.equal(q1200.deposit_amount, 5550)
  assert.equal(q1200.balance_amount, 12950)
  assert.equal(q1200.checks.expected_check.matches, false)
  assert.equal(q1200.checks.expected_check.discrepancy, -2750)

  const lowMargin = computeTradeQuote({ quantity: 500, unit_cost: 10, margin_rate: 0.1, min_margin_redline: 0.15 })
  assert.equal(lowMargin.checks.redline_ok, false)

  const rt = { config: { edition: 'trade-team' }, teamTools: [] }
  installTradeQuoteTool(rt)
  assert.equal(rt.teamTools.length, 1)
  assert.equal(rt.teamTools[0].name, 'calculate_trade_quote')
})

test('P0-4B: Bot tool boundary blocks cross-project reads, personal zone leaks, and locked stage mutations', () => {
  const dir = mkdtempSync(join(tmpdir(), 'tt-p0-boundary-'))
  try {
    const workspaceRoot = join(dir, 'workspace')
    const projA = projectDirFor(workspaceRoot, { id: 'proj-a' })
    const projB = projectDirFor(workspaceRoot, { id: 'proj-b' })
    mkdirSync(join(workspaceRoot, 'company'), { recursive: true })
    mkdirSync(join(workspaceRoot, 'users', 'u_max'), { recursive: true })
    writeFileSync(join(projA, '01-原始资料', 'factory.txt'), 'quote', 'utf8')
    writeFileSync(join(projB, '03-待审核', 'secret-b.md'), 'secret', 'utf8')
    writeFileSync(join(workspaceRoot, 'company', 'sop.md'), 'sop', 'utf8')

    const crossRead = evaluateBotToolBoundary({
      workspaceRoot,
      currentProjectId: 'proj-a',
      toolName: 'read_file',
      args: { file_path: join(projB, '03-待审核', 'secret-b.md') },
      baseDir: projA,
    })
    assert.equal(crossRead.allowed, false)

    const crossShell = evaluateBotToolBoundary({
      workspaceRoot,
      currentProjectId: 'proj-a',
      toolName: 'bash',
      args: { command: 'cat ../proj-b/03-待审核/secret-b.md' },
      baseDir: projA,
    })
    assert.equal(crossShell.allowed, false)

    const enumProjects = evaluateBotToolBoundary({
      workspaceRoot,
      currentProjectId: 'proj-a',
      toolName: 'bash',
      args: { command: 'ls ..' },
      baseDir: projA,
    })
    assert.equal(enumProjects.allowed, false)

    const personalLeak = evaluateBotToolBoundary({
      workspaceRoot,
      currentProjectId: 'proj-a',
      toolName: 'read_file',
      args: { file_path: join(workspaceRoot, 'users', 'u_max', 'notes.md') },
      baseDir: projA,
    })
    assert.equal(personalLeak.allowed, false)

    const companyRead = evaluateBotToolBoundary({
      workspaceRoot,
      currentProjectId: 'proj-a',
      toolName: 'read_file',
      args: { file_path: join(workspaceRoot, 'company', 'sop.md') },
      baseDir: projA,
    })
    assert.equal(companyRead.allowed, true)

    const companyWrite = evaluateBotToolBoundary({
      workspaceRoot,
      currentProjectId: 'proj-a',
      toolName: 'write_file',
      args: { file_path: join(workspaceRoot, 'company', 'sop.md') },
      baseDir: projA,
    })
    assert.equal(companyWrite.allowed, false)

    const writeOfficial = evaluateBotToolBoundary({
      workspaceRoot,
      currentProjectId: 'proj-a',
      toolName: 'write_file',
      args: { file_path: join(projA, '04-正式成果', 'quote.md') },
      baseDir: projA,
    })
    assert.equal(writeOfficial.allowed, false)

    const rmOriginal = evaluateBotToolBoundary({
      workspaceRoot,
      currentProjectId: 'proj-a',
      toolName: 'bash',
      args: { command: 'rm 01-原始资料/factory.txt' },
      baseDir: projA,
    })
    assert.equal(rmOriginal.allowed, false)

    const cpFromOriginalToDraft = evaluateBotToolBoundary({
      workspaceRoot,
      currentProjectId: 'proj-a',
      toolName: 'bash',
      args: { command: 'cp 01-原始资料/factory.txt 02-在制初稿/factory-copy.txt' },
      baseDir: projA,
    })
    assert.equal(cpFromOriginalToDraft.allowed, true)

    const writeDraft = evaluateBotToolBoundary({
      workspaceRoot,
      currentProjectId: 'proj-a',
      toolName: 'write_file',
      args: { file_path: join(projA, '02-在制初稿', 'v1.md') },
      baseDir: projA,
    })
    assert.equal(writeDraft.allowed, true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
