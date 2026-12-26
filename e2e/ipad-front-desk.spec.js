import { test, expect } from '@playwright/test'
import { INITIAL_TABLES } from '../src/data/tables.js'

// 2026-12-26 前台 iPad 12 情境實走找到的卡點＋Barry 當天的按鈕調整：
//   直放報到列看得到姓名與完整電話／橫放候位取號鈕在畫面內／電話訂位填一半切走不會清空／
//   按錯「到了」「取消訂位」過了 8 秒仍救得回／訂位卡與排位清單的按鈕直接攤開。
const TODAY = '2026-12-26'
const bk = (id, name, timeSlot, over = {}) => ({
  id, name, phone: '0912345678', guests: 4, date: TODAY, timeSlot, status: 'confirmed', source: 'phone',
  assignedTableId: null, extraTableIds: [], notes: {}, createdAt: '2026-12-20T03:00:00.000Z', updatedAt: '2026-12-20T03:00:00.000Z', ...over,
})
const BOOKINGS = [
  bk('F1', '王大明', '12:00', { assignedTableId: '107', notes: { text: '靠窗、有長輩行動不便' } }),
  bk('F2', '陳太太', '12:00', { phone: '0988123456', guests: 2 }),
  bk('F3', '趙先生', '11:30', { assignedTableId: '105', status: 'arrived', actualArrivalTime: '2026-12-26T03:40:00.000Z' }),
  bk('F4', '孫小姐', '18:00', { notes: { text: '兒童椅2張、對花生過敏，請不要上花生醬，另外會帶生日蛋糕想借冰箱' } }),
]

async function open(page, url) {
  await page.clock.install({ time: new Date('2026-12-26T12:05:00+08:00') })
  await page.route('**/admin*Data', route =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: false, error: 'e2e-offline' }) }))
  await page.addInitScript(({ bookings, tables }) => {
    if (sessionStorage.getItem('seeded')) return
    sessionStorage.setItem('seeded', '1')
    localStorage.setItem('chicken_bookings_v1', JSON.stringify(bookings))
    localStorage.setItem('chicken_tables_v3', JSON.stringify(tables))
  }, {
    bookings: BOOKINGS,
    tables: INITIAL_TABLES.map(t => ({ ...t, status: 'vacant', currentBookingId: null, ...(t.number === '105' ? { status: 'dining', currentBookingId: 'F3', seatedAt: '2026-12-26T03:40:00.000Z' } : {}) })),
  })
  await page.goto('/login')
  await page.getByPlaceholder('your@email.com').fill('berrylin0911@gmail.com')
  await page.getByRole('button', { name: /模擬登入/ }).click()
  await expect(page).toHaveURL(/\/admin/)
  await page.goto(url)
}
const stored = (page, id) => page.evaluate(i => JSON.parse(localStorage.getItem('chicken_bookings_v1')).find(b => b.id === i), id)
const table = (page, n) => page.evaluate(i => JSON.parse(localStorage.getItem('chicken_tables_v3')).find(t => String(t.number) === i), n)
const subTab = (page, name) => page.getByLabel('訂位子分頁').getByRole('button', { name })

test.describe('iPad 直向', () => {
  test.use({ viewport: { width: 820, height: 1048 }, hasTouch: true, timezoneId: 'Asia/Taipei' })

  test('等報到列：姓名完整、電話完整、「到了」在畫面內；列高不因兩行變高', async ({ page }) => {
    await open(page, '/admin?tab=ops')
    const info = page.getByTestId('arrival-info')
    await expect(info).toHaveCount(2)
    for (const [name, phone] of [['王大明', '0912-345-678'], ['陳太太', '0988-123-456']]) {
      const row = info.filter({ hasText: name })
      const m = await row.evaluate(e => {
        const n = e.querySelector('[data-testid="arrival-name"]'), p = e.querySelector('[data-testid="phone-full"]')
        const box = e.getBoundingClientRect()
        return { cut: n.scrollWidth > n.clientWidth, name: n.innerText, phone: p.innerText, inside: p.getBoundingClientRect().right <= box.right + 1, h: box.height }
      })
      expect(m).toMatchObject({ cut: false, name, phone, inside: true })
      expect(m.h).toBeLessThanOrEqual(44)
    }
  })
})

