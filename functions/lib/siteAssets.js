// 首頁廣告圖／桌位底圖搬出 settings 文件：存進 Firestore `siteAssets/{sha256}`，由公開函式 siteAsset 供圖。
// 為什麼：settings/main 每次 adminPullData 都整份下發並存進每台 iPad 的 localStorage（兩份），
// base64 圖片把 Safari ~5MB 配額吃光。改存網址後 settings 只剩幾百 bytes 的 URL。
// 純函式＋注入 db 的 handler 工廠，不碰 firebase-functions runtime，供根目錄 Vitest 直接測。
import crypto from 'node:crypto'

export const ASSET_COLLECTION = 'siteAssets'
export const ASSET_MAX_BYTES = 900_000 // Firestore 單文件上限 1 MiB，留餘裕給其他欄位
export const ASSET_KINDS = ['banner', 'floorplan', 'other']
export const ALLOWED_TYPES = ['image/jpeg', 'image/png', 'image/webp']

const ID_RE = /^[a-f0-9]{64}$/
// 🔴 與 functions/index.js normalizeFloorPlanServer 內的 FLOOR_BG_ASSET_URL_RE 成對（parity 測試鎖住）。
export const ASSET_URL_RE = /^https:\/\/[^\s"'<>]{1,200}\/siteAsset\?id=[a-f0-9]{64}$/

export function isValidAssetId(id) {
  return typeof id === 'string' && ID_RE.test(id)
}

export function isAssetUrl(s) {
  return typeof s === 'string' && ASSET_URL_RE.test(s)
}

// 客人端首頁廣告輪播的公開投影（publicStoreSettings 用）。
// 只放圖片是資產網址的項目：舊 base64（data:）不下發，避免公開回應動輒數 MB；
// 只回顯示需要的欄位（id/image/title/subtitle），其餘欄位一律不外流。
export const PUBLIC_BANNER_MAX = 12
const clipText = (v, n) => (typeof v === 'string' ? v.slice(0, n) : '')
export function publicHeroBanners(banners) {
  if (!Array.isArray(banners)) return []
  const out = []
  for (const b of banners) {
    if (!b || typeof b !== 'object' || !isAssetUrl(b.image)) continue
    out.push({
      id: clipText(b.id, 80) || b.image.slice(-16),
      image: b.image,
      title: clipText(b.title, 80),
      subtitle: clipText(b.subtitle, 120),
    })
    if (out.length >= PUBLIC_BANNER_MAX) break
  }
  return out
}

export function assetUrl(base, id) {
  return `${String(base || '').replace(/\/+$/, '')}/siteAsset?id=${id}`
}

// 以檔頭 magic bytes 判斷實際格式（不信任客戶端宣告的 contentType）。
export function sniffImageType(buf) {
  if (!buf || buf.length < 12) return null
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg'
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47
      && buf[4] === 0x0d && buf[5] === 0x0a && buf[6] === 0x1a && buf[7] === 0x0a) return 'image/png'
  if (buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return 'image/webp'
  return null
}

// 盡力讀出寬高（讀不到回 null，不影響上傳）。
export function imageDimensions(buf, type) {
  try {
    if (type === 'image/png' && buf.length >= 24) return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) }
    if (type === 'image/webp' && buf.length >= 30) {
      const chunk = buf.toString('ascii', 12, 16)
      if (chunk === 'VP8X') return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) }
      if (chunk === 'VP8 ') return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff }
      if (chunk === 'VP8L' && buf.length >= 25) {
        const b = buf.readUInt32LE(21)
        return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 }
      }
    }
    if (type === 'image/jpeg') {
      let i = 2
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) { i++; continue }
        const marker = buf[i + 1]
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue }
        const len = buf.readUInt16BE(i + 2)
        if ((marker >= 0xc0 && marker <= 0xcf) && ![0xc4, 0xc8, 0xcc].includes(marker)) {
          return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) }
        }
        i += 2 + len
      }
    }
  } catch { /* 損壞檔頭：寬高未知 */ }
  return { width: null, height: null }
}

const B64_RE = /^[A-Za-z0-9+/]*={0,2}$/

// 驗證上傳內容。dataBase64 可為純 base64 或 data URL（data:image/...;base64,...）。
// 成功：{ ok:true, id, buffer, contentType, size, width, height, kind }；失敗：{ ok:false, status, error }。
export function validateUpload({ contentType, dataBase64, kind } = {}) {
  let declared = typeof contentType === 'string' ? contentType.trim().toLowerCase() : ''
  let raw = typeof dataBase64 === 'string' ? dataBase64.trim() : ''
  const m = raw.match(/^data:([a-z0-9.+/-]+);base64,/i)
  if (m) {
    const urlType = m[1].toLowerCase()
    if (declared && declared !== urlType) return { ok: false, status: 400, error: 'content-type-mismatch' }
    declared = urlType
    raw = raw.slice(m[0].length)
  }
  if (!ALLOWED_TYPES.includes(declared)) return { ok: false, status: 415, error: 'unsupported-type' }
  if (!raw) return { ok: false, status: 400, error: 'missing-data' }
  // 先以編碼長度擋掉明顯過大的內容，避免解碼大字串。
  if (raw.length > Math.ceil(ASSET_MAX_BYTES / 3) * 4 + 4) return { ok: false, status: 413, error: 'asset-too-large' }
  if (raw.length % 4 !== 0 || !B64_RE.test(raw)) return { ok: false, status: 400, error: 'invalid-base64' }
  const buffer = Buffer.from(raw, 'base64')
  if (!buffer.length) return { ok: false, status: 400, error: 'missing-data' }
  if (buffer.length > ASSET_MAX_BYTES) return { ok: false, status: 413, error: 'asset-too-large' }
  const sniffed = sniffImageType(buffer)
  if (!sniffed) return { ok: false, status: 415, error: 'not-an-image' }
  if (sniffed !== declared) return { ok: false, status: 400, error: 'content-type-mismatch' }
  const id = crypto.createHash('sha256').update(buffer).digest('hex')
  const { width, height } = imageDimensions(buffer, sniffed)
  return {
    ok: true, id, buffer, contentType: sniffed, size: buffer.length, width, height,
    kind: ASSET_KINDS.includes(kind) ? kind : 'other',
  }
}

