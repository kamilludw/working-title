/** What an agent's page is asked. `last` is the highest number that any element of this chat's page has had. */
export type Question =
  | { readonly _tag: 'Read'; readonly last: number }
  | { readonly _tag: 'Scroll'; readonly screen: number }
  /** Null: where the keys go. */
  | { readonly _tag: 'Find'; readonly ref: number | null; readonly to: 'name' | 'show' | 'click' | 'type' }
  /** For what can't be typed into. */
  | { readonly _tag: 'Set'; readonly ref: number; readonly value: string }

export type Told =
  | { readonly _tag: 'Text'; readonly text: string; readonly last: number }
  | { readonly _tag: 'Screen'; readonly screen: number; readonly of: number }
  | {
      readonly _tag: 'Element'
      readonly name: string
      /** Where it is in the window, in CSS pixels. */
      readonly x: number
      readonly y: number
      readonly width: number
      readonly height: number
      /** Its choice or value has to be set. Clicking or typing would open a menu of the system. */
      readonly isPicker: boolean
    }
  /** `quote` is what the page itself says there. */
  | { readonly _tag: 'Problem'; readonly why: string; readonly quote?: string }

interface World {
  /** The numbers that elements have. Theirs until the page goes, so that they are the same in every reading. */
  refs?: Map<number, WeakRef<Element>>
  known?: WeakMap<Element, number>
}

/**
 * Runs in the page, but in a world of its own: the page can't see or change it, only what it finds. It can't use
 * anything from outside itself.
 */
