import { test, expect } from '@playwright/test'

// 規劃「當日排位」（2026-10-30 起）：月曆點日期 → 直接看到當天全部訂位＋桌況圖、同畫面排桌。
// 假資料走 dev 專用的 ?demo=dayplan 種子（src/dev/dayplanDemoSeed.js），順便驗證種子機制本身。
// 時間固定 2026-11-02 09:00（台北）→ 明天＝11/3、後天＝11/4，不跨月。
// SHOTS_DIR 有值時順手存截圖（驗收用），沒設就不存。
test.use({ timezoneId: 'Asia/Taipei', viewport: { width: 1180, height: 820 } })

const NOW = '2026-11-02T09:00:00+08:00'
const D1 = '2026-11-03'
const D2 = '2026-11-04'
const SHOTS = process.env.SHOTS_DIR
const shot = async (page, name) => { if (SHOTS) await page.screenshot({ path: `${SHOTS}/${name}.png` }) }
const table = (page, n) => page.locator(`svg g:has(:text-is("${n}"))`).first()
const banner = (page) => page.getByTestId('seat-banner')
const row = (page, name) => page.getByTestId('day-seating').getByRole('button', { name: new RegExp(name) }).first()

test.beforeEach(async ({ page }) => {
  await page.route('https://**/*', route => route.abort())
  await page.clock.setFixedTime(new Date(NOW))
  await page.route('**/adminPullData', route =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: false, error: 'e2e-offline' }) }))
  await page.route('**/adminPushData', route =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: true }) }))
  await page.route('**/admin*', route =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: false }) }))
})

async function loginWithDemo(page) {
  await page.goto('/login?demo=dayplan')
  await page.getByPlaceholder('your@email.com').fill('berrylin0911@gmail.com')
  await page.getByRole('button', { name: /模擬登入/ }).click()
  await expect(page).toHaveURL(/\/admin/)
  const stored = await page.evaluate(() => JSON.parse(localStorage.getItem('chicken_bookings_v1') || '[]').filter(b => b.id.startsWith('DEMO-')).length)
  expect(stored).toBe(22)
}

async function openPlanningDay(page, dayNum) {
  await page.locator('aside').getByRole('button', { name: '規劃' }).click()
  await expect(page.getByRole('button', { name: /^11月3日/ })).toBeVisible()
  await shot(page, '01-entry-calendar')
  await page.getByRole('button', { name: new RegExp(`^11月${dayNum}日`) }).click()
  await expect(page.getByTestId('day-seating')).toBeVisible()
}

const storedBooking = (page, name) => page.evaluate(n => JSON.parse(localStorage.getItem('chicken_bookings_v1')).find(b => b.name === n), name)

