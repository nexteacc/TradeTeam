// TradeTeam edition switch & feature boundaries shared between host, client, and desktop UI.
// Keep this module pure (no Node builtins) so both server and browser bundles import it directly.

export const EDITION_TRADE_TEAM = 'trade-team'
export const EDITION_DS_BOT = 'ds-bot'
export const BRAND_TRADE_TEAM = 'TradeTeam'
export const BRAND_DS_BOT = 'DS Bot'

// Domains disabled by default in TradeTeam Web-first team edition.
// Source modules stay intact so desktop-specific capabilities can be re-enabled later.
export const DISABLED_DOMAINS = Object.freeze(new Set([
  'computer',
  'local-agents',
  'local-agent-accounts',
  'phone',
  'cloud-auth',
  'chatgpt',
  'xai-plan',
  'telemetry',
]))

const DISABLED_INLINE_ENDPOINTS = new Set([
  'chatgpt',
  'chatgpt-sign-in',
  'chatgpt-cancel',
  'chatgpt-sign-out',
  'chatgpt-models',
  'local-agents',
  'local-agent-models',
  'local-agent-quota',
  'local-agent-quotas',
  'terminal-shells',
  'changes-check',
  'workspace-changes',
])

const DISABLED_PREFIXES = ['computer-', 'local-agent-', 'terminal-']

export const HIDDEN_PROVIDER_AUTH = Object.freeze(new Set(['chatgpt', 'xai-plan']))
export const HIDDEN_WORKSPACE_TABS = Object.freeze(new Set(['terminal', 'changes']))

export const TRADE_TEAM_NAV_GROUPS = Object.freeze([
  { id: 'overview', label: 'Overview', icon: 'overview', pages: [['overview', 'Overview']], section: 'top' },
  {
    id: 'team',
    label: 'Team',
    icon: 'bots',
    pages: [['bots', 'Agents'], ['groups', 'Projects'], ['members', 'Members'], ['schedules', 'Scheduled tasks']],
    tabbed: true,
    section: 'main',
  },
  {
    id: 'plugins',
    label: 'Plugins',
    icon: 'plugins',
    pages: [['plugins', 'Plugins'], ['connectors', 'Connectors'], ['capabilities', 'Capabilities'], ['web-search', 'Web search'], ['secrets', 'Secrets']],
    tabbed: true,
    section: 'main',
  },
  {
    id: 'models',
    label: 'Models',
    icon: 'models',
    pages: [['models', 'Providers'], ['bot-models', 'Agent models'], ['usage', 'Usage']],
    tabbed: true,
    section: 'main',
  },
  {
    id: 'appearance',
    label: 'Appearance',
    icon: 'appearance',
    pages: [['appearance', 'Appearance'], ['general', 'General']],
    tabbed: true,
    section: 'main',
  },
  {
    id: 'about',
    label: 'About',
    icon: 'about',
    pages: [['about', 'About']],
    section: 'last',
  },
])

function envEdition() {
  const raw = typeof globalThis !== 'undefined' ? globalThis.process?.env?.TRADETEAM_EDITION : undefined
  if (raw === undefined || raw === null || String(raw).trim() === '') return undefined
  const normalized = String(raw).trim().toLowerCase()
  if (normalized === '0' || normalized === 'false' || normalized === 'off' || normalized === EDITION_DS_BOT) return EDITION_DS_BOT
  if (normalized === '1' || normalized === 'true' || normalized === 'on' || normalized === EDITION_TRADE_TEAM) return EDITION_TRADE_TEAM
  return undefined
}

export function resolveEdition(source) {
  const explicit = typeof source === 'string'
    ? source.trim().toLowerCase()
    : (typeof source?.edition === 'string' ? source.edition.trim().toLowerCase() : undefined)
  if (explicit === EDITION_DS_BOT || explicit === EDITION_TRADE_TEAM) return explicit
  // A loaded roster from a host that did not advertise `edition` belongs to upstream DS Bot.
  if (source && typeof source === 'object' && source.ready === true && source.edition === undefined) {
    return EDITION_DS_BOT
  }
  return envEdition() ?? EDITION_TRADE_TEAM
}

export const isTradeTeamEdition = source => resolveEdition(source) === EDITION_TRADE_TEAM

export const brandName = source => (isTradeTeamEdition(source) ? BRAND_TRADE_TEAM : BRAND_DS_BOT)

export function isChannelEndpointDisabled(endpoint, registeredDomain, source) {
  if (!isTradeTeamEdition(source)) return false
  if (typeof registeredDomain === 'string' && DISABLED_DOMAINS.has(registeredDomain)) return true
  if (typeof endpoint !== 'string' || endpoint === '') return false
  if (DISABLED_INLINE_ENDPOINTS.has(endpoint)) return true
  return DISABLED_PREFIXES.some(prefix => endpoint.startsWith(prefix))
}