export async function inPage(question: Question): Promise<Told> {
  const USABLE =
    'a[href], button, input:not([type=hidden]), select, textarea, summary, [contenteditable=""], [contenteditable=true], [onclick], [role=button], [role=link], [role=tab], [role=menuitem], [role=menuitemcheckbox], [role=menuitemradio], [role=option], [role=checkbox], [role=radio], [role=switch], [role=combobox], [role=textbox], [role=slider], [role=treeitem]'
  const PICKERS = /^(?:color|date|datetime-local|month|range|time|week)$/
  const LONG = 100
  const world = globalThis as World
  world.refs ??= new Map()
  world.known ??= new WeakMap()
  const { known, refs } = world

  // Frames have classes of their own, so no `instanceof`.
  const isA = <Name extends keyof HTMLElementTagNameMap>(
    element: Element,
    name: Name,
  ): element is HTMLElementTagNameMap[Name] => element.localName === name
  // biome-ignore lint/performance/useDomNodeTextContent: that has what is hidden too.
  const shownIn = (element: Element) => (element as HTMLElement).innerText
  const squeeze = (text: string | null | undefined) => (text ?? '').replace(/\s+/g, ' ').trim()
  const clip = (text: string) => (text.length > LONG ? `${text.slice(0, LONG)}…` : text)
  const styleOf = (element: Element) => (element.ownerDocument.defaultView ?? window).getComputedStyle(element)

  const isPicker = (element: Element) => isA(element, 'select') || (isA(element, 'input') && PICKERS.test(element.type))
  const isField = (element: Element) =>
    isA(element, 'textarea') ||
    (isA(element, 'input') && !/^(?:button|checkbox|file|image|radio|reset|submit)$/.test(element.type)) ||
    (element as HTMLElement).isContentEditable

  const nameOf = (element: Element) => {
    const labelled = (element.getAttribute('aria-labelledby') ?? '')
      .split(/\s+/)
      .map((id) => (id === '' ? '' : squeeze(element.ownerDocument.getElementById(id)?.textContent)))
      .join(' ')
    const labels = 'labels' in element ? [...((element as HTMLInputElement).labels ?? [])] : []
    const own = isField(element) || isA(element, 'select') ? '' : shownIn(element)
    const candidates = [
      element.getAttribute('aria-label'),
      labelled,
      // One around a choice has all the options in it.
      labels.map((label) => squeeze(shownIn(label)).replace(squeeze(shownIn(element)), '')).join(' '),
      own,
      isA(element, 'input') && /^(?:button|reset|submit)$/.test(element.type) ? element.value || element.type : '',
      element.getAttribute('placeholder'),
      element.getAttribute('title'),
      element.querySelector('img[alt]')?.getAttribute('alt'),
      element.querySelector('svg title')?.textContent,
      element.getAttribute('name'),
    ]
    return clip(candidates.map(squeeze).find((text) => text !== '') ?? '')
  }
  const kindOf = (element: Element) => {
    const role = element.getAttribute('role')
    if (role) return role
    if (isA(element, 'a')) return 'link'
    if (isA(element, 'select')) return 'choice'
    if (isA(element, 'summary')) return 'button'
    if (isA(element, 'input')) {
      if (/^(?:button|image|reset|submit)$/.test(element.type)) return 'button'
      return /^(?:text|search)$/.test(element.type) ? 'field' : element.type
    }
    if (isField(element)) return 'field'
    return isA(element, 'button') ? 'button' : 'clickable'
  }
  const stateOf = (element: Element) => {
    const state: Array<string> = []
    if (isA(element, 'select')) {
      const options = [...element.options].map(({ label }) => clip(squeeze(label)))
      state.push(`= “${clip(squeeze(element.selectedOptions[0]?.label))}”`)
      state.push(`of ${options.slice(0, 20).join(' | ')}${options.length > 20 ? ' | …' : ''}`)
    } else if (isA(element, 'input') && /^(?:checkbox|radio)$/.test(element.type)) {
      if (element.checked) state.push('(on)')
    } else if (isField(element) || isPicker(element)) {
      const value = 'value' in element ? String(element.value) : shownIn(element)
      // Never what is in it.
      const isSecret = isA(element, 'input') && element.type === 'password'
      if (value !== '') state.push(isSecret ? '(filled in)' : `= “${clip(squeeze(value))}”`)
    }
    if (element.matches(':disabled, [aria-disabled=true]')) state.push('(disabled)')
    for (const name of ['checked', 'expanded', 'pressed', 'selected'])
      if (element.getAttribute(`aria-${name}`) === 'true') state.push(`(${name})`)
    return state
  }

  const read = (last: number): Told => {
    const lines: Array<string> = []
    let line = ''
    const say = (text: string) => {
      line += line === '' || /\s$/.test(line) ? text.trimStart() : text
    }
    const newLine = () => {
      if (line.trim() !== '') lines.push(line.trimEnd())
      line = ''
    }
    const numberOf = (element: Element) => {
      const before = known.get(element)
      if (before !== undefined) return before
      last++
      known.set(element, last)
      refs.set(last, new WeakRef(element))
      return last
    }
    const isSeen = (element: Element) =>
      element.checkVisibility({ visibilityProperty: true, opacityProperty: true }) ||
      // Drawn by something else that lies over it.
      (isA(element, 'input') && element.checkVisibility({ visibilityProperty: true }))

    const walk = (node: Node, isPointer: boolean) => {
      if (node.nodeType === Node.TEXT_NODE) {
        const text = (node.textContent ?? '').replace(/\s+/g, ' ')
        if (text !== '') say(text)
        return
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return
      const element = node as Element
      if (/^(?:script|style|noscript|template|head)$/.test(element.localName)) return
      const { cursor, display } = styleOf(element)
      // One without a box of its own can still have others in it.
      if (display !== 'contents' && !isSeen(element)) return
      if (isA(element, 'br')) return newLine()
      if (isA(element, 'img'))
        return element.alt === '' ? undefined : say(` (picture “${clip(squeeze(element.alt))}”) `)
      if (isA(element, 'iframe') || isA(element, 'frame' as 'iframe')) {
        newLine()
        const inside = element.contentDocument?.body
        if (inside) walk(inside, false)
        else lines.push('(a frame of another site)')
        return
      }
      const isBlock = !/^(?:inline|contents|table-cell)/.test(display)
      if (isBlock) newLine()
      if (display === 'table-cell' && line !== '') say(' | ')
      if (/^h[1-6]$/.test(element.localName)) say(`${'#'.repeat(Number(element.localName[1]))} `)
      if (isA(element, 'li')) say('- ')
      // Many things that can be clicked only show it with the pointer.
      const usable = element.matches(USABLE) || (cursor === 'pointer' && !isPointer && !isA(element, 'label'))
      const name = usable ? nameOf(element) : ''
      const isWhole =
        usable && (isPicker(element) || isField(element) || (!element.querySelector(USABLE) && name.length <= LONG))
      if (usable) {
        const said = isWhole ? [`“${name}”`, ...stateOf(element)] : stateOf(element)
        say(` ${[`[${numberOf(element)}]`, kindOf(element), ...said].join(' ')} `)
      }
      if (!isWhole) {
        const children = isA(element, 'slot') ? element.assignedNodes() : (element.shadowRoot ?? element).childNodes
        for (const child of children) walk(child, isPointer || cursor === 'pointer')
      }
      if (isBlock) newLine()
    }
    // A picture that is a page of its own has no body.
    walk(document.body ?? document.documentElement, false)
    newLine()
    return { _tag: 'Text', text: lines.join('\n'), last }
  }

  const problem = (why: string) => ({ _tag: 'Problem', why }) as const
  const missing = problem('There is no such element any more. Read the page again.')

  /** The window's corner of the frame that an element is in. */
  const cornerOf = (element: Element) => {
    let [x, y] = [0, 0]
    for (let frame = element.ownerDocument.defaultView?.frameElement; frame; ) {
      const box = frame.getBoundingClientRect()
      x += box.x + frame.clientLeft
      y += box.y + frame.clientTop
      frame = frame.ownerDocument.defaultView?.frameElement
    }
    return { x, y }
  }
  const focused = () => {
    let element = document.activeElement
    for (;;) {
      const inside: Element | null | undefined =
        element?.shadowRoot?.activeElement ??
        (element && isA(element, 'iframe') ? element.contentDocument?.activeElement : null)
      if (!inside) return element
      element = inside
    }
  }
  /** What is on top at a place, through shadow roots. */
  const topAt = (root: DocumentOrShadowRoot, x: number, y: number): Element | null => {
    const top = root.elementFromPoint(x, y)
    return top?.shadowRoot && top.shadowRoot !== root ? (topAt(top.shadowRoot, x, y) ?? top) : top
  }
  const contains = (outer: Element, inner: Element) => {
    for (let node: Node | null = inner; node; node = node.parentNode ?? (node as ShadowRoot).host ?? null)
      if (node === outer) return true
    return false
  }

  const find = async (ref: number | null, to: 'name' | 'show' | 'click' | 'type'): Promise<Told> => {
    const element = ref === null ? focused() : refs.get(ref)?.deref()
    if (!element?.isConnected) return missing
    const name = ref === null && isA(element, 'body') ? '' : nameOf(element)
    if (to !== 'name') element.scrollIntoView({ block: 'center', inline: 'nearest', behavior: 'instant' })
    const box = element.getBoundingClientRect()
    const corner = cornerOf(element)
    const { height, width } = box
    const found = { _tag: 'Element', name, x: corner.x + box.x, y: corner.y + box.y, width, height } as const
    const told = { ...found, isPicker: isPicker(element) }
    if (to === 'name' || to === 'show') return told
    if (element.matches(':disabled')) return problem('It is disabled.')
    if (to === 'type') {
      if (isPicker(element)) return told
      if (!isField(element)) return problem('Nothing can be typed there.')
      const field = element as HTMLInputElement
      if (field.readOnly) return problem('It can only be read.')
      field.focus()
      if (typeof field.select === 'function') field.select()
      else element.ownerDocument.getSelection()?.selectAllChildren(element)
      return told
    }
    let cover: Element | null = null
    // Many a checkbox is drawn by its label, and can't be seen itself.
    const labels = 'labels' in element ? [...((element as HTMLInputElement).labels ?? [])] : []
    for (const target of [element, ...labels]) {
      // A link that goes on in the next line has two boxes, with nothing in the middle.
      const area = [...target.getClientRects()].find((one) => one.width > 0 && one.height > 0)
      if (!area) continue
      const top = topAt(element.ownerDocument, area.x + area.width / 2, area.y + area.height / 2)
      const { height, width } = area
      if (top && (contains(target, top) || contains(top, target)))
        return { ...told, x: corner.x + area.x, y: corner.y + area.y, width, height }
      cover ??= top
    }
    if (!cover) return problem('It can’t be seen now.')
    return { ...problem('Something else is over it.'), quote: `${kindOf(cover)} “${nameOf(cover)}”` }
  }

  const set = (ref: number, value: string): Told => {
    const element = refs.get(ref)?.deref()
    if (!element?.isConnected) return missing
    if (isA(element, 'select')) {
      const wanted = squeeze(value).toLowerCase()
      const option = [...element.options].find(
        (one) => squeeze(one.label).toLowerCase() === wanted || one.value === value,
      )
      if (!option) return problem(`It has no “${clip(value)}”.`)
      element.value = option.value
    } else {
      ;(element as HTMLInputElement).value = value
      if ((element as HTMLInputElement).value !== value)
        return problem(`It didn’t take “${clip(value)}”. A date is written as 2026-12-31, a time as 09:30.`)
    }
    for (const type of ['input', 'change']) element.dispatchEvent(new Event(type, { bubbles: true }))
    return { _tag: 'Element', name: nameOf(element), x: 0, y: 0, width: 0, height: 0, isPicker: true }
  }

  switch (question._tag) {
    case 'Read':
      return read(question.last)
    case 'Find':
      return await find(question.ref, question.to)
    case 'Set':
      return set(question.ref, question.value)
    case 'Scroll': {
      const page = document.scrollingElement ?? document.documentElement
      const of = Math.max(1, Math.ceil(page.scrollHeight / innerHeight))
      if (question.screen >= 0) page.scrollTo({ top: question.screen * innerHeight, behavior: 'instant' })
      return { _tag: 'Screen', screen: Math.floor((page.scrollTop + innerHeight / 2) / innerHeight) + 1, of }
    }
  }
}

/** Also runs in the page: waits until it stops changing, but not for long. */
export function quiet(calm: number, longest: number) {
  return new Promise<void>((resolve) => {
    let timer = setTimeout(done, calm)
    const changes = new MutationObserver(() => {
      clearTimeout(timer)
      timer = setTimeout(done, calm)
    })
    function done() {
      changes.disconnect()
      resolve()
    }
    changes.observe(document, { childList: true, subtree: true, attributes: true, characterData: true })
    setTimeout(done, longest)
  })
}
