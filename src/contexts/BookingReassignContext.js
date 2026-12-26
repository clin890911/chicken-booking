import { createContext } from 'react'

// 編輯入口遍布訂位卡、詳情、現場與排位頁，統一交由 AdminPage 分流到正確日期。
export const BookingReassignContext = createContext(null)
