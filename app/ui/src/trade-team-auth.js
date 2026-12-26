// Full-page authentication gate for TradeTeam multi-human Web sessions:
// 1. First-run initial Administrator bootstrap (`POST api/tradeteam/auth/setup`)
// 2. Invite link onboarding (`GET/POST api/tradeteam/auth/accept-invite`)
// 3. Employee sign-in (`POST api/tradeteam/auth/login`)
import { createElement as h, useState } from 'react'
import { BotMark } from '../../../ds-bot/src/client/mark.js'
import { MAIN_LOOK } from '../../../ds-bot/src/client/characters.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import './trade-team-auth.css'

const ROLE_LABELS = {
  admin: 'Administrator',
  lead: 'Project lead',
  member: 'Member',
}

export async function fetchTradeTeamAuthSession(inviteCode = '') {
  const query = inviteCode ? `?invite=${encodeURIComponent(inviteCode)}` : ''
  const response = await fetch(`api/tradeteam/auth/session${query}`, {
    method: 'GET',
    credentials: 'same-origin',
    cache: 'no-store',
  })
  if (response.status === 404) return { enabled: false }
  const payload = await response.json().catch(() => null)
  if (!response.ok || payload?.ok !== true) return { enabled: false }
  return { enabled: true, ...payload.value }
}

export function TradeTeamAuthGate({ initial, inviteCode = '', onAuthenticated }) {
  const hasInvite = inviteCode !== '' && initial?.initialized === true
  const [mode, setMode] = useState(() => (!initial?.initialized ? 'setup' : (hasInvite ? 'invite' : 'login')))
  const [name, setName] = useState('')
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')

  const invite = initial?.invite ?? null
  const inviteInvalid = mode === 'invite' && invite && invite.valid !== true

  const submit = async (event) => {
    event.preventDefault()
    if (busy || inviteInvalid) return
    setError('')
    setBusy(true)
    try {
      const endpoint = mode === 'setup'
        ? 'api/tradeteam/auth/setup'
        : mode === 'invite'
          ? 'api/tradeteam/auth/accept-invite'
          : 'api/tradeteam/auth/login'
      const body = mode === 'login'
        ? { username: username.trim(), password }
        : mode === 'invite'
          ? { code: inviteCode, username: username.trim(), name: name.trim(), password }
          : { username: username.trim(), name: name.trim(), password }
      const response = await fetch(endpoint, {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const payload = await response.json().catch(() => null)
      if (!response.ok || payload?.ok !== true) {
        setError(payload?.error?.message || t('Sign-in failed. Please try again.'))
        setBusy(false)
        return
      }
      if (mode === 'invite' && typeof window !== 'undefined') {
        const cleanUrl = new URL(window.location.href)
        cleanUrl.searchParams.delete('invite')
        window.history.replaceState({}, '', cleanUrl.pathname + cleanUrl.search + cleanUrl.hash)
      }
      onAuthenticated(payload.value?.actor ?? null)
    } catch (failure) {
      setError(failure?.message || t('Sign-in failed. Please try again.'))
      setBusy(false)
    }
  }

  const title = mode === 'setup'
    ? t('Initialize TradeTeam')
    : mode === 'invite'
      ? t('Join TradeTeam')
      : t('Sign in to TradeTeam')

  const subtitle = mode === 'setup'
    ? t('Create the first administrator account for your team workspace.')
    : mode === 'invite'
      ? (invite?.valid
        ? t('Invited as {role}', { role: t(ROLE_LABELS[invite.role] ?? invite.role) }) + (invite.label ? ` · ${invite.label}` : '')
        : t('This invite link is invalid or has already been used.'))
      : t('Sign in with your team account to continue.')

  return h('main', { className: 'tt-auth-shell' },
    h('div', { className: 'tt-auth-card' },
      h('div', { className: 'tt-auth-head' },
        h('span', { className: 'tt-auth-mark', 'aria-hidden': true }, h(BotMark, { look: MAIN_LOOK, size: 36 })),
        h('h1', { className: 'tt-auth-title' }, title),
        h('p', { className: 'tt-auth-sub' }, subtitle)),
      inviteInvalid
        ? h('div', { className: 'tt-auth-actions' },
          h('button', {
            type: 'button',
            className: 'bt-send tt-auth-submit',
            onClick: () => { setMode('login'); setError('') },
          }, t('Sign in to TradeTeam')))
        : h('form', { className: 'tt-auth-form', onSubmit: submit },
          mode !== 'login' ? h('label', { className: 'tt-auth-field' },
            h('span', { className: 'tt-auth-label' }, t('Display name')),
            h('input', {
              type: 'text',
              className: 'bt-input tt-auth-input',
              value: name,
              required: true,
              maxLength: 40,
              autoFocus: true,
              autoComplete: 'name',
              placeholder: t('e.g. Max'),
              onChange: e => setName(e.target.value),
            })) : null,
          h('label', { className: 'tt-auth-field' },
            h('span', { className: 'tt-auth-label' }, t('Username')),
            h('input', {
              type: 'text',
              className: 'bt-input tt-auth-input',
              value: username,
              required: true,
              maxLength: 32,
              autoFocus: mode === 'login',
              autoComplete: 'username',
              placeholder: t('e.g. max'),
              onChange: e => setUsername(e.target.value),
            })),
          h('label', { className: 'tt-auth-field' },
            h('span', { className: 'tt-auth-label' }, t('Password')),
            h('input', {
              type: 'password',
              className: 'bt-input tt-auth-input',
              value: password,
              required: true,
              minLength: 6,
              maxLength: 128,
              autoComplete: mode === 'login' ? 'current-password' : 'new-password',
              placeholder: t('At least 6 characters'),
              onChange: e => setPassword(e.target.value),
            })),
          error !== '' ? h('div', { className: 'tt-auth-error', role: 'alert' }, error) : null,
          h('button', {
            type: 'submit',
            className: 'bt-send tt-auth-submit',
            disabled: busy,
          }, busy
            ? t('Signing in…')
            : mode === 'setup'
              ? t('Create administrator account')
              : mode === 'invite'
                ? t('Join workspace')
                : t('Sign in')))))
}
