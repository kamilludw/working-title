/** What the right-click menu of a project or chat can offer. */
export const ITEM_ACTIONS = {
  rename: 'Rename',
  pin: 'Pin',
  unpin: 'Unpin',
  unread: 'Mark as Unread',
  followUp: 'Follow Up…',
  fork: 'Fork with Another Model…',
  archive: 'Archive',
  unarchive: 'Bring Back',
  export: 'Export…',
}
export type ItemAction = keyof typeof ITEM_ACTIONS