test('月曆點日期 → 直接進當日排位（不自動帶客人、不給建議桌）；點客人 → 選 4＋6 擠一擠 → 確認 → 回到未選取', async ({ page }) => {
  await loginWithDemo(page)
  await openPlanningDay(page, 3)

  // 當天全部訂位（散客＋團體；取消的何先生不列）
  const panel = page.getByTestId('day-seating')
  // 進來預設「全天」：全部場次的訂位分段列出；地圖先標明用哪個場次的桌況
  await expect(page.getByTestId('day-seating-summary')).toContainText('全天 16 組・未配桌 9')
  await expect(page.getByTestId('map-seating-label')).toBeVisible()
  await expect(panel.getByTestId('day-seating-section-lunch1')).toBeVisible()
  // 點場次才只看該場次
  await page.getByLabel('場次').getByRole('button', { name: /午餐第一批/ }).click()
  await expect(page.getByTestId('map-seating-label')).toHaveCount(0)
  await expect(page.getByTestId('day-seating-summary')).toContainText('午餐第一批 7 組・未配桌 3')
  await expect(panel.getByText('山水旅行社')).toBeVisible()
  await expect(panel.getByText('團保 201、202、203')).toBeVisible()
  await expect(panel.getByText('桌 105')).toBeVisible()
  await expect(panel.getByText('何先生')).toHaveCount(0)
  // 不自動帶客人：沒有排位橫幅、沒有選中的列、沒有建議桌；只有一句引導，地圖留在 1F 且不框桌
  await expect(banner(page)).toHaveCount(0)
  await expect(page.getByTestId('seat-hint')).toContainText('點清單上的客人開始排位')
  await expect(panel.locator('[data-key][aria-pressed="true"]')).toHaveCount(0)
  await expect(panel.getByText('建議')).toHaveCount(0)
  await expect(panel.getByRole('button', { name: '套用建議' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '1F', exact: true })).toHaveAttribute('aria-pressed', 'true')
  await shot(page, '02-day-landscape')

  // 點客人才進排位：橫幅「排位：林老師」＋「點地圖上框起來的空桌」，沒有建議桌文字與套用建議，地圖不切樓層
  await row(page, '林老師').click()
  await expect(banner(page)).toContainText('排位：林老師（11 位 · 11:30）')
  await expect(banner(page)).toContainText('點地圖上框起來的空桌')
  await expect(banner(page)).not.toContainText('建議')
  await expect(page.getByRole('button', { name: '套用建議' })).toHaveCount(0)
  await expect(page.getByRole('button', { name: '1F', exact: true })).toHaveAttribute('aria-pressed', 'true')

  // 點 4 人桌 112 ＋ 6 人桌 110 → 10 席、擠一擠 12 → 黃字超坐 1 位
  await table(page, '112').click()
  await table(page, '110').click()
  await expect(banner(page)).toContainText('已選 10/11 席 · 2 桌')
  await expect(page.getByTestId('squeeze-badge')).toHaveText('擠一擠 · 超坐 1 位')
  await shot(page, '03-seating')

  await page.getByRole('button', { name: '確認併桌' }).click()
  await expect(page.getByText('林老師（11 位）已併桌配到 112 + 110（擠一擠超坐 1 位）')).toBeVisible()
  expect(await storedBooking(page, '林老師')).toMatchObject({ assignedTableId: '112', extraTableIds: ['110'] })
  // 排完不跳下一筆：回到未選取（沒有橫幅、沒有選中列），仍在午餐場次
  await expect(banner(page)).toHaveCount(0)
  await expect(panel.locator('[data-key][aria-pressed="true"]')).toHaveCount(0)
  await expect(page.getByTestId('day-seating-summary')).toContainText('午餐第一批 7 組・未配桌 2')
  await expect(page.getByTestId('seat-hint')).toBeVisible()
  await shot(page, '04-after-confirm')

  // 換場次也不自動選人
  await page.getByLabel('場次').getByRole('button', { name: /晚餐/ }).click()
  await expect(banner(page)).toHaveCount(0)
  await expect(panel.locator('[data-key][aria-pressed="true"]')).toHaveCount(0)
  await page.getByLabel('場次').getByRole('button', { name: /午餐第一批/ }).click()
  // 回到「全天」恢復全部訂位
  await page.getByLabel('場次').getByRole('button', { name: /全天/ }).click()
  await expect(page.getByTestId('day-seating-summary')).toContainText('全天 16 組・未配桌 8')

  // 直向也能用
  await page.setViewportSize({ width: 820, height: 1180 })
  await row(page, '陳先生').click()
  await expect(banner(page)).toContainText('排位：陳先生')
  await shot(page, '05-day-portrait')
})

