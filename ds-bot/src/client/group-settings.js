import { createElement as h, useCallback, useEffect, useState } from 'react'
import { isMainOf } from './sources.js'
import { PlusIcon, ChevronRightIcon, PencilIcon } from './icons.js'
import { AdminStar, BotAvatar, BotMark, RoomAvatar } from './mark.js'
import { AvatarEditor, Card, Row, InlineText, SwitchRow } from './bot-settings.js'
import { Segmented, useLinger } from './motion.js'
import { WorkingFolders } from './folder-menu.js'
import { PermissionPicker } from './permission-picker.js'
import { ChatBackgroundSection } from './appearance-page.js'
import { t } from './i18n.js'
import { ApprovalSettings } from './approval-settings.js'
import { isTradeTeamEdition } from '../shared/edition.js'

const roleTagOf = (role) => (role === 'admin' ? t('Admin') : role === 'lead' ? t('Project lead') : t('Member'))
const roleRankOf = (role) => (role === 'admin' ? 0 : role === 'lead' ? 1 : 2)

export function roomHumanMembersOf(room, roster) {
  const teamMembers = Array.isArray(roster?.teamMembers) ? roster.teamMembers : []
  if (teamMembers.length === 0) return []
  const explicitIds = new Set([...(Array.isArray(room?.humanMembers) ? room.humanMembers : []), ...(room?.ownerId ? [room.ownerId] : [])])
  return teamMembers
    .filter(member => (member.role === 'admin' && member.status !== 'disabled') || explicitIds.has(member.id))
    .map(member => ({
      ...member,
      implicitAdmin: member.role === 'admin',
      isOwner: Boolean(room?.ownerId && member.id === room.ownerId),
    }))
    .sort((a, b) => roleRankOf(a.role) - roleRankOf(b.role) || String(a.name ?? '').localeCompare(String(b.name ?? '')))
}

export const ROOM_MODES = [
  ['admin', 'Admin leads', 'The admin answers plain messages.'],
  ['everyone', 'Everyone', 'Every member answers in turn, admin first.'],
]

// Without an admin the host answers as everyone, whatever the stored mode says.
export const shownMode = (room, roster) => (roster.byId[room.admin] ? room.mode : 'everyone')

export function roomSubtitle(room, roster) {
  if (isTradeTeamEdition(roster)) {
    const humans = roomHumanMembersOf(room, roster).length
    return humans > 0
      ? t('{humans} people · {agents} Agents', { humans, agents: room.members.length })
      : t('{count} Agents', { count: room.members.length })
  }
  const admin = roster.byId[room.admin]
  return [t('{count} members', { count: room.members.length }), admin ? t('Admin {name}', { name: admin.name }) : t('No admin')].join(' · ')
}

// One preset for every member in the group, or each member's own. Turning it on starts
// from DSH's default preset.
function GroupPermission({ room, catalog, update, disabled = false }) {
  if (!catalog?.options?.length) return null
  const shared = room.permission !== undefined
  return h(Card, { title: t('Permissions') },
    h(SwitchRow, {
      label: t('Same for every member'), hint: t("Replaces each member's own permissions in this group."), on: shared, disabled,
      onChange: on => update({ permission: on ? catalog.defaultPreset ?? catalog.options[0].value : null }),
    }),
    shared ? h('div', { className: 'bt-set-row bt-bs-row bt-bs-stack bt-gs-perm bt-veil' },
      h(PermissionPicker, { catalog, saved: room.permission, wide: true, disabled, onPick: permission => update({ permission }) })) : null)
}

