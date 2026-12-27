import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { install as installChannel } from '../src/host/channel.js'
import {
  install as installTeamAuth,
  hashPassword,
  verifyPassword,
  canViewBot,
  canMessageBotDirect,
  canManageBot,
  canViewRoom,
  canCreateRoom,
  canManageRoom,
  isAdminOnlyEndpoint,
  formatActorLabel,
} from '../src/host/team-auth.js'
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
    state: {
      version: 1,
      revision: 1,
      mainBotIds: ['chief-1'],
      bots: {
        'chief-1': { id: 'chief-1', name: 'Chief', role: 'Chief of Staff', scope: 'company' },
        'sourcing-1': { id: 'sourcing-1', name: 'Sourcing', role: 'Sourcing', scope: 'company' },
      },
      rooms: {
        'room-1': { id: 'room-1', name: '胡桃夹子采购', members: ['chief-1', 'sourcing-1'], admin: 'chief-1', humanMembers: [] },
        'room-secret': { id: 'room-secret', name: '保密项目', members: ['chief-1', 'sourcing-1'], admin: 'chief-1', humanMembers: [] },
      },
      prefs: {},
      agents: {},
      questions: {},
      views: {},
      exchangeTurns: {},
    },
    chatOwners: new Map(),
    groupOwners: new Map(),
    pastOwners: new Map(),
    isMain: id => rt.state.mainBotIds.includes(id),
    botOf: id => rt.state.bots[id],
    roomOf: id => rt.state.rooms[id],
    selfOf: id => (rt.state.bots[id] ? id : undefined),
    chatOf: id => id,
    sessionOfRoom: room => room.id,
    projectRoomLine: (_room, line) => line,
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

  // 5. Same server sees Max vs 小王 per browser cookie, and enforces RBAC + visibility.
  const maxView = await f.botReq('state', {}, maxCookie)
  assert.equal(maxView.json.value.mainBotId, 'chief-1')
  assert.equal(maxView.json.value.rooms.length, 2)

  // Before adding 小王 to room-1, 小王 sees 0 rooms (whitelist) and cannot DM Chief (mainBotId=null, dmBlocked=true).
  const wangStateBefore = await f.botReq('state', {}, wangCookie)
  assert.equal(wangStateBefore.status, 200)
  assert.equal(wangStateBefore.json.value.currentActor.id, wangId)
  assert.equal(wangStateBefore.json.value.teamMembers.length, 2)
  assert.equal(wangStateBefore.json.value.mainBotId, null)
  assert.equal(wangStateBefore.json.value.rooms.length, 0)
  assert.equal(wangStateBefore.json.value.bots.find(b => b.id === 'chief-1')?.dmBlocked, true)

  // Member cannot DM Chief, cannot send to non-whitelisted room, cannot call admin endpoints, cannot create/delete groups.
  const dmChief = await f.botReq('send', { sessionId: 'chief-1', text: '私聊Chief', requestId: 'req-chief' }, wangCookie)
  assert.equal(dmChief.status, 403)
  assert.equal(dmChief.json.error?.code, 'bot/forbidden')

  const sendHiddenRoom = await f.botReq('send', { sessionId: 'room-1', text: '越权发群', requestId: 'req-hidden' }, wangCookie)
  assert.equal(sendHiddenRoom.status, 403)

  const forbiddenProvider = await f.botReq('provider-key', { route: 'deepseek', key: 'fake' }, wangCookie)
  assert.equal(forbiddenProvider.status, 403)

  const forbiddenCreateRoom = await f.botReq('create-room', { members: ['chief-1', 'sourcing-1'] }, wangCookie)
  assert.equal(forbiddenCreateRoom.status, 403)

  const forbiddenDeleteRoom = await f.botReq('delete-room', { id: 'room-1' }, wangCookie)
  assert.equal(forbiddenDeleteRoom.status, 403)

  const forbiddenStopRoom = await f.botReq('stop-room-work', { roomId: 'room-1' }, wangCookie)
  assert.equal(forbiddenStopRoom.status, 403)

  const forbiddenUpdateCompanyBot = await f.botReq('update-bot', { id: 'sourcing-1', name: 'Hacked' }, wangCookie)
  assert.equal(forbiddenUpdateCompanyBot.status, 403)

  const forbiddenInvite = await f.botReq('team-invite-create', { role: 'admin' }, wangCookie)
  assert.equal(forbiddenInvite.status, 403)
  assert.equal(forbiddenInvite.json.error?.code, 'bot/forbidden')

  const forbiddenUpdate = await f.botReq('team-member-update', { id: maxId, role: 'member' }, wangCookie)
  assert.equal(forbiddenUpdate.status, 403)
  assert.equal(forbiddenUpdate.json.error?.code, 'bot/forbidden')

  // 6. Add 小王 to room-1 whitelist: 小王 now sees ONLY room-1 (not room-secret) and sends with untouched requestId!
  f.rt.state.rooms['room-1'].humanMembers = [maxId, wangId]
  const wangStateAfter = await f.botReq('state', {}, wangCookie)
  assert.equal(wangStateAfter.json.value.rooms.length, 1)
  assert.equal(wangStateAfter.json.value.rooms[0].id, 'room-1')

  const sendRes = await f.botReq('send', { sessionId: 'room-1', text: '收到工厂报价', requestId: 'req-1' }, wangCookie)
  assert.equal(sendRes.status, 200)
  assert.equal(f.sentPayloads.length, 1)
  // Critical: requestId must NOT be rewritten so optimistic "Sending…" rows reconcile 1-for-1 without duplicates!
  assert.equal(f.sentPayloads[0].requestId, 'req-1')
  assert.equal(f.rt.teamAuth.resolveSender('req-1')?.id, wangId)
  assert.equal(f.rt.teamAuth.resolveSender(`tt:${wangId}:legacy-1`)?.id, wangId)
  const stateWithSender = await f.botReq('state', {}, maxCookie)
  assert.equal(stateWithSender.json.value.messageSenders['req-1'], wangId)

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

