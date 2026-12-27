import { type KeyboardEvent, type MouseEvent, type PointerEvent, useEffect, useId, useRef, useState } from 'react'
import type { Account, AccountId, Model, Provider } from '../shared/domain.ts'
import { type Family, families } from './families.ts'
import { Icon } from './Icon.tsx'
import { ProviderIcon } from './ProviderIcon.tsx'

const ITEM = 'flex w-full items-center gap-4 rounded px-2 py-1 text-left whitespace-nowrap outline-none! focus:bg-line'

/** Long enough to cross other families on the way to a version. */
const HOVER_DELAY = 150
/** The focus follows the pointer, and the focused family is the open one. */
const focusIt = ({ currentTarget }: PointerEvent<HTMLElement>) => currentTarget.focus({ preventScroll: true })
/** A key held down too long must not choose anything. */
const ignoreHeldEnter = (event: KeyboardEvent) => event.repeat && event.key === 'Enter' && event.preventDefault()
const openVersions = (family: Element) =>
  family.parentElement?.querySelector<HTMLElement>(':scope > [role=menu] button')?.focus()

const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
  ignoreHeldEnter(event)
  const item = event.target as HTMLElement
  const step = { ArrowDown: 1, ArrowUp: -1 }[event.key]
  if (step) {
    const all = [...event.currentTarget.querySelectorAll<HTMLElement>('[data-family]')]
    const items = all.includes(item) ? all : [...(item.parentElement?.querySelectorAll('button') ?? [])]
    items.at((items.indexOf(item) + step) % items.length)?.focus()
  } else if (event.key === 'ArrowRight') openVersions(item)
  else if (event.key === 'ArrowLeft') item.closest('.anchor')?.querySelector<HTMLElement>('[data-family]')?.focus()
  else if (event.key === 'Tab') return event.currentTarget.hidePopover()
  else return
  event.preventDefault()
}

const FamilyItem = ({
  family: { name, versions },
  current,
  onPick,
}: {
  readonly family: Family
  readonly current: string | null
  readonly onPick: (model: Model) => void
}) => {
  const hover = useRef<ReturnType<typeof setTimeout>>(undefined)
  const chosen = versions.find(({ model }) => model.id === current)
  const [first] = versions
  // Nothing to choose from.
  const only = versions.length === 1 && first?.version === null ? first.model : null
  return (
    <div className="group anchor">
      <button
        type="button"
        role="menuitem"
        tabIndex={-1}
        data-family
        data-current={chosen !== undefined}
        aria-haspopup={only ? undefined : 'menu'}
        className={`${ITEM} group-focus-within:bg-line`}
        onPointerEnter={({ currentTarget }) => {
          hover.current = setTimeout(() => currentTarget.focus({ preventScroll: true }), HOVER_DELAY)
        }}
        onPointerLeave={() => clearTimeout(hover.current)}
        onClick={({ currentTarget }: MouseEvent) => (only ? onPick(only) : openVersions(currentTarget))}
      >
        <span className={`flex-1 ${chosen ? 'text-accent' : ''}`}>{name}</span>
        <span className="flex items-center gap-1 text-muted">
          {chosen?.version} {!only && <Icon name="chevron" />}
        </span>
      </button>
      {!only && (
        <div role="menu" aria-label={name} className="menu flyout hidden group-focus-within:block">
          {versions.map(({ model, version }) => (
            <button
              key={model.id}
              type="button"
              role="menuitemradio"
              tabIndex={-1}
              aria-checked={model.id === current}
              className={`${ITEM} aria-checked:text-accent`}
              onPointerEnter={focusIt}
              onClick={() => onPick(model)}
            >
              {version ?? model.name}
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

/** Family first, then its versions to the side. */
export const ModelMenu = (props: {
  readonly provider: Provider
  readonly account: AccountId
  readonly current: string | null
  readonly label: string
  /** Stays readable when the label is cut off. */
  readonly mark?: string
  readonly disabled: boolean
  /** `note` says why there are no models. */
  readonly lists: ReadonlyArray<{
    readonly account: Account
    readonly name: string
    readonly models: ReadonlyArray<Model>
    readonly note: string | null
    readonly isLoading: boolean
  }>
  readonly onOpen: () => void
  readonly onPick: (account: Account, model: Model) => void
}) => {
  const id = useId()
  const menu = useRef<HTMLDivElement>(null)
  /** What has the focus until the model in use is there. */
  const standIn = useRef<HTMLElement | null>(null)
  const focusCurrent = () => {
    const find = (selector: string) => menu.current?.querySelector<HTMLElement>(selector) ?? null
    const current = find('[data-current=true]')
    standIn.current = current ? null : find('[data-family]')
    ;(current ?? standIn.current)?.focus()
  }
  // A new model would move the others away from under the pointer, just before the click.
  const [held, setHeld] = useState<typeof props.lists | null>(null)
  const lists =
    held?.map((list) =>
      list.isLoading ? (props.lists.find(({ account }) => account.id === list.account.id) ?? list) : list,
    ) ?? props.lists
  // The lists may arrive while the menu is already open, and the one with the model in use last.
  useEffect(() => {
    if (!menu.current?.matches(':popover-open')) return
    const { activeElement } = document
    if (activeElement === standIn.current || !menu.current.contains(activeElement)) focusCurrent()
  })
  return (
    <>
      <button
        type="button"
        popoverTarget={id}
        aria-haspopup="menu"
        aria-label={`Model: ${props.label}${props.mark ? ` ${props.mark}` : ''}`}
        title="Which agent and model answer the next message"
        disabled={props.disabled}
        className="flex items-center gap-2 rounded py-1 enabled:hover:text-text"
        onKeyDown={ignoreHeldEnter}
      >
        <ProviderIcon provider={props.provider} />
        <span className="max-w-60 truncate">{props.label}</span>
        {props.mark && <span className="shrink-0 whitespace-nowrap">{props.mark}</span>}
        <Icon name="chevron" className="rotate-90" />
      </button>
      <div
        ref={menu}
        id={id}
        popover="auto"
        role="menu"
        aria-label="Model"
        className="menu dropdown"
        onKeyDown={onKeyDown}
        onToggle={({ newState }) => {
          setHeld(null)
          if (newState !== 'open') return
          focusCurrent()
          props.onOpen()
        }}
        onPointerEnter={() => setHeld(props.lists)}
        onPointerLeave={() => setHeld(null)}
      >
        {lists.map(({ account, models, name, note }) => (
          // biome-ignore lint/a11y/useSemanticElements: a fieldset is for forms.
          <div key={account.id} role="group" aria-label={name} className="not-first:mt-2">
            <div className="flex items-center gap-2 px-2 py-1 text-muted">
              <ProviderIcon provider={account.provider} />
              <span aria-hidden className="max-w-60 truncate">
                {name}
              </span>
            </div>
            {families(models).map((family) => (
              <FamilyItem
                key={family.name}
                family={family}
                current={account.id === props.account ? props.current : null}
                onPick={(model) => {
                  menu.current?.hidePopover()
                  props.onPick(account, model)
                }}
              />
            ))}
            {note !== null && <p className="max-w-60 px-2 py-1 wrap-anywhere text-muted">{note}</p>}
          </div>
        ))}
      </div>
    </>
  )
}
