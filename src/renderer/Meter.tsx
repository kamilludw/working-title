/** How much of something with an end is used. Turns yellow, then red, towards that end. */
export const Meter = (props: { readonly label: string; readonly percent: number; readonly className?: string }) => (
  <meter
    aria-label={props.label}
    min={0}
    max={100}
    low={75}
    high={90}
    optimum={0}
    value={props.percent}
    className={`meter ${props.className ?? ''}`}
  />
)