// A group's shared to-do list, shown in its details: every member sees the same items,
// open ones first. The user ticks, deletes, or clears the completed ones here. Adding
// is a Bot tool (`group_todo`), so this panel keeps no input of its own.
export function GroupTodos({ room, actions, canManage = true, tradeTeam = false }) {
  const todos = [...(room.todos ?? [])].sort((a, b) => Number(a.done === true) - Number(b.done === true) || (a.createdAt ?? 0) - (b.createdAt ?? 0))
  const open = todos.filter(item => item.done !== true).length
  const done = todos.length - open
  return h('div', { className: 'bt-gt' },
    h('div', { className: 'bt-gt-head' },
      h('div', { className: 'bt-section-title' }, t('Shared to-do'), open > 0 ? h('span', { className: 'bt-note' }, ` ${t('{count} open', { count: open })}`) : null),
      canManage && done > 0 ? h('button', { type: 'button', className: 'bt-mini', onClick: () => { void actions.roomTodoClear?.(room.id).catch(() => {}) } }, t('Clear completed')) : null),
    todos.length === 0
      ? h('div', { className: 'bt-gt-empty' }, tradeTeam ? t('No shared to-dos yet. Ask an Agent in this project to add one.') : t('No shared to-dos yet. Ask a Bot in this group to add one.'))
      : todos.map(item => h('div', { key: item.id, className: `bt-gt-row${item.done === true ? ' is-done' : ''}` },
        h('label', { className: 'bt-gt-main' },
          h('input', {
            type: 'checkbox',
            checked: item.done === true,
            onChange: () => { void actions.roomTodoCheck?.(room.id, item.id, item.done !== true).catch(() => {}) },
          }),
          h('span', { className: 'bt-gt-text' }, item.text)),
        canManage ? h('button', {
          type: 'button', className: 'bt-x', 'aria-label': t('Delete'), title: t('Delete'),
          onClick: () => { void actions.roomTodoRemove?.(room.id, item.id).catch(() => {}) },
        }, '×') : null)))
}