test.describe('iPad 橫向', () => {
  test.use({ viewport: { width: 1080, height: 700 }, hasTouch: true, timezoneId: 'Asia/Taipei' })

  test('候位取號：「取號」鈕不必捲就在畫面內', async ({ page }) => {
    await open(page, '/admin?tab=ops')
    await page.getByRole('button', { name: /^候位/ }).first().click()
    await page.getByRole('button', { name: /取號/ }).first().click()
    await expect(page.locator('.lg-sheet').getByRole('button', { name: /取號/ }).last()).toBeInViewport({ ratio: 1 })
  })

  test('電話訂位填到一半切去今日再回來：內容還在，籤上標「未完」', async ({ page }) => {
    await open(page, '/admin?tab=bookings')
    await subTab(page, '新增').click()
    await page.getByPlaceholder('0912345678').fill('0933111222')
    await page.getByPlaceholder('王小姐').fill('測試客')
    await page.getByTestId('quick-date-row').getByRole('button').nth(4).click()
    await page.getByRole('button', { name: /^18:00/ }).click()
    await subTab(page, '今日').click()
    await subTab(page, '新增・未完').click()
    await expect(page.getByTestId('draft-banner')).toContainText('已接回上次填到一半的訂位')
    await expect(page.getByPlaceholder('王小姐')).toHaveValue('測試客')
    const confirm = page.getByRole('button', { name: /確認新增 · .*18:00 · 2 位/ })
    await expect(confirm).toBeInViewport({ ratio: 1 })
    await confirm.click()
    await subTab(page, '今日').click()
    await expect(subTab(page, '新增')).toHaveText('新增')
  })

  test('訂位卡：按鈕全部攤開、同一列；按錯「到了」可改回待到、再倒回', async ({ page }) => {
    await open(page, '/admin?tab=bookings')
    const card = page.locator('.rounded-xl.shadow-sm').filter({ hasText: '王大明' }).first()
    await expect(card.locator('summary')).toHaveCount(0)
    await expect(card.getByText('聯絡', { exact: true })).toHaveCount(0)
    const ys = await card.getByTestId('booking-actions').getByRole('button').evaluateAll(a => a.map(e => Math.round(e.getBoundingClientRect().y)))
    expect(ys).toHaveLength(5)
    expect(new Set(ys).size).toBe(1)

    const seated = page.locator('.rounded-xl.shadow-sm').filter({ hasText: '趙先生' }).first()
    const actions = seated.getByTestId('booking-actions').getByRole('button')
    await expect(actions).toHaveText(['已離席', '改桌', '人數／備註', '改回待到', '直接釋出'])
    const boxes = await actions.evaluateAll(buttons => buttons.map(button => {
      const { y, height, left, right } = button.getBoundingClientRect()
      const row = button.parentElement.getBoundingClientRect()
      return { y: Math.round(y), height, fits: left >= row.left - 1 && right <= row.right + 1 && button.scrollWidth <= button.clientWidth }
    }))
    expect(new Set(boxes.map(box => box.y)).size).toBe(1)
    for (const box of boxes) {
      expect(box.height).toBeGreaterThanOrEqual(44)
      expect(box.fits).toBe(true)
    }
    await seated.getByRole('button', { name: '改回待到' }).click()
    await expect(page.getByText('趙先生 已改回待到，105 仍保留給這組')).toBeVisible()
    expect(await stored(page, 'F3')).toMatchObject({ status: 'confirmed', assignedTableId: '105' })
    expect(await table(page, '105')).toMatchObject({ status: 'reserved', currentBookingId: 'F3' })
    await page.getByRole('button', { name: /復原$/ }).click()
    await expect(page.getByText('已復原：趙先生 回到用餐中')).toBeVisible()
    expect(await table(page, '105')).toMatchObject({ status: 'dining', seatedAt: '2026-12-26T03:40:00.000Z' })
  })

  test('取消訂位後（復原提示已消失）：搜尋得到、可恢復，回到待到未配桌', async ({ page }) => {
    await open(page, '/admin?tab=bookings')
    const card = page.locator('.rounded-xl.shadow-sm').filter({ hasText: '王大明' }).first()
    await card.getByRole('button', { name: '取消訂位' }).click()
    await page.getByRole('button', { name: '取消訂位', exact: true }).last().click()
    await expect.poll(async () => (await stored(page, 'F1')).status).toBe('cancelled')
    await expect(page.getByText('已取消 王大明 的訂位')).toHaveCount(0, { timeout: 15_000 }) // 8 秒復原提示消失
    await expect(card).toHaveCount(0)
    await page.getByPlaceholder(/搜尋/).first().fill('王大明')
    await card.getByRole('button', { name: '恢復訂位' }).click()
    await expect(page.getByText('系統不會通知客人，請打電話告知')).toBeVisible()
    await page.getByRole('button', { name: '恢復訂位', exact: true }).last().click()
    await expect.poll(async () => (await stored(page, 'F1')).status).toBe('confirmed')
    expect((await stored(page, 'F1')).assignedTableId).toBeFalsy()
  })

  test('當日排位：點一下同時出現排位橫幅與編輯等按鈕；長備註完整顯示不截斷', async ({ page }) => {
    await open(page, '/admin?tab=bookings')
    await subTab(page, '日曆').click()
    await page.getByRole('button').filter({ has: page.getByText('26', { exact: true }) }).filter({ hasText: '組' }).first().click()
    const row = page.locator('button[data-key="b:F4"]')
    const note = row.getByTestId('row-note')
    await expect(note).toContainText('想借冰箱')
    expect(await note.evaluate(e => e.scrollWidth <= e.clientWidth + 1 && e.scrollHeight <= e.clientHeight + 1)).toBe(true)
    await row.click()
    await expect(page.getByTestId('seat-banner')).toBeVisible()
    const detail = page.getByTestId('day-seating-detail')
    await expect(detail.locator('summary')).toHaveCount(0)
    for (const name of ['編輯', '顧客紀錄', '取消訂位']) await expect(detail.getByRole('button', { name })).toBeInViewport({ ratio: 1 })
    await detail.getByRole('button', { name: '編輯' }).click()
    await expect(page.getByText(/編輯訂位 · #F4/)).toBeVisible()
  })

  test('現場新增今日訂位：沒有獨立的「來源」列，電話／現場在標籤列，電話欄只有一種', async ({ page }) => {
    await open(page, '/admin?tab=ops')
    await page.getByRole('button', { name: /^今日/ }).first().click()
    await page.getByRole('button', { name: '＋ 新增今日訂位' }).click()
    const panel = page.getByTestId('quick-reserve-panel')
    const src = panel.getByRole('group', { name: '來源' })
    const [a, b] = [await src.boundingBox(), await panel.getByLabel('電話', { exact: true }).boundingBox()]
    expect(a.y).toBeGreaterThan(b.y)
    await expect(panel.getByText('選填')).toHaveCount(0)
    await expect(src.getByRole('button')).toHaveCount(2)
  })
})

test.describe('iPad 小橫向改期', () => {
  test.use({ viewport: { width: 1024, height: 680 }, hasTouch: true, timezoneId: 'Asia/Taipei' })

  test('編輯可直接儲存，解除舊桌後從提示接續新日期預配', async ({ page }) => {
    await open(page, '/admin?tab=bookings')
    const card = page.locator('.rounded-xl.shadow-sm').filter({ hasText: '王大明' }).first()
    await card.getByRole('button', { name: '編輯' }).tap()
    const modal = page.locator('.lg-sheet').filter({ hasText: '編輯訂位' })
    const button = name => modal.getByRole('button', { name, exact: true })
    await expect(button('儲存變更')).toBeInViewport({ ratio: 1 })
    await button('明天').tap()
    await button('18:00').tap()
    await button('6 位').tap()
    await expect(modal.getByTestId('edit-table-note')).toBeInViewport({ ratio: 1 })
    await expect(button('取消')).toBeInViewport({ ratio: 1 })
    await expect(button('儲存變更')).toBeInViewport({ ratio: 1 })
    await button('儲存變更').tap()
    await expect(page.getByText(/已解除桌位 107/)).toBeVisible()
    expect(await stored(page, 'F1')).toMatchObject({ date: '2026-12-27', guests: 6, timeSlot: '18:00', assignedTableId: null })
    await page.getByRole('button', { name: '重新選桌' }).tap()
    await expect(page.getByText('12/27 (日)', { exact: true })).toBeVisible()
    await expect(page.getByText(/預先配桌：王大明/)).toBeVisible()
    await page.locator('svg g:has(:text-is("101"))').first().tap()
    await page.getByRole('button', { name: '確認預配', exact: true }).tap()
    await expect.poll(async () => (await stored(page, 'F1')).assignedTableId).toBe('101')
  })
})
