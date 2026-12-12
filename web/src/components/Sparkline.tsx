/**
 * Mini trend under a wall card: the cell's primary number over the last few snapshots.
 *
 * Deliberately not a chart: no axes, no labels, no hover — at card size the shape is the message
 * ("steady", "climbing", "it fell off a cliff at 03:00"). The numbers already sit in the blocks above
 * it, so this only draws the line.
 *
 * Geometry is a fixed viewBox stretched to the card width (`preserveAspectRatio="none"`) with
 * `vector-effect="non-scaling-stroke"`, so the stroke stays 1.5px at every column count.
 */
export function Sparkline({
  values,
  className = '',
  height = 22,
  label,
  domain,
}: {
  /** Oldest first; fewer than 2 points draw nothing */
  values: number[]
  className?: string
  height?: number
  /** Screen-reader text (the visual is `aria-hidden`): "17, 18, 21" is noise, "from x to y" is not */
  label?: string
  /** Fixed vertical range. Without one the line fills the height, which turns a 0.2% wobble into a
   *  dramatic curve — pass `{min: 0, max: 100}` for anything with a natural ceiling like a percentage. */
  domain?: { min: number; max: number }
}) {
  if (!values || values.length < 2) return null
  const min = domain ? domain.min : Math.min(...values)
  const max = domain ? domain.max : Math.max(...values)
  const span = max - min || 1
  const step = 100 / (values.length - 1)
  const points = values.map((value, i) => {
    // 2px of padding top and bottom keeps the extremes off the edge
    const clamped = Math.min(max, Math.max(min, value))
    const y = 2 + (1 - (clamped - min) / span) * (height - 4)
    return `${(i * step).toFixed(2)},${y.toFixed(2)}`
  })
  const line = `M${points.join(' L')}`
  const area = `${line} L100,${height} L0,${height} Z`
  return (
    <svg
      className={`block w-full ${className}`}
      viewBox={`0 0 100 ${height}`}
      preserveAspectRatio="none"
      height={height}
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      focusable="false"
    >
      <path d={area} fill="currentColor" opacity={0.1} />
      <path
        d={line}
        fill="none"
        stroke="currentColor"
        strokeWidth={1.5}
        strokeLinecap="round"
        strokeLinejoin="round"
        vectorEffect="non-scaling-stroke"
        opacity={0.85}
      />
    </svg>
  )
}

export default Sparkline
