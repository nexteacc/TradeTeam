import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { install as installChannel } from '../src/host/channel.js'
import { install as installTeamAuth, hashPassword, verifyPassword } from '../src/host/team-auth.js'
import { fakeContext } from './fake-ctx.js'

function createTeamAuthFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'dsb-team-auth-'))
  const home = join(root, 'home', 'bot')
  const dshHome = join(root, 'home')
  const workspaceRoot = join(root, 'workspace')
  mkdirSync(home, { recursive: true })

  const ctx = fakeContext()
  const webRoutes = []
  const fetchRoutes = {}
  const origRegister = ctx.connection.fetch.register.bind(ctx.connection.fetch)
  ctx.connection.fetch.register = (opts) => {
    fetchRoutes[opts.path] = opts
    return origRegister(opts)
  }
  ctx.connection.authenticatedUrl = origin => `${origin}/?token=dsh-test-token`
  ctx.connection.authorizeIndex = (_req, res) => {
    res.writeHead(302, { 'set-cookie': 'dsh_session=dsh-cookie-ok; Path=/; HttpOnly' })
    res.end('')
    return false
  }
  const webServer = {
    register(entry) {
      webRoutes.push(entry)
      return () => {}
    },
  }
  const sentPayloads = []
  const sessionController = {
    prompt: async (args) => {
      sentPayloads.push(args)
      return { seq: 1 }
    },
  }
  ctx.sessionController = sessionController
  ctx.get = name => (name === 'webServer' ? webServer : name === 'sessionController' ? sessionController : undefined)
  const rt = {
    ctx,
    dshHome,
    home,
    config: { edition: 'trade-team', workspaceRoot },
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
    phoneView: () => ({ on: false, status: 'off', phones: [] }),
    load: async () => {},
    ensureCapabilities: async () => {},
    refresh: async () => {},
    save: async () => {},
    touch() { this.state.revision += 1 },
    warn() {},
    stateView: () => ({}),
    workView: () => ({}),
    teamTools: [],
    sendUser: async (payload) => {
      sentPayloads.push(payload)
      return { sessionId: payload.sessionId, requestId: payload.requestId, durable: true }
    },
  }

  installTeamAuth(rt)
  installChannel(rt)

  t.after(async () => {
    try { await ctx.dispose() } finally { rmSync(root, { recursive: true, force: true, maxRetries: 5 }) }
  })

  const authRoute = webRoutes.find(r => r.path === '/api/tradeteam/auth')
  const apiRoute = fetchRoutes['/api/bot']
  assert.ok(authRoute && typeof authRoute.handler === 'function', 'expected /api/tradeteam/auth prefix handler')
  assert.ok(apiRoute, 'expected /api/bot fetch route')

  const authReq = async (method, subPath, body, cookie = '') => {
    const req = new Request(`http://127.0.0.1:41288/api/tradeteam/auth${subPath}`, {
      method,
      headers: {
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
        ...(cookie ? { cookie } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    })
    const res = await rt.teamAuth.handleHttp(req)
    const setCookies = res.headers.getSetCookie?.() ?? []
    return { status: res.status, json: await res.json(), setCookies }
  }

  const botReq = async (endpoint, payload = {}, cookie = '') => {
    const req = new Request('http://127.0.0.1:41288/api/bot', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify({ endpoint, payload }),
    })
    const res = await apiRoute.fetch(req)
    return { status: res.status, json: await res.json() }
  }

  const cookieFrom = (setCookies) => setCookies.map(c => c.split(';')[0]).join('; ')

  return { rt, workspaceRoot, sentPayloads, authReq, botReq, cookieFrom }
}

test('password hashing uses salted scrypt and verifies securely', () => {
  const hash1 = hashPassword('trade-pass-123')
  const hash2 = hashPassword('trade-pass-123')
  assert.notEqual(hash1, hash2)
  assert.equal(verifyPassword('trade-pass-123', hash1), true)
  assert.equal(verifyPassword('wrong-pass', hash1), false)
})