test('防呆沿用：撞桌、停用、時間重疊、跨樓層都點不進去', async ({ page }) => {
  await loginWithDemo(page)
  await openPlanningDay(page, 3)
  await row(page, '林老師').click()
  await expect(banner(page)).toContainText('排位：林老師')

  await table(page, '105').click() // 王小姐 11:00 已配
  await expect(page.getByText('105 在此場次已被佔用')).toBeVisible()
  // demo 種子：113 明天維修 → 地圖本身就不給點（aria-disabled），硬點也加不進已選
  await expect(table(page, '113')).toHaveAttribute('aria-disabled', 'true')
  await expect(table(page, '113')).toHaveAttribute('aria-label', /維修/)
  await table(page, '113').click({ force: true })
  await expect(banner(page)).toContainText('已選 0/11 席 · 0 桌')
  await table(page, '107').click() // 吳小姐 13:00 預配，與 11:30–13:10 重疊（assignmentWindow）
  await expect(page.getByText('107 與同日其他預配或團體時間重疊')).toBeVisible()
  await table(page, '110').click()
  await page.getByRole('button', { name: '2F', exact: true }).click()
  await table(page, '205').click()
  await expect(page.getByText('併桌需在同一樓層，請改選同層的桌')).toBeVisible()
  await table(page, '201').click() // 山水旅行社團保
  await expect(page.getByText('201 在此場次已被佔用')).toBeVisible()
  // 一張都沒被寫進去
  expect(await storedBooking(page, '林老師')).toMatchObject({ assignedTableId: null })
  await expect(banner(page)).toContainText('已選 6/11 席 · 1 桌')
  await expect(page.getByRole('button', { name: '確認' , exact: true })).toBeDisabled()
})

test('已配桌：改桌 → 取消配桌 → 復原', async ({ page }) => {
  await loginWithDemo(page)
  await openPlanningDay(page, 3)

  await row(page, '王小姐').click()
  await page.getByRole('button', { name: '改桌' }).click()
  await expect(banner(page)).toContainText('改桌：王小姐（4 位 · 11:00）')
  await table(page, '105').click() // 取消原桌
  await table(page, '111').click()
  await page.getByRole('button', { name: '確認', exact: true }).click()
  await expect(page.getByText('王小姐（4 位）已配到 111')).toBeVisible()
  expect(await storedBooking(page, '王小姐')).toMatchObject({ assignedTableId: '111', extraTableIds: [] })
  await expect(row(page, '王小姐')).toContainText('桌 111')

  await row(page, '王小姐').click()
  await page.getByRole('button', { name: '取消配桌' }).click()
  await expect(page.getByText('已取消 王小姐 的配桌（111）')).toBeVisible()
  expect(await storedBooking(page, '王小姐')).toMatchObject({ assignedTableId: null })
  await page.getByTestId('toast-action').click()
  await expect(page.getByText('已復原 王小姐 的配桌（111）')).toBeVisible()
  expect(await storedBooking(page, '王小姐')).toMatchObject({ assignedTableId: '111' })
})

test('公休日：清單照看，配桌入口與點桌全擋', async ({ page }) => {
  await page.addInitScript((d) => {
    localStorage.setItem('chicken_settings_v1', JSON.stringify({ closures: { closedDates: [d], closedSlots: {}, closedSeatings: {} } }))
  }, D2)
  await loginWithDemo(page)
  await openPlanningDay(page, 4)
  await expect(page.getByTestId('day-seating-date')).toContainText('公休')
  await expect(page.getByText(/本日公休：只能看，不能配桌/)).toBeVisible()
  await expect(banner(page)).toHaveCount(0)
  await expect(page.getByTestId('seat-hint')).toHaveCount(0)
  await row(page, '郭先生').click()
  await expect(page.getByText('本日公休，無法配桌。')).toBeVisible()
  await expect(page.getByRole('button', { name: '配桌', exact: true })).toHaveCount(0)
  await table(page, '103').click()
  expect(await storedBooking(page, '郭先生')).toMatchObject({ assignedTableId: null })
})

