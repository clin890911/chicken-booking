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
    let keyboard = 0, top = 0
    Object.defineProperties(vv, {
      height: { get: () => window.innerHeight - keyboard }, width: { get: () => window.innerWidth },
      offsetTop: { get: () => top }, offsetLeft: { get: () => 0 }, scale: { get: () => 1 },
    })
    Object.defineProperty(window, 'visualViewport', { value: vv, configurable: true })
    window.__keyboard = (px, offsetTop = 0) => { keyboard = px; top = offsetTop; vv.dispatchEvent(new Event('resize')); vv.dispatchEvent(new Event('scroll')) }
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

// 鍵盤開著時直放轉橫放（數值取自 iPad 模擬器實測）：版面先換向、鍵盤高度晚一點才更新
test.describe('iPad 鍵盤開著時轉向', () => {
  test.use({ viewport: { width: 820, height: 1048 }, hasTouch: true })

  test('直放轉橫放：輸入中的姓名欄與確認鈕都看得到', async ({ page }) => {
    await login(page)
    await page.goto('/admin?tab=bookings')
    await page.getByRole('button', { name: '新增', exact: true }).click()
    const confirm = page.getByRole('button', { name: /確認新增/ })
    const name = page.getByPlaceholder('王小姐')
    // 「雲端同步未啟用」橫幅只有本機測試環境才有，橫放時會吃掉表單僅剩的高度 → 收掉才等於店裡的畫面
    await page.getByText('雲端同步未啟用', { exact: true }).locator('..').evaluate(el => { el.style.display = 'none' })
    await name.focus()
    await page.evaluate(() => window.__keyboard(337))
    await expect.poll(() => bottomOf(confirm)).toBeLessThanOrEqual(711)

    await page.setViewportSize({ width: 1180, height: 688 })
    await page.waitForTimeout(600)
    await page.evaluate(() => window.__keyboard(422))
    const barTop = async () => (await page.locator('[data-add-confirm-bar]').boundingBox()).y
    await expect.poll(() => bottomOf(confirm)).toBeLessThanOrEqual(266)
    await expect.poll(async () => (await bottomOf(name)) - (await barTop())).toBeLessThanOrEqual(0)
    await expect(name).toBeInViewport({ ratio: 1 })
  })
})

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

