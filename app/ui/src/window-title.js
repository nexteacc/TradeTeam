import { useEffect } from 'react'
import { brandName } from '../../../ds-bot/src/shared/edition.js'

export const APP_TITLE = brandName()
const CONTROL_CHARS = /[\u0000-\u001f\u007f]+/gu

export function formatWindowTitle(name, source) {
  const title = brandName(source)
  const clean = typeof name === 'string' ? name.replace(CONTROL_CHARS, ' ').trim() : ''
  return clean !== '' ? `${clean} — ${title}` : title
}

export function conversationTitleOf({ shown, chat, shownAgent, sessionTitle } = {}) {
  if (!shown) return ''
  if (typeof chat?.name === 'string' && chat.name.trim() !== '') return chat.name.trim()
  if (typeof sessionTitle === 'string' && sessionTitle.trim() !== '') return sessionTitle.trim()
  if (typeof shownAgent?.name === 'string' && shownAgent.name.trim() !== '') return shownAgent.name.trim()
  return ''
}

export function useWindowTitle(name, source) {
  const nextTitle = formatWindowTitle(name, source)
  useEffect(() => {
    if (typeof document !== 'undefined') document.title = nextTitle
  }, [nextTitle])
}
