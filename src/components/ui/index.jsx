import { useId, useRef } from 'react'
import { motion, AnimatePresence } from 'framer-motion'
import Icon from './Icon'
import { SPRING_SHEET } from './springs'
import { useKeyboardInset } from '../../hooks/useKeyboardInset'

// 預設 type="button"：避免包進 <form> 時被當成隱式 submit 誤觸送出；呼叫端仍可傳 type="submit" 覆寫。
export function Button({ variant = 'primary', type = 'button', className = '', children, ...rest }) {
  const cls = variant === 'secondary' ? 'btn-secondary' : variant === 'yellow' ? 'btn-yellow' : 'btn-primary'
  return <button type={type} className={`${cls} ${className}`} {...rest}>{children}</button>
}

export function Card({ className = '', children, ...rest }) {
  return <div className={`card ${className}`} {...rest}>{children}</div>
}

// label 用 htmlFor 綁到 input（id 未傳則以 useId 自動產生）：改善鍵盤/螢幕閱讀器與 getByLabel 測試。
// labelClassName：讓密集版面（現場 iPad 左欄）把 label 壓成 text-xs，不必動全域 .label
export function Input({ label, error, id, className = '', labelClassName = '', ...rest }) {
  const auto = useId()
  const inputId = id || auto
  return (
    <div>
      {label && <label htmlFor={inputId} className={`label ${labelClassName}`}>{label}</label>}
      <input id={inputId} className={`input ${error ? 'border-chicken-red ring-2 ring-chicken-red/30' : ''} ${className}`} {...rest} />
      {error && <p className="text-xs text-chicken-red mt-1">{error}</p>}
    </div>
  )
}

export function Select({ label, options = [], id, className = '', ...rest }) {
  const auto = useId()
  const selectId = id || auto
  return (
    <div>
      {label && <label htmlFor={selectId} className="label">{label}</label>}
      <select id={selectId} className={`input ${className}`} {...rest}>
        {options.map(o => (
          typeof o === 'object'
            ? <option key={o.value} value={o.value}>{o.label}</option>
            : <option key={o} value={o}>{o}</option>
        ))}
      </select>
    </div>
  )
}

export function Textarea({ label, id, className = '', ...rest }) {
  const auto = useId()
  const textareaId = id || auto
  return (
    <div>
      {label && <label htmlFor={textareaId} className="label">{label}</label>}
      <textarea id={textareaId} className={`input min-h-[80px] resize-none ${className}`} {...rest} />
    </div>
  )
}

export function Badge({ color = 'red', children, className = '' }) {
  const map = {
    red: 'bg-chicken-red/10 text-chicken-red',
    yellow: 'bg-chicken-yellow/15 text-chicken-yellow',
    green: 'bg-chicken-green/15 text-chicken-green',
    gray: 'bg-chicken-brown/10 text-chicken-brown',
    brown: 'bg-chicken-brown text-white'
  }
  return <span className={`badge ${map[color] || map.gray} ${className}`}>{children}</span>
}

// size：md（預設，表單）/ lg（詳情頁等資訊較多的表）/ xl（寬表單：lg 以上可排兩欄，例如編輯訂位；
//   sm–lg 之間仍是 max-w-lg，iPad 直向不會撐成一大片）。手機一律全寬 bottom sheet。
// 內容區 overscroll-contain：手機上捲到底不會把捲動「穿透」到底下的頁面（bottom sheet 常見的卡頓感來源）。
// Liquid Glass：面板是浮動玻璃（.lg-float，模糊畫在 ::before）。
//   - 面板本身不捲動、裡層才捲：::before 是 absolute inset:0，若宿主自己捲動，玻璃底會跟著捲走、下半段變透明。
//   - 進場只動 transform（spring）；外層不做 opacity 進場——外層 opacity<1 會變成 backdrop root，
//     面板的模糊在進場時只取得到遮罩、看起來先灰後清。遮罩的淡入放在獨立的子層。退場整層淡出。
const MODAL_WIDTH = {
  md: 'sm:max-w-md',
  lg: 'sm:max-w-lg',
  xl: 'sm:max-w-lg lg:max-w-4xl',
}

