import { useId } from 'react'

export const Switch = (props: {
  readonly label: string
  readonly title?: string
  readonly checked: boolean
  readonly disabled: boolean
  readonly onChange: (checked: boolean) => void
}) => (
  <label className="flex items-center gap-1.5 has-enabled:hover:text-text" title={props.title}>
    {props.label}
    <input
      type="checkbox"
      // biome-ignore lint/a11y/useAriaPropsForRole: the checkbox says it itself.
      role="switch"
      checked={props.checked}
      disabled={props.disabled}
      className="h-4 w-7 appearance-none rounded-full bg-muted/50 p-0.5 transition-colors before:block before:size-3 before:rounded-full before:bg-white before:shadow-sm before:transition-transform checked:bg-accent checked:before:translate-x-3 disabled:opacity-50"
      onChange={(event) => props.onChange(event.target.checked)}
    />
  </label>
)

/** A switch with more than two positions. */
export const Segments = (props: {
  readonly label: string
  readonly options: ReadonlyArray<{ readonly id: string; readonly name: string }>
  readonly value: string | null
  readonly disabled: boolean
  readonly onChange: (id: string) => void
}) => {
  const name = useId()
  return (
    <fieldset
      disabled={props.disabled}
      // As round as one line can be, also with two.
      className="flex flex-wrap rounded-[14px] bg-line p-0.5 disabled:opacity-50"
    >
      <legend className="sr-only">{props.label}</legend>
      {props.options.map((option) => (
        <label
          key={option.id}
          className="relative rounded-full px-2 transition-colors has-checked:bg-bg has-checked:text-text has-checked:shadow-sm has-focus-visible:outline-2 has-focus-visible:outline-accent"
        >
          <input
            type="radio"
            name={name}
            className="sr-only"
            checked={option.id === props.value}
            onChange={() => props.onChange(option.id)}
          />
          {option.name}
        </label>
      ))}
    </fieldset>
  )
}
