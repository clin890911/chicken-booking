// 現場地圖點桌：沒有警示一點就執行、有警示維持兩段式（utils/pendingPick）。
import { describe, it, expect } from 'vitest'
import { pickNeedsConfirm } from '../../src/utils/pendingPick'

describe('pickNeedsConfirm', () => {
  const assign = { type: 'assign', booking: { id: 'b1', status: 'confirmed' } }
  it('指派／候位入座：沒有預配衝突、沒有團保 → 一點就執行', () => {
    expect(pickNeedsConfirm(assign, { conflicts: [], groupHold: false })).toBe(false)
    expect(pickNeedsConfirm({ type: 'seat-waitlist', wait: { id: 'w1' } }, {})).toBe(false)
  })
  it('★ 有他筆預配（不論是否重疊）→ 兩段式', () => {
    expect(pickNeedsConfirm(assign, { conflicts: [{ booking: { id: 'b2' }, overlaps: false }] })).toBe(true)
    expect(pickNeedsConfirm(assign, { conflicts: [{ booking: { id: 'b2' }, overlaps: true }] })).toBe(true)
  })
  it('★ 今日團保桌 → 兩段式', () => {
    expect(pickNeedsConfirm(assign, { conflicts: [], groupHold: true })).toBe(true)
    expect(pickNeedsConfirm({ type: 'seat-waitlist' }, { groupHold: true })).toBe(true)
  })
  it('換桌：已入座（有復原）無警示 → 一點；未入座的改桌沒有復原 → 仍兩段式', () => {
    expect(pickNeedsConfirm({ type: 'move', booking: { status: 'arrived' } }, {})).toBe(false)
    expect(pickNeedsConfirm({ type: 'move', booking: { status: 'confirmed' } }, {})).toBe(true)
    expect(pickNeedsConfirm({ type: 'move', booking: { status: 'arrived' } }, { groupHold: true })).toBe(true)
  })
  it('團體改派／換桌／加桌：沒有警示 → 一點就執行', () => {
    for (const type of ['group-reseat', 'group-move', 'group-add']) expect(pickNeedsConfirm({ type }, {})).toBe(false)
  })
  it('★ 團體改派的目標桌有時段重疊的散客預配 → 維持兩段式（候選桌沒排除預配）', () => {
    expect(pickNeedsConfirm({ type: 'group-reseat' }, { conflicts: [{ overlaps: true }] })).toBe(true)
  })
  it('沒有模式 → 保守維持兩段式', () => {
    expect(pickNeedsConfirm(null, {})).toBe(true)
  })
})

import { quickPickDecision } from '../../src/utils/pendingPick'

describe('quickPickDecision（assign-multi 點桌一點即成）', () => {
  const t4 = { number: '101', capacity: 4 }
  const mode = (over = {}) => ({ type: 'assign-multi', kind: 'booking', need: 3, selected: [], multi: false, ...over })
  const ok = { action: 'replace', multi: false, table: t4, conflicts: [], groupHold: false }
  it('一點即成：單選、人數已定、一張坐得下、無警示', () => {
    expect(quickPickDecision(mode(), ok)).toBe(true)
    expect(quickPickDecision(mode({ kind: 'waitlist' }), ok)).toBe(true)
    expect(quickPickDecision(mode({ replacing: true, booking: { status: 'arrived' } }), ok)).toBe(true)
  })
  it('★ 有預配／團保警示 → 維持橫幅確認', () => {
    expect(quickPickDecision(mode(), { ...ok, conflicts: [{ overlaps: true }] })).toBe(false)
    expect(quickPickDecision(mode(), { ...ok, groupHold: true })).toBe(false)
  })
  it('★ 席位不夠需併桌（4 人桌擠一擠最多 5 位）→ 維持橫幅確認', () => {
    expect(quickPickDecision(mode({ need: 9 }), ok)).toBe(false)
  })
  it('★ 併桌狀態（再加一桌／自動多選）、點已選的桌、人數未定 → 不執行', () => {
    expect(quickPickDecision(mode({ multi: true }), ok)).toBe(false)
    expect(quickPickDecision(mode(), { ...ok, multi: true })).toBe(false)
    expect(quickPickDecision(mode(), { ...ok, action: 'remove' })).toBe(false)
    expect(quickPickDecision(mode({ need: 0 }), ok)).toBe(false)
  })
  it('未入座的改桌沒有復原 → 維持橫幅確認', () => {
    expect(quickPickDecision(mode({ replacing: true, booking: { status: 'confirmed' } }), ok)).toBe(false)
  })
})
