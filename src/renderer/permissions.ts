import type { Permission, Provider } from '../shared/domain.ts'

const EDIT = 'in the project by itself. Asks before it goes further.'
const ABOUT = {
  ask: 'Asks before it changes anything.',
  edit: `Edits files ${EDIT}`,
  full: 'Never asks. It can do anything you can do on this computer.',
}
/** Local models run in Codex, whose sandbox lets commands through that stay in the project. */
const isCodex = (provider: Provider) => provider !== 'claude'

export const aboutPermission = (provider: Provider, permission: Permission) =>
  isCodex(provider) && permission === 'edit' ? `Edits files and runs commands ${EDIT}` : ABOUT[permission]

/** Codex plans with the chat's own permission. */
export const aboutPlanning = (provider: Provider, permission: Permission) =>
  isCodex(provider) && permission !== 'ask'
    ? 'Proposes what to do. It is only told not to change anything yet'
    : 'Proposes what to do, and changes nothing yet'
