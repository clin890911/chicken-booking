// 記憶體 Firestore（只做 syncWindow／adminQuery／siteAssets 用到的子集）：
// collection().doc().get()/create()、where/orderBy/limit/startAfter/get、count().get()、db.getAll()。
// 語意貼近 Firestore：where／orderBy 的欄位不存在（或 != 遇到 null）的文件不會出現在結果。
// calls 記錄每次查詢，供測試斷言「沒窗口時完全不走查詢路徑」。
export function createQueryDb(initial = {}) {
  const store = new Map() // name -> Map(id -> data)
  for (const [name, docs] of Object.entries(initial)) {
    store.set(name, new Map(Object.entries(docs).map(([id, d]) => [id, structuredClone(d)])))
  }
  const calls = []
  const col = name => { if (!store.has(name)) store.set(name, new Map()); return store.get(name) }
  const snapOf = (name, id) => {
    const has = col(name).has(id)
    return { id, exists: has, data: () => (has ? structuredClone(col(name).get(id)) : undefined) }
  }
  const docRef = (name, id) => ({
    path: `${name}/${id}`, name, id,
    get: async () => { calls.push({ type: 'doc.get', name, id }); return snapOf(name, id) },
    create: async data => {
      if (col(name).has(id)) throw Object.assign(new Error('6 ALREADY_EXISTS'), { code: 6 })
      col(name).set(id, data)
    },
  })
  const val = (doc, id, field) => (field === '__name__' ? id : doc[field])
  const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
  const matches = (doc, id, { field, op, value }) => {
    const v = val(doc, id, field)
    if (v === undefined) return false
    switch (op) {
      case '==': return v === value
      case '!=': return v !== null && v !== value
      case '>=': return v >= value
      case '<=': return v <= value
      case '>': return v > value
      case '<': return v < value
      default: throw new Error('unsupported op ' + op)
    }
  }
  const query = (name, state = { wheres: [], orders: [], lim: null, after: null }) => {
    const run = () => {
      let rows = [...col(name).entries()].filter(([id, d]) => state.wheres.every(w => matches(d, id, w)))
      rows = rows.filter(([id, d]) => state.orders.every(o => val(d, id, o.field) !== undefined))
      const orders = state.orders.length ? state.orders : [{ field: '__name__', dir: 'asc' }]
      const ord = (x, y) => {
        for (const o of orders) {
          const c = cmp(val(x[1], x[0], o.field), val(y[1], y[0], o.field))
          if (c) return o.dir === 'desc' ? -c : c
        }
        return cmp(x[0], y[0])
      }
      rows.sort(ord)
      if (state.after) {
        rows = rows.filter(([id, d]) => {
          for (let i = 0; i < state.after.length; i++) {
            const o = orders[i]
            const c = cmp(val(d, id, o.field), state.after[i])
            const signed = o.dir === 'desc' ? -c : c
            if (signed !== 0) return signed > 0
          }
          return false
        })
      }
      if (state.lim != null) rows = rows.slice(0, state.lim)
      return rows
    }
    const next = patch => query(name, { ...state, ...patch })
    return {
      where: (field, op, value) => next({ wheres: [...state.wheres, { field, op, value }] }),
      orderBy: (field, dir = 'asc') => next({ orders: [...state.orders, { field: typeof field === 'string' ? field : '__name__', dir }] }),
      limit: n => next({ lim: n }),
      startAfter: (...vals) => next({ after: vals }),
      get: async () => {
        calls.push({ type: 'query', name, wheres: state.wheres, orders: state.orders, lim: state.lim })
        return { docs: run().map(([id]) => snapOf(name, id)) }
      },
      count: () => ({
        get: async () => {
          calls.push({ type: 'count', name, wheres: state.wheres })
          const n = run().length
          return { data: () => ({ count: n }) }
        },
      }),
    }
  }
  const db = {
    collection: name => ({ ...query(name), doc: id => docRef(name, String(id)) }),
    getAll: async (...refs) => { calls.push({ type: 'getAll', ids: refs.map(r => r.path) }); return refs.map(r => snapOf(r.name, r.id)) },
  }
  const listCollection = async name => {
    calls.push({ type: 'listCollection', name })
    return [...col(name).entries()].sort((a, b) => cmp(a[0], b[0])).map(([id, d]) => ({ id, ...structuredClone(d) }))
  }
  return { db, store, calls, listCollection }
}

export function fakeRes() {
  return {
    code: 200, headers: {}, body: undefined, ended: false,
    status(n) { this.code = n; return this },
    json(b) { this.body = b; return this },
    send(b) { this.body = b; return this },
    end() { this.ended = true; return this },
    set(h) { Object.assign(this.headers, h); return this },
  }
}
