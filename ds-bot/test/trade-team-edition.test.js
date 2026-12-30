import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  BRAND_DS_BOT,
  BRAND_TRADE_TEAM,
  DISABLED_DOMAINS,
  EDITION_DS_BOT,
  EDITION_TRADE_TEAM,
  HIDDEN_WORKSPACE_TABS,
  TRADE_TEAM_NAV_GROUPS,
  brandName,
  isChannelEndpointDisabled,
  isTradeTeamEdition,
  resolveEdition,
} from '../src/shared/edition.js'
import { brandHtml } from '../src/host/branding.js'
import { install as installChannel } from '../src/host/channel.js'
import { fakeContext } from './fake-ctx.js'

test('edition resolution defaults to trade-team unless overridden', () => {
  const previous = process.env.TRADETEAM_EDITION
  try {
    delete process.env.TRADETEAM_EDITION
    assert.equal(resolveEdition(), EDITION_TRADE_TEAM)
    assert.equal(isTradeTeamEdition(), true)
    assert.equal(brandName(), BRAND_TRADE_TEAM)

    assert.equal(resolveEdition({ edition: 'ds-bot' }), EDITION_DS_BOT)
    assert.equal(isTradeTeamEdition({ edition: 'ds-bot' }), false)
    assert.equal(brandName({ edition: 'ds-bot' }), BRAND_DS_BOT)

    process.env.TRADETEAM_EDITION = '0'
    assert.equal(isTradeTeamEdition(), false)
    assert.equal(isTradeTeamEdition({ edition: 'trade-team' }), true)
  } finally {
    if (previous === undefined) delete process.env.TRADETEAM_EDITION
    else process.env.TRADETEAM_EDITION = previous
  }
})

test('TradeTeam edition blocks disabled geek/desktop endpoints and keeps core endpoints open', () => {
  const tt = { edition: 'trade-team' }
  const blocked = [
    ['computer-toggle', undefined],
    ['computer-system-status', undefined],
    ['local-agents', undefined],
    ['local-agent-models', undefined],
    ['local-agent-quota', undefined],
    ['chatgpt', undefined],
    ['chatgpt-sign-in', undefined],
    ['xai-plan-status', 'xai-plan'],
    ['phone-status', 'phone'],
    ['cloud-auth-status', 'cloud-auth'],
    ['telemetry-status', 'telemetry'],
    ['terminal-shells', undefined],
    ['workspace-changes', undefined],
  ]
  for (const [endpoint, domain] of blocked) {
    assert.equal(
      isChannelEndpointDisabled(endpoint, domain, tt),
      true,
      `expected ${endpoint} (${domain ?? 'inline'}) to be disabled in TradeTeam`,
    )
    assert.equal(
      isChannelEndpointDisabled(endpoint, domain, { edition: 'ds-bot' }),
      false,
      `expected ${endpoint} to remain enabled in upstream ds-bot edition`,
    )
  }

  const kept = [
    ['state', undefined],
    ['providers', 'providers'],
    ['usage', undefined],
    ['plugins-list', undefined],
    ['workspace-list', undefined],
    ['workspace-read', undefined],
    ['schedules', undefined],
    ['room-chat', undefined],
    ['inbox', 'inbox'],
  ]
  for (const [endpoint, domain] of kept) {
    assert.equal(isChannelEndpointDisabled(endpoint, domain, tt), false, `expected ${endpoint} to stay open`)
  }
  assert.ok(DISABLED_DOMAINS.has('computer'))
  assert.ok(DISABLED_DOMAINS.has('phone'))
  assert.ok(HIDDEN_WORKSPACE_TABS.has('terminal'))
  assert.ok(HIDDEN_WORKSPACE_TABS.has('changes'))
})

test('TradeTeam branding rewrites index HTML title to TradeTeam', () => {
  const input = '<html><head><title>DeepSeek Harness</title><meta name="apple-mobile-web-app-title" content="DSH"></head></html>'
  const out = brandHtml(input, { edition: 'trade-team' })
  assert.match(out, /<title>TradeTeam<\/title>/)
  assert.match(out, /content="TradeTeam"/)

  const desktopInput = '<html><head><title>DS Bot</title></head></html>'
  assert.match(brandHtml(desktopInput, { edition: 'trade-team' }), /<title>TradeTeam<\/title>/)
  assert.match(brandHtml(desktopInput, { edition: 'ds-bot' }), /<title>DS Bot<\/title>/)

  const upstream = brandHtml(input, { edition: 'ds-bot' })
  assert.match(upstream, /<title>DS Bot<\/title>/)
})

test('TradeTeam settings nav trims down to 5 main/last groups plus overview and excludes disabled pages', () => {
  const nonOverview = TRADE_TEAM_NAV_GROUPS.filter(group => group.id !== 'overview')
  assert.equal(nonOverview.length, 5)
  const pageIds = new Set(TRADE_TEAM_NAV_GROUPS.flatMap(group => group.pages.map(([id]) => id)))
  for (const kept of ['bots', 'groups', 'schedules', 'plugins', 'connectors', 'capabilities', 'web-search', 'models', 'usage', 'appearance', 'general']) {
    assert.ok(pageIds.has(kept), `expected kept settings page ${kept}`)
  }
  for (const removed of ['computer', 'local-agents', 'phone', 'account', 'privacy', 'feedback', 'browser', 'api']) {
    assert.equal(pageIds.has(removed), false, `expected removed settings page ${removed}`)
  }
})

