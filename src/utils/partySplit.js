// 大人／小孩拆分（像 inline 一樣讓店員直接點大人、小孩人數）。
// 🔴 不變量：bookings.guests／waitlist.partySize 永遠 = adults + children，且仍是所有容量／配桌／通知
//    邏輯唯一讀的欄位。adults/children 只是附加資訊，舊單沒有拆分 → 視為 adults=總人數、children=0。
//    其他路徑（客人線上改人數等）可能只改總數不改拆分 → 讀取一律以總數為準、用 children 回推 adults。

// 由總人數＋小孩數得出合法拆分：總數至少 1；小孩 0..總數−1（至少一位大人，全是小孩不合理）。
export function normalizeSplit(total, kids = 0) {
  const t = Math.max(1, Math.floor(Number(total) || 1))
  const c = Math.min(t - 1, Math.max(0, Math.floor(Number(kids) || 0)))
  return { adults: t - c, children: c }
}

// 讀一筆訂位（guests）或候位（partySize）的拆分；沒有拆分的舊資料回 adults=總數、children=0。
export function guestSplit(record) {
  if (!record) return { adults: 0, children: 0 }
  const total = record.guests ?? record.partySize
  return normalizeSplit(total, record.children)
}

// 卡片人數後綴：有小孩才顯示「（大3・小2）」，沒小孩回空字串（不增加雜訊）。
export function splitSuffix(record) {
  const { adults, children } = guestSplit(record)
  return children > 0 ? `（大${adults}・小${children}）` : ''
}

// 帶位時沒選人數（店主 2026-12-26 要求可直接入座）。作法：guests 先以該桌席數計（桌已整張被佔，名額照扣、
// 不會變 0 位而讓線上超賣），另記 guestsUnknown=true；店員補填人數時寫回 false（雲端是 merge，不可用刪欄位表示）。
export const isGuestsUnknown = (record) => record?.guestsUnknown === true

// 真正知道的人數；未填回 0（換桌的容量判斷、提示文字用，不可拿暫記的席數去擋客人換小桌）
export function knownGuests(record) {
  return isGuestsUnknown(record) ? 0 : (Number(record?.guests) || 0)
}

// 給店員看的人數：未填就老實寫，不把暫記的席數當成真的人數
export function guestsLabel(record) {
  return isGuestsUnknown(record) ? '人數未填' : `${record?.guests || 0} 位`
}

// CSV 備註欄：人數未填的單在最前面註明，統計時才分得出哪些人數是暫記的席數
export function csvNoteText(record) {
  return [isGuestsUnknown(record) && '[人數未填，以席數計]', record?.notes?.text].filter(Boolean).join(' ')
}

// 寫入用欄位：有小孩、或原紀錄本來就有拆分（force，要能改回 0）才寫 adults/children；
// 否則回空物件，舊單／只有大人的單維持原本形狀（不平白多出欄位）。
export function splitFields(total, kids, { force = false } = {}) {
  const s = normalizeSplit(total, kids)
  return (s.children > 0 || force) ? s : {}
}

// 有小孩 → 「兒童」標記必須是勾的（店主拍板：不必勾兩次，廚房／外場才看得到徽章）。
// 只會補成 true、絕不自動改回 false；保留 notes 其他鍵，notes 缺席時補成標準形狀 {pet,child,mobility,text}。
// 回傳要寫入的 notes；不需要動時回 undefined（呼叫端維持原值）。
export function forcedChildNotes(record) {
  if (!record || guestSplit(record).children <= 0) return undefined
  const n = record.notes
  if (n && typeof n === 'object' && n.child === true) return undefined
  const base = (n && typeof n === 'object') ? n : { pet: false, child: false, mobility: false, text: typeof n === 'string' ? n : '' }
  return { ...base, child: true }
}
