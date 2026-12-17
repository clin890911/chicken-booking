// adminPushData 顧客寫入的「本機新建撞到雲端舊檔」合併。純函式，供根目錄 Vitest 直接測。
//
// 為什麼需要：本機只留近期顧客（日期窗）之後，店員替一位 90 天沒來的老客人建訂位時，本機查不到他的
// 顧客檔 → customerService.upsert 會新建一份（visits=1、blacklisted=false、notes=''、新 createdAt），
// 推上雲端後 merge-upsert 就把雲端的黑名單、備註、過敏、VIP、累計來訪全部洗掉。
//
// 判斷「本機新建撞舊檔」：雲端已有此電話，且送來的 createdAt 存在但與雲端不同。
// （本機那份若是從雲端拉下來的，createdAt 一定與雲端相同 → 走一般 upsert，行為完全不變。）
//
// mergeLedger：記錄「已經加進雲端累計的本機份量」（每個本機 createdAt 一筆），讓同一份本機檔
// 重送（回應遺失重試）或之後再長大（visits 1→2）時只加差額、不重複累加。伺服器專屬欄位。

const PLACEHOLDER_NAMES = new Set(['訪客', '散客'])
const isPlaceholderName = n => PLACEHOLDER_NAMES.has(String(n || '').trim())
const LEDGER_MAX = 20

const num = v => (Number.isFinite(Number(v)) ? Number(v) : 0)
const nonEmpty = v => v !== undefined && v !== null && v !== ''

export function isLocalNewCollision(incoming, existing) {
  return !!existing && !!incoming
    && typeof incoming.createdAt === 'string' && incoming.createdAt !== ''
    && incoming.createdAt !== existing.createdAt
}

// 回傳要寫入的資料（之後照舊以 merge:true upsert）。不是撞舊檔時原樣回傳 incoming（同一個物件）。
export function mergeCustomerUpsert(incoming, existing) {
  if (!isLocalNewCollision(incoming, existing)) return incoming
  const ledger = Array.isArray(existing.mergeLedger) ? existing.mergeLedger.filter(e => e && typeof e.createdAt === 'string') : []
  const prior = ledger.find(e => e.createdAt === incoming.createdAt) || { visits: 0, totalGuests: 0 }
  const localVisits = num(incoming.visits)
  const localGuests = num(incoming.totalGuests)
  const nextLedger = ledger.filter(e => e.createdAt !== incoming.createdAt)
    .concat([{ createdAt: incoming.createdAt, visits: localVisits, totalGuests: localGuests }])
    .slice(-LEDGER_MAX)

  const cloudName = String(existing.name || '').trim()
  const localName = String(incoming.name || '').trim()
  let name
  if (cloudName && !isPlaceholderName(cloudName)) name = existing.name
  else if (localName && !isPlaceholderName(localName)) name = incoming.name
  else name = cloudName ? existing.name : (incoming.name || '')

  const blacklisted = existing.blacklisted === true || incoming.blacklisted === true
  const blacklistReason = existing.blacklisted === true
    ? (existing.blacklistReason ?? '')
    : (incoming.blacklisted === true ? (incoming.blacklistReason ?? '') : (existing.blacklistReason ?? incoming.blacklistReason))
  const cloudVip = typeof existing.vipTier === 'string' && existing.vipTier && existing.vipTier !== 'none'
  const lastVisit = [existing.lastVisit, incoming.lastVisit].filter(v => typeof v === 'string' && v).sort().pop()
  // 🔴 createdAt 一律沿用雲端；雲端沒有（線上訂位建的顧客檔不寫 createdAt）就整欄不寫。
  // 若改寫成本機值，同一台在下次拉取前再推一次就不再被判成撞舊檔 → 走一般 upsert 把黑名單/備註洗掉。
  const cloudCreatedAt = typeof existing.createdAt === 'string' && existing.createdAt ? existing.createdAt : undefined

  const out = {
    ...incoming,
    name,
    lineUserId: nonEmpty(existing.lineUserId) ? existing.lineUserId : (incoming.lineUserId ?? null),
    notes: nonEmpty(existing.notes) ? existing.notes : (incoming.notes ?? ''),
    allergies: nonEmpty(existing.allergies) ? existing.allergies : (incoming.allergies ?? ''),
    blacklisted,
    vipTier: cloudVip ? existing.vipTier : (incoming.vipTier ?? existing.vipTier ?? 'none'),
    archived: typeof existing.archived === 'boolean' ? existing.archived : (incoming.archived ?? false),
    source: nonEmpty(existing.source) ? existing.source : incoming.source,
    totalSpend: Number.isFinite(Number(existing.totalSpend)) && existing.totalSpend !== null && existing.totalSpend !== undefined
      ? Number(existing.totalSpend) : num(incoming.totalSpend),
    visits: Math.max(0, num(existing.visits) - num(prior.visits)) + localVisits,
    totalGuests: Math.max(0, num(existing.totalGuests) - num(prior.totalGuests)) + localGuests,
    mergeLedger: nextLedger,
  }
  if (blacklistReason !== undefined) out.blacklistReason = blacklistReason
  else delete out.blacklistReason
  if (lastVisit) out.lastVisit = lastVisit
  if (cloudCreatedAt) out.createdAt = cloudCreatedAt
  else delete out.createdAt
  if (out.source === undefined) delete out.source
  return out
}
