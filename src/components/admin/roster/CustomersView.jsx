import { useState, useMemo, useEffect } from 'react'
import { Card, Input, Modal, Textarea, Select, EmptyState } from '../../ui'
import CustomerDetailModal from './CustomerDetailModal'
import { useConfirm } from '../../ui/Toast'
import { useBooking } from '../../../contexts/BookingContext'
import { useAuth } from '../../../contexts/AuthContext'
import { getNoshowCount, noshowRisk } from '../../../services/bookingService'
import SegmentedControl from '../../ui/SegmentedControl'
import GlyphText from '../../ui/GlyphText'
import { X } from 'lucide-react'
import * as customerService from '../../../services/customerService'
import { editOutOfWindow } from '../../../services/cloudDataService'
import { useCloudQueryAllowed, useCustomerLookup } from '../../../hooks/useCloudHistory'
import {
  fetchCustomersPage, fetchCustomerStats, invalidateRemote, mergeById, queryErrorMessage, rememberFetchedCustomer,
} from '../../../services/remoteHistory'

const PAGE_SIZE = 100

// 雲端分頁篩選（後端只支援單欄位等值）：黑名單／已歸檔用等值篩選，其他分頁抓全部再本機過濾。
export function cloudFilterFor(tab) {
  if (tab === 'blacklist') return { blacklisted: true }
  if (tab === 'archived') return { archived: true }
  return null
}

const VIP_LABEL = { none: '一般', bronze: '銅卡', silver: '銀卡', gold: '金卡' }
const VIP_COLOR = {
  none: 'bg-chicken-brown/10 text-chicken-brown/60',
  bronze: 'bg-amber-200/40 text-amber-700',
  silver: 'bg-slate-200 text-slate-700',
  gold: 'bg-chicken-yellow/30 text-chicken-yellow',
}

// VIP 各等級條件說明（短名顯示於選單，說明放選單下方小字）
const VIP_HELP = {
  none: '一般顧客，無消費門檻。',
  bronze: '銅卡：菇神 / 雞王 / 鹿芝谷累計消費 ≥ NT$10,000。',
  silver: '銀卡：累計消費 ≥ NT$30,000。',
  gold: '金卡：累計消費 ≥ NT$60,000。',
}

const NOTE_MAX = 100 // 過敏 / 備註字數上限

function fmtDate(d) {
  if (!d) return '—'
  return new Date(d).toLocaleDateString('zh-TW', { year: 'numeric', month: '2-digit', day: '2-digit' })
}

