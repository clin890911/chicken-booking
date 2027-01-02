import { test, expect } from '@playwright/test'
import { INITIAL_TABLES } from '../src/data/tables.js'
import { todayTab } from './helpers/opsToday'

// 2027-01-02 現場回報：一組客人併 6 桌時，「已預配 231 + 232 + …」徽章把時間、姓名、電話整個蓋住。
// 桌號再多也不能蓋到客人資料：放不下就移到下一行、可換行，桌號一張都不能少。單桌維持在右上角。
const TODAY = '2027-01-02'
const MANY = ['231', '232', '230', '226', '227', '228']
const bk = (id, name, phone, over = {}) => ({
  id, name, phone, guests: 4, adults: 2, children: 2, date: TODAY, timeSlot: '17:00', status: 'confirmed', source: 'phone',
  assignedTableId: null, extraTableIds: [], notes: {}, createdAt: '2026-12-30T03:00:00.000Z', updatedAt: '2026-12-30T03:00:00.000Z', ...over,
})
const SEATED_AT = '2027-01-02T08:20:00.000Z'
const MANY_SEATED = ['201', '202', '203', '205', '206', '207']
// 桌號剛好擠得進同一行的情況（1～3 桌）最容易把姓名壓成「陳…」
const FEW_SEATED = { S1: ['101'], S2: ['102', '103'], S3: ['105', '106', '107'] }
const BOOKINGS = [
  bk('ONE', '王先生', '0912000001', { assignedTableId: '233' }),
  bk('MANY', '測試大組', '0912000002', { guests: 23, assignedTableId: MANY[0], extraTableIds: MANY.slice(1), notes: { child: true, text: '總共六組' } }),
  bk('SEATED', '入座大組', '0912000003', { guests: 30, timeSlot: '16:30', status: 'arrived', actualArrivalTime: SEATED_AT, assignedTableId: MANY_SEATED[0], extraTableIds: MANY_SEATED.slice(1) }),
  ...Object.entries(FEW_SEATED).map(([id, t]) => bk(id, '陳小明明', '0912000004', { timeSlot: '16:00', source: 'waitlist', status: 'arrived', actualArrivalTime: SEATED_AT, assignedTableId: t[0], extraTableIds: t.slice(1) })),
]
const SEATED_BY = Object.fromEntries([['SEATED', MANY_SEATED], ...Object.entries(FEW_SEATED)].flatMap(([id, ts]) => ts.map(n => [n, id])))

async function open(page) {
  await page.clock.install({ time: new Date(`${TODAY}T16:32:00+08:00`) })
  await page.route('**/admin*Data', route =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: false, error: 'e2e-offline' }) }))
  await page.addInitScript(({ bookings, tables }) => {
    localStorage.setItem('chicken_bookings_v1', JSON.stringify(bookings))
    localStorage.setItem('chicken_tables_v3', JSON.stringify(tables))
  }, {
    bookings: BOOKINGS,
    tables: INITIAL_TABLES.map(t => ({ ...t, status: 'vacant', currentBookingId: null,
      ...(SEATED_BY[String(t.number)] ? { status: 'dining', currentBookingId: SEATED_BY[String(t.number)], seatedAt: SEATED_AT } : {}) })),
  })
  await page.goto('/login')
  await page.getByPlaceholder('your@email.com').fill('berrylin0911@gmail.com')
  await page.getByRole('button', { name: /模擬登入/ }).click()
  await expect(page).toHaveURL(/\/admin/)
  await page.goto('/admin?tab=ops')
  await todayTab(page).click()
}