// 圖片回應標頭：內容以 sha256 定址 → 永不變 → immutable 長快取；nosniff＋CSP 防把它當 HTML/腳本執行。
export function assetHeaders(contentType, id) {
  return {
    'Content-Type': contentType,
    'Cache-Control': 'public, max-age=31536000, immutable',
    ETag: `"${id}"`,
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'Cross-Origin-Resource-Policy': 'cross-origin',
  }
}

export function etagMatches(header, id) {
  if (typeof header !== 'string' || !header) return false
  return header.split(',').map(s => s.trim().replace(/^W\//, '')).some(t => t === `"${id}"` || t === '*')
}

const getHeader = (req, name) => (typeof req.get === 'function' ? req.get(name) : (req.headers?.[name.toLowerCase()]))

// POST { contentType, dataBase64, kind } → { ok, id, url, size, width, height, contentType, existed }
// 只有 settings.update（店長）可上傳——與存 settings（佈局底圖／首頁廣告）同一道權限。
export function createUploadAssetHandler({ db, requireStaff, roleCan, publicBaseUrl }) {
  return async (req, res) => {
    if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'method-not-allowed' })
    let staff
    try {
      staff = await requireStaff(req)
    } catch (err) {
      return res.status(err.status || 401).json({ ok: false, error: err.message || 'unauthorized' })
    }
    if (!roleCan(staff.role, 'settings.update')) return res.status(403).json({ ok: false, error: 'permission-denied' })
    try {
      const v = validateUpload(req.body || {})
      if (!v.ok) return res.status(v.status).json({ ok: false, error: v.error })
      const ref = db.collection(ASSET_COLLECTION).doc(v.id)
      const snap = await ref.get()
      let existed = snap.exists
      if (!existed) {
        try {
          // create()：同時兩台上傳同一張圖時只寫一次（內容相同，誰先都一樣）。
          await ref.create({
            data: v.buffer, contentType: v.contentType, size: v.size, width: v.width, height: v.height,
            kind: v.kind, createdAt: new Date().toISOString(), createdBy: staff.email || staff.uid || '',
          })
        } catch (err) {
          if (err?.code === 6 || err?.code === 'already-exists' || /ALREADY_EXISTS/i.test(String(err?.message))) existed = true
          else throw err
        }
      }
      const base = typeof publicBaseUrl === 'function' ? publicBaseUrl(req) : publicBaseUrl
      return res.json({
        ok: true, id: v.id, url: base ? assetUrl(base, v.id) : null, existed,
        contentType: v.contentType, size: v.size, width: v.width, height: v.height,
      })
    } catch (err) {
      console.error('adminUploadAsset failed:', err?.message)
      return res.status(500).json({ ok: false, error: 'upload-failed' })
    }
  }
}

// GET ?id=<sha256> 公開供圖（客人首頁廣告也要看得到）。
export function createSiteAssetHandler({ db }) {
  return async (req, res) => {
    if (req.method !== 'GET' && req.method !== 'HEAD') return res.status(405).send('method-not-allowed')
    const id = typeof req.query?.id === 'string' ? req.query.id : ''
    if (!isValidAssetId(id)) return res.status(400).send('invalid-id')
    // 內容定址：客戶端手上的 ETag 就是這個 id → 內容必然相同，不必讀 Firestore。
    if (etagMatches(getHeader(req, 'if-none-match'), id)) {
      const h = assetHeaders('application/octet-stream', id)
      delete h['Content-Type']
      res.set(h)
      return res.status(304).end()
    }
    try {
      const snap = await db.collection(ASSET_COLLECTION).doc(id).get()
      if (!snap.exists) {
        res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
        return res.status(404).send('not-found')
      }
      const doc = snap.data() || {}
      const contentType = ALLOWED_TYPES.includes(doc.contentType) ? doc.contentType : null
      const data = doc.data
      const buf = Buffer.isBuffer(data) ? data
        : (data && typeof data.toUint8Array === 'function' ? Buffer.from(data.toUint8Array())
          : (ArrayBuffer.isView(data) ? Buffer.from(data.buffer, data.byteOffset, data.byteLength) : null))
      if (!contentType || !buf) {
        res.set({ 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' })
        return res.status(404).send('not-found')
      }
      res.set({ ...assetHeaders(contentType, id), 'Content-Length': String(buf.length) })
      if (req.method === 'HEAD') return res.status(200).end()
      return res.status(200).send(buf)
    } catch (err) {
      console.error('siteAsset failed:', err?.message)
      res.set({ 'Cache-Control': 'no-store' })
      return res.status(500).send('error')
    }
  }
}