test('訂位頁日曆點日期 → 直接進同一個當日排位；排好後「月曆」回到訂位頁日曆', async ({ page }) => {
  await loginWithDemo(page)
  await page.locator('aside').getByRole('button', { name: '訂位' }).click()
  await page.getByRole('button', { name: /日曆/ }).click()
  await expect(page.getByText(/點日期看當天訂位/)).toBeVisible()
  await shot(page, '07-bookings-calendar')
  await page.getByRole('button').filter({ has: page.getByText('3', { exact: true }) }).filter({ hasText: '組' }).first().click()

  // 直接是當日排位（同一個元件），沒有中間層；仍在訂位分頁
  await expect(page.getByTestId('day-seating')).toBeVisible()
  await expect(page).toHaveURL(/tab=bookings/)
  await expect(page.getByTestId('day-seating-date')).toContainText('11/3')
  await expect(banner(page)).toHaveCount(0) // 不自動帶客人
  await row(page, '林老師').click()
  await expect(banner(page)).toContainText('排位：林老師')
  await table(page, '112').click()
  await table(page, '110').click()
  await page.getByRole('button', { name: '確認併桌' }).click()
  await expect(banner(page)).toHaveCount(0) // 排完回到未選取，不跳下一筆
  await shot(page, '08-bookings-day-seating')

  // 返回：回到訂位頁日曆（停在 11/3 當日清單），不是規劃頁
  await page.getByRole('button', { name: '月曆', exact: true }).click()
  await expect(page.getByTestId('day-seating')).toHaveCount(0)
  await expect(page).toHaveURL(/tab=bookings/)
  await expect(page.getByRole('button', { name: /展開月曆/ })).toBeVisible()
  await expect(page.getByText('預配 112+110').or(page.getByText(/112/).first())).toBeVisible()
  // 清單標頭「排位」可再進同一畫面
  await page.getByRole('button', { name: /^排位/ }).click()
  await expect(page.getByTestId('day-seating')).toBeVisible()
})

test('規劃頁：排位控制列上就有「當日總覽」分頁，一下回月曆＋當日總覽', async ({ page }) => {
  await loginWithDemo(page)
  await openPlanningDay(page, 3)
  const tabs = page.getByTestId('day-seating').getByLabel('規劃視圖')
  await expect(tabs.getByRole('button', { name: '當日排位' })).toHaveAttribute('aria-pressed', 'true')
  await expect(tabs.getByRole('button', { name: '排位地圖' })).toBeVisible() // 舊排位地圖本版保留
  await tabs.getByRole('button', { name: '當日總覽' }).click()
  await expect(page).toHaveURL(/tab=planning/)
  await expect(page.getByRole('button', { name: /^11月3日/ })).toBeVisible()
  await expect(page.getByTestId('day-seating')).toHaveCount(0)
})

