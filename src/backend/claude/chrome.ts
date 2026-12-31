import type { PermissionUpdate } from '@anthropic-ai/claude-agent-sdk/core'
import type { Grant } from '../../shared/domain.ts'
import { purposeOf } from '../legible.ts'

/** The server of Claude's own tools for the user's Chrome. */
export const CHROME = 'claude-in-chrome'
const PREFIX = `mcp__${CHROME}__`

/** Never for a stranger's code, whose files Claude reads: Chrome is signed in as the user. */
export const mayUseChrome = (grants: ReadonlyArray<Grant>, isStrange = false) => !isStrange && grants.includes('chrome')

/** These know of no page yet, so Claude would ask for an empty tab too. */
export const TABS = ['tabs_context_mcp', 'tabs_create_mcp'].map((tool) => PREFIX + tool)

/** What a rule for a site is called. */
export const SITE = 'ClaudeInChromeDomain'
/** The site that Claude asks for, from the rule it suggests: only that says where a click goes. */
export const siteIn = (suggestions: ReadonlyArray<PermissionUpdate> = []) => {
  const rules = suggestions.flatMap((update) => (update.type === 'addRules' ? update.rules : []))
  const sites = rules.flatMap(({ ruleContent, toolName }) => (toolName === SITE && ruleContent ? [ruleContent] : []))
  return sites.length > 0 ? sites.join(' and ') : null
}

const isText = (value: unknown): value is string => typeof value === 'string' && value !== ''
/** The address, if the call has nothing else that the user should see. */
export const onlyUrl = ({ url, ...rest }: Readonly<Record<string, unknown>>) =>
  isText(url) && Object.keys(rest).every((key) => key === 'tabId' || key === 'newTab') ? url : null

/** A call to Chrome in a few words. Null for any other. */
export const chromeStep = (name: string, input: Readonly<Record<string, unknown>>) => {
  if (!name.startsWith(PREFIX)) return null
  const tool = name.slice(PREFIX.length)
  const page = isText(input.url) ? input.url.replace(/^https?:\/\//, '') : undefined
  const said = [page, input.action_summary, tool === 'computer' && input.action].find(isText)
  return `Chrome · ${purposeOf(said) || tool}`
}