// A group chat's settings as grouped cards: its name and notice, who answers, its
// members and admin, its permissions, its sidebar place, and deleting it. The user may
// change all of it; the host enforces what Bots may change.
export function GroupSettingsForm({ room, roster, actions, run, onDeleted }) {
  const tradeTeam = isTradeTeamEdition(roster)
  const actor = roster?.currentActor ?? null
  const isAdminActor = !tradeTeam || !actor || actor.role === 'admin'
  const canManage = !tradeTeam || !actor || actor.role === 'admin' || actor.role === 'lead'
  const readOnly = Boolean(roster?.readOnly) || !canManage
  const [editing, setEditing] = useState(false)
  const [editorShown, editorLeaving] = useLinger(editing && !readOnly, 120)
  const closeEditor = useCallback(() => setEditing(false), [])
  const [adding, setAdding] = useState(false)
  const [addingHuman, setAddingHuman] = useState(false)
  const [showAdvanced, setShowAdvanced] = useState(false)
  const [confirming, setConfirming] = useState(false)
  useEffect(() => {
    if (!confirming) return undefined
    const timer = setTimeout(() => setConfirming(false), 4000)
    return () => clearTimeout(timer)
  }, [confirming])
  const members = room.members.map(id => roster.byId[id]).filter(Boolean)
  const outside = roster.bots.filter(bot => !room.members.includes(bot.id))
  const teamMembers = Array.isArray(roster?.teamMembers) ? roster.teamMembers : []
  const humanMembers = roomHumanMembersOf(room, roster)
  const humanIds = new Set(humanMembers.map(member => member.id))
  const outsideHumans = teamMembers.filter(member => !humanIds.has(member.id) && member.status !== 'disabled')
  const admin = roster.byId[room.admin]
  const mode = shownMode(room, roster)
  const modeHint = ROOM_MODES.find(([id]) => id === mode)?.[2] ?? ''
  const update = patch => (readOnly ? undefined : run(actions.updateRoom(room.id, patch)))
  const openBot = (id) => {
    if (roster.byId[id]?.dmBlocked) return
    actions.closeSettings()
    actions.openSession(id)
  }
  const remove = () => {
    if (readOnly || !isAdminActor) return
    if (!confirming) { setConfirming(true); return }
    void Promise.resolve(run(actions.deleteRoom(room.id))).then((done) => { if (done) onDeleted?.() })
  }
  const whoAnswersCard = h(Card, { title: t('Who answers') },
    h('div', { className: 'bt-set-row bt-bs-row bt-bs-stack' },
      h(Segmented, { label: t('Who answers'), value: mode }, ROOM_MODES.map(([id, label]) => h('button', {
        key: id, type: 'button', 'aria-pressed': mode === id, disabled: readOnly || (id === 'admin' && !admin),
        title: id === 'admin' && !admin ? t('Choose an admin first') : undefined,
        onClick: () => { if (!readOnly && mode !== id) void update({ mode: id }) },
      }, t(label)))),
      h('span', { key: mode, className: 'bt-set-hint bt-veil' }, `${t(modeHint)} ${t('Use @Name in your message to choose who answers.')}`)))
  const folderCard = h(Card, { title: t('Working folder') },
    h(WorkingFolders, {
      workDir: room.workDir,
      extraDirs: room.extraDirs,
      group: true,
      multiple: true,
      actions,
      run,
      disabled: readOnly || !isAdminActor,
      onChange: patch => update(patch),
    }))
  const dangerCard = isAdminActor ? h(Card, { title: t('Manage') },
    h('button', { type: 'button', className: 'bt-set-row bt-bs-row bt-bs-danger', disabled: readOnly, 'data-confirm': confirming || undefined, onClick: remove },
      h('span', { className: 'bt-set-copy' },
        h('span', { className: 'bt-bs-label' }, confirming ? t('Delete {name}?', { name: room.name }) : (tradeTeam ? t('Delete project') : t('Delete group'))),
        h('span', { className: 'bt-set-hint' }, confirming ? t('Click again to delete. Its history is archived.') : t('Removes the group chat. Its members stay on the team.'))),
      h('span', { className: 'bt-chevron' }, h(ChevronRightIcon)))) : null

  return h('div', { className: 'bt-bs' },
    h('div', { className: 'bt-bs-hero' },
      h('div', { className: 'bt-avatar-anchor' },
        h('button', { type: 'button', className: 'bt-avatar-trigger', disabled: readOnly, 'aria-label': t('Edit group avatar'), 'aria-expanded': editing && !readOnly, onClick: () => { if (!readOnly) setEditing(value => !value) } },
          h(RoomAvatar, { room, roster, size: 64 }),
          h('span', { className: 'bt-avatar-pencil', 'aria-hidden': true }, h(PencilIcon))),
        editorShown ? h(AvatarEditor, { room, actions, run, onClose: closeEditor, leaving: editorLeaving }) : null),
      h('div', { className: 'bt-bs-who' },
        h('span', { className: 'bt-bs-name' }, room.name),
        h('span', { className: 'bt-bs-sub' }, roomSubtitle(room, roster)))),
    h(Card, { title: t('Profile') },
      h(Row, { label: t('Name'), hint: t('Leave it empty to name the group after its members.') },
        h(InlineText, { label: t('Group name'), value: room.named ? room.name : '', placeholder: t('Name after members'), maxLength: 60, disabled: readOnly, onSave: name => update({ name }) })),
      h(Row, { label: t('Notice'), stack: true },
        h(InlineText, { label: t('Group notice'), value: room.notice, multiline: true, maxLength: 2000, disabled: readOnly, placeholder: t('Shared instructions every member reads before speaking…'), onSave: notice => update({ notice }) }))),
    !tradeTeam ? whoAnswersCard : null,
    !tradeTeam ? folderCard : null,
    !tradeTeam ? h(GroupPermission, { room, catalog: roster.permissions, update, disabled: readOnly }) : null,
    !tradeTeam ? h(ApprovalSettings, { target: room, group: true, roster, Card }) : null,
    tradeTeam && teamMembers.length > 0 ? h(Card, { title: t('Human members · {count}', { count: humanMembers.length }) },
      humanMembers.length === 0
        ? h('div', { className: 'bt-set-row bt-gs-note' }, h('span', { className: 'bt-set-hint' }, t('Only workspace administrators can see this project until teammates are added.')))
        : humanMembers.map((member) => h('div', { key: member.id, className: 'bt-set-row bt-bs-row bt-gs-member' },
            h('div', { className: 'bt-gs-who' },
              h('span', { className: 'bt-upeer-avatar', 'aria-hidden': true }, (member.name || '?').slice(0, 1).toUpperCase()),
              h('span', { className: 'bt-row-title' }, member.name),
              h('span', { className: 'bt-tag' }, roleTagOf(member.role))),
            !readOnly && !member.implicitAdmin && !member.isOwner
              ? h('button', { type: 'button', className: 'bt-x', 'aria-label': t('Remove {name} from the group', { name: member.name }), title: t('Remove from group'), onClick: () => update({ removeHumans: [member.id] }) }, '×')
              : null)),
      addingHuman && !readOnly
        ? [...outsideHumans.map(member => h('button', { key: member.id, type: 'button', className: 'bt-set-row bt-bs-row bt-gs-pick', onClick: () => { setAddingHuman(false); void update({ addHumans: [member.id] }) } },
            h('span', { className: 'bt-upeer-avatar', 'aria-hidden': true }, (member.name || '?').slice(0, 1).toUpperCase()),
            h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, `${member.name} · ${roleTagOf(member.role)}`)),
            h('span', { className: 'bt-set-hint' }, t('Add')))),
          h('button', { key: 'cancel', type: 'button', className: 'bt-set-row bt-bs-row bt-gs-add', onClick: () => setAddingHuman(false) }, t('Cancel'))]
        : !readOnly && outsideHumans.length > 0
          ? h('button', { type: 'button', className: 'bt-set-row bt-bs-row bt-gs-add', onClick: () => setAddingHuman(true) }, h(PlusIcon), t('Add teammate'))
          : null,
      h('div', { className: 'bt-set-row bt-gs-note' }, h('span', { className: 'bt-set-hint' }, t('Only added teammates and administrators can view or chat in this project group.')))) : null,
    h(Card, { title: tradeTeam ? t('Agent members · {count}', { count: members.length }) : t('Members · {count}', { count: members.length }) },
      members.map((member) => {
        const leads = room.admin === member.id
        return h('div', { key: member.id, className: 'bt-set-row bt-bs-row bt-gs-member' },
          h('button', { type: 'button', className: 'bt-gs-who', title: member.dmBlocked ? member.name : t("Open {name}'s chat", { name: member.name }), onClick: () => openBot(member.id) },
            h(BotAvatar, { bot: member, size: 26, main: isMainOf(roster, member.id), admin: leads, live: false }),
            h('span', { className: 'bt-row-title' }, member.name),
            leads ? h('span', { className: 'bt-tag' }, tradeTeam ? t('Coordinator') : t('Admin')) : null),
          leads
            ? h('button', { type: 'button', className: 'bt-mini', disabled: readOnly, title: t('Leave the group without an admin'), onClick: () => update({ admin: null }) }, t('Unset'))
            : h('button', { type: 'button', className: 'bt-mini', disabled: readOnly, onClick: () => update({ admin: member.id }) }, tradeTeam ? t('Set coordinator') : t('Make admin')),
          members.length > 2 ? h('button', { type: 'button', className: 'bt-x', disabled: readOnly, 'aria-label': t('Remove {name} from the group', { name: member.name }), title: t('Remove from group'), onClick: () => update({ remove: [member.id] }) }, '×') : null)
      }),
      adding && !readOnly
        ? [...outside.map(bot => h('button', { key: bot.id, type: 'button', className: 'bt-set-row bt-bs-row bt-gs-pick', onClick: () => { setAdding(false); void update({ add: [bot.id] }) } },
            h(BotMark, { bot, size: 22 }),
            h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, bot.name)),
            h('span', { className: 'bt-set-hint' }, t('Add')))),
          h('button', { key: 'cancel', type: 'button', className: 'bt-set-row bt-bs-row bt-gs-add', onClick: () => setAdding(false) }, t('Cancel'))]
        : outside.length > 0
          ? h('button', { type: 'button', className: 'bt-set-row bt-bs-row bt-gs-add', disabled: readOnly, onClick: () => { if (!readOnly) setAdding(true) } }, h(PlusIcon), tradeTeam ? t('Add Agent') : t('Add member'))
          : null,
      h('div', { className: 'bt-set-row bt-gs-note' }, h('span', { className: 'bt-set-hint' },
        // The host checks for two members on every change, even a rename.
        members.length < 2
          ? (tradeTeam ? t('Add an Agent first: a project group needs at least two.') : t('Add a Bot first: a group chat needs at least two.'))
          : admin
            ? (tradeTeam ? t('As coordinator, {name} can assign work to Agents, update project settings, and post here.', { name: admin.name }) : t('As admin, {name} can assign work to members, change group settings, and post here.', { name: admin.name }))
            : (tradeTeam ? t('No coordinator yet. A coordinator can assign work to Agents and coordinate this project.') : t('No admin yet. An admin can assign work to members, change group settings, and post here.'))))),
    tradeTeam ? h('button', {
      type: 'button',
      className: 'bt-more',
      'aria-expanded': showAdvanced,
      onClick: () => setShowAdvanced(open => !open),
    }, showAdvanced ? t('Hide advanced settings') : t('Advanced settings')) : null,
    tradeTeam && showAdvanced ? whoAnswersCard : null,
    tradeTeam && showAdvanced && isAdminActor ? folderCard : null,
    tradeTeam && showAdvanced && isAdminActor ? h(GroupPermission, { room, catalog: roster.permissions, update, disabled: readOnly }) : null,
    tradeTeam && showAdvanced && isAdminActor ? h(ApprovalSettings, { target: room, group: true, roster, Card }) : null,
    tradeTeam && showAdvanced ? dangerCard : null,
    !tradeTeam ? h(ChatBackgroundSection, { owner: room, ownerKind: 'room', actions, run, Section: Card, disabled: readOnly }) : null,
    !tradeTeam ? h(Card, { title: t('Sidebar') },
      h(SwitchRow, { label: t('Pin'), on: room.pinned === true, disabled: readOnly, onChange: pinned => run(actions.setFlags(room.id, { pinned })) }),
      h(SwitchRow, { label: t('Hide from sidebar'), hint: t('Search still finds it.'), on: room.hidden === true, disabled: readOnly, onChange: hidden => run(actions.setFlags(room.id, { hidden })) })) : null,
    !tradeTeam ? dangerCard : null)
}

