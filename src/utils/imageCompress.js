// 上傳前在瀏覽器端壓縮圖片（首頁廣告圖／桌位底圖）。
// 圖片本體改存雲端資產（services/assetService），settings 只留網址；這裡負責把檔案壓到合理大小再上傳。
// 純計算（尺寸、降級步驟）與瀏覽器 canvas 分開，前者可單元測試。

export const MAX_ASSET_BYTES = 800 * 1024

// 各用途的壓縮設定。banner：最寬 1600、優先 WebP（不支援時 canvas 會回 PNG → 改 JPEG）。
// floorplan：最長邊 2048、JPEG。
export const COMPRESS_PRESETS = {
  banner: { maxWidth: 1600, type: 'image/webp', quality: 0.82, fallbackType: 'image/jpeg', fallbackQuality: 0.8 },
  floorplan: { maxSide: 2048, type: 'image/jpeg', quality: 0.75 },
}

const MIN_QUALITY = 0.5
const QUALITY_STEP = 0.1
const SCALE_STEP = 0.8
const MAX_SCALE_STEPS = 6

// 依設定算出目標尺寸（不放大）。
export function targetSize(width, height, { maxWidth, maxSide } = {}) {
  const w = Math.max(1, Number(width) || 1)
  const h = Math.max(1, Number(height) || 1)
  let scale = 1
  if (maxWidth) scale = Math.min(scale, maxWidth / w)
  if (maxSide) scale = Math.min(scale, maxSide / Math.max(w, h))
  return { width: Math.max(1, Math.round(w * scale)), height: Math.max(1, Math.round(h * scale)) }
}

// 超過上限時的降級順序：先逐步降品質到 MIN_QUALITY，再縮尺寸（每步 ×0.8）並回到起始品質重試。
export function compressionSteps(base, quality) {
  const steps = []
  let size = { ...base }
  for (let s = 0; s <= MAX_SCALE_STEPS; s += 1) {
    for (let q = quality; q >= MIN_QUALITY - 1e-9; q = Math.round((q - QUALITY_STEP) * 100) / 100) {
      steps.push({ width: size.width, height: size.height, quality: q })
    }
    size = { width: Math.max(1, Math.round(size.width * SCALE_STEP)), height: Math.max(1, Math.round(size.height * SCALE_STEP)) }
  }
  return steps
}

// data:image/...;base64 → Blob（搬移舊圖用）。
export function dataUrlToBlob(dataUrl) {
  const m = /^data:([^;,]+)(;base64)?,(.*)$/s.exec(String(dataUrl || ''))
  if (!m) throw new Error('不是有效的圖片資料')
  const mime = m[1]
  if (!m[2]) return new Blob([decodeURIComponent(m[3])], { type: mime })
  const bin = atob(m[3])
  const bytes = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i)
  return new Blob([bytes], { type: mime })
}

function loadImage(blob) {
  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob)
    const img = new Image()
    img.onload = () => { URL.revokeObjectURL(url); resolve(img) }
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('圖片讀取失敗，請換一張圖（支援 JPG／PNG／WebP）')) }
    img.src = url
  })
}

function canvasToBlob(img, width, height, type, quality) {
  return new Promise((resolve, reject) => {
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const ctx = canvas.getContext('2d')
    if (!ctx) { reject(new Error('這台裝置無法處理圖片')); return }
    if (type === 'image/jpeg') { ctx.fillStyle = '#ffffff'; ctx.fillRect(0, 0, width, height) }
    ctx.drawImage(img, 0, 0, width, height)
    canvas.toBlob(b => (b ? resolve(b) : reject(new Error('圖片壓縮失敗'))), type, quality)
  })
}

// 壓縮檔案／Blob。回 { blob, width, height }；壓不到上限以內就丟錯（不上傳過大的圖）。
export async function compressImage(file, kind) {
  const preset = COMPRESS_PRESETS[kind]
  if (!preset) throw new Error(`未知的圖片用途：${kind}`)
  const img = await loadImage(file)
  const base = targetSize(img.naturalWidth || img.width, img.naturalHeight || img.height, preset)
  let type = preset.type
  let quality = preset.quality
  // 先試一次確認瀏覽器真的支援該格式（Safari 舊版 toBlob('image/webp') 會回 PNG）。
  let probe = await canvasToBlob(img, base.width, base.height, type, quality)
  if (preset.fallbackType && probe.type !== type) {
    type = preset.fallbackType
    quality = preset.fallbackQuality
    probe = await canvasToBlob(img, base.width, base.height, type, quality)
  }
  if (probe.size <= MAX_ASSET_BYTES) return { blob: probe, width: base.width, height: base.height }
  for (const step of compressionSteps(base, quality).slice(1)) {
    const blob = await canvasToBlob(img, step.width, step.height, type, step.quality)
    if (blob.size <= MAX_ASSET_BYTES) return { blob, width: step.width, height: step.height }
  }
  throw new Error('圖片壓縮後仍超過 800KB，請換一張解析度較低的圖')
}
