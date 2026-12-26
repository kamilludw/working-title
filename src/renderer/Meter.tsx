/** How much of something with an end is used. Turns yellow, then red, towards that end. Empty when nobody knows (`null`). */
export const Meter = (props: {
  readonly label: string
  readonly percent: number | null
  readonly className?: string
}) => {
  const className = `meter ${props.className ?? ''}`
  // Not a meter then, which would be read out as 0%.
  if (props.percent === null) return <span className={`${className} rounded-sm bg-line`} />
  return (
    <meter
      aria-label={props.label}
      min={0}
      max={100}
      low={75}
      high={90}
      optimum={0}
      value={props.percent}
      className={className}
    />
  )
}
