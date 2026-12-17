// 站點圖片資產上傳（首頁廣告圖、桌位底圖）。
// 圖片本體存雲端（後端 adminUploadAsset → 公開 GET siteAsset?id=<sha256>），settings 只存網址，
// 避免 base64 圖片把 settings 與各台 iPad 的本機儲存撐爆。
// 🔴 上傳請求的 body 形狀只在 buildUploadPayload 組（後端契約若調整，只改這裡）。
import { adminUploadAsset, siteAssetUrlFor } from './cloudDataService'
import { compressImage } from '../utils/imageCompress'
import { isSiteAssetUrl } from '../utils/siteAsset'

export const ASSET_KINDS = ['banner', 'floorplan']

export function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => {
      const s = String(reader.result || '')
      const i = s.indexOf(',')
      resolve(i >= 0 ? s.slice(i + 1) : s)
    }
    reader.onerror = () => reject(new Error('圖片讀取失敗'))
    reader.readAsDataURL(blob)
  })
}

// 上傳請求 body（後端契約）。
export function buildUploadPayload({ contentType, dataBase64, kind, width, height }) {
  return { contentType, dataBase64, kind, width, height }
}

// 把後端錯誤轉成店員看得懂的句子。
export function describeUploadError(err) {
  const status = err?.status
  if (status === 401) return '登入已過期，請重新登入後再上傳'
  if (status === 403) return '你的角色沒有上傳圖片的權限，請改用店長帳號'
  if (status === 404) return '雲端尚未支援圖片上傳（後端未更新），請稍後再試或聯絡管理員'
  if (status === 413) return '圖片太大，請換一張解析度較低的圖'
  if (err?.code === 'timeout') return '上傳逾時，請檢查網路後重試'
  if (err?.code === 'auth-token-unavailable') return '登入憑證暫時取不到（網路未就緒），請稍後再試'
  return `圖片上傳失敗：${err?.message || '未知錯誤'}`
}

// 上傳已壓縮的 blob，回傳公開網址。失敗丟出 Error（message 為中文說明，原錯誤在 cause）。
export async function uploadAsset(blob, kind, { width, height } = {}) {
  if (!ASSET_KINDS.includes(kind)) throw new Error(`未知的圖片用途：${kind}`)
  let data
  try {
    const dataBase64 = await blobToBase64(blob)
    data = await adminUploadAsset(buildUploadPayload({
      contentType: blob.type || 'application/octet-stream',
      dataBase64,
      kind,
      width: Number(width) || 0,
      height: Number(height) || 0,
    }))
  } catch (err) {
    const e = new Error(describeUploadError(err))
    e.status = err?.status
    e.cause = err
    throw e
  }
  const url = data?.url || (data?.id ? siteAssetUrlFor(data.id) : '')
  // 網址必須符合前後端正規化的白名單，否則存進 settings 後會被洗成 null（底圖消失）。
  if (!isSiteAssetUrl(url)) throw new Error('圖片上傳結果異常（網址格式不符），請稍後再試')
  return url
}

// 壓縮＋上傳一張圖，回 { url, width, height }。
export async function compressAndUpload(file, kind) {
  const { blob, width, height } = await compressImage(file, kind)
  const url = await uploadAsset(blob, kind, { width, height })
  return { url, width, height }
}
