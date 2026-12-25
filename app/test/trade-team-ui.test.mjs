import test from 'node:test'
import assert from 'node:assert/strict'
import { isAllowedWindowTitle } from '../src/window-bounds.mjs'
import { formatWindowTitle } from '../ui/src/window-title.js'
import { buildWorkspaceTabs } from '../ui/src/right-panel-tabs.js'

test('TradeTeam window title formatting and Electron main-process allowlist', () => {
  const tt = { edition: 'trade-team' }
  assert.equal(formatWindowTitle('', tt), 'TradeTeam')
  assert.equal(formatWindowTitle('胡桃夹子采购项目', tt), '胡桃夹子采购项目 — TradeTeam')
  assert.equal(isAllowedWindowTitle('TradeTeam'), true)
  assert.equal(isAllowedWindowTitle('Chief — TradeTeam'), true)
  assert.equal(isAllowedWindowTitle(' — TradeTeam'), false)
  assert.equal(isAllowedWindowTitle('Evil — FakeApp'), false)
})

test('TradeTeam right workspace hides terminal and changes tabs while keeping files and preview', () => {
  const panel = {
    tabs: ['files', 'preview', 'changes', 'terminal'],
    tab: 'files',
    file: '03-待审核/报价单-v1.md',
    changes: { sessionId: 'b1', seq: 1 },
  }
  const ttTabs = buildWorkspaceTabs(panel, [], { edition: { edition: 'trade-team' } })
  assert.deepEqual(ttTabs.map(tab => tab.id), ['files', 'preview'])

  const dsTabs = buildWorkspaceTabs(panel, [], { edition: { edition: 'ds-bot' } })
  assert.deepEqual(dsTabs.map(tab => tab.id), ['files', 'preview', 'changes', 'terminal'])
})