// A new group chat from Settings: its admin first, then the other members, then a name
// if the member names will not do.
export function NewGroupForm({ roster, actions, run, onCreated, onCancel }) {
  const tradeTeam = isTradeTeamEdition(roster)
  const actor = roster?.currentActor ?? null
  const teamMembers = tradeTeam && Array.isArray(roster?.teamMembers)
    ? roster.teamMembers.filter(member => member.status !== 'disabled')
    : []
  const [admin, setAdmin] = useState(null)
  const [members, setMembers] = useState([])
  const [humanMembers, setHumanMembers] = useState([])
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const toggle = id => setMembers(list => (list.includes(id) ? list.filter(item => item !== id) : [...list, id]))
  const toggleHuman = id => setHumanMembers(list => (list.includes(id) ? list.filter(item => item !== id) : [...list, id]))
  const pickAdmin = (id) => { setAdmin(id); setMembers(list => list.filter(item => item !== id)) }
  const create = async () => {
    if (busy || admin === null || members.length === 0) return
    setBusy(true)
    let room
    const done = await run(actions.createRoom([admin, ...members], {
      admin,
      greet: true,
      ...(tradeTeam && humanMembers.length > 0 ? { humanMembers } : {}),
      ...(name.trim() ? { name: name.trim() } : {}),
    }).then((value) => { room = value }))
    if (done && room) onCreated(room)
    else setBusy(false)
  }
  const chip = (bot, on, onClick, role) => h('button', {
    key: bot.id, type: 'button', role, className: 'bt-ng-chip', 'aria-checked': on, onClick,
  }, h(BotAvatar, { bot, size: 22, badge: false, live: false }), h('span', { className: 'bt-ng-name' }, bot.name), on && role === 'radio' ? h(AdminStar) : null)
  return h('div', { className: 'bt-set-card bt-ng' },
    h('div', { className: 'bt-set-row bt-bs-row bt-bs-stack' },
      h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label bt-ng-label' }, h(AdminStar), tradeTeam ? t('Choose the coordinator Agent') : t('Choose the group admin'))),
      h('div', { className: 'bt-ng-picks', role: 'radiogroup', 'aria-label': tradeTeam ? t('Coordinator') : t('Group admin') },
        roster.bots.map(bot => chip(bot, admin === bot.id, () => pickAdmin(bot.id), 'radio')))),
    admin === null ? null : h('div', { className: 'bt-set-row bt-bs-row bt-bs-stack bt-ng-step' },
      h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, tradeTeam ? t('Add Agent members…') : t('Who to chat with…'))),
      h('div', { className: 'bt-ng-picks', role: 'group', 'aria-label': t('Members') },
        roster.bots.filter(bot => bot.id !== admin).map(bot => chip(bot, members.includes(bot.id), () => toggle(bot.id), 'checkbox')))),
    tradeTeam && teamMembers.length > 0 && admin !== null ? h('div', { className: 'bt-set-row bt-bs-row bt-bs-stack bt-ng-step' },
      h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t('Project teammates'))),
      h('div', { className: 'bt-ng-picks', role: 'group', 'aria-label': t('Project teammates') },
        teamMembers.map((member) => {
          const locked = member.role === 'admin' || (actor && member.id === actor.id)
          const checked = locked || humanMembers.includes(member.id)
          return h('button', {
            key: member.id,
            type: 'button',
            role: 'checkbox',
            className: 'bt-ng-chip',
            'aria-checked': checked,
            disabled: locked,
            onClick: () => { if (!locked) toggleHuman(member.id) },
          },
          h('span', { className: 'bt-upeer-avatar', 'aria-hidden': true }, (member.name || '?').slice(0, 1).toUpperCase()),
          h('span', { className: 'bt-ng-name' }, member.name),
          h('span', { className: 'bt-to-human-role' }, member.role === 'admin' ? t('Admin') : (actor && member.id === actor.id ? t('Creator') : roleTagOf(member.role))))
        }))) : null,
    admin === null || members.length === 0 ? null : h('label', { className: 'bt-set-row bt-bs-row bt-ng-step' },
      h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t('Name'))),
      h('input', { className: 'bt-bs-input', value: name, maxLength: 60, placeholder: t('Name after members'), onChange: event => setName(event.target.value) })),
    h('div', { className: 'bt-set-row bt-task-foot' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: onCancel }, t('Cancel')),
      h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: busy || admin === null || members.length === 0, onClick: () => void create() }, tradeTeam ? t('Create project group') : t('Create group chat'))))
}

