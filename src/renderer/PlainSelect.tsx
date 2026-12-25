import type { ComponentProps } from 'react'
import { Icon } from './Icon.tsx'

/** A choice in a row of them, without a box. */
export const PlainSelect = ({
  className = '',
  title,
  ...select
}: Omit<ComponentProps<'select'>, 'className'> & {
  readonly 'aria-label': string
  readonly className?: string
}) => (
  <span className={`relative flex items-center has-enabled:hover:text-text ${className}`} title={title}>
    <select
      className="field-sizing-content max-w-48 appearance-none truncate rounded bg-transparent py-1 pr-5"
      {...select}
    />
    <Icon name="chevron" className="pointer-events-none absolute right-0 rotate-90" />
  </span>
)
