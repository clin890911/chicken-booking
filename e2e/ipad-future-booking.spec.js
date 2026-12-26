import { test, expect } from '@playwright/test'

// 2026-12 Barry：iPad 登記過幾天的訂位時常找不到按鈕。
// 鎖住四件事：換到別天確認鈕不消失／選完日期看得到時段／規劃頁新增散客的確認鈕在畫面內／鍵盤打開時確認鈕在鍵盤上方。
// 尺寸扣掉 Safari 網址列；鍵盤用假的 visualViewport 模擬（iPad 鍵盤是蓋上來的，100dvh 不會縮）。
const KEYBOARD = 380
const IPADS = [
  { name: 'iPad 橫向', width: 1080, height: 736 },
  { name: 'iPad 直向', width: 820, height: 1106 },
]

async function login(page) {
  await page.route('**/admin*Data', route =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ ok: false, error: 'e2e-offline' }) }))
  await page.addInitScript(() => {
    localStorage.setItem('chicken_bookings_v1', '[]')
    const vv = new EventTarget()
    let keyboard = 0
    Object.defineProperties(vv, {
      height: { get: () => window.innerHeight - keyboard }, width: { get: () => window.innerWidth },
      offsetTop: { get: () => 0 }, offsetLeft: { get: () => 0 }, scale: { get: () => 1 },
    })
    Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true })
    window.__keyboard = (px) => { keyboard = px; vv.dispatchEvent(new Event('resize')) }
  })
  await page.goto('/login')
  await page.getByPlaceholder('your@email.com').fill('berrylin0911@gmail.com')
  await page.getByRole('button', { name: /模擬登入/ }).click()
  await expect(page).toHaveURL(/\/admin/)
}

const bottomOf = async (loc) => { const b = await loc.boundingBox(); return b.y + b.height }

for (const { name, width, height } of IPADS) {
  test.describe(name, () => {
    test.use({ viewport: { width, height }, hasTouch: true })

    test('訂位→新增：選 4 天後，確認鈕一直在、時段看得到、鍵盤打開也按得到', async ({ page }) => {
      await login(page)
      await page.goto('/admin?tab=bookings')
      await page.getByRole('button', { name: '新增', exact: true }).click()
      await page.getByPlaceholder('0912345678').fill('0933111222')
      await page.getByPlaceholder('王小姐').fill('測試客')

      await page.getByTestId('quick-date-row').getByRole('button').nth(4).click()
      const confirm = page.getByRole('button', { name: /確認新增/ })
      await expect(confirm).toBeInViewport({ ratio: 1 })
      // 時段區自動進到捲動區可視範圍（最後一格也要，不能被確認列擋住）
      const lastSlot = page.getByTestId('slot-grid').getByRole('button').last()
      await expect(lastSlot).toBeInViewport({ ratio: 1 })

      // 捲動只發生在表單區，外層不可被推歪（水平本來就有 4px 以內的微幅可捲，不算）
      const outer = await page.getByTestId('admin-content').evaluate(e => ({ left: e.scrollLeft, top: e.scrollTop }))
      expect(outer.top).toBe(0)
      expect(outer.left).toBeLessThanOrEqual(4)

      // 缺時段時按確認：只提示、不建立
      await confirm.click()
      await expect(page.getByText('還差：時段')).toBeVisible()
      expect(await page.evaluate(() => JSON.parse(localStorage.getItem('chicken_bookings_v1')).length)).toBe(0)

      await page.getByRole('button', { name: /^18:00/ }).click()
      await page.getByPlaceholder('王小姐').focus()
      await page.evaluate((k) => window.__keyboard(k), KEYBOARD)
      await expect.poll(() => bottomOf(confirm)).toBeLessThanOrEqual(height - KEYBOARD)
      await expect(page.getByPlaceholder('王小姐')).toBeInViewport({ ratio: 1 })
      await confirm.click()
      await expect(page.getByText(/測試客 2 位 · .*18:00 已建立/)).toBeVisible()

      // 鍵盤收起 → 確認列回到底部
      await page.evaluate(() => window.__keyboard(0))
      await expect.poll(() => bottomOf(confirm)).toBeGreaterThan(height - 200)
    })

    test('規劃→新增散客：確認鈕不必捲就在畫面內，鍵盤打開也在鍵盤上方', async ({ page }) => {
      await login(page)
      await page.goto('/admin?tab=planning')
      await page.getByRole('button', { name: /新增散客/ }).click()
      const confirm = page.getByRole('button', { name: '確認新增', exact: true })
      await expect(confirm).toBeInViewport({ ratio: 1 })
      await page.getByPlaceholder('王小姐').focus()
      await page.evaluate((k) => window.__keyboard(k), KEYBOARD)
      await expect.poll(() => bottomOf(confirm)).toBeLessThanOrEqual(height - KEYBOARD)
      await expect(page.getByPlaceholder('王小姐')).toBeInViewport({ ratio: 1 })
      expect((await page.locator('.lg-sheet').boundingBox()).y).toBeGreaterThanOrEqual(0)
    })
  })
}

// 手機的確認列疊在捲動區上面（sticky）：選完日期，時段最後一排不可被它蓋住
test.describe('手機直向', () => {
  test.use({ viewport: { width: 390, height: 844 }, hasTouch: true })
  test('選 4 天後：確認鈕在、最後一個時段點得到', async ({ page }) => {
    await login(page)
    await page.goto('/admin?tab=bookings')
    await page.getByRole('button', { name: '新增', exact: true }).click()
    await page.getByTestId('quick-date-row').getByRole('button').nth(4).click()
    await expect(page.getByRole('button', { name: '確認新增', exact: true })).toBeInViewport({ ratio: 1 })
    const last = page.getByTestId('slot-grid').getByRole('button').last()
    await expect.poll(() => last.evaluate(e => {
      const r = e.getBoundingClientRect()
      return e.contains(document.elementFromPoint(r.x + r.width / 2, r.bottom - 4))
    })).toBe(true)
  })
})