export const GROUP_SETTINGS_CSS = `
.bt-ng{animation:bt-q-in .4s cubic-bezier(.22,1,.36,1),bt-veil-in .2s ease-out}
.bt-ng-step{animation:bt-veil-in .22s ease-out}
.bt-ng-label{display:inline-flex;align-items:center;gap:6px}
.bt-ng-picks{display:flex;flex-wrap:wrap;gap:6px}
.bt-ng-chip{display:inline-flex;align-items:center;gap:6px;height:32px;padding:0 10px 0 5px;border-radius:999px;border:.5px solid var(--bt-line);background:var(--bt-card);color:var(--bt-ink-2);font:inherit;font-size:13px;cursor:pointer;transition:background-color .12s ease,color .12s ease,border-color .12s ease,scale .3s cubic-bezier(.34,1.56,.64,1)}
.bt-ng-chip:hover{background:var(--bt-hover);color:var(--bt-ink)}
.bt-ng-chip:active{scale:.96}
.bt-ng-chip[aria-checked=true]{background:var(--bt-active);border-color:var(--bt-line-2);color:var(--bt-ink)}
.bt-ng-chip .bt-admin-star{animation:bt-check-pop .4s cubic-bezier(.34,1.56,.64,1)}
.bt-ng-name{max-width:140px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
@media (prefers-reduced-motion:reduce){.bt-ng,.bt-ng-step,.bt-ng-chip .bt-admin-star{animation:none}}
.bt-gs-member{gap:8px}
.bt-gs-who{flex:1;display:flex;align-items:center;gap:8px;min-width:0;padding:0;border:0;background:none;color:inherit;font:inherit;text-align:left;cursor:pointer}
.bt-gs-who .bt-row-title{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-gs-who:hover .bt-row-title{text-decoration:underline;text-underline-offset:2px}
.bt-gs-add{gap:8px;color:var(--bt-ink-2)}
.bt-gs-pick{gap:10px;animation:bt-rise .16s ease-out}
.bt-bs-stack .bt-seg{align-self:stretch}
.bt-gt{display:flex;flex-direction:column;gap:4px}
.bt-gt-head{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:6px}
.bt-gt-head>.bt-section-title{margin:0}
.bt-gt-head>.bt-mini{flex:none}
.bt-gt-row{display:flex;align-items:flex-start;gap:4px;padding:3px 0;font-size:13px;line-height:18px;color:var(--bt-ink)}
.bt-gt-main{flex:1;display:flex;align-items:flex-start;gap:8px;min-width:0;cursor:pointer}
.bt-gt-row input{margin:2px 0 0;flex:none;accent-color:var(--bt-accent);cursor:pointer}
.bt-gt-text{min-width:0;overflow-wrap:anywhere}
.bt-gt-row.is-done .bt-gt-text{color:var(--bt-ink-3);text-decoration:line-through}
.bt-gt-row .bt-x{flex:none;margin-top:-3px}
.bt-gt-empty{font-size:12px;line-height:16px;color:var(--bt-ink-3)}
@media (prefers-reduced-motion:reduce){.bt-gs-pick{animation:none}}
`
