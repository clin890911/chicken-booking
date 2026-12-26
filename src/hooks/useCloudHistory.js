// 舊資料隨查（PR3）的 React hooks：本機查不到／本機只有近期時，向雲端補查。
// 只有正式環境（Firebase 已設定）且帳號有對應權限才查；其餘情況等同只看本機（測試、demo 沙盒都不會發請求）。
import { useCallback, useEffect, useMemo, useState } from 'react'
import { useAuth } from '../contexts/AuthContext'
import { useBooking } from '../contexts/BookingContext'
import * as customerService from '../services/customerService'
import {
  fetchBookingsByPhone, fetchCustomerByPhone, invalidateRemote, queryErrorMessage, REMOTE_PHONE_MIN_DIGITS,
} from '../services/remoteHistory'
import { mergeCustomerHistory } from '../utils/customerHistory'
import { hasAuthTokenProvider } from '../services/cloudDataService'

// 電話只留數字（與 customerService.normalize 同口徑；不依賴它，測試常把 customerService 整個 mock 掉）。
const digitsOf = v => String(v || '').replace(/\D/g, '')

// 能不能向雲端查：正式環境＋權限全部具備。useAuth() 沒有 Provider（測試）→ 不查（fail-closed）。
export function useCloudQueryAllowed(...perms) {
  const auth = useAuth()
  if (!auth?.usingFirebase || typeof auth.can !== 'function') return false
  if (!hasAuthTokenProvider()) return false // 還沒注入員工 token 來源（或測試）→ 不查
  return perms.every(p => auth.can(p))
}

// 電話帶顧客檔：本機先查（完全命中或唯一模糊命中）；本機沒有且電話 ≥8 碼 → 停 400ms 後向雲端 customerByPhone。
// 回 { customer, remote, loading, error }；remote=true 代表這份是雲端查回、本機日期窗外的顧客。
// 雲端查到的顧客會被 services/remoteHistory 記住，建立訂位時自動收進本機（不會另建空白顧客檔）。
export function useCustomerLookup(phone, { minDigits = 4 } = {}) {
  const allowed = useCloudQueryAllowed('customer.read')
  const digits = digitsOf(phone)
  const local = useMemo(() => {
    if (!phone || String(phone).length < minDigits) return null
    const c = customerService.getByPhone(phone)
    if (c) return c
    const matches = customerService.search(phone)
    return matches.length === 1 ? matches[0] : null
  }, [phone, minDigits])
  const wantRemote = allowed && !local && digits.length >= REMOTE_PHONE_MIN_DIGITS
  const [state, setState] = useState({ key: '', customer: null, loading: false, error: '' })

  useEffect(() => {
    if (!wantRemote) return undefined
    let alive = true
    setState({ key: digits, customer: null, loading: true, error: '' })
    const t = setTimeout(() => {
      fetchCustomerByPhone(digits)
        .then(c => { if (alive) setState({ key: digits, customer: c, loading: false, error: '' }) })
        .catch(err => { if (alive) setState({ key: digits, customer: null, loading: false, error: queryErrorMessage(err) }) })
    }, 400)
    return () => { alive = false; clearTimeout(t) }
  }, [wantRemote, digits])

  if (local) return { customer: local, remote: false, loading: false, error: '' }
  if (!wantRemote || state.key !== digits) return { customer: null, remote: false, loading: false, error: '' }
  return { customer: state.customer, remote: !!state.customer, loading: state.loading, error: state.error }
}

// 某支電話的完整來訪記錄：本機（日期窗內）＋雲端 bookingsByPhone，依 id 去重、本機優先，最新在前。
// 回 { history, loading, error, truncated, remoteLoaded, reload }。
export function useCustomerHistory(phone, { enabled = true } = {}) {
  const { bookings } = useBooking()
  const allowed = useCloudQueryAllowed('booking.read', 'customer.read')
  const digits = digitsOf(phone)
  const active = enabled && allowed && digits.length >= REMOTE_PHONE_MIN_DIGITS
  const [remote, setRemote] = useState({ key: '', items: [], truncated: false, loading: false, error: '' })
  const [nonce, setNonce] = useState(0)
  // 重試：丟掉這支電話的快取再查一次。
  const reload = useCallback(() => { invalidateRemote(`bookingsByPhone:${digits}`); setNonce(n => n + 1) }, [digits])

  useEffect(() => {
    if (!active) return undefined
    let alive = true
    setRemote(r => ({ ...r, key: digits, loading: true, error: '' }))
    fetchBookingsByPhone(digits)
      .then(res => { if (alive) setRemote({ key: digits, items: res.items, truncated: res.truncated, loading: false, error: '' }) })
      .catch(err => { if (alive) setRemote({ key: digits, items: [], truncated: false, loading: false, error: queryErrorMessage(err) }) })
    return () => { alive = false }
  }, [active, digits, nonce])

  const remoteItems = active && remote.key === digits ? remote.items : []
  const history = useMemo(() => mergeCustomerHistory(bookings, remoteItems, phone), [bookings, remoteItems, phone])
  const mine = active && remote.key === digits
  return {
    history,
    loading: mine ? remote.loading : false,
    error: mine ? remote.error : '',
    truncated: mine ? remote.truncated : false,
    remoteLoaded: mine && !remote.loading && !remote.error,
    reload,
  }
}
