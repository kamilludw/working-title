import type { ContextMenuParams, MenuItemConstructorOptions } from 'electron'

export type Clicked = Pick<
  ContextMenuParams,
  'dictionarySuggestions' | 'isEditable' | 'linkURL' | 'misspelledWord' | 'selectionText'
> & {
  readonly editFlags: Pick<ContextMenuParams['editFlags'], 'canCut' | 'canCopy' | 'canPaste' | 'canSelectAll'>
  readonly isTerminal: boolean
  /** Whether the selection begins in a chat. */
  readonly isInChat: boolean
}

/** Links that open in the user's own apps. */
export const isOutside = (url: string) => /^(https?:\/\/|mailto:)/.test(url)

/** The right-click menu of text: only what can be done there, and empty when that is nothing. */
export const textMenuOf = (
  clicked: Clicked,
  act: {
    readonly cut: () => void
    readonly copy: () => void
    readonly paste: () => void
    readonly selectAll: () => void
    readonly quote: () => void
    readonly replaceMisspelling: (word: string) => void
    readonly learnSpelling: (word: string) => void
    readonly openLink: (url: string) => void
    readonly copyLink: (url: string) => void
    /** Null where the system has no dictionary to show. */
    readonly lookUp: (() => void) | null
  },
  /** The keys of Quote, for the menu. */
  quoteKeys: string | null = null,
): Array<MenuItemConstructorOptions> => {
  const { dictionarySuggestions, editFlags, isEditable, isInChat, isTerminal, linkURL, misspelledWord } = clicked
  const isField = isEditable && !isTerminal
  const isSelected = clicked.selectionText.trim() !== ''
  const isText = !isEditable && isSelected
  const groups: ReadonlyArray<ReadonlyArray<MenuItemConstructorOptions | false>> = [
    isField && misspelledWord !== ''
      ? [
          ...dictionarySuggestions
            .slice(0, 5)
            .map((word) => ({ label: word, click: () => act.replaceMisspelling(word) })),
          { label: 'Learn Spelling', click: () => act.learnSpelling(misspelledWord) },
        ]
      : [],
    [
      isField && editFlags.canCut && { label: 'Cut', accelerator: 'CmdOrCtrl+X', click: act.cut },
      editFlags.canCopy && (isEditable || isSelected) && { label: 'Copy', accelerator: 'CmdOrCtrl+C', click: act.copy },
      isText && isInChat && { label: 'Quote', ...(quoteKeys !== null && { accelerator: quoteKeys }), click: act.quote },
      isEditable && editFlags.canPaste && { label: 'Paste', accelerator: 'CmdOrCtrl+V', click: act.paste },
      isField && editFlags.canSelectAll && { label: 'Select All', accelerator: 'CmdOrCtrl+A', click: act.selectAll },
    ],
    isOutside(linkURL)
      ? [
          { label: 'Open Link', click: () => act.openLink(linkURL) },
          { label: 'Copy Link', click: () => act.copyLink(linkURL) },
        ]
      : [],
    [isText && act.lookUp !== null && { label: 'Look Up', click: act.lookUp }],
  ]
  return groups
    .map((group) => group.filter((item) => item !== false))
    .filter((group) => group.length > 0)
    .flatMap((group, at) => (at === 0 ? group : [{ type: 'separator' } as const, ...group]))
}