export default function CustomersView({ initialQuery, onAddBooking }) {
  const { customers, bookings, updateCustomer, setCustomerBlacklist, setCustomerVip } = useBooking()
  // 編輯顧客檔／VIP／黑名單／歸檔都寫 customers（customer.update）；「新增訂位」寫 bookings（booking.create）。
  // 唯讀角色（kitchen）只看得到顧客與來訪記錄。fail-closed：useAuth() 無 Provider 視為無權。
  const { can } = useAuth() || {}
  const canEditCustomer = !!can?.('customer.update')
  const canAddBooking = !!can?.('booking.create')
  const [query, setQuery] = useState(initialQuery || '')
  const [detail, setDetail] = useState(null)

  // 從他頁（如設定→No-show 查詢）帶入電話時，seed 搜尋框以聚焦該顧客。
  useEffect(() => {
    if (initialQuery) setQuery(initialQuery)
  }, [initialQuery])
  const [filter, setFilter] = useState('all')      // all | repeat | vip | blacklist | archived
  const [editing, setEditing] = useState(null)
  const [editForm, setEditForm] = useState({ notes: '', allergies: '', vipTier: 'none' })
  const [blacklisting, setBlacklisting] = useState(null) // 加黑名單對象（顧客檔；雲端查回的要整份才能收進本機）
  const [blacklistReason, setBlacklistReason] = useState('') // 必填，不預填避免不假思索標記
  const confirm = useConfirm()

  // === 雲端全部顧客（本機只留近 90 天來訪／黑名單／VIP／近期訂位引用的顧客） ===
  const cloudOk = useCloudQueryAllowed('customer.read')
  const filterKey = JSON.stringify(cloudFilterFor(filter))
  const [remote, setRemote] = useState({ filterKey: '', items: [], nextCursor: null, loading: false, error: '', loaded: false })
  const remoteActive = remote.filterKey === filterKey
  const loadPage = async (more = false) => {
    const fk = filterKey
    const cursor = more && remoteActive ? remote.nextCursor : null
    setRemote(r => ({ ...(more && r.filterKey === fk ? r : { items: [], nextCursor: null, loaded: false }), filterKey: fk, loading: true, error: '' }))
    try {
      const page = await fetchCustomersPage({ limit: PAGE_SIZE, cursor, filter: cloudFilterFor(filter) })
      setRemote(r => r.filterKey !== fk ? r : {
        filterKey: fk, items: mergeById(r.items, page.items, 'phone'), nextCursor: page.nextCursor, loading: false, error: '', loaded: true,
      })
    } catch (err) {
      setRemote(r => r.filterKey !== fk ? r : { ...r, loading: false, error: queryErrorMessage(err) })
    }
  }
  // 搜尋完整電話、本機沒有 → 直接向雲端查這支電話
  const phoneLookup = useCustomerLookup(cloudOk ? query.trim() : '', { minDigits: 8 })
  // 編輯過的雲端顧客：本機那份推送後可能被日期窗修剪，畫面改用編輯後的版本
  const [edited, setEdited] = useState({})
  const allCustomers = useMemo(() => {
    const extra = [
      ...(remoteActive ? remote.items : []),
      ...(phoneLookup.remote && phoneLookup.customer ? [phoneLookup.customer] : []),
      ...Object.values(edited),
    ]
    return extra.length ? mergeById(customers, extra, 'phone') : customers
  }, [customers, remoteActive, remote.items, phoneLookup.remote, phoneLookup.customer, edited])

  // 修改顧客檔：本機沒有（雲端查回的窗外顧客）→ editOutOfWindow 先以雲端版收進本機再改（upsert，不會變成新建或刪除）。
  const withLocal = (c, fn) => {
    if (customerService.getByPhone(c.phone)) { fn(); return }
    editOutOfWindow('customers', c, () => { fn() })
    const after = customerService.getByPhone(c.phone)
    if (after) {
      rememberFetchedCustomer(after)
      invalidateRemote(`customerByPhone:${customerService.normalize(c.phone)}`)
      setEdited(m => ({ ...m, [after.phone]: after }))
    }
  }

  // 統計：雲端全部顧客（customerStats）；查不到就用本機並標示
  const [cloudStats, setCloudStats] = useState({ stats: null, error: '' })
  useEffect(() => {
    if (!cloudOk) return undefined
    let alive = true
    fetchCustomerStats()
      .then(stats => { if (alive) setCloudStats({ stats, error: '' }) })
      .catch(err => { if (alive) setCloudStats({ stats: null, error: queryErrorMessage(err) }) })
    return () => { alive = false }
  }, [cloudOk])

  const list = useMemo(() => {
    let out = allCustomers
    if (query.trim()) {
      const q = query.trim().toLowerCase()
      out = out.filter(c =>
        (c.phone || '').includes(q) || (c.name || '').toLowerCase().includes(q)
      )
    }
    // 預設隱藏已歸檔；僅在「已歸檔」分頁顯示
    out = filter === 'archived' ? out.filter(c => c.archived) : out.filter(c => !c.archived)
    if (filter === 'repeat') out = out.filter(c => c.visits > 1)
    if (filter === 'vip') out = out.filter(c => c.vipTier && c.vipTier !== 'none')
    if (filter === 'blacklist') out = out.filter(c => c.blacklisted)
    return [...out].sort((a, b) => (b.lastVisit || '').localeCompare(a.lastVisit || ''))
  }, [allCustomers, query, filter])

  const openEdit = (c) => {
    if (!canEditCustomer) return
    setEditing(c)
    setEditForm({
      notes: c.notes || '',
      allergies: c.allergies || '',
      vipTier: c.vipTier || 'none',
    })
  }

  const saveEdit = () => {
    if (!editing) return
    const target = editing
    withLocal(target, () => {
      updateCustomer(target.phone, editForm)
      if (editForm.vipTier !== target.vipTier) {
        setCustomerVip(target.phone, editForm.vipTier)
      }
    })
    setEditing(null)
  }

  const stats = useMemo(() => {
    const active = customers.filter(c => !c.archived)
    const local = {
      total: active.length,
      repeat: active.filter(c => c.visits > 1).length,
      vip: active.filter(c => c.vipTier && c.vipTier !== 'none').length,
      blacklist: active.filter(c => c.blacklisted).length,
      archived: customers.filter(c => c.archived).length,
    }
    const cs = cloudStats.stats
    if (!cloudOk || !cs) return local
    // 雲端統計含已歸檔（後端只做單欄位計數）；已歸檔數仍用本機
    return { ...local, total: cs.total, repeat: cs.repeatGuests, vip: cs.vip, blacklist: cs.blacklisted }
  }, [customers, cloudOk, cloudStats.stats])
  const statsScope = !cloudOk ? '' : cloudStats.stats ? '雲端全部顧客' : cloudStats.error ? `本機近期顧客（雲端統計失敗：${cloudStats.error}）` : '本機近期顧客（雲端統計載入中…）'

  return (
    <div className="space-y-3">
      {/* 統計 */}
      <div className="grid grid-cols-4 gap-2">
        <Card className="!p-3 text-center"><div className="text-2xl font-bold text-chicken-brown">{stats.total}</div><div className="text-[11px] text-chicken-brown/60">總顧客</div></Card>
        <Card className="!p-3 text-center"><div className="text-2xl font-bold text-chicken-green">{stats.repeat}</div><div className="text-[11px] text-chicken-brown/60">回頭客</div></Card>
        <Card className="!p-3 text-center"><div className="text-2xl font-bold text-chicken-yellow">{stats.vip}</div><div className="text-[11px] text-chicken-brown/60">VIP</div></Card>
        <Card className="!p-3 text-center"><div className="text-2xl font-bold text-chicken-red">{stats.blacklist}</div><div className="text-[11px] text-chicken-brown/60">黑名單</div></Card>
      </div>

      {statsScope && <div className={`-mt-1 text-[11px] ${cloudStats.error ? 'text-chicken-red font-bold' : 'text-chicken-brown/50'}`}>統計範圍：{statsScope}</div>}

      {/* 搜尋 + 過濾 */}
      <div className="flex gap-2 flex-wrap">
        <div className="relative flex-1 min-w-[200px]">
          <input
            type="search"
            placeholder="搜尋姓名 / 電話"
            value={query}
            onChange={e => setQuery(e.target.value)}
            className="input w-full pr-9"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              aria-label="清除搜尋"
              className="absolute right-2 top-1/2 -translate-y-1/2 w-6 h-6 flex items-center justify-center rounded-full text-chicken-brown/50 hover:bg-chicken-brown/10 hover:text-chicken-brown"
            ><X size={14} strokeWidth={2.4} aria-hidden="true" /></button>
          )}
        </div>
        <SegmentedControl size="sm" ariaLabel="顧客篩選" value={filter} onChange={setFilter} options={[
          { key: 'all', label: '全部' },
          { key: 'repeat', label: '回頭客' },
          { key: 'vip', label: 'VIP' },
          { key: 'blacklist', label: '黑名單' },
          { key: 'archived', label: `已歸檔${stats.archived ? ` (${stats.archived})` : ''}` },
        ]} />
      </div>

      {/* 搜尋結果計數 */}
      {query.trim() && (
        <div className="flex items-center gap-2 text-xs text-chicken-brown/70">
          <span>搜尋結果：<span className="font-bold text-chicken-brown">{list.length}</span> 筆</span>
          <button
            type="button"
            onClick={() => setQuery('')}
            className="underline hover:text-chicken-red"
          >清除搜尋</button>
        </div>
      )}

      {/* 本機工作集說明＋雲端全部顧客 */}
      {cloudOk && (
        <div className={`flex items-center gap-2 flex-wrap rounded-xl px-3 py-2 text-xs ${remoteActive && remote.error ? 'bg-chicken-red/10 text-chicken-red font-bold' : 'bg-chicken-brown/5 text-chicken-brown/70'}`}
          role={remoteActive && remote.error ? 'alert' : undefined}>
          <span>
            {remoteActive && remote.loading ? '正在向雲端載入顧客…'
              : remoteActive && remote.error ? `雲端顧客載入失敗：${remote.error}`
                : remoteActive && remote.loaded ? `已載入雲端顧客 ${remote.items.length} 位${remote.nextCursor ? '（還有更多）' : '（已全部載入）'}`
                  : '列表只含本機近期顧客（近 90 天來訪、黑名單、VIP、近期訂位）'}
          </span>
          {phoneLookup.loading && <span role="status">・查雲端這支電話中…</span>}
          {phoneLookup.error && <span className="text-chicken-red font-bold" role="alert">・這支電話雲端查詢失敗：{phoneLookup.error}</span>}
          {!(remoteActive && remote.loading) && (!remoteActive || !remote.loaded || remote.error) && (
            <button type="button" onClick={() => loadPage(false)} className="ml-auto px-3 min-h-[36px] rounded-lg bg-white border border-chicken-brown/15 font-bold text-chicken-brown">
              {remoteActive && remote.error ? '重試' : '查全部顧客'}
            </button>
          )}
          {remoteActive && remote.loaded && remote.nextCursor && !remote.loading && !remote.error && (
            <button type="button" onClick={() => loadPage(true)} className="ml-auto px-3 min-h-[36px] rounded-lg bg-white border border-chicken-brown/15 font-bold text-chicken-brown">
              載入更多
            </button>
          )}
        </div>
      )}

      {/* 列表 */}
      {list.length === 0 ? (
        <EmptyState icon="users" title={query.trim() ? '本機查無符合的顧客' : '尚無顧客資料'}
          hint={query.trim() && cloudOk ? '本機只有近期顧客；輸入完整電話會自動查雲端，或按上方「查全部顧客」' : '客人訂位後會自動建立顧客檔'} />
      ) : (
        // lg 以上 2 欄：寬螢幕單欄時每張卡右半全空、30 筆要捲 5000px（2026-10-30 頁面捲動檢查）
        <div className="grid gap-2 lg:grid-cols-2 items-start">
          {list.map(c => {
            const noshow = getNoshowCount(c.phone)
            const risk = noshowRisk(c.phone)
            // B6：No-show 風險分級徽章樣式（≥3 高風險紅底紅字粗體 / 2 中 / 1 低調）
            const riskBadge =
              risk >= 3 ? 'bg-chicken-red/20 text-chicken-red font-bold'
              : risk === 2 ? 'bg-chicken-red/10 text-chicken-red font-bold'
              : 'text-chicken-red/80'
            return (
              <Card key={c.phone} className={`${c.blacklisted ? 'border-chicken-red/40 !border-2' : ''} ${c.archived ? 'opacity-70' : ''}`}>
                <div className="flex items-start justify-between gap-3">
                  <div className="flex-1 min-w-0 cursor-pointer" onClick={() => setDetail(c)} role="button" tabIndex={0} title="查看來訪記錄">
                    <div className="flex items-baseline gap-2 flex-wrap">
                      <span className="text-base font-bold">{c.name || '未填姓名'}</span>
                      <span className="text-chicken-brown/30 text-xs">▸ 記錄</span>
                      <span className="text-sm text-chicken-brown/60">{c.phone}</span>
                      {c.archived && (
                        <span className="text-[10px] font-bold bg-chicken-brown/10 text-chicken-brown/60 px-2 py-0.5 rounded-full">已歸檔</span>
                      )}
                    </div>
                    <div className="text-xs text-chicken-brown/60 mt-1 flex items-center gap-2 flex-wrap">
                      <span>用餐 {c.visits} 次</span>
                      <span>·</span>
                      <span>累計 {c.totalGuests} 位</span>
                      <span>·</span>
                      <span>最後 {fmtDate(c.lastVisit)}</span>
                      {noshow > 0 && (
                        <span className={`px-2 py-0.5 rounded-full ${riskBadge}`}>
                          no-show ×{noshow}{risk >= 3 ? '（高風險）' : ''}
                        </span>
                      )}
                    </div>
                    <div className="flex gap-1.5 flex-wrap mt-2">
                      <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${VIP_COLOR[c.vipTier || 'none']}`}>
                        {VIP_LABEL[c.vipTier || 'none']}
                      </span>
                      {c.allergies && (
                        <span className="text-[10px] font-bold bg-chicken-red/10 text-chicken-red px-2 py-0.5 rounded-full">
                          {c.allergies}
                        </span>
                      )}
                      {c.blacklisted && (
                        <span className="text-[10px] font-bold bg-chicken-red text-white px-2 py-0.5 rounded-full">黑名單</span>
                      )}
                    </div>
                    {c.notes && <p className="text-xs text-chicken-brown/70 italic mt-2">「{c.notes}」</p>}
                  </div>
                  {/* 動作改橫排：原本 3 顆直疊（卡片被撐到 178px）。第一層只留「編輯」，黑名單／歸檔收進「⋯ 更多」
                      （沿用訂位卡的 details[data-popover]，點外面／按動作／Esc 會自動收，見 utils/popoverDismiss） */}
                  {canEditCustomer && <div className="flex items-start gap-1.5 flex-shrink-0">
                    <button onClick={() => openEdit(c)} className="text-xs px-3 min-h-[44px] bg-chicken-cream rounded-lg font-bold text-chicken-brown">編輯</button>
                    <details data-popover className="relative">
                      <summary aria-label={`${c.name || c.phone} 更多操作`} className="tap cursor-pointer list-none text-xs px-3 min-h-[44px] flex items-center rounded-lg font-bold bg-white border border-chicken-brown/15 text-chicken-brown">⋯ 更多</summary>
                      <div className="absolute right-0 z-20 mt-1 min-w-[160px] bg-white border border-chicken-brown/15 rounded-lg shadow-lg p-1 flex flex-col"
                        onKeyDown={e => { if (e.key === 'Escape') { const el = e.currentTarget.closest('details'); el.open = false; el.querySelector('summary').focus() } }}>
                        <button
                          onClick={async () => {
                            if (c.blacklisted) {
                              const ok = await confirm(`解除 ${c.name} 黑名單？`, { title: '解除黑名單', confirmLabel: '解除' })
                              if (ok) withLocal(c, () => setCustomerBlacklist(c.phone, false))
                            } else {
                              setBlacklistReason('')
                              setBlacklisting(c)
                            }
                          }}
                          className={`text-sm min-h-[44px] px-3 text-left rounded-md font-bold ${c.blacklisted ? 'text-chicken-brown' : 'text-chicken-red'} hover:bg-chicken-brown/5`}
                        >{c.blacklisted ? '解除黑名單' : '加黑名單'}</button>
                        <button
                          onClick={() => withLocal(c, () => updateCustomer(c.phone, { archived: !c.archived }))}
                          className="text-sm min-h-[44px] px-3 text-left rounded-md font-bold text-chicken-brown/70 hover:bg-chicken-brown/5"
                        ><GlyphText size={14} className="!justify-start">{c.archived ? '↩ 取消歸檔' : '歸檔'}</GlyphText></button>
                      </div>
                    </details>
                  </div>}
                </div>
              </Card>
            )
          })}
        </div>
      )}

      {/* 編輯 Modal */}
      <Modal open={!!editing} onClose={() => setEditing(null)}
             title={editing ? `${editing.name} · 顧客檔` : ''}
             footer={
               <>
                 <button onClick={() => setEditing(null)} className="btn-secondary px-4 py-2">取消</button>
                 <button onClick={saveEdit} className="btn-primary px-4 py-2">儲存</button>
               </>
             }
      >
        <div className="space-y-3">
          <div>
            <Select
              label="VIP 等級"
              value={editForm.vipTier}
              onChange={e => setEditForm(f => ({ ...f, vipTier: e.target.value }))}
              options={[
                { value: 'none', label: '一般' },
                { value: 'bronze', label: '銅卡' },
                { value: 'silver', label: '銀卡' },
                { value: 'gold', label: '金卡' },
              ]}
            />
            <p className="text-xs text-chicken-brown/60 mt-1 leading-relaxed">
              {VIP_HELP[editForm.vipTier] || VIP_HELP.none}
            </p>
          </div>
          <div>
            <Input
              label="過敏 / 飲食限制"
              value={editForm.allergies}
              maxLength={NOTE_MAX}
              onChange={e => setEditForm(f => ({ ...f, allergies: e.target.value }))}
              placeholder="例：海鮮、花生、麩質"
            />
            <p className="text-[11px] text-chicken-brown/50 mt-1 text-right">{editForm.allergies.length} / {NOTE_MAX}</p>
          </div>
          <div>
            <Textarea
              label="備註（剪雞肉、銀髮需求、慶生紀念日…）"
              value={editForm.notes}
              maxLength={NOTE_MAX}
              onChange={e => setEditForm(f => ({ ...f, notes: e.target.value }))}
            />
            <p className="text-[11px] text-chicken-brown/50 mt-1 text-right">{editForm.notes.length} / {NOTE_MAX}</p>
          </div>
        </div>
      </Modal>

      {/* 加黑名單 Modal（取代原生 prompt） */}
      <Modal open={!!blacklisting} onClose={() => setBlacklisting(null)}
             title={blacklisting ? `將 ${blacklisting.name} 加入黑名單` : ''}
             footer={
               <>
                 <button onClick={() => setBlacklisting(null)} className="btn-secondary px-4 py-2">取消</button>
                 <button
                   disabled={!blacklistReason.trim()}
                   onClick={() => {
                     if (!blacklistReason.trim()) return
                     if (blacklisting) { const target = blacklisting; const reason = blacklistReason.trim(); withLocal(target, () => setCustomerBlacklist(target.phone, true, reason)) }
                     setBlacklisting(null)
                   }}
                   className={`px-4 py-2 rounded-xl font-bold text-white shadow-md
                     ${blacklistReason.trim() ? 'bg-chicken-red' : 'bg-chicken-red/40 cursor-not-allowed'}`}
                 >確認加入黑名單</button>
               </>
             }
      >
        <p className="text-xs text-chicken-brown/60 mb-2 leading-relaxed">
          黑名單會影響此顧客後續訂位，請務必填寫原因以利日後查核。
        </p>
        <Input
          label="黑名單原因（必填）"
          value={blacklistReason}
          onChange={e => setBlacklistReason(e.target.value)}
          placeholder="例：多次 no-show、惡意騷擾、損壞設備"
        />
      </Modal>

      {/* 顧客詳情 + 來訪記錄 */}
      <CustomerDetailModal
        customer={detail}
        onClose={() => setDetail(null)}
        onAddBooking={canAddBooking ? (c) => { setDetail(null); onAddBooking?.(c) } : undefined}
        onEdit={canEditCustomer ? (c) => { setDetail(null); openEdit(c) } : undefined}
      />
    </div>
  )
}
