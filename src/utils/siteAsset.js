// 站點圖片資產（首頁廣告圖、桌位底圖）網址口徑。
// 🔴 與後端 functions normalizeFloorPlanServer 的資產網址白名單成對：兩邊 regex 必須一致，
// 否則一邊收、一邊洗成 null（舊前端／舊後端會把資產網址底圖正規化掉）。
export const SITE_ASSET_URL_RE = /^https:\/\/[^\s"'<>]{1,200}\/siteAsset\?id=[a-f0-9]{64}$/

export function isSiteAssetUrl(value) {
  return typeof value === 'string' && SITE_ASSET_URL_RE.test(value)
}

export function isDataImageUrl(value) {
  return typeof value === 'string' && value.startsWith('data:image/')
}