// 手機鍵盤打開：確認列要讓到鍵盤上方，正在打字的欄位也不可被確認列蓋住；捲到最底仍成立。
for (const phone of [{ name: '小手機', width: 375, height: 553, keyboard: 260 }, { name: '大手機', width: 430, height: 740, keyboard: 336 }]) {
  test.describe(`手機鍵盤 ${phone.name}`, () => {
    test.use({ viewport: { width: phone.width, height: phone.height }, hasTouch: true })
    test('訂位→新增：打字時確認鈕在鍵盤上方、欄位看得到、能建立', async ({ page }) => {
      await login(page)
      await page.goto('/admin?tab=bookings')
      await page.getByRole('button', { name: '新增', exact: true }).click()
      // 「雲端同步未啟用」橫幅只有本機開發模式才有，占 130px；移掉才是正式站的版面
      await page.getByText('雲端同步未啟用').locator('..').evaluate(e => e.remove())
      await page.getByTestId('quick-date-row').getByRole('button').nth(4).click()
      await page.getByRole('button', { name: /^18:00/ }).click()
      const confirm = page.getByRole('button', { name: /確認新增/ })
      const clickable = (loc) => loc.evaluate(e => {
        const r = e.getBoundingClientRect()
        return e.contains(document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2))
      })
      const aboveKeyboard = async (field) => {
        await expect.poll(() => bottomOf(confirm)).toBeLessThanOrEqual(phone.height - phone.keyboard)
        await expect.poll(async () => {
          const f = await field.boundingBox(); const c = await confirm.boundingBox()
          return f.y >= 0 && f.y + f.height <= c.y
        }).toBe(true)
        expect(await clickable(confirm)).toBe(true)
        expect(await clickable(field)).toBe(true)
      }
      const tel = page.getByPlaceholder('0912345678'), name = page.getByPlaceholder('王小姐'), note = page.getByPlaceholder(/靠窗/)
      await tel.focus()
      await page.evaluate((k) => window.__keyboard(k), phone.keyboard)
      await tel.pressSequentially('0933111222'); await aboveKeyboard(tel)
      // 鍵盤開著直接換欄
      await name.evaluate(e => e.focus({ preventScroll: true })); await name.pressSequentially('測試客'); await aboveKeyboard(name)
      // 最底下的備註欄：捲到底時確認列也不可掉回鍵盤後面
      await note.evaluate(e => e.focus({ preventScroll: true })); await aboveKeyboard(note)
      await page.getByTestId('admin-content').evaluate(e => { e.scrollTop = e.scrollHeight })
      await expect.poll(() => bottomOf(confirm)).toBeLessThanOrEqual(phone.height - phone.keyboard)
      await confirm.click()
      await expect(page.getByText(/測試客 2 位 · .*18:00 已建立/)).toBeVisible()
      // 收鍵盤 → 回到底部
      await page.evaluate(() => window.__keyboard(0))
      await expect.poll(() => bottomOf(confirm)).toBeGreaterThan(phone.height - 160)
    })

    test('今天的訂位：填完姓名確認鈕變兩行，也不可蓋住正在打字的欄位', async ({ page }) => {
      await page.clock.setFixedTime(new Date(2026, 11, 28, 12, 10)) // 固定中午：今天才有可自動帶入的時段
      await login(page)
      await page.goto('/admin?tab=bookings')
      await page.getByRole('button', { name: '新增', exact: true }).click()
      await page.getByText('雲端同步未啟用').locator('..').evaluate(e => e.remove())
      await page.getByPlaceholder('0912345678').fill('0933111222')
      const name = page.getByPlaceholder('王小姐')
      await name.focus()
      await page.evaluate((k) => window.__keyboard(k), phone.keyboard)
      await name.pressSequentially('測試客')
      const confirm = page.getByRole('button', { name: /確認新增 · .*先不指派/ })
      await expect.poll(async () => bottomOf(name)).toBeLessThanOrEqual((await page.locator('[data-add-confirm-bar]').boundingBox()).y)
      expect(await bottomOf(confirm)).toBeLessThanOrEqual(phone.height - phone.keyboard)
    })

    test('鍵盤開著：手指捲走不被搶回；Safari 往上推畫面時確認鈕仍不被蓋', async ({ page }) => {
      await login(page)
      await page.goto('/admin?tab=bookings')
      await page.getByRole('button', { name: '新增', exact: true }).click()
      await page.getByText('雲端同步未啟用').locator('..').evaluate(e => e.remove())
      await page.getByPlaceholder('王小姐').focus()
      await page.evaluate((k) => window.__keyboard(k), phone.keyboard)
      const confirm = page.getByRole('button', { name: /確認新增/ })
      await expect.poll(() => bottomOf(confirm)).toBeLessThanOrEqual(phone.height - phone.keyboard)
      const content = page.getByTestId('admin-content')
      await page.waitForTimeout(100)
      await content.evaluate(e => { e.scrollTop = 600 })
      for (let top = 0; top <= phone.keyboard; top += 20) {
        await page.evaluate(([k, t]) => window.__keyboard(k, t), [phone.keyboard, top])
        await page.waitForTimeout(40)
        expect(await bottomOf(confirm), `offsetTop ${top}`).toBeLessThanOrEqual(phone.height - phone.keyboard + top)
      }
      await page.evaluate((k) => window.__keyboard(k + 10, 40), phone.keyboard)
      await page.waitForTimeout(60)
      expect(await content.evaluate(e => e.scrollTop)).toBe(600)
    })
  })
}

test.describe('iPad 現場橫向輸入', () => {
  test.use({ viewport: { width: 1080, height: 736 }, hasTouch: true, timezoneId: 'Asia/Taipei' })

  test('今日新增在備註輸入時，仍看得到輸入欄與確認鈕', async ({ page }) => {
    await page.clock.setFixedTime(new Date('2026-12-26T12:05:00+08:00'))
    await login(page)
    await page.goto('/admin?tab=ops')
    await page.getByRole('button', { name: /^今日/ }).first().tap()
    await page.getByRole('button', { name: '＋ 新增今日訂位' }).tap()
    const panel = page.getByTestId('quick-reserve-panel')
    await panel.getByRole('button', { name: '王', exact: true }).tap()
    await panel.getByRole('button', { name: '＋ 備註' }).tap()
    const input = panel.getByLabel('備註', { exact: true })
    await input.focus()
    await page.evaluate(k => window.__keyboard(k), KEYBOARD)
    await expect.poll(() => bottomOf(panel.getByRole('button', { name: /確認新增/ }))).toBeLessThanOrEqual(736 - KEYBOARD)
    await expect(input).toBeInViewport({ ratio: 1 })
  })
})