test('TradeTeam RBAC policy helpers enforce personal Agent scope, Chief DM lock, and group whitelist', () => {
  const admin = { id: 'u_admin', name: 'Max', role: 'admin' }
  const lead = { id: 'u_lead', name: 'Chen', role: 'lead' }
  const member = { id: 'u_mem', name: 'Liu', role: 'member' }
  const chief = { id: 'b_chief', name: 'Chief', scope: 'company' }
  const sourcing = { id: 'b_src', name: 'Sourcing', scope: 'company' }
  const liuPersonal = { id: 'b_p1', name: 'Liu助理', scope: 'personal', ownerId: 'u_mem' }
  const room = { id: 'r_1', ownerId: 'u_admin', humanMembers: ['u_admin', 'u_lead'] }

  assert.equal(formatActorLabel(admin), 'Max (Admin)')
  assert.equal(formatActorLabel(lead), 'Chen (Lead)')
  assert.equal(formatActorLabel(member), 'Liu (Member)')

  // Company Agents DM: admin only (non-admin collaborates with company Agents inside project groups).
  assert.equal(canMessageBotDirect(admin, chief, ['b_chief']), true)
  assert.equal(canMessageBotDirect(lead, chief, ['b_chief']), false)
  assert.equal(canMessageBotDirect(member, chief, ['b_chief']), false)
  assert.equal(canMessageBotDirect(admin, sourcing, ['b_chief']), true)
  assert.equal(canMessageBotDirect(member, sourcing, ['b_chief']), false)

  // Personal Agent: strictly private to owner (even invisible to admin and other members).
  assert.equal(canViewBot(member, liuPersonal), true)
  assert.equal(canViewBot(admin, liuPersonal), false)
  assert.equal(canViewBot(lead, liuPersonal), false)
  assert.equal(canManageBot(member, liuPersonal), true)
  assert.equal(canManageBot(member, sourcing), false)
  assert.equal(canManageBot(admin, sourcing), true)

  // Group whitelist & management.
  assert.equal(canViewRoom(admin, room), true)
  assert.equal(canViewRoom(lead, room), true)
  assert.equal(canViewRoom(member, room), false)
  assert.equal(canCreateRoom(admin), true)
  assert.equal(canCreateRoom(lead), true)
  assert.equal(canCreateRoom(member), false)
  assert.equal(canManageRoom(admin, room), true)
  assert.equal(canManageRoom(lead, room), true)
  assert.equal(canManageRoom(member, room), false)

  // Admin-only endpoints.
  assert.equal(isAdminOnlyEndpoint('provider-key'), true)
  assert.equal(isAdminOnlyEndpoint('secret-set'), true)
  assert.equal(isAdminOnlyEndpoint('set-main'), true)
  assert.equal(isAdminOnlyEndpoint('send'), false)
  assert.equal(isAdminOnlyEndpoint('state'), false)
})
