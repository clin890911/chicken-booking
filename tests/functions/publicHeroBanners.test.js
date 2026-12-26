import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { publicHeroBanners, PUBLIC_BANNER_MAX } from '../../functions/lib/siteAssets.js'
import { guestBackendHarness } from '../helpers/guestBackendHarness.js'

const url = c => `https://asia-east1-demo.cloudfunctions.net/siteAsset?id=${c.repeat(64)}`
const DATA = 'data:image/jpeg;base64,' + 'A'.repeat(5000)

describe('publicHeroBanners：客人端首頁輪播公開投影', () => {
  it('只留資產網址項目，濾掉 base64／空圖／非 https／壞值', () => {
    const out = publicHeroBanners([
      { id: 'a', image: url('a'), title: 'A', subtitle: 'sa' },
      { id: 'b', image: DATA, title: 'B' },
      { id: 'c', image: '', title: 'C' },
      { id: 'd', image: 'http://x.com/siteAsset?id=' + 'd'.repeat(64) },
      { id: 'e', image: 'https://evil.com/x.png' },
      null, 'str', 42,
      { id: 'f', image: url('f') },
    ])
    expect(out.map(b => b.id)).toEqual(['a', 'f'])
    expect(JSON.stringify(out)).not.toContain('data:')
  })

  it('只回 id/image/title/subtitle，不外流其他欄位；文字欄位非字串回空字串', () => {
    const [b] = publicHeroBanners([{ id: 'a', image: url('a'), title: 'T', subtitle: 7, fileName: 'IMG_0001.jpg', uploadedBy: 'staff', internalNote: 'x' }])
    expect(Object.keys(b).sort()).toEqual(['id', 'image', 'subtitle', 'title'])
    expect(b).toEqual({ id: 'a', image: url('a'), title: 'T', subtitle: '' })
  })

  it('缺 id 時以網址尾碼補穩定 key；文字截長；最多 PUBLIC_BANNER_MAX 張', () => {
    const [b] = publicHeroBanners([{ image: url('b'), title: 'x'.repeat(500), subtitle: 'y'.repeat(500) }])
    expect(b.id).toBe('b'.repeat(16))
    expect(b.title.length).toBe(80)
    expect(b.subtitle.length).toBe(120)
    const many = Array.from({ length: 30 }, (_, i) => ({ id: String(i), image: url('c') }))
    expect(publicHeroBanners(many)).toHaveLength(PUBLIC_BANNER_MAX)
  })

  it('非陣列輸入回空陣列', () => {
    for (const v of [undefined, null, 'x', {}, 3]) expect(publicHeroBanners(v)).toEqual([])
  })
})

describe('publicStoreSettings／guestGetAvailability 下發 heroBanners', () => {
  let h
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(new Date(2026, 9, 5, 10)); h = guestBackendHarness() })
  afterEach(() => vi.useRealTimers())

  it('不帶日期（首頁用法）也回公開 heroBanners，且只含資產網址項目', async () => {
    h.records.set('settings/main', { ...h.settings, heroBanners: [
      { id: 'a', image: url('a'), title: '母親節', subtitle: '限量', secret: 'nope' },
      { id: 'b', image: DATA, title: '舊圖' },
    ] })
    const r = await h.call('guestGetAvailability', {})
    expect(r.code).toBe(200)
    expect(r.body.slots).toEqual([])
    expect(r.body.settings.heroBanners).toEqual([{ id: 'a', image: url('a'), title: '母親節', subtitle: '限量' }])
    expect(JSON.stringify(r.body)).not.toContain('data:image')
    expect(JSON.stringify(r.body)).not.toContain('nope')
  })

  it('settings 沒有 heroBanners 時回空陣列', async () => {
    expect(h.api.publicStoreSettings({}).heroBanners).toEqual([])
  })
})