test('channel HTTP /api/bot returns 403 bot/forbidden for disabled endpoints and 200 with TradeTeam state', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-tradeteam-channel-'))
  const home = join(root, 'home')
  mkdirSync(home, { recursive: true })
  const ctx = fakeContext()
  const routes = {}
  const origRegister = ctx.connection.fetch.register.bind(ctx.connection.fetch)
  ctx.connection.fetch.register = (opts) => {
    routes[opts.path] = opts
    return origRegister(opts)
  }
  const rt = {
    ctx,
    home,
    config: { edition: 'trade-team' },
    readOnly: () => undefined,
    phoneServe: () => {},
    state: { version: 1, revision: 1, mainBotIds: [], bots: {}, rooms: {}, prefs: {}, agents: {}, questions: {}, views: {}, exchangeTurns: {} },
    chatOwners: new Map(),
    groupOwners: new Map(),
    pastOwners: new Map(),
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    chatOf: () => undefined,
    bootstrap: async () => {},
    catalog: async () => [],
    cachedCatalog: () => [],
    cachedDefault: () => undefined,
    defaultRef: () => undefined,
    archivesView: () => [],
    capabilityLibraryView: () => [],
    approvalsView: () => [],
    prepareStateCatalog: async () => {},
    mainBotIds: () => [],
    mainBotId: () => null,
    loadSecrets: async () => {},
    secretStoreStatus: () => ({}),
    secretsView: () => [],
    activityView: () => ({}),
    roomWorkView: () => ({}),
    memoryNews: () => ({}),
    memoryReviews: () => [],
    learningView: () => ({}),
    learningSettledView: () => ({}),
    connectorsView: () => ({}),
    capabilityStatusesView: () => ({}),
    phoneView: () => ({ on: true, status: 'online' }),
    computerView: () => ({ enabled: true }),
    cloudAuthView: () => ({ signedIn: true }),
    telemetry: { shouldPromptNotice: () => true },
    load: async () => {},
    refresh: async () => {},
    save: async () => {},
    warn() {},
    stateView: () => ({}),
    workView: () => ({}),
    teamTools: [],
  }
  installChannel(rt)
  t.after(async () => {
    try { await ctx.dispose() } finally { rmSync(root, { recursive: true, force: true, maxRetries: 5 }) }
  })

  const apiRoute = routes['/api/bot']
  assert.ok(apiRoute, 'expected /api/bot fetch route to register')
  const post = async (endpoint, payload = {}) => {
    const req = new Request('http://127.0.0.1:41234/api/bot', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint, payload }),
    })
    const res = await apiRoute.fetch(req)
    return { status: res.status, json: await res.json() }
  }

  for (const disabledEndpoint of [
    'computer-set-enabled',
    'computer-system-status',
    'local-agents',
    'local-agent-models',
    'phone-set',
    'phone-pair',
    'phone-probe',
    'cloud-auth-status',
    'cloud-auth-start',
    'telemetry-status',
    'telemetry-update',
    'chatgpt',
    'xai-plan',
    'xai-plan-sign-in',
    'terminal-shells',
    'workspace-changes',
  ]) {
    const res = await post(disabledEndpoint)
    assert.equal(res.status, 403, `expected HTTP 403 for ${disabledEndpoint}`)
    assert.equal(res.json.ok, false)
    assert.equal(res.json.error?.code, 'bot/forbidden')
  }

  const stateRes = await post('state')
  assert.equal(stateRes.status, 200)
  assert.equal(stateRes.json.ok, true, JSON.stringify(stateRes.json))
  assert.equal(stateRes.json.value.edition, 'trade-team')
  assert.deepEqual(stateRes.json.value.computer, { enabled: false })
  assert.deepEqual(stateRes.json.value.phone, { on: false, status: 'off', phones: [] })
  assert.equal(stateRes.json.value.cloudAuth, null)
  assert.equal(stateRes.json.value.telemetryPrompt, false)
})

test('TradeTeam allowed page set excludes all disabled settings pages from SettingsPalette search', () => {
  const allowed = new Set(TRADE_TEAM_NAV_GROUPS.flatMap(g => g.pages.map(([k]) => k)))
  for (const disabledPage of ['computer', 'local-agents', 'phone', 'account', 'privacy', 'feedback', 'browser', 'api', 'deepseek-services', 'im']) {
    assert.equal(allowed.has(disabledPage), false, `expected ${disabledPage} excluded from TradeTeam settings pages`)
  }
  for (const enabledPage of ['overview', 'bots', 'groups', 'schedules', 'plugins', 'connectors', 'capabilities', 'web-search', 'secrets', 'models', 'bot-models', 'usage', 'appearance', 'general', 'about']) {
    assert.equal(allowed.has(enabledPage), true, `expected ${enabledPage} enabled in TradeTeam settings pages`)
  }
})

test('TradeTeam simulation regression: sidebar preview strips Markdown file links and ZH localizes RBAC refusals', async () => {
  const { cleanPreviewSnippet } = await import('../src/client/text.js')
  assert.equal(
    cleanPreviewSnippet('已写入 [multi-supplier-audit.md](/Volumes/Team/workspace/projects/r1/02-在制初稿/multi-supplier-audit.md)\n并完成审核'),
    '已写入 multi-supplier-audit.md 并完成审核',
  )
  assert.equal(cleanPreviewSnippet('  普通文本\n换行  '), '普通文本 换行')

  const { ZH } = await import('../src/client/locales/zh.js')
  assert.equal(ZH['Only administrators or project leads can stop group work'], '仅管理员或项目负责人可停止项目群任务')
  assert.equal(ZH['Only workspace administrators can modify company Agents'], '仅管理员可修改公司公用 Agent')
})
