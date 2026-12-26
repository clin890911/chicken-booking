// adminQueryData：本機只留日期窗之後，舊資料改「用到才向雲端查」。
// 參數驗證、權限對應、上限都在這裡（純函式）；handler 工廠注入 db／requireStaff／roleCan／projectForRead。
// 只做單欄位查詢（等值或同欄位範圍＋同欄位排序），不需要任何複合索引。
// 不新增權限字串：沿用 booking.read／group.read／customer.read。

export const QUERY_LIMITS = {
  bookingsByPhone: 200,
  rangeDays: 400,
  rangeDocs: 5000,
  customersPageMax: 200,
  customersPageDefault: 50,
  customersFilteredScan: 1000,
}

// kind → 需要的權限（全部都要有）。bookingsByPhone 以電話反查＝個資查詢，另需 customer.read（廚房沒有）。
export const QUERY_PERMISSIONS = {
  bookingsByPhone: ['booking.read', 'customer.read'],
  bookingById: ['booking.read'],
  bookingsByRange: ['booking.read'],
  groupsByRange: ['group.read'],
  customerByPhone: ['customer.read'],
  customersPage: ['customer.read'],
  customerStats: ['customer.read'],
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/
function validDate(v) {
  if (typeof v !== 'string' || !DATE_RE.test(v)) return null
  const [y, m, d] = v.split('-').map(Number)
  const dt = new Date(Date.UTC(y, m - 1, d))
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d ? v : null
}
const dayNum = s => { const [y, m, d] = s.split('-').map(Number); return Date.UTC(y, m - 1, d) / 86_400_000 }
const phoneDigits = v => String(v || '').replace(/\D/g, '')
const validId = v => (typeof v === 'string' && v.trim() && v.trim().length <= 200 && !v.includes('/') ? v.trim() : null)
const bad = error => ({ ok: false, status: 400, error })

function validPhone(v) {
  if (typeof v !== 'string' && typeof v !== 'number') return null
  const d = phoneDigits(v)
  return d.length >= 8 && d.length <= 15 ? d : null
}

function validRange(body) {
  const from = validDate(body.from)
  const to = validDate(body.to)
  if (!from || !to) return { error: 'invalid-date' }
  if (from > to) return { error: 'invalid-range' }
  if (dayNum(to) - dayNum(from) + 1 > QUERY_LIMITS.rangeDays) return { error: 'range-too-long' }
  return { from, to }
}

// customersPage 的相等篩選：只接受這三種（各自單欄位等值查詢）。
function validFilter(f) {
  if (f == null) return { filter: null }
  if (typeof f !== 'object' || Array.isArray(f)) return { error: 'invalid-filter' }
  const keys = Object.keys(f)
  if (keys.length !== 1) return { error: 'invalid-filter' }
  const [k] = keys
  if (k === 'blacklisted' && f[k] === true) return { filter: { field: 'blacklisted', value: true } }
  if (k === 'archived' && typeof f[k] === 'boolean') return { filter: { field: 'archived', value: f[k] } }
  if (k === 'vipTier' && typeof f[k] === 'string' && /^[a-z]{1,20}$/.test(f[k])) return { filter: { field: 'vipTier', value: f[k] } }
  return { error: 'invalid-filter' }
}

// 驗證請求 → { ok:true, kind, perms, params } 或 { ok:false, status, error }。
export function validateQuery(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return bad('invalid-body')
  const { kind } = body
  if (typeof kind !== 'string' || !Object.hasOwn(QUERY_PERMISSIONS, kind)) return bad('unknown-kind')
  const perms = QUERY_PERMISSIONS[kind]
  const ok = params => ({ ok: true, kind, perms, params })
  switch (kind) {
    case 'bookingsByPhone':
    case 'customerByPhone': {
      const phone = validPhone(body.phone)
      return phone ? ok({ phone }) : bad('invalid-phone')
    }
    case 'bookingById': {
      const id = validId(body.id)
      return id ? ok({ id }) : bad('invalid-id')
    }
    case 'bookingsByRange':
    case 'groupsByRange': {
      const r = validRange(body)
      return r.error ? bad(r.error) : ok({ from: r.from, to: r.to })
    }
    case 'customersPage': {
      let limit = QUERY_LIMITS.customersPageDefault
      if (body.limit !== undefined) {
        const n = Number(body.limit)
        if (!Number.isInteger(n) || n < 1) return bad('invalid-limit')
        limit = Math.min(n, QUERY_LIMITS.customersPageMax)
      }
      const f = validFilter(body.filter)
      if (f.error) return bad(f.error)
      let cursor = null
      if (body.cursor != null) {
        const c = body.cursor
        if (typeof c !== 'object' || Array.isArray(c)) return bad('invalid-cursor')
        if (f.filter) {
          if (!Number.isInteger(c.offset) || c.offset < 0 || c.offset >= QUERY_LIMITS.customersFilteredScan) return bad('invalid-cursor')
          cursor = { offset: c.offset }
        } else {
          if (typeof c.updatedAt !== 'string' || c.updatedAt.length > 64 || !validId(c.id)) return bad('invalid-cursor')
          cursor = { updatedAt: c.updatedAt, id: c.id.trim() }
        }
      }
      return ok({ limit, filter: f.filter, cursor })
    }
    case 'customerStats':
      return ok({})
    default:
      return bad('unknown-kind')
  }
}

export function canRunQuery(role, perms, roleCan) {
  return perms.every(p => roleCan(role, p))
}

const docsToList = docs => docs.map(doc => ({ id: doc.id, ...doc.data() }))
const desc = (a, b, k) => String(b[k] || '').localeCompare(String(a[k] || ''))

// 實際執行查詢。FieldPath 注入（firebase-admin 的 FieldPath.documentId()），測試可給假值。
export async function runQuery(db, q, { role, projectForRead, documentIdPath = '__name__' }) {
  const p = q.params
  const projB = d => projectForRead('bookings', d, role)
  const projG = d => projectForRead('groupReservations', d, role)
  switch (q.kind) {
    case 'bookingsByPhone': {
      const col = db.collection('bookings')
      // phoneDigits 由伺服器推導；極舊的訂位可能沒有，再以純數字 phone 補查。
      const [a, b] = await Promise.all([
        col.where('phoneDigits', '==', p.phone).limit(QUERY_LIMITS.bookingsByPhone).get(),
        col.where('phone', '==', p.phone).limit(QUERY_LIMITS.bookingsByPhone).get(),
      ])
      const map = new Map()
      for (const d of [...docsToList(a.docs), ...docsToList(b.docs)]) map.set(String(d.id), d)
      const items = [...map.values()]
        .sort((x, y) => `${y.date || ''} ${y.timeSlot || ''}`.localeCompare(`${x.date || ''} ${x.timeSlot || ''}`))
      const truncated = items.length > QUERY_LIMITS.bookingsByPhone
      return { items: items.slice(0, QUERY_LIMITS.bookingsByPhone).map(projB), truncated }
    }
    case 'bookingById': {
      const snap = await db.collection('bookings').doc(p.id).get()
      return { item: snap.exists ? projB({ id: snap.id, ...snap.data() }) : null }
    }
    case 'bookingsByRange':
    case 'groupsByRange': {
      const name = q.kind === 'bookingsByRange' ? 'bookings' : 'groupReservations'
      const snap = await db.collection(name).where('date', '>=', p.from).where('date', '<=', p.to)
        .orderBy('date').limit(QUERY_LIMITS.rangeDocs + 1).get()
      const list = docsToList(snap.docs)
      const truncated = list.length > QUERY_LIMITS.rangeDocs
      const proj = name === 'bookings' ? projB : projG
      return { items: list.slice(0, QUERY_LIMITS.rangeDocs).map(proj), truncated }
    }
    case 'customerByPhone': {
      const col = db.collection('customers')
      const snap = await col.doc(p.phone).get()
      if (snap.exists) return { item: { id: snap.id, ...snap.data() } }
      const alt = await col.where('phoneDigits', '==', p.phone).limit(1).get()
      return { item: alt.docs.length ? docsToList(alt.docs)[0] : null }
    }
    case 'customersPage': {
      const col = db.collection('customers')
      if (p.filter) {
        // 等值篩選＋排序不同欄位需要複合索引 → 改成只做等值查詢、記憶體排序分頁（黑名單／VIP 本來就少）。
        const snap = await col.where(p.filter.field, '==', p.filter.value).limit(QUERY_LIMITS.customersFilteredScan + 1).get()
        const all = docsToList(snap.docs).sort((a, b) => desc(a, b, 'updatedAt') || desc(a, b, 'id'))
        const offset = p.cursor?.offset || 0
        const items = all.slice(offset, offset + p.limit)
        const end = offset + items.length
        const more = end < Math.min(all.length, QUERY_LIMITS.customersFilteredScan)
        return { items, nextCursor: more ? { offset: end } : null, truncated: all.length > QUERY_LIMITS.customersFilteredScan }
      }
      // updatedAt 每份顧客檔都有（店員推送與線上訂位都會寫）；lastVisit 線上建立的顧客沒有，用它排序會漏人。
      let query = col.orderBy('updatedAt', 'desc').orderBy(documentIdPath, 'desc')
      if (p.cursor) query = query.startAfter(p.cursor.updatedAt, p.cursor.id)
      const snap = await query.limit(p.limit + 1).get()
      const list = docsToList(snap.docs)
      const items = list.slice(0, p.limit)
      const last = items[items.length - 1]
      return { items, nextCursor: list.length > p.limit && last ? { updatedAt: String(last.updatedAt || ''), id: String(last.id) } : null }
    }
    case 'customerStats': {
      const col = db.collection('customers')
      const count = async query => (await query.count().get()).data().count
      const [total, vip, blacklisted, repeatGuests] = await Promise.all([
        count(col),
        count(col.where('vipTier', '!=', 'none')),
        count(col.where('blacklisted', '==', true)),
        count(col.where('visits', '>', 1)),
      ])
      return { stats: { total, vip, blacklisted, repeatGuests } }
    }
    default:
      throw Object.assign(new Error('unknown-kind'), { status: 400 })
  }
}

// POST { kind, ...params } → { ok:true, kind, ...result }
export function createAdminQueryHandler({ db, requireStaff, roleCan, projectForRead, documentIdPath }) {
  return async (req, res) => {
    if (req.method !== 'POST') return res.status(405).json({ ok: false, error: 'method-not-allowed' })
    let staff
    try {
      staff = await requireStaff(req)
    } catch (err) {
      return res.status(err.status || 401).json({ ok: false, error: err.message || 'unauthorized' })
    }
    const q = validateQuery(req.body)
    if (!q.ok) return res.status(q.status).json({ ok: false, error: q.error })
    if (!canRunQuery(staff.role, q.perms, roleCan)) return res.status(403).json({ ok: false, error: 'permission-denied' })
    try {
      const result = await runQuery(db, q, { role: staff.role, projectForRead, documentIdPath })
      return res.json({ ok: true, kind: q.kind, ...result })
    } catch (err) {
      console.error('adminQueryData failed:', q.kind, err?.message)
      return res.status(err.status || 500).json({ ok: false, error: 'query-failed' })
    }
  }
}
