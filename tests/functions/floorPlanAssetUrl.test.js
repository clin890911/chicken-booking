import { describe, it, expect } from 'vitest'
import { readFileSync } from 'node:fs'
import { ASSET_URL_RE } from '../../functions/lib/siteAssets.js'

// 從 functions/index.js 抽出真正的 normalizeFloorPlanServer（不初始化 Firebase），常數與其他測試同法注入。
const source = readFileSync('functions/index.js', 'utf8')
const start = source.indexOf('function normalizeFloorPlanServer(')
const fnSource = source.slice(start, source.indexOf('\n}', start) + 2)
const normalizeFloorPlanServer = new Function(
  "const FLOORPLAN_FLOORS = ['1F', '2F']; const FIXTURE_TYPES = ['label', 'rect', 'stairs']; const BG_MAX_URL_LEN = 500000\n"
  + fnSource + '\nreturn normalizeFloorPlanServer',
)()

const ID = 'b'.repeat(64)
const bg = url => normalizeFloorPlanServer({ backgroundImages: { '1F': { url, opacity: 0.5, x: 1, y: 2, w: 3, h: 4 } } }).backgroundImages['1F']

describe('normalizeFloorPlanServer 底圖網址', () => {
  it('保留 siteAsset 資產網址', () => {
    const url = `https://us-central1-proj.cloudfunctions.net/siteAsset?id=${ID}`
    expect(bg(url)).toEqual({ url, opacity: 0.5, x: 1, y: 2, w: 3, h: 4 })
  })
  it('保留 data:image/（舊資料，長度上限不變）', () => {
    expect(bg('data:image/jpeg;base64,AAAA')?.url).toBe('data:image/jpeg;base64,AAAA')
    expect(bg('data:image/jpeg;base64,' + 'A'.repeat(500001))).toBeNull()
  })
  it('拒絕其他網址', () => {
    for (const url of [
      'https://evil.example/x.png', `http://h/siteAsset?id=${ID}`, `https://h/siteAsset?id=${ID}#x`,
      'javascript:alert(1)', 'data:text/html;base64,AAAA', `https://h/siteAsset?id=${ID.toUpperCase()}`,
    ]) expect(bg(url)).toBeNull()
  })
  it('與 lib/siteAssets.js ASSET_URL_RE 成對（同一條規則）', () => {
    const m = fnSource.match(/const FLOOR_BG_ASSET_URL_RE = (\/.+\/)\n/)
    expect(m).not.toBeNull()
    expect(m[1]).toBe(String(ASSET_URL_RE))
  })
})
