interface Fiber {
  readonly type?: unknown
  readonly return?: Fiber | null
  readonly _debugSource?: { readonly fileName?: string; readonly lineNumber?: number } | null
  readonly _debugStack?: { readonly stack?: string } | null
}

/**
 * Runs in the page, on the element that the user picked, so it can't use anything from outside itself. The page can
 * change what it answers.
 */
export async function describeElement(this: Element) {
  const root = this.getRootNode() as Document | ShadowRoot
  const isOnly = (selector: string) => root.querySelectorAll(selector).length === 1

  let selector = ''
  for (let element: Element | null = this; element !== null; element = element.parentElement) {
    const tag = CSS.escape(element.localName)
    const same = [...(element.parentElement?.children ?? [])].filter(
      ({ localName }) => localName === element?.localName,
    )
    const step =
      element.id !== '' && isOnly(`#${CSS.escape(element.id)}`)
        ? `#${CSS.escape(element.id)}`
        : same.length > 1
          ? `${tag}:nth-of-type(${same.indexOf(element) + 1})`
          : tag
    selector = selector === '' ? step : `${step} > ${selector}`
    if (isOnly(selector)) break
  }

  const fiberOf = (element: Element) => {
    const key = Object.keys(element).find((name) => /^__react(?:Fiber|InternalInstance)\$/.test(name))
    return key === undefined ? undefined : (element as unknown as Record<string, Fiber>)[key]
  }
  let rendered: Element | null = this
  while (rendered !== null && !fiberOf(rendered)) rendered = rendered.parentElement
  const made = rendered === null ? undefined : fiberOf(rendered)
  const components: Array<string> = []
  for (let fiber: Fiber | null | undefined = made; fiber && components.length < 3; fiber = fiber.return) {
    // `memo` and `forwardRef` wrap the function in an object.
    const wrapped = fiber.type as { displayName?: string; name?: string; render?: unknown; type?: unknown } | null
    if (wrapped === null || !/^(?:function|object)$/.test(typeof wrapped)) continue
    const inner = (wrapped.render ?? wrapped.type ?? wrapped) as { displayName?: string; name?: string }
    const name = wrapped.displayName ?? inner.displayName ?? inner.name
    if (name) components.push(name)
  }
  // React 19 only has a stack, with lines of what the dev server made of the file. It starts in React itself.
  const source = made?._debugSource
    ? `${made._debugSource.fileName}:${made._debugSource.lineNumber}`
    : (made?._debugStack?.stack ?? '')
        .split('\n')
        .filter((frame) => !/node_modules|\bjsxs?(?:DEV)?\b/.test(frame))
        .map((frame) => /https?:\/\/[^/]+(\/[^\s)?]+?)(?:\?[^\s):]*)?:\d+:\d+/.exec(frame)?.[1])
        .find((path) => path !== undefined)

  // The outline that was under the pointer goes with the next frame.
  await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)))
  return { selector, html: this.outerHTML, components, source }
}