// 徽章與客人資料的實際文字範圍（不是外框）：不重疊、都在卡片內、姓名沒被截
const layout = (card) => card.evaluate(el => {
  const box = (n) => { const r = document.createRange(); r.selectNodeContents(n); const b = r.getBoundingClientRect(); return { l: b.left, t: b.top, r: b.right, b: b.bottom } }
  const q = (id) => el.querySelector(`[data-testid="${id}"]`)
  const badge = q('table-badge').getBoundingClientRect()
  const c = el.getBoundingClientRect()
  const name = q('guest-name')
  const hit = (a) => !(a.r <= badge.left || a.l >= badge.right || a.b <= badge.top || a.t >= badge.bottom)
  return {
    // 差不到 1px 也會整個字變「…」，整數的 scrollWidth 看不出來 → 比小數寬度
    nameCut: box(name).r - box(name).l > name.getBoundingClientRect().width + 0.05,
    timeHit: !!name.previousElementSibling && hit(box(name.previousElementSibling)),
    nameHit: hit(box(name)), phoneHit: hit(box(q('phone-full'))),
    badgeInside: badge.left >= c.left && badge.right <= c.right + 0.5,
    badgeCut: q('table-badge').scrollWidth > q('table-badge').clientWidth + 1,
    badgeBelowPhone: badge.top >= q('phone-full').getBoundingClientRect().bottom - 1,
  }
})
const OK = { nameCut: false, timeHit: false, nameHit: false, phoneHit: false, badgeInside: true, badgeCut: false }

for (const [label, viewport] of [['橫放', { width: 1194, height: 790 }], ['直放', { width: 820, height: 1048 }], ['手機', { width: 390, height: 780 }]]) {
  test.describe(`iPad／手機 ${label}`, () => {
    test.use({ viewport, hasTouch: true, timezoneId: 'Asia/Taipei' })

    test('併 6 桌的桌號不蓋住時間、姓名、電話；單桌仍在右上角', async ({ page }) => {
      await open(page)
      const many = page.locator('[data-booking-id="MANY"]')
      await many.scrollIntoViewIfNeeded()
      for (const n of MANY) await expect(many.getByTestId('table-badge')).toContainText(n)
      expect(await layout(many)).toMatchObject({ ...OK, badgeBelowPhone: true })
      expect(await layout(page.locator('[data-booking-id="ONE"]'))).toMatchObject({ ...OK, badgeBelowPhone: false })
      if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/${viewport.width}-card.png` })

      await page.getByRole('button', { name: /已入座/ }).first().click()
      const seated = page.locator('[data-seated-id="SEATED"]')
      await seated.scrollIntoViewIfNeeded()
      for (const n of MANY_SEATED) await expect(seated.getByTestId('table-badge')).toContainText(n)
      expect(await layout(seated)).toMatchObject(OK)
      for (const id of Object.keys(FEW_SEATED)) expect(await layout(page.locator(`[data-seated-id="${id}"]`)), id).toMatchObject(OK)
      if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/${viewport.width}-seated.png` })
    })

    test('規劃「看名單」：併 6 桌的客人姓名看得到，不與桌號相疊', async ({ page }) => {
      await open(page)
      await page.goto('/admin?tab=planning')
      await page.getByText('看名單').first().click()
      for (const [who, label] of [['測試大組', MANY.join(' + ')], ['王先生', '233']]) {
        const name = page.getByText(who, { exact: true }).first()
        const tables = page.getByText(label, { exact: true }).first()
        await tables.scrollIntoViewIfNeeded()
        expect(await name.evaluate(e => e.clientWidth > 0 && e.scrollWidth <= e.clientWidth)).toBe(true)
        // 整個「姓名＋時段＋人數＋狀態」區塊的每個子元素都不與桌號相疊
        const t = await tables.boundingBox()
        const hits = await name.evaluate((e, t) => [...e.parentElement.children].filter(c => {
          const b = c.getBoundingClientRect()
          return !(b.right <= t.x || b.left >= t.x + t.width || b.bottom <= t.y || b.top >= t.y + t.height)
        }).map(c => c.textContent), t)
        expect(hits).toEqual([])
      }
      if (process.env.SHOT) await page.screenshot({ path: `${process.env.SHOT}/${viewport.width}-list.png` })
    })
  })
}
