import type { ContextMenuParams, MenuItemConstructorOptions } from 'electron'

export type Clicked = Pick<ContextMenuParams, 'dictionarySuggestions' | 'isEditable' | 'linkURL' | 'selectionText'> & {
  readonly editFlags: Pick<ContextMenuParams['editFlags'], 'canCut' | 'canCopy' | 'canPaste'>
}

/** Links that open in the user's own apps. */
export const isOutside = (url: string) => /^(https?:\/\/|mailto:)/.test(url)

/** The right-click menu of text: only what can be done there, and empty when that is nothing. */
export const textMenuOf = (
  { dictionarySuggestions, editFlags, isEditable, linkURL, selectionText }: Clicked,
  act: {
    readonly cut: () => void
    readonly copy: () => void
    readonly paste: () => void
    readonly replaceMisspelling: (word: string) => void
    readonly copyLink: (url: string) => void
  },
): Array<MenuItemConstructorOptions> => {
  const words = isEditable ? dictionarySuggestions.slice(0, 5) : []
  return [
    ...words.map((word) => ({ label: word, click: () => act.replaceMisspelling(word) })),
    ...(words.length > 0 ? [{ type: 'separator' } as const] : []),
    ...(isEditable && editFlags.canCut ? [{ label: 'Cut', click: act.cut }] : []),
    ...(editFlags.canCopy && (isEditable || selectionText.trim() !== '') ? [{ label: 'Copy', click: act.copy }] : []),
    ...(isEditable && editFlags.canPaste ? [{ label: 'Paste', click: act.paste }] : []),
    ...(isOutside(linkURL) ? [{ label: 'Copy Link', click: () => act.copyLink(linkURL) }] : []),
  ]
}
