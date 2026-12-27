// Multi-human authentication, invite links, and 30-day session gateway for TradeTeam.
// Persists users, invites, and hashed session tokens in `<home>/tradeteam-auth.sqlite`
// using Node 24's built-in `node:sqlite`, and bridges authenticated TradeTeam browsers
// onto DSH's own session cookie via documented `ctx.connection` APIs (zero DSH patches).
import { createHash, randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto'
import { mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { isTradeTeamEdition } from '../shared/edition.js'

export const TEAM_ROLES = Object.freeze(['admin', 'lead', 'member'])
export const SESSION_COOKIE_NAME = 'tt_session'
export const SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000
export const SESSION_TTL_SEC = Math.floor(SESSION_TTL_MS / 1000)
const INVITE_DEFAULT_DAYS = 7
const INVITE_MAX_DAYS = 30
const AUTH_PREFIX = '/api/tradeteam/auth'
const USERNAME_RE = /^[a-zA-Z0-9._-]{2,32}$/
const IS_WINDOWS = process.platform === 'win32'

const sha256Hex = value => createHash('sha256').update(String(value)).digest('hex')

export function hashPassword(password) {
  const salt = randomBytes(16).toString('hex')
  const derived = scryptSync(String(password), salt, 64).toString('hex')
  return `scrypt$${salt}$${derived}`
}

export function verifyPassword(password, stored) {
  if (typeof stored !== 'string' || !stored.startsWith('scrypt$')) return false
  const parts = stored.split('$')
  if (parts.length !== 3) return false
  const [, salt, expectedHex] = parts
  if (!salt || !expectedHex) return false
  try {
    const expected = Buffer.from(expectedHex, 'hex')
    const actual = scryptSync(String(password), salt, expected.length)
    return expected.length === actual.length && timingSafeEqual(expected, actual)
  } catch {
    return false
  }
}

export function parseCookies(header) {
  const out = {}
  if (typeof header !== 'string' || header.trim() === '') return out
  for (const part of header.split(';')) {
    const idx = part.indexOf('=')
    if (idx <= 0) continue
    const key = part.slice(0, idx).trim()
    const val = part.slice(idx + 1).trim()
    if (key !== '') out[key] = decodeURIComponent(val)
  }
  return out
}

export function resolveWorkspaceRoot(rt) {
  const fromEnv = typeof process.env.TRADETEAM_WORKSPACE_ROOT === 'string' ? process.env.TRADETEAM_WORKSPACE_ROOT.trim() : ''
  if (fromEnv !== '') return resolve(fromEnv)
  const fromConfig = typeof rt?.config?.workspaceRoot === 'string' ? rt.config.workspaceRoot.trim() : ''
  if (fromConfig !== '') return resolve(fromConfig)
  const base = typeof rt?.dshHome === 'string' && rt.dshHome !== '' ? rt.dshHome : dirname(rt.home)
  return join(base, 'workspace')
}

export function ensureWorkspaceTiers(root, userId = null) {
  mkdirSync(join(root, 'company'), { recursive: true })
  mkdirSync(join(root, 'projects'), { recursive: true })
  mkdirSync(join(root, 'users'), { recursive: true })
  if (typeof userId === 'string' && userId !== '') {
    mkdirSync(join(root, 'users', userId), { recursive: true })
  }
}

function normalizeUsername(raw) {
  const cleaned = String(raw ?? '').trim().toLowerCase()
  if (!USERNAME_RE.test(cleaned)) {
    throw Object.assign(new Error('Username must be 2–32 letters, digits, dots, underscores, or hyphens'), { code: 'bot/invalid' })
  }
  return cleaned
}

function normalizeDisplayName(raw) {
  const cleaned = String(raw ?? '').replace(/[\r\n\t]+/g, ' ').trim()
  if (cleaned.length < 1 || cleaned.length > 40) {
    throw Object.assign(new Error('Display name must be 1–40 characters'), { code: 'bot/invalid' })
  }
  return cleaned
}

function normalizePassword(raw) {
  const str = String(raw ?? '')
  if (str.length < 6 || str.length > 128) {
    throw Object.assign(new Error('Password must be 6–128 characters'), { code: 'bot/invalid' })
  }
  return str
}

function normalizeRole(raw) {
  const role = String(raw ?? '').trim().toLowerCase()
  if (!TEAM_ROLES.includes(role)) {
    throw Object.assign(new Error('Role must be admin, lead, or member'), { code: 'bot/invalid' })
  }
  return role
}

const publicUser = row => (row ? {
  id: row.id,
  username: row.username,
  name: row.name,
  role: row.role,
  status: row.status,
  createdAt: row.created_at,
} : null)

const publicInvite = row => (row ? {
  id: row.id,
  codePreview: row.code_preview,
  role: row.role,
  label: row.label,
  createdBy: row.created_by,
  createdAt: row.created_at,
  expiresAt: row.expires_at,
} : null)

function createAuthStore(dbPath, workspaceRoot) {
  mkdirSync(dirname(dbPath), { recursive: true })
  const db = new DatabaseSync(dbPath)
  try {
    db.exec(IS_WINDOWS ? 'PRAGMA journal_mode = DELETE;' : 'PRAGMA journal_mode = WAL;')
    db.exec('PRAGMA foreign_keys = ON;')
  } catch { /* ignore pragma errors on readonly handles */ }
  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      name TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('admin','lead','member')),
      password_hash TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','disabled')),
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
    CREATE INDEX IF NOT EXISTS idx_sessions_expires ON sessions(expires_at);
    CREATE TABLE IF NOT EXISTS invites (
      id TEXT PRIMARY KEY,
      code_hash TEXT NOT NULL UNIQUE,
      code_preview TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('admin','lead','member')),
      label TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      used_by TEXT,
      used_at INTEGER,
      revoked_at INTEGER
    );
    CREATE TABLE IF NOT EXISTS message_senders (
      rpc_id TEXT PRIMARY KEY,
      actor_id TEXT NOT NULL,
      session_id TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_message_senders_created ON message_senders(created_at DESC);
  `)

  const insertMessageSenderStmt = db.prepare(`
    INSERT OR REPLACE INTO message_senders (rpc_id, actor_id, session_id, created_at)
    VALUES (?, ?, ?, ?)
  `)
  const findMessageSenderStmt = db.prepare('SELECT actor_id FROM message_senders WHERE rpc_id = ?')
  const listRecentSendersStmt = db.prepare('SELECT rpc_id, actor_id FROM message_senders ORDER BY created_at DESC LIMIT ?')
  const senderCache = new Map()
  const MAX_SENDER_CACHE = 2000
  const cacheSender = (rpcId, actorId) => {
    if (senderCache.has(rpcId)) senderCache.delete(rpcId)
    senderCache.set(rpcId, actorId)
    if (senderCache.size > MAX_SENDER_CACHE) {
      const oldest = senderCache.keys().next().value
      if (oldest !== undefined) senderCache.delete(oldest)
    }
  }

  const countUsersStmt = db.prepare('SELECT COUNT(*) AS cnt FROM users')
  const countActiveAdminsStmt = db.prepare("SELECT COUNT(*) AS cnt FROM users WHERE role = 'admin' AND status = 'active'")
  const getUserByIdStmt = db.prepare('SELECT * FROM users WHERE id = ?')
  const getUserByUsernameStmt = db.prepare('SELECT * FROM users WHERE username = ? COLLATE NOCASE')
  const listUsersStmt = db.prepare('SELECT id, username, name, role, status, created_at FROM users ORDER BY created_at ASC')
  const insertUserStmt = db.prepare('INSERT INTO users (id, username, name, role, password_hash, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
  const updateUserStmt = db.prepare('UPDATE users SET name = ?, role = ?, status = ?, updated_at = ? WHERE id = ?')

  const insertSessionStmt = db.prepare('INSERT INTO sessions (id, token_hash, user_id, created_at, expires_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?)')
  const getSessionStmt = db.prepare(`
    SELECT s.id AS session_id, s.expires_at, u.id, u.username, u.name, u.role, u.status, u.created_at
    FROM sessions s
    JOIN users u ON u.id = s.user_id
    WHERE s.token_hash = ?
  `)
  const touchSessionStmt = db.prepare('UPDATE sessions SET last_seen_at = ? WHERE id = ?')
  const deleteSessionByHashStmt = db.prepare('DELETE FROM sessions WHERE token_hash = ?')
  const deleteSessionsByUserStmt = db.prepare('DELETE FROM sessions WHERE user_id = ?')
  const pruneSessionsStmt = db.prepare('DELETE FROM sessions WHERE expires_at <= ?')

  const insertInviteStmt = db.prepare('INSERT INTO invites (id, code_hash, code_preview, role, label, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
  const getInviteByHashStmt = db.prepare('SELECT * FROM invites WHERE code_hash = ?')
  const getInviteByIdStmt = db.prepare('SELECT * FROM invites WHERE id = ?')
  const markInviteUsedStmt = db.prepare('UPDATE invites SET used_by = ?, used_at = ? WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL')
  const revokeInviteStmt = db.prepare('UPDATE invites SET revoked_at = ? WHERE id = ? AND used_at IS NULL AND revoked_at IS NULL')
  const listPendingInvitesStmt = db.prepare('SELECT * FROM invites WHERE used_at IS NULL AND revoked_at IS NULL AND expires_at > ? ORDER BY created_at DESC')

  const createSessionForUser = (userId, now = Date.now()) => {
    pruneSessionsStmt.run(now)
    const token = randomBytes(32).toString('base64url')
    const id = randomUUID()
    insertSessionStmt.run(id, sha256Hex(token), userId, now, now + SESSION_TTL_MS, now)
    return { id, token, expiresAt: now + SESSION_TTL_MS }
  }

  const isInitialized = () => Number(countUsersStmt.get()?.cnt ?? 0) > 0

  const setupInitialAdmin = ({ username, name, password }) => {
    const cleanUsername = normalizeUsername(username)
    const cleanName = normalizeDisplayName(name)
    const cleanPassword = normalizePassword(password)
    const now = Date.now()
    const id = `u_${randomBytes(6).toString('hex')}`
    const hash = hashPassword(cleanPassword)
    db.exec('BEGIN IMMEDIATE')
    try {
      if (Number(countUsersStmt.get()?.cnt ?? 0) > 0) {
        throw Object.assign(new Error('TradeTeam is already initialized'), { code: 'bot/conflict' })
      }
      insertUserStmt.run(id, cleanUsername, cleanName, 'admin', hash, 'active', now, now)
      const session = createSessionForUser(id, now)
      db.exec('COMMIT')
      ensureWorkspaceTiers(workspaceRoot, id)
      return {
        actor: publicUser(getUserByIdStmt.get(id)),
        token: session.token,
        expiresAt: session.expiresAt,
      }
    } catch (error) {
      try { db.exec('ROLLBACK') } catch { /* already rolled back */ }
      throw error
    }
  }

  const login = ({ username, password }) => {
    const cleanUsername = String(username ?? '').trim().toLowerCase()
    const rawPassword = String(password ?? '')
    if (cleanUsername === '' || rawPassword === '') {
      throw Object.assign(new Error('Username and password are required'), { code: 'bot/unauthorized' })
    }
    const row = getUserByUsernameStmt.get(cleanUsername)
    if (!row || !verifyPassword(rawPassword, row.password_hash)) {
      throw Object.assign(new Error('Invalid username or password'), { code: 'bot/unauthorized' })
    }
    if (row.status !== 'active') {
      throw Object.assign(new Error('This account has been disabled by an administrator'), { code: 'bot/forbidden' })
    }
    ensureWorkspaceTiers(workspaceRoot, row.id)
    const session = createSessionForUser(row.id)
    return {
      actor: publicUser(row),
      token: session.token,
      expiresAt: session.expiresAt,
    }
  }

  const resolveToken = (token) => {
    if (typeof token !== 'string' || token.trim() === '') return null
    const now = Date.now()
    const row = getSessionStmt.get(sha256Hex(token))
    if (!row) return null
    if (row.expires_at <= now || row.status !== 'active') {
      deleteSessionByHashStmt.run(sha256Hex(token))
      return null
    }
    touchSessionStmt.run(now, row.session_id)
    return publicUser(row)
  }

  const logout = (token) => {
    if (typeof token !== 'string' || token.trim() === '') return
    deleteSessionByHashStmt.run(sha256Hex(token))
  }

  const inspectInvite = (code) => {
    const trimmed = String(code ?? '').trim()
    if (trimmed === '') return { valid: false, reason: 'missing' }
    const row = getInviteByHashStmt.get(sha256Hex(trimmed))
    if (!row) return { valid: false, reason: 'not-found' }
    if (row.revoked_at !== null) return { valid: false, reason: 'revoked' }
    if (row.used_at !== null) return { valid: false, reason: 'used' }
    if (row.expires_at <= Date.now()) return { valid: false, reason: 'expired' }
    return {
      valid: true,
      role: row.role,
      label: row.label,
      expiresAt: row.expires_at,
    }
  }

  const createInvite = ({ actorId, role = 'member', label = '', expiresInDays = INVITE_DEFAULT_DAYS }) => {
    const cleanRole = normalizeRole(role)
    const cleanLabel = String(label ?? '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, 60)
    const days = Math.min(INVITE_MAX_DAYS, Math.max(1, Number.isFinite(Number(expiresInDays)) ? Math.round(Number(expiresInDays)) : INVITE_DEFAULT_DAYS))
    const code = randomBytes(18).toString('base64url')
    const preview = `${code.slice(0, 6)}…${code.slice(-4)}`
    const id = `inv_${randomBytes(6).toString('hex')}`
    const now = Date.now()
    const expiresAt = now + days * 24 * 60 * 60 * 1000
    insertInviteStmt.run(id, sha256Hex(code), preview, cleanRole, cleanLabel, actorId, now, expiresAt)
    return {
      id,
      code,
      codePreview: preview,
      invitePath: `/?invite=${encodeURIComponent(code)}`,
      role: cleanRole,
      label: cleanLabel,
      createdAt: now,
      expiresAt,
    }
  }

  const revokeInvite = (inviteId) => {
    const row = getInviteByIdStmt.get(String(inviteId ?? ''))
    if (!row) throw Object.assign(new Error('Invite not found'), { code: 'bot/not-found' })
    revokeInviteStmt.run(Date.now(), row.id)
    return true
  }

  const acceptInvite = ({ code, username, name, password }) => {
    const trimmedCode = String(code ?? '').trim()
    if (trimmedCode === '') {
      throw Object.assign(new Error('Invite code is required'), { code: 'bot/invalid' })
    }
    const cleanUsername = normalizeUsername(username)
    const cleanName = normalizeDisplayName(name)
    const cleanPassword = normalizePassword(password)
    const now = Date.now()
    const id = `u_${randomBytes(6).toString('hex')}`
    const hash = hashPassword(cleanPassword)
    db.exec('BEGIN IMMEDIATE')
    try {
      const invite = getInviteByHashStmt.get(sha256Hex(trimmedCode))
      if (!invite || invite.revoked_at !== null || invite.used_at !== null || invite.expires_at <= now) {
        throw Object.assign(new Error('Invite link is invalid or expired'), { code: 'bot/invalid' })
      }
      if (getUserByUsernameStmt.get(cleanUsername)) {
        throw Object.assign(new Error('Username is already taken'), { code: 'bot/conflict' })
      }
      insertUserStmt.run(id, cleanUsername, cleanName, invite.role, hash, 'active', now, now)
      const updated = markInviteUsedStmt.run(id, now, invite.id)
      if ((updated?.changes ?? 0) !== 1) {
        throw Object.assign(new Error('Invite link has already been used'), { code: 'bot/conflict' })
      }
      const session = createSessionForUser(id, now)
      db.exec('COMMIT')
      ensureWorkspaceTiers(workspaceRoot, id)
      return {
        actor: publicUser(getUserByIdStmt.get(id)),
        token: session.token,
        expiresAt: session.expiresAt,
      }
    } catch (error) {
      try { db.exec('ROLLBACK') } catch { /* already rolled back */ }
      throw error
    }
  }

  const updateMember = ({ memberId, role, status, name }) => {
    const targetId = String(memberId ?? '').trim()
    const existing = getUserByIdStmt.get(targetId)
    if (!existing) throw Object.assign(new Error('Member not found'), { code: 'bot/not-found' })
    const nextRole = role !== undefined ? normalizeRole(role) : existing.role
    const nextStatus = status !== undefined ? String(status).trim().toLowerCase() : existing.status
    if (nextStatus !== 'active' && nextStatus !== 'disabled') {
      throw Object.assign(new Error('Status must be active or disabled'), { code: 'bot/invalid' })
    }
    const nextName = name !== undefined ? normalizeDisplayName(name) : existing.name
    const removingAdmin = existing.role === 'admin' && existing.status === 'active' && (nextRole !== 'admin' || nextStatus !== 'active')
    if (removingAdmin && Number(countActiveAdminsStmt.get()?.cnt ?? 0) <= 1) {
      throw Object.assign(new Error('Cannot demote or disable the last active administrator'), { code: 'bot/refused' })
    }
    updateUserStmt.run(nextName, nextRole, nextStatus, Date.now(), targetId)
    if (nextStatus === 'disabled') deleteSessionsByUserStmt.run(targetId)
    return publicUser(getUserByIdStmt.get(targetId))
  }

  const listPublicMembers = () => listUsersStmt.all().map(publicUser)
  const listPendingInvites = () => listPendingInvitesStmt.all(Date.now()).map(publicInvite)
  const getMember = id => publicUser(getUserByIdStmt.get(String(id ?? '')))
  const close = () => { try { db.close() } catch { /* already closed */ } }

  const recordMessageSender = (rpcId, actorId, sessionId = '') => {
    const cleanRpc = typeof rpcId === 'string' ? rpcId.trim() : ''
    const cleanActor = typeof actorId === 'string' ? actorId.trim() : ''
    if (cleanRpc === '' || cleanActor === '') return
    cacheSender(cleanRpc, cleanActor)
    try {
      insertMessageSenderStmt.run(cleanRpc, cleanActor, typeof sessionId === 'string' ? sessionId : '', Date.now())
    } catch { /* best-effort attribution log */ }
  }

  const resolveSenderId = (rpcId) => {
    if (typeof rpcId !== 'string' || rpcId.trim() === '') return null
    const cleanRpc = rpcId.trim()
    if (senderCache.has(cleanRpc)) return senderCache.get(cleanRpc)
    if (cleanRpc.startsWith('tt:')) {
      const legacyId = cleanRpc.split(':')[1]
      if (legacyId) {
        cacheSender(cleanRpc, legacyId)
        return legacyId
      }
    }
    const row = findMessageSenderStmt.get(cleanRpc)
    if (row?.actor_id) {
      cacheSender(cleanRpc, row.actor_id)
      return row.actor_id
    }
    return null
  }

  const resolveSender = (rpcId) => {
    const id = resolveSenderId(rpcId)
    return id ? getMember(id) : null
  }

  const recentMessageSenders = (limit = 600) => {
    const capped = Math.max(1, Math.min(2000, Number(limit) || 600))
    const rows = listRecentSendersStmt.all(capped)
    const map = {}
    for (const row of rows) {
      if (row?.rpc_id && row?.actor_id) map[row.rpc_id] = row.actor_id
    }
    return map
  }

  return {
    isInitialized,
    setupInitialAdmin,
    login,
    resolveToken,
    logout,
    inspectInvite,
    createInvite,
    revokeInvite,
    acceptInvite,
    updateMember,
    listPublicMembers,
    listPendingInvites,
    getMember,
    recordMessageSender,
    resolveSenderId,
    resolveSender,
    recentMessageSenders,
    close,
  }
}

export const isAdmin = actor => actor?.role === 'admin'
export const isLeadOrAdmin = actor => actor?.role === 'admin' || actor?.role === 'lead'

export function formatActorLabel(actor) {
  if (!actor || typeof actor !== 'object') return 'User'
  const roleTag = actor.role === 'admin' ? 'Admin' : actor.role === 'lead' ? 'Lead' : 'Member'
  return `${actor.name} (${roleTag})`
}

// Personal Agents are strictly private to their owner. Company Agents remain in
// roster metadata so group chats can render avatars, mentions, and speaker headers.
export function canViewBot(actor, bot) {
  if (!actor || !bot) return true
  if (bot.scope === 'personal') return bot.ownerId === actor.id
  return true
}

// Company Agents (Chief, Sourcing, etc.) collaborate with non-admin employees inside
// project group chats; only administrators DM company Agents directly. Personal Agents
// are strictly private to their owner.
export function canMessageBotDirect(actor, bot, mainBotIds = []) {
  if (!actor || !bot) return true
  if (bot.scope === 'personal') return bot.ownerId === actor.id
  if (Array.isArray(mainBotIds) && mainBotIds.includes(bot.id)) return isAdmin(actor)
  return isAdmin(actor)
}

export function canManageBot(actor, bot) {
  if (!actor || !bot) return true
  if (bot.scope === 'personal') return bot.ownerId === actor.id
  return isAdmin(actor)
}

// Project groups use whitelist visibility: admins see every project group; leads and
// members only see groups they own or have been explicitly added to.
export function canViewRoom(actor, room) {
  if (!actor || !room) return true
  if (isAdmin(actor)) return true
  if (room.ownerId && room.ownerId === actor.id) return true
  return Array.isArray(room.humanMembers) && room.humanMembers.includes(actor.id)
}

export function canCreateRoom(actor) {
  if (!actor) return true
  return isLeadOrAdmin(actor)
}

export function canManageRoom(actor, room) {
  if (!actor || !room) return true
  if (isAdmin(actor)) return true
  if (actor.role === 'lead') return canViewRoom(actor, room)
  return false
}

const ADMIN_ONLY_ENDPOINTS = new Set([
  'set-main',
  'private-release',
  'provider-key',
  'provider-add',
  'provider-detail',
  'provider-save',
  'provider-remove',
  'default-model',
  'default-effort',
  'default-preset',
  'secret-set',
  'secret-allow',
  'secret-cancel',
  'secret-update',
  'secret-delete',
  'secret-store',
  'secret-unlock',
  'secret-encrypt',
  'secret-decrypt',
  'secret-refresh-external',
  'plugin-install',
  'plugin-uninstall',
  'plugin-toggle',
  'plugin-enable',
  'plugin-disable',
  'plugin-update',
  'plugin-source-add',
  'plugin-source-remove',
  'plugin-config',
  'capability-save',
  'capability-delete',
  'pack-save',
  'pack-delete',
  'bot-capability',
  'web-search-save',
  'web-search-test',
  'team-workspace',
  'section-save',
  'section-order',
  'section-delete',
  'schedule-enable',
  'schedule-create',
  'schedule-delete',
  'schedule-pause',
  'im-connect',
  'im-disconnect',
  'im-save',
  'im-delete',
  'im-test',
  'api-token-create',
  'api-token-revoke',
  'backup',
  'restore',
  'export',
  'import',
  'update-install',
  'add-agent',
  'remove-agent',
  'prefs',
  'set-prefs',
])

const ADMIN_ONLY_PREFIXES = [
  'provider-key',
  'provider-add',
  'provider-save',
  'provider-remove',
  'secret-',
  'connector-',
  'mail-',
  'im-',
  'api-',
  'schedule-',
  'plugin-install',
  'plugin-uninstall',
  'plugin-source-',
  'script-schedule-',
]

export function isAdminOnlyEndpoint(endpoint) {
  if (typeof endpoint !== 'string' || endpoint === '') return false
  if (ADMIN_ONLY_ENDPOINTS.has(endpoint)) return true
  return ADMIN_ONLY_PREFIXES.some(prefix => endpoint.startsWith(prefix))
}

function sessionCookieHeader(token, request, clear = false) {
  let secure = false
  try { secure = new URL(request.url).protocol === 'https:' } catch { /* default false */ }
  const parts = [
    `${SESSION_COOKIE_NAME}=${clear ? '' : encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    clear ? 'Max-Age=0' : `Max-Age=${SESSION_TTL_SEC}`,
  ]
  if (secure) parts.push('Secure')
  return parts.join('; ')
}

function collectDshAuthCookies(ctx, request) {
  if (typeof ctx?.connection?.authenticatedUrl !== 'function' || typeof ctx?.connection?.authorizeIndex !== 'function') {
    return []
  }
  try {
    const parsedUrl = new URL(request.url)
    const origin = parsedUrl.origin
    const host = request.headers?.get?.('host') || parsedUrl.host
    const authUrl = ctx.connection.authenticatedUrl(origin)
    const collected = []
    ctx.connection.authorizeIndex({ method: 'GET', url: authUrl, headers: { host } }, {
      writeHead(_status, headers) {
        if (!headers) return
        const entries = headers instanceof Headers ? [...headers.entries()] : Object.entries(headers)
        for (const [key, value] of entries) {
          if (String(key).toLowerCase() !== 'set-cookie') continue
          if (Array.isArray(value)) collected.push(...value)
          else if (typeof value === 'string' && value !== '') collected.push(value)
        }
      },
      end() {},
    })
    return collected
  } catch {
    return []
  }
}

function jsonResponse(payload, status = 200, cookies = []) {
  const headers = new Headers({
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  })
  for (const cookie of cookies) headers.append('set-cookie', cookie)
  return new Response(JSON.stringify(payload), { status, headers })
}

function errorStatus(error) {
  const code = error?.code
  if (code === 'bot/unauthorized') return 401
  if (code === 'bot/forbidden') return 403
  if (code === 'bot/not-found') return 404
  if (code === 'bot/conflict') return 409
  if (code === 'bot/invalid' || code === 'bot/refused') return 400
  return 500
}

export function teamAuthRoutes(rt) {
  const requireAdmin = (meta) => {
    const actor = meta?.actor
    if (!actor || actor.role !== 'admin') {
      throw Object.assign(new Error('Only administrators can manage team members and invites'), { code: 'bot/forbidden' })
    }
    return actor
  }
  return {
    'team-members': {
      readOnly: true,
      handler: ({ meta }) => {
        const auth = rt.teamAuth
        if (!auth) return { currentActor: null, members: [], invites: [] }
        const actor = meta?.actor ?? null
        return {
          currentActor: actor,
          members: auth.listPublicMembers(),
          invites: actor?.role === 'admin' ? auth.listPendingInvites() : [],
        }
      },
    },
    'team-invite-create': {
      readOnly: false,
      handler: ({ body, meta }) => {
        const actor = requireAdmin(meta)
        const invite = rt.teamAuth.createInvite({
          actorId: actor.id,
          role: body?.role ?? 'member',
          label: body?.label ?? '',
          expiresInDays: body?.expiresInDays,
        })
        return {
          invite,
          invites: rt.teamAuth.listPendingInvites(),
        }
      },
    },
    'team-invite-revoke': {
      readOnly: false,
      handler: ({ body, meta }) => {
        requireAdmin(meta)
        rt.teamAuth.revokeInvite(body?.id)
        return { invites: rt.teamAuth.listPendingInvites() }
      },
    },
    'team-member-update': {
      readOnly: false,
      handler: ({ body, meta }) => {
        requireAdmin(meta)
        const updated = rt.teamAuth.updateMember({
          memberId: body?.id,
          role: body?.role,
          status: body?.status,
          name: body?.name,
        })
        if (rt.state && typeof rt.state.revision === 'number') rt.state.revision += 1
        return {
          member: updated,
          members: rt.teamAuth.listPublicMembers(),
        }
      },
    },
  }
}

export function install(rt) {
  const tradeTeam = isTradeTeamEdition(rt.config)
  if (!tradeTeam) {
    rt.teamAuth = null
    return
  }
  const workspaceRoot = resolveWorkspaceRoot(rt)
  ensureWorkspaceTiers(workspaceRoot)
  const dbPath = join(rt.home, 'tradeteam-auth.sqlite')
  const store = createAuthStore(dbPath, workspaceRoot)

  const resolveRequest = (request) => {
    const cookies = parseCookies(request?.headers?.get?.('cookie'))
    return store.resolveToken(cookies[SESSION_COOKIE_NAME])
  }

  const handleHttp = async (request) => {
    const url = new URL(request.url)
    const subPath = url.pathname.startsWith(AUTH_PREFIX) ? url.pathname.slice(AUTH_PREFIX.length) : ''
    try {
      if (request.method === 'GET' && subPath === '/session') {
        const actor = resolveRequest(request)
        const inviteCode = url.searchParams.get('invite')
        const invite = inviteCode ? store.inspectInvite(inviteCode) : null
        const cookies = actor ? collectDshAuthCookies(rt.ctx, request) : []
        return jsonResponse({
          ok: true,
          value: {
            edition: 'trade-team',
            initialized: store.isInitialized(),
            authenticated: actor !== null,
            actor,
            ...(invite !== null ? { invite } : {}),
          },
        }, 200, cookies)
      }
      if (request.method === 'POST' && subPath === '/setup') {
        const body = await request.json().catch(() => ({}))
        const result = store.setupInitialAdmin(body ?? {})
        const cookies = [sessionCookieHeader(result.token, request), ...collectDshAuthCookies(rt.ctx, request)]
        return jsonResponse({ ok: true, value: { actor: result.actor, initialized: true } }, 200, cookies)
      }
      if (request.method === 'POST' && subPath === '/login') {
        const body = await request.json().catch(() => ({}))
        const result = store.login(body ?? {})
        const cookies = [sessionCookieHeader(result.token, request), ...collectDshAuthCookies(rt.ctx, request)]
        return jsonResponse({ ok: true, value: { actor: result.actor } }, 200, cookies)
      }
      if (request.method === 'POST' && subPath === '/accept-invite') {
        const body = await request.json().catch(() => ({}))
        const result = store.acceptInvite(body ?? {})
        const cookies = [sessionCookieHeader(result.token, request), ...collectDshAuthCookies(rt.ctx, request)]
        return jsonResponse({ ok: true, value: { actor: result.actor } }, 200, cookies)
      }
      if (request.method === 'POST' && subPath === '/logout') {
        const cookies = parseCookies(request.headers.get('cookie'))
        store.logout(cookies[SESSION_COOKIE_NAME])
        return jsonResponse({ ok: true, value: true }, 200, [sessionCookieHeader('', request, true)])
      }
      return jsonResponse({ ok: false, error: { code: 'bot/not-found', message: 'Not found' } }, 404)
    } catch (error) {
      return jsonResponse({
        ok: false,
        error: {
          code: error?.code ?? 'bot/internal',
          message: error?.message ?? 'Authentication request failed',
        },
      }, errorStatus(error))
    }
  }

  const handleNodeHttp = async (req, res) => {
    const proto = req.socket?.encrypted ? 'https' : 'http'
    const host = req.headers?.host || '127.0.0.1'
    const url = `${proto}://${host}${req.url || '/'}`
    const headers = new Headers()
    for (const [key, value] of Object.entries(req.headers ?? {})) {
      if (value === undefined) continue
      if (Array.isArray(value)) {
        for (const item of value) headers.append(key, String(item))
      } else {
        headers.set(key, String(value))
      }
    }
    let body
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      const chunks = []
      let total = 0
      const MAX_AUTH_BODY = 64 * 1024
      for await (const chunk of req) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        total += buf.byteLength
        if (total > MAX_AUTH_BODY) {
          res.writeHead(413, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: false, error: { code: 'bot/invalid', message: 'Request body too large' } }))
          return
        }
        chunks.push(buf)
      }
      body = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total)
    }
    const fetchReq = new Request(url, {
      method: req.method || 'GET',
      headers,
      ...(body !== undefined ? { body } : {}),
    })
    const response = await handleHttp(fetchReq)
    const outHeaders = Object.fromEntries(response.headers.entries())
    const setCookies = response.headers.getSetCookie?.() ?? []
    if (setCookies.length > 0) outHeaders['set-cookie'] = setCookies
    const text = await response.text()
    res.writeHead(response.status, outHeaders)
    res.end(text)
  }

  rt.teamAuth = {
    enforceHttpAuth: true,
    workspaceRoot,
    resolveRequest,
    handleHttp,
    isAdmin,
    isLeadOrAdmin,
    formatActorLabel,
    canViewBot,
    canMessageBotDirect,
    canManageBot,
    canViewRoom,
    canCreateRoom,
    canManageRoom,
    isAdminOnlyEndpoint,
    ...store,
  }

  const attachWebRoutes = (webServer) => {
    if (typeof webServer?.register !== 'function') return undefined
    return webServer.register({
      kind: 'prefix',
      path: AUTH_PREFIX,
      handler: handleNodeHttp,
    })
  }

  const immediateWeb = rt.ctx.get?.('webServer')
  if (immediateWeb) {
    rt.ctx.effect(() => attachWebRoutes(immediateWeb), 'ds-bot: tradeteam auth routes')
  } else if (typeof rt.ctx.inject === 'function') {
    rt.ctx.inject(['webServer'], (scope) => {
      scope.effect(() => attachWebRoutes(scope.webServer), 'ds-bot: tradeteam auth routes')
    })
  }

  rt.ctx.effect(() => () => store.close(), 'ds-bot: tradeteam auth db')
}
