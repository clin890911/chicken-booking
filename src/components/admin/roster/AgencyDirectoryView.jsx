import { useMemo, useState } from 'react'
import { useBooking } from '../../../contexts/BookingContext'
import { useAuth } from '../../../contexts/AuthContext'
import { isReadOnlyRole, canExportData } from '../../../utils/seatingPerms'
import { useToast } from '../../ui/Toast'
import { Modal, Input, Textarea, Button, EmptyState } from '../../ui'
import AgencyDetailModal from './AgencyDetailModal'
import GlyphText from '../../ui/GlyphText'
import { Flag } from 'lucide-react'
import { useCloudQueryAllowed } from '../../../hooks/useCloudHistory'
import { fetchGroupsRange, invalidateRemote, mergeById, queryErrorMessage, HISTORY_EPOCH } from '../../../services/remoteHistory'
import { computeWindow, addDays } from '../../../utils/syncWindow'

// 旅行社 / 導遊名冊 + 即時彙算歷史 + 貢獻排名（依業績）
export default function AgencyDirectoryView({ onGoPlanning }) {
  const { agencies, guides, groupReservations: localGroups, addAgency, updateAgency, archiveAgency, addGuide, updateGuide, archiveGuide } = useBooking()
  const { can } = useAuth()
  const toast = useToast()
  const editable = can('agency.manage')

  const [query, setQuery] = useState('')
  const [detail, setDetail] = useState(null) // { agency, rank }
  const [agencyModal, setAgencyModal] = useState(null) // { mode:'add'|'edit', data }
  const [guideModal, setGuideModal] = useState(null)    // { agencyId, data }

  // 本機只留近 90 天起的團單（日期窗）：累計預設只算近 90 天；「載入全部歷史」向雲端補查更早的團單。
  const cloudOk = useCloudQueryAllowed('group.read')
  const [full, setFull] = useState({ loading: false, error: '', items: null })
  const loadAll = async () => {
    const to = addDays(computeWindow().groupReservations, -1)
    setFull({ loading: true, error: '', items: null })
    try {
      const r = await fetchGroupsRange(HISTORY_EPOCH, to)
      setFull({ loading: false, error: '', items: r.items, truncated: r.truncated })
    } catch (err) {
      invalidateRemote('groupsByRange:')
      setFull({ loading: false, error: queryErrorMessage(err), items: null })
    }
  }
  const groupReservations = useMemo(
    () => (full.items?.length ? mergeById(localGroups, full.items) : localGroups),
    [localGroups, full.items])
  const scopeLabel = !cloudOk ? '' : full.items ? '全部歷史' : '近 90 天'

  // 即時彙算每家旅行社（排除取消團；一律用 agencyId 關聯）
  const statsByAgency = useMemo(() => {
    const m = {}
    groupReservations.filter(g => g.status !== 'cancelled' && g.agencyId).forEach(g => {
      const s = m[g.agencyId] || { visits: 0, totalGuests: 0, totalSpend: 0, lastVisit: '', history: [] }
      s.visits += 1
      s.totalGuests += Number(g.counts?.total) || 0
      s.totalSpend += Number(g.spend) || 0
      if ((g.date || '') > s.lastVisit) s.lastVisit = g.date
      s.history.push(g)
      m[g.agencyId] = s
    })
    Object.values(m).forEach(s => s.history.sort((a, b) => (b.date || '').localeCompare(a.date || '')))
    return m
  }, [groupReservations])

  const visibleAgencies = useMemo(() => {
    const q = query.trim().toLowerCase()
    return agencies
      .filter(a => !a.archived)
      .filter(a => !q || (a.name || '').toLowerCase().includes(q) || (a.phone || '').includes(q))
      .sort((a, b) => (statsByAgency[b.id]?.totalSpend || 0) - (statsByAgency[a.id]?.totalSpend || 0))
  }, [agencies, query, statsByAgency])

  const guidesByAgency = (agencyId) => guides.filter(g => !g.archived && g.agencyId === agencyId)

  const saveAgency = () => {
    const d = agencyModal.data
    if (!d.name?.trim()) return toast.error('請填旅行社名稱')
    if (agencyModal.mode === 'add') { addAgency(d); toast.success('已新增旅行社') }
    else { updateAgency(d.id, d); toast.success('已更新') }
    setAgencyModal(null)
  }
  const saveGuide = () => {
    const d = guideModal.data
    if (!d.name?.trim()) return toast.error('請填導遊姓名')
    if (d.id) { updateGuide(d.id, d); toast.success('已更新導遊') }
    else { addGuide({ ...d, agencyId: guideModal.agencyId }); toast.success('已新增導遊') }
    setGuideModal(null)
  }

  return (
    <div className="space-y-3">
      <div className="flex gap-2 items-center">
        <input
          value={query} onChange={e => setQuery(e.target.value)}
          placeholder="搜尋旅行社名稱 / 電話"
          className="input flex-1"
        />
        {editable && (
          <Button onClick={() => setAgencyModal({ mode: 'add', data: { name: '', phone: '', contactName: '', lineId: '', note: '' } })}>
            新增旅行社
          </Button>
        )}
      </div>

      {cloudOk && (
        <div className={`flex items-center gap-2 flex-wrap rounded-xl px-3 py-2 text-xs ${full.error ? 'bg-chicken-red/10 text-chicken-red font-bold' : 'bg-chicken-brown/5 text-chicken-brown/70'}`}
          role={full.error ? 'alert' : undefined}>
          <span>
            {full.items
              ? `來訪／累計／業績為全部歷史（${HISTORY_EPOCH} 起）${full.truncated ? '・資料量達上限，可能不完整' : ''}`
              : full.loading ? '正在向雲端載入全部團單歷史…'
                : full.error ? `全部歷史載入失敗：${full.error}（目前只算近 90 天）`
                  : '來訪／累計／業績只算近 90 天（本機只保留近期團單）'}
          </span>
          {!full.items && !full.loading && (
            <button type="button" onClick={loadAll} className="ml-auto px-3 min-h-[36px] rounded-lg bg-white border border-chicken-brown/15 font-bold text-chicken-brown">
              {full.error ? '重試' : '載入更早團單'}
            </button>
          )}
        </div>
      )}

      {visibleAgencies.length === 0 ? (
        <EmptyState icon="building" title="尚無旅行社" hint={editable ? '點右上「新增旅行社」建立名冊' : ''} />
      ) : (
        // lg 以上 2 欄（2026-10-30 頁面捲動檢查：單欄時卡片右半全空）
        <div className="grid gap-3 lg:grid-cols-2 items-start">
        {visibleAgencies.map((a, idx) => {
          const s = statsByAgency[a.id] || { visits: 0, totalGuests: 0, totalSpend: 0, lastVisit: '', history: [] }
          return (
            <div key={a.id} className="bg-white rounded-xl border border-chicken-brown/10 p-4">
              <div className="flex items-start justify-between gap-2 flex-wrap">
                <div>
                  <div className="font-bold text-chicken-brown">
                    {idx < 3 && <span className={`inline-flex items-center justify-center w-5 h-5 rounded-full text-[11px] font-bold mr-1.5 align-[-3px] ${idx === 0 ? 'bg-chicken-yellow text-white' : 'bg-chicken-brown/10 text-chicken-brown/70'}`}>{idx + 1}</span>}
                    {a.name}
                  </div>
                  <div className="text-xs text-chicken-brown/60 mt-0.5">
                    {a.phone || '—'}{a.contactName ? ` · 窗口 ${a.contactName}` : ''}{a.lineId ? ` · LINE ${a.lineId}` : ''}
                  </div>
                </div>
                {editable && (
                  <div className="flex gap-1.5">
                    {/* 觸控 ≥44px（原本 py-1 只有約 28px） */}
                    <button onClick={() => setAgencyModal({ mode: 'edit', data: { ...a } })} className="tap text-xs px-3 min-h-[44px] rounded-lg border border-chicken-brown/10 text-chicken-brown font-bold">編輯</button>
                    <button onClick={() => { if (confirm(`封存旅行社「${a.name}」？歷史保留。`)) { archiveAgency(a.id); toast.success('已封存') } }} className="tap text-xs px-3 min-h-[44px] rounded-lg border border-chicken-brown/10 text-chicken-brown/60 font-bold">封存</button>
                  </div>
                )}
              </div>

              <div className="mt-2 flex flex-wrap gap-1.5 text-[11px] font-bold">
                {scopeLabel && <span className="px-2 py-0.5 rounded-full border border-chicken-brown/15 text-chicken-brown/60">{scopeLabel}</span>}
                <span className="px-2 py-0.5 rounded-full bg-chicken-brown/10 text-chicken-brown">來訪 {s.visits} 團</span>
                <span className="px-2 py-0.5 rounded-full bg-sky-100 text-sky-700">累計 {s.totalGuests} 人</span>
                <span className="px-2 py-0.5 rounded-full bg-chicken-green/15 text-chicken-green">業績 ${s.totalSpend.toLocaleString()}</span>
                {s.lastVisit && <span className="px-2 py-0.5 rounded-full bg-chicken-yellow/15 text-chicken-yellow">最近 {s.lastVisit}</span>}
              </div>

              {/* 導遊 */}
              <div className="mt-3">
                <div className="flex items-center justify-between">
                  <div className="text-xs font-bold text-chicken-brown/60">導遊</div>
                  {editable && (
                    <button onClick={() => setGuideModal({ agencyId: a.id, data: { name: '', phone: '', lineId: '', note: '' } })} className="text-xs text-chicken-red font-bold">＋ 導遊</button>
                  )}
                </div>
                <div className="mt-1 flex flex-wrap gap-1.5">
                  {guidesByAgency(a.id).length === 0 && <span className="text-xs text-chicken-brown/40">尚無導遊</span>}
                  {guidesByAgency(a.id).map(g => (
                    <button key={g.id} onClick={() => editable && setGuideModal({ agencyId: a.id, data: { ...g } })}
                      className="text-xs px-2.5 py-1 rounded-full bg-chicken-cream border border-chicken-brown/10 text-chicken-brown font-bold">
                      <GlyphText icon={Flag} size={12} strokeWidth={2.4} className="!gap-1">{g.name}{g.phone ? `（${g.phone}）` : ''}</GlyphText>
                    </button>
                  ))}
                </div>
              </div>

              <button onClick={() => setDetail({ agency: a, rank: idx })} className="mt-3 text-xs text-chicken-red font-bold underline">
                查看詳情與來訪記錄（{s.history.length}）
              </button>
            </div>
          )
        })}
        </div>
      )}

      {/* 旅行社 新增/編輯 */}
      <Modal open={!!agencyModal} onClose={() => setAgencyModal(null)}
        title={agencyModal?.mode === 'edit' ? '編輯旅行社' : '新增旅行社'}
        footer={<><Button variant="secondary" onClick={() => setAgencyModal(null)}>取消</Button><Button onClick={saveAgency}>儲存</Button></>}>
        {agencyModal && (
          <div className="space-y-3">
            <Input label="旅行社名稱" value={agencyModal.data.name} onChange={e => setAgencyModal(m => ({ ...m, data: { ...m.data, name: e.target.value } }))} />
            <Input label="電話" value={agencyModal.data.phone} onChange={e => setAgencyModal(m => ({ ...m, data: { ...m.data, phone: e.target.value } }))} />
            <Input label="聯絡窗口" value={agencyModal.data.contactName} onChange={e => setAgencyModal(m => ({ ...m, data: { ...m.data, contactName: e.target.value } }))} />
            <Input label="LINE ID" value={agencyModal.data.lineId} onChange={e => setAgencyModal(m => ({ ...m, data: { ...m.data, lineId: e.target.value } }))} />
            <Textarea label="備註" value={agencyModal.data.note} onChange={e => setAgencyModal(m => ({ ...m, data: { ...m.data, note: e.target.value } }))} />
          </div>
        )}
      </Modal>

      {/* 導遊 新增/編輯 */}
      <Modal open={!!guideModal} onClose={() => setGuideModal(null)}
        title={guideModal?.data?.id ? '編輯導遊' : '新增導遊'}
        footer={<>
          {guideModal?.data?.id && (
            <Button variant="secondary" onClick={() => { if (confirm('封存此導遊？')) { archiveGuide(guideModal.data.id); setGuideModal(null) } }}>封存</Button>
          )}
          <Button variant="secondary" onClick={() => setGuideModal(null)}>取消</Button>
          <Button onClick={saveGuide}>儲存</Button>
        </>}>
        {guideModal && (
          <div className="space-y-3">
            <Input label="導遊姓名" value={guideModal.data.name} onChange={e => setGuideModal(m => ({ ...m, data: { ...m.data, name: e.target.value } }))} />
            <Input label="電話" value={guideModal.data.phone} onChange={e => setGuideModal(m => ({ ...m, data: { ...m.data, phone: e.target.value } }))} />
            <Input label="LINE ID" value={guideModal.data.lineId} onChange={e => setGuideModal(m => ({ ...m, data: { ...m.data, lineId: e.target.value } }))} />
            <Textarea label="備註" value={guideModal.data.note} onChange={e => setGuideModal(m => ({ ...m, data: { ...m.data, note: e.target.value } }))} />
          </div>
        )}
      </Modal>

      {detail && (
        <AgencyDetailModal
          agency={detail.agency}
          rank={detail.rank}
          stats={statsByAgency[detail.agency.id]}
          guides={guidesByAgency(detail.agency.id)}
          onClose={() => setDetail(null)}
          onGoPlanning={isReadOnlyRole(can) ? undefined : () => { setDetail(null); onGoPlanning?.() }}
          canExport={canExportData(can)}
          onEdit={editable ? (a) => { setDetail(null); setAgencyModal({ mode: 'edit', data: { ...a } }) } : undefined}
        />
      )}
    </div>
  )
}