// pinFooter：按鈕列釘在面板底部、不跟內容一起捲（長表單用；否則 iPad 橫向確認鈕會掉在捲動區外、看不到），
//   並在螢幕鍵盤打開時整張面板讓到鍵盤上方。
export function Modal({ open, onClose, title, children, footer, size = 'md', pinFooter = false }) {
  const width = MODAL_WIDTH[size] || MODAL_WIDTH.md
  const overlayRef = useRef(null)
  const keyboardInset = useKeyboardInset(overlayRef, { active: open && pinFooter })
  return (
    <AnimatePresence>
      {open && (
        <motion.div
          ref={overlayRef}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.16 }}
          style={keyboardInset ? { paddingBottom: keyboardInset + 8 } : undefined}
          className="fixed inset-0 z-50 flex items-end sm:items-center justify-center p-0 sm:p-4"
          onClick={onClose}
        >
          <motion.div
            aria-hidden="true"
            initial={{ opacity: 0 }} animate={{ opacity: 1 }}
            transition={{ duration: 0.16 }}
            className="absolute inset-0 bg-black/40"
          />
          <motion.div
            initial={{ y: 40, scale: 0.98 }} animate={{ y: 0, scale: 1 }} exit={{ y: 40 }}
            transition={SPRING_SHEET}
            className={`lg-float lg-sheet w-full ${width} rounded-t-[28px] sm:rounded-[28px] max-h-[90vh] phone:max-h-[90dvh] flex flex-col overflow-hidden safe-bottom`}
            style={keyboardInset ? { maxHeight: `calc(100dvh - ${keyboardInset + 24}px)` } : undefined}
            onClick={e => e.stopPropagation()}
          >
            <div className="min-h-0 overflow-y-auto overscroll-contain">
              {title && <div className="px-5 pt-5 pb-2 text-lg font-bold text-chicken-brown">{title}</div>}
              <div className="px-5 py-4">{children}</div>
              {footer && !pinFooter && <div className="px-5 pb-5 pt-2 flex gap-2 justify-end">{footer}</div>}
            </div>
            {footer && pinFooter && (
              <div data-modal-footer className="flex-shrink-0 border-t border-chicken-brown/10 px-5 pb-4 pt-3 flex gap-2 justify-end">{footer}</div>
            )}
          </motion.div>
        </motion.div>
      )}
    </AnimatePresence>
  )
}

export function LoadingScreen({ label = '載入中...' }) {
  return (
    <div className="min-h-screen flex flex-col items-center justify-center bg-chicken-cream">
      <img src="/brand/master-of-chicken-logo-transparent.png" alt="" className="w-20 h-20 object-contain animate-bounce" />
      <p className="mt-4 text-chicken-brown/60 font-bold">{label}</p>
    </div>
  )
}

// 查詢可訂時段時的載入骨架（比 emoji 轉圈更穩定、不跳版）
export function SlotSkeleton({ rows = 2, cols = 3 }) {
  return (
    <div className="mt-4 space-y-4" role="status" aria-live="polite" aria-label="正在查詢可訂時段">
      {Array.from({ length: rows }).map((_, r) => (
        <div key={r}>
          <div className="mb-2 h-3 w-12 rounded bg-chicken-brown/10" />
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {Array.from({ length: cols }).map((_, c) => (
              <div key={c} className="min-h-[58px] animate-pulse rounded-xl border border-chicken-brown/10 bg-chicken-brown/[0.06]" />
            ))}
          </div>
        </div>
      ))}
    </div>
  )
}

// icon：Icon 名稱字串（如 'search'）或自訂節點；預設餐具圖示。
export function EmptyState({ icon = 'utensils', title, hint, action }) {
  return (
    <div className="empty-panel">
      <div className="mb-3 flex justify-center text-chicken-brown/30">{typeof icon === 'string' ? <Icon name={icon} size={32} strokeWidth={1.5} /> : icon}</div>
      <p className="text-chicken-brown font-bold">{title}</p>
      {hint && <p className="text-sm text-chicken-brown/60 mt-1">{hint}</p>}
      {action && <div className="mt-4">{action}</div>}
    </div>
  )
}