test('訂位頁當日排位：選中訂位就有訂位卡的動作全部攤開——編輯、顧客紀錄、取消訂位（保留確認框＋復原）', async ({ page }) => {
  await loginWithDemo(page)
  await page.locator('aside').getByRole('button', { name: '訂位' }).click()
  await page.getByRole('button', { name: /日曆/ }).click()
  await page.getByRole('button').filter({ has: page.getByText('3', { exact: true }) }).filter({ hasText: '組' }).first().click()
  await expect(page.getByTestId('day-seating')).toBeVisible()

  await row(page, '王小姐').click()
  const detail = page.getByTestId('day-seating-detail')
  await expect(detail.getByRole('link', { name: /聯絡/ })).toHaveCount(0) // 2026-12-26 拿掉
  await expect(detail.getByRole('button', { name: '改桌' })).toBeVisible()
  await expect(detail.getByRole('button', { name: '交班事項' })).toHaveCount(0)
  await shot(page, '09-bookings-actions')

  // 編輯：走既有 EditBookingModal
  await detail.getByRole('button', { name: '編輯' }).click()
  await expect(page.getByText(/編輯訂位 · #DEMO-/)).toBeVisible()
  await page.getByRole('button', { name: '取消', exact: true }).click()
  await expect(page.getByText(/編輯訂位 · #DEMO-/)).toHaveCount(0)

  // 沒有「更多」選單；未來日沒有 No-show
  await expect(detail.locator('summary')).toHaveCount(0)
  await expect(detail.getByRole('button', { name: '顧客紀錄' })).toBeVisible()
  await expect(detail.getByRole('button', { name: '標 No-show' })).toHaveCount(0)

  // 取消訂位：確認框保留（LINE 通知收不回）→ 取消 → 清單不再列 → 復原
  await detail.getByRole('button', { name: '取消訂位' }).click()
  await expect(page.getByText('取消 王小姐 11:00 的訂位？')).toBeVisible()
  await page.getByRole('button', { name: '取消訂位', exact: true }).last().click()
  await expect(page.getByText('已取消 王小姐 的訂位')).toBeVisible()
  expect(await storedBooking(page, '王小姐')).toMatchObject({ status: 'cancelled' })
  await expect(row(page, '王小姐')).toHaveCount(0)
  await page.getByTestId('toast-action').click()
  await expect.poll(async () => (await storedBooking(page, '王小姐')).status).toBe('confirmed')
  await expect(row(page, '王小姐')).toBeVisible()
})

test('過去日期：清單照看、沒有配桌入口', async ({ page }) => {
  await loginWithDemo(page)
  await openPlanningDay(page, 3)
  await page.getByRole('button', { name: '前一日' }).click()
  await page.getByRole('button', { name: '前一日' }).click() // 11/1（今天是 11/2）
  await expect(page.getByTestId('day-seating-date')).toContainText('11/1')
  await expect(page.getByText(/過去的日期：只能看，不能配桌/)).toBeVisible()
  await expect(banner(page)).toHaveCount(0)
  await expect(page.getByTestId('day-seating-empty')).toContainText('還沒有任何訂位')
  await expect(page.getByRole('button', { name: '新增訂位' })).toHaveCount(0)
})

test('今天：開桌前 30 分內配桌＝現場指派（鎖桌、非空桌不能選）；已鎖桌的從規劃頁「到現場頁改桌」', async ({ page }) => {
  await page.clock.setFixedTime(new Date('2026-11-02T10:45:00+08:00')) // 11:00 的訂位離用餐 15 分
  await loginWithDemo(page)
  await page.evaluate(() => {
    const today = '2026-11-02'
    const bk = (id, name, extra = {}) => ({ id, name, phone: '', guests: 2, date: today, timeSlot: '11:00', source: 'phone', status: 'confirmed', assignedTableId: null, extraTableIds: [], notes: {}, createdBy: 'staff', createdAt: new Date().toISOString(), ...extra })
    const bookings = JSON.parse(localStorage.getItem('chicken_bookings_v1') || '[]')
    localStorage.setItem('chicken_bookings_v1', JSON.stringify([...bookings, bk('E2E-T1', '近客'), bk('E2E-T2', '鎖桌客', { assignedTableId: '108' })]))
    const tables = JSON.parse(localStorage.getItem('chicken_tables_v3'))
    localStorage.setItem('chicken_tables_v3', JSON.stringify(tables.map(t =>
      String(t.number) === '108' ? { ...t, status: 'reserved', currentBookingId: 'E2E-T2' }
        : String(t.number) === '106' ? { ...t, status: 'dining', currentBookingId: null, seatedAt: new Date().toISOString() } : t)))
  })
  // 重新載入讓 app 讀到注入的資料：/admin 頁面本身放行（beforeEach 的 **/admin* 只該攔後端端點）
  await page.route('**/admin*', route => route.request().resourceType() === 'document' ? route.continue() : route.fallback())
  await page.reload()
  await page.locator('aside').getByRole('button', { name: '規劃' }).click()
  await page.getByRole('button', { name: /^11月2日/ }).click()
  await expect(page.getByTestId('day-seating')).toBeVisible()
  await expect(banner(page)).toHaveCount(0)
  await row(page, '近客').click()
  await expect(banner(page)).toContainText('排位：近客')
  await expect(page.getByTestId('hold-badge')).toBeVisible()

  await table(page, '106').click() // 此刻用餐中
  await expect(page.getByText(/106 此刻不是空桌/)).toBeVisible()
  await table(page, '105').click()
  await page.getByRole('button', { name: '確認', exact: true }).click()
  await expect(page.getByText('近客（2 位）已指派並鎖桌 105')).toBeVisible()
  expect(await storedBooking(page, '近客')).toMatchObject({ assignedTableId: '105' })
  const t105 = await page.evaluate(() => JSON.parse(localStorage.getItem('chicken_tables_v3')).find(t => String(t.number) === '105'))
  expect(t105).toMatchObject({ status: 'reserved', currentBookingId: 'E2E-T1' })

  // 已鎖桌：這裡不給改桌／取消配桌，改給「到現場頁改桌」→ 現場頁改桌模式
  await row(page, '鎖桌客').click()
  const detail = page.getByTestId('day-seating-detail')
  await expect(detail.getByText('今天已在現場鎖桌')).toBeVisible()
  await expect(detail.getByRole('button', { name: '取消配桌' })).toHaveCount(0)
  await detail.getByRole('button', { name: '到現場頁改桌' }).click()
  await expect(page).toHaveURL(/tab=ops/)
  await expect(page.getByText(/重新選桌：鎖桌客/)).toBeVisible()
})

test.describe('手機直向', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true })

  test('控制列不溢出：場次鈕換行、每顆都看得到，頁面不可水平捲', async ({ page }) => {
    await loginWithDemo(page)
    await page.locator('nav.lg-bottomnav button', { hasText: '規劃' }).tap()
    await page.getByRole('button', { name: new RegExp(`^11月3日`) }).tap()
    await expect(page.getByTestId('day-seating')).toBeVisible()
    for (const name of [/全天/, /午餐第一批/, /午餐第二批/, /晚餐第一批/]) {
      await expect(page.getByLabel('場次').getByRole('button', { name })).toBeInViewport({ ratio: 1 })
    }
    const over = await page.evaluate(() => {
      const c = document.querySelector('[data-testid=admin-content]')
      const d = document.documentElement
      return { content: c.scrollWidth - c.clientWidth, doc: d.scrollWidth - d.clientWidth }
    })
    expect(over.content).toBeLessThanOrEqual(0)
    expect(over.doc).toBeLessThanOrEqual(0)
  })

  test('點客人捲到橫幅與地圖；取消回清單原位；引導不寫方位', async ({ page }) => {
    await loginWithDemo(page)
    await page.locator('nav.lg-bottomnav button', { hasText: '規劃' }).tap()
    await page.getByRole('button', { name: new RegExp(`^11月3日`) }).tap()
    await expect(page.getByTestId('seat-hint')).toHaveText('點清單上的客人開始排位')

    const content = page.locator('[data-testid=admin-content]')
    const scrollTop = () => content.evaluate(el => el.scrollTop)
    await content.evaluate(el => { el.scrollTop = 60 })
    await page.getByTestId('day-seating').getByRole('button', { name: /未配桌/ }).first().tap()
    await expect(banner(page)).toBeInViewport()
    await expect.poll(scrollTop).toBeGreaterThan(60)
    // 橫幅沒被其他東西蓋住，確認鈕點得到；橫幅下面露出地圖（手機上控制列不黏頂，不然會蓋住橫幅）
    const covered = await banner(page).evaluate(el => {
      const r = el.getBoundingClientRect()
      return !el.contains(document.elementFromPoint(r.left + r.width / 2, r.top + 12))
    })
    expect(covered, '橫幅被蓋住').toBe(false)
    const map = await page.locator('[data-testid=admin-content] svg[aria-label$="桌況圖"]').first().boundingBox()
    expect(844 - 64 - map.y, '地圖至少露出 150px').toBeGreaterThan(150)

    // 排位中換一位客人：要還原的仍是第一次點之前的清單位置
    await page.getByTestId('day-seating').getByRole('button', { name: /未配桌/ }).nth(1).tap()
    await expect(banner(page)).toBeInViewport()
    await banner(page).getByRole('button', { name: '取消排位' }).tap()
    await expect(banner(page)).toHaveCount(0)
    await expect.poll(scrollTop).toBe(60)
  })

  test('訂位頁日曆入口：子分頁列不蓋住橫幅第一行', async ({ page }) => {
    await loginWithDemo(page)
    await page.locator('nav.lg-bottomnav button', { hasText: '訂位' }).tap()
    await page.getByRole('button', { name: /日曆/ }).tap()
    await page.getByRole('button').filter({ has: page.getByText('3', { exact: true }) }).filter({ hasText: '組' }).first().tap()
    await page.getByTestId('day-seating').getByRole('button', { name: /未配桌/ }).first().tap()
    await expect(banner(page)).toBeInViewport()
    const bar = await page.locator('[data-sticky-bar]').boundingBox()
    const b = await banner(page).boundingBox()
    expect(b.y, '橫幅在黏頂列下面').toBeGreaterThanOrEqual(bar.y + bar.height)
  })
})

test.describe('手機橫向', () => {
  test.use({ viewport: { width: 844, height: 390 }, hasTouch: true, isMobile: true })

  test('點客人不捲動內容區（地圖在旁邊）', async ({ page }) => {
    await loginWithDemo(page)
    await page.locator('nav.lg-bottomnav button', { hasText: '規劃' }).tap()
    await page.getByRole('button', { name: /^11月3日/ }).tap()
    const content = page.locator('[data-testid=admin-content]')
    await content.evaluate(el => { el.scrollTop = 40 })
    await page.getByTestId('day-seating').getByRole('button', { name: /未配桌/ }).first().evaluate(el => el.click())
    await expect(banner(page)).toHaveCount(1)
    expect(await content.evaluate(el => el.scrollTop)).toBe(40)
  })
})

test('全天地圖每桌列出所有客人；第二批把前一批還在用餐的桌畫淺色（店主 2026-12-27）', async ({ page }) => {
  await page.goto('/login?demo=dayplan') // 先灌假資料、補幾筆同桌多組，再登入
  await expect.poll(() => page.evaluate(() => localStorage.getItem('chicken_bookings_v1') || '')).toContain('DEMO-01')
  await page.evaluate((date) => {
    const key = 'chicken_bookings_v1'
    const all = JSON.parse(localStorage.getItem(key))
    const add = (id, timeSlot, name, guests, assignedTableId, extraTableIds = []) => ({ ...all.find(b => b.id === 'DEMO-01'), id, date, timeSlot, name, guests, assignedTableId, extraTableIds })
    localStorage.setItem(key, JSON.stringify([...all,
      add('X1', '12:00', '陳小姐', 17, '205', ['206', '207']),
      add('X2', '18:00', '歐陽小姐', 6, '205'),
      add('X3', '12:30', '楊承熹', 4, '208'),
      add('X4', '14:00', '江小姐', 6, '205'),
      add('X5', '19:30', '李佩儒', 6, '205'),
    ]))
  }, D1)
  await page.goto('/login')
  await page.getByPlaceholder('your@email.com').fill('berrylin0911@gmail.com')
  await page.getByRole('button', { name: /模擬登入/ }).click()
  await openPlanningDay(page, 3)
  const cell = (n) => page.locator(`[data-table-number="${n}"]`)

  await expect(page.getByTestId('map-seating-label')).toHaveText('桌況：全天')
  await page.getByRole('button', { name: '2F', exact: true }).click()
  await expect(cell('205')).toHaveAttribute('aria-label', /12:00 陳小姐、14:00 江小姐、18:00 歐陽小姐、19:30 李佩儒/)
  await expect(cell('206')).toContainText('12:00陳小姐')
  await shot(page, 'daymap-all-2f')
  await cell('206').click()
  await expect(row(page, '陳小姐')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByTestId('map-seating-label')).toHaveText('桌況：全天')
  await shot(page, 'daymap-all-selected')

  await page.getByLabel('場次').getByRole('button', { name: /午餐第二批/ }).click()
  await page.getByRole('button', { name: '2F', exact: true }).click()
  await expect(cell('206')).toHaveAttribute('aria-label', /別場次用餐時間重疊 12:00 陳小姐/)
  await expect(cell('208')).toHaveAttribute('aria-label', /散客占用/)
  await expect(page.getByTestId('overlap-legend')).toBeVisible()
  await shot(page, 'daymap-lunch2-2f')
  await page.getByRole('button', { name: '1F', exact: true }).click()
  await shot(page, 'daymap-lunch2-1f')
})
