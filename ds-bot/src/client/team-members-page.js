// Settings → Team → Members: company employee directory, role assignment, and one-time invite links.
import { createElement as h, useCallback, useEffect, useState } from 'react'
import { SelectMenu } from './ui/controls.js'
import { t } from './i18n.js'

const ROLE_OPTIONS = [
  { value: 'admin', label: 'Administrator' },
  { value: 'lead', label: 'Project lead' },
  { value: 'member', label: 'Member' },
]

const roleLabel = (role) => {
  const found = ROLE_OPTIONS.find(opt => opt.value === role)
  return found ? t(found.label) : role
}

const formatExpiry = (ms) => {
  if (!Number.isFinite(ms)) return ''
  try {
    return new Date(ms).toLocaleDateString()
  } catch {
    return ''
  }
}

export function TeamMembersPage({ roster, actions, run, Section, Row }) {
  const [data, setData] = useState(() => ({
    currentActor: roster?.currentActor ?? null,
    members: roster?.teamMembers ?? [],
    invites: [],
  }))
  const [loading, setLoading] = useState(true)
  const [inviteRole, setInviteRole] = useState('member')
  const [inviteLabel, setInviteLabel] = useState('')
  const [latestInvite, setLatestInvite] = useState(null)
  const [copiedId, setCopiedId] = useState('')
  const [busyId, setBusyId] = useState('')

  const reload = useCallback(async () => {
    if (typeof actions?.teamMembers !== 'function') {
      setLoading(false)
      return
    }
    try {
      const next = await actions.teamMembers()
      if (next) setData(next)
    } finally {
      setLoading(false)
    }
  }, [actions])

  useEffect(() => { void reload() }, [reload])

  const actor = data.currentActor ?? roster?.currentActor ?? null
  const isAdmin = actor?.role === 'admin'
  const readOnly = Boolean(roster?.readOnly)
  const members = Array.isArray(data.members) ? data.members : []
  const invites = Array.isArray(data.invites) ? data.invites : []

  const inviteUrlOf = (invitePath) => {
    if (typeof window === 'undefined') return invitePath
    return `${window.location.origin}${invitePath}`
  }

  const copyText = (text, key) => {
    void navigator.clipboard?.writeText?.(text)
    setCopiedId(key)
    setTimeout(() => setCopiedId(cur => (cur === key ? '' : cur)), 1800)
  }

  const onCreateInvite = async () => {
    if (!isAdmin || readOnly || busyId !== '') return
    setBusyId('create-invite')
    try {
      const ok = await run(actions.createTeamInvite({ role: inviteRole, label: inviteLabel }).then((res) => {
        if (res?.invite) setLatestInvite(res.invite)
        if (Array.isArray(res?.invites)) setData(prev => ({ ...prev, invites: res.invites }))
        setInviteLabel('')
      }))
      if (!ok) return
    } finally {
      setBusyId('')
    }
  }

  const onRevokeInvite = async (id) => {
    if (!isAdmin || readOnly || busyId !== '') return
    setBusyId(`revoke:${id}`)
    try {
      await run(actions.revokeTeamInvite(id).then((res) => {
        if (Array.isArray(res?.invites)) setData(prev => ({ ...prev, invites: res.invites }))
        setLatestInvite(prev => (prev?.id === id ? null : prev))
      }))
    } finally {
      setBusyId('')
    }
  }

  const onUpdateMember = async (memberId, patch) => {
    if (!isAdmin || readOnly || busyId !== '') return
    setBusyId(`member:${memberId}`)
    try {
      await run(actions.updateTeamMember({ id: memberId, ...patch }).then((res) => {
        if (Array.isArray(res?.members)) setData(prev => ({ ...prev, members: res.members }))
      }))
    } finally {
      setBusyId('')
    }
  }

  const roleChoices = ROLE_OPTIONS.map(opt => ({ value: opt.value, label: t(opt.label) }))

  return [
    h(Section, { key: 'members', title: t('Team members') },
      loading && members.length === 0
        ? h(Row, { label: t('Loading…') })
        : members.map((member) => {
          const isSelf = actor?.id === member.id
          const disabled = member.status !== 'active'
          const hint = `@${member.username}${isSelf ? ` · ${t('You')}` : ''}${disabled ? ` · ${t('Disabled')}` : ''}`
          return h(Row, { key: member.id, label: member.name, hint },
            isAdmin
              ? [
                h(SelectMenu, {
                  key: 'role',
                  value: member.role,
                  options: roleChoices,
                  disabled: readOnly || busyId !== '',
                  ariaLabel: t('Role'),
                  onChange: nextRole => {
                    if (nextRole && nextRole !== member.role) void onUpdateMember(member.id, { role: nextRole })
                  },
                }),
                !isSelf ? h('button', {
                  key: 'status',
                  type: 'button',
                  className: 'bt-soft bt-soft-sm',
                  disabled: readOnly || busyId !== '',
                  onClick: () => void onUpdateMember(member.id, { status: disabled ? 'active' : 'disabled' }),
                }, disabled ? t('Enable') : t('Disable')) : null,
              ]
              : h('span', { className: 'bt-tag' }, roleLabel(member.role)))
        })),
    isAdmin ? h(Section, { key: 'invite', title: t('Invite member') },
      h(Row, { label: t('Role'), hint: t('Choose permissions for the invited teammate') },
        h(SelectMenu, {
          value: inviteRole,
          options: roleChoices,
          disabled: readOnly || busyId !== '',
          ariaLabel: t('Role'),
          onChange: next => { if (next) setInviteRole(next) },
        })),
      h(Row, { label: t('Note'), hint: t('Optional role note shown on the invite page') },
        h('input', {
          type: 'text',
          className: 'bt-input',
          value: inviteLabel,
          maxLength: 60,
          disabled: readOnly || busyId !== '',
          placeholder: t('e.g. Sourcing specialist'),
          onChange: event => setInviteLabel(event.target.value),
        }),
        h('button', {
          type: 'button',
          className: 'bt-send bt-soft-sm',
          disabled: readOnly || busyId !== '',
          onClick: () => void onCreateInvite(),
        }, t('Generate invite link'))),
      latestInvite ? h(Row, {
        label: t('One-time invite link'),
        hint: `${roleLabel(latestInvite.role)}${latestInvite.label ? ` · ${latestInvite.label}` : ''}`,
      },
      h('input', {
        type: 'text',
        className: 'bt-input',
        readOnly: true,
        value: inviteUrlOf(latestInvite.invitePath),
        'aria-label': t('One-time invite link'),
        onFocus: event => event.target.select?.(),
      }),
      h('button', {
        type: 'button',
        className: 'bt-soft bt-soft-sm',
        onClick: () => copyText(inviteUrlOf(latestInvite.invitePath), latestInvite.id),
      }, copiedId === latestInvite.id ? t('Copied') : t('Copy link'))) : null) : null,
    isAdmin && invites.length > 0 ? h(Section, { key: 'pending', title: t('Pending invites') },
      invites.map(inv => h(Row, {
        key: inv.id,
        label: `${roleLabel(inv.role)}${inv.label ? ` · ${inv.label}` : ''}`,
        hint: `${inv.codePreview} · ${t('Expires {date}', { date: formatExpiry(inv.expiresAt) })}`,
      },
      h('button', {
        type: 'button',
        className: 'bt-soft bt-soft-sm',
        disabled: readOnly || busyId !== '',
        onClick: () => void onRevokeInvite(inv.id),
      }, t('Revoke'))))) : null,
  ]
}
