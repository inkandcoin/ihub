// ihub brand mark SVG icon.
//
// 为什么不用 <img src="/favicon.svg">：
//   <img> 里的 @media (prefers-color-scheme: dark) 只跟随操作系统外观，不跟随 ihub 自己的
//   <html data-theme="dark|light"> 开关——当系统是浅色而应用是暗色时，图标会错用浅色配色。
//   内联 SVG 通过 design.css / theme-light.css 的 --brand-* 令牌实时跟随应用主题切换。

export function BrandMark({ className = '' }: { className?: string }) {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden="true"
      className={`ui-brand-mark ${className}`.trim()}
    >
      <rect x="1" y="1" width="22" height="22" rx="5.5" fill="var(--brand-plate)" />
      <rect
        x="1.6"
        y="1.6"
        width="20.8"
        height="20.8"
        rx="4.9"
        stroke="var(--brand-rim)"
        strokeWidth="1.2"
      />
      <g transform="translate(0.48 0.48) scale(0.96)">
        <rect x="9.1" y="11.1" width="5.8" height="9.4" rx="1.8" fill="var(--brand-pillar)" />
        <circle cx="12" cy="6.4" r="2.9" fill="var(--brand-coin)" />
      </g>
    </svg>
  )
}