test('full multi-human auth lifecycle: setup -> 401 gate -> invite -> member 403 -> disable -> logout', async (t) => {
  const f = createTeamAuthFixture(t)

  // 1. Before setup: session reports uninitialized; /api/bot hard-blocks with 401.
  const s0 = await f.authReq('GET', '/session')
  assert.equal(s0.status, 200)
  assert.equal(s0.json.value.initialized, false)
  assert.equal(s0.json.value.authenticated, false)

  const unauthBot = await f.botReq('state')
  assert.equal(unauthBot.status, 401)
  assert.equal(unauthBot.json.error?.code, 'bot/unauthorized')

  // 2. First-run admin setup creates Max + workspace tiers + tt_session + DSH cookie.
  const setup = await f.authReq('POST', '/setup', { username: 'max', name: 'Max', password: 'password123' })
  assert.equal(setup.status, 200)
  assert.equal(setup.json.value.actor.role, 'admin')
  assert.equal(setup.json.value.actor.name, 'Max')
  assert.ok(setup.setCookies.some(c => c.startsWith('tt_session=')))
  assert.ok(setup.setCookies.some(c => c.startsWith('dsh_session=')))
  const maxCookie = f.cookieFrom(setup.setCookies)
  const maxId = setup.json.value.actor.id

  assert.equal(existsSync(join(f.workspaceRoot, 'company')), true)
  assert.equal(existsSync(join(f.workspaceRoot, 'projects')), true)
  assert.equal(existsSync(join(f.workspaceRoot, 'users', maxId)), true)

  // Duplicate setup is rejected with 409.
  const dupSetup = await f.authReq('POST', '/setup', { username: 'other', name: 'Other', password: 'password123' })
  assert.equal(dupSetup.status, 409)

  // 3. Admin can call /api/bot state and create a one-time invite link.
  const maxState = await f.botReq('state', {}, maxCookie)
  assert.equal(maxState.status, 200)
  assert.equal(maxState.json.value.currentActor.id, maxId)
  assert.equal(maxState.json.value.currentActor.role, 'admin')

  const created = await f.botReq('team-invite-create', { role: 'member', label: '采购专员' }, maxCookie)
  assert.equal(created.status, 200)
  const inviteCode = created.json.value.invite.code
  assert.ok(inviteCode)

  // 4. Second employee (小王) inspects & accepts the invite link.
  const checkInv = await f.authReq('GET', `/session?invite=${encodeURIComponent(inviteCode)}`)
  assert.equal(checkInv.json.value.invite.valid, true)
  assert.equal(checkInv.json.value.invite.role, 'member')

  const joined = await f.authReq('POST', '/accept-invite', {
    code: inviteCode,
    username: 'wang',
    name: '小王',
    password: 'wangpassword',
  })
  assert.equal(joined.status, 200)
  assert.equal(joined.json.value.actor.role, 'member')
  assert.equal(joined.json.value.actor.name, '小王')
  const wangCookie = f.cookieFrom(joined.setCookies)
  const wangId = joined.json.value.actor.id
  assert.equal(existsSync(join(f.workspaceRoot, 'users', wangId)), true)

  // Reusing the one-time invite fails.
  const reuse = await f.authReq('POST', '/accept-invite', {
    code: inviteCode,
    username: 'third',
    name: 'Third',
    password: 'password123',
  })
  assert.equal(reuse.status, 400)

  // 5. Same server sees Max vs 小王 per browser cookie, and blocks member admin mutations with 403.
  const wangState = await f.botReq('state', {}, wangCookie)
  assert.equal(wangState.status, 200)
  assert.equal(wangState.json.value.currentActor.id, wangId)
  assert.equal(wangState.json.value.teamMembers.length, 2)

  const forbiddenInvite = await f.botReq('team-invite-create', { role: 'admin' }, wangCookie)
  assert.equal(forbiddenInvite.status, 403)
  assert.equal(forbiddenInvite.json.error?.code, 'bot/forbidden')

  const forbiddenUpdate = await f.botReq('team-member-update', { id: maxId, role: 'member' }, wangCookie)
  assert.equal(forbiddenUpdate.status, 403)
  assert.equal(forbiddenUpdate.json.error?.code, 'bot/forbidden')

  // 6. Human sends stamp actor ID into requestId (`tt:<actorId>:...`).
  const sendRes = await f.botReq('send', { sessionId: 'room-1', text: '收到工厂报价', requestId: 'req-1' }, wangCookie)
  assert.equal(sendRes.status, 200)
  assert.equal(f.sentPayloads.length, 1)
  assert.equal(f.sentPayloads[0].requestId, `tt:${wangId}:req-1`)

  // 7. Admin cannot demote the last active admin, and disabling 小王 immediately kills 小王's session.
  const selfDemote = await f.botReq('team-member-update', { id: maxId, role: 'member' }, maxCookie)
  assert.equal(selfDemote.json.ok, false)
  assert.equal(selfDemote.json.error?.code, 'bot/refused')

  const disableWang = await f.botReq('team-member-update', { id: wangId, status: 'disabled' }, maxCookie)
  assert.equal(disableWang.status, 200)
  assert.equal(disableWang.json.ok, true)

  const wangAfterDisable = await f.botReq('state', {}, wangCookie)
  assert.equal(wangAfterDisable.status, 401)

  // 8. Logout invalidates Max's session cookie immediately.
  const out = await f.authReq('POST', '/logout', {}, maxCookie)
  assert.equal(out.status, 200)
  const maxAfterLogout = await f.botReq('state', {}, maxCookie)
  assert.equal(maxAfterLogout.status, 401)
})
