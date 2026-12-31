import { PROVIDER_NAMES } from '../shared/domain.ts'
import { addDays } from '../shared/report.ts'
import { type Health, type Installed, PATIENCE } from '../shared/rpc/health.ts'
import { dayOf } from '../shared/usage.ts'

const number = new Intl.NumberFormat('en', { maximumFractionDigits: 1 })
export const sizeOf = (bytes: number) =>
  bytes < 1e6
    ? `${Math.ceil(bytes / 1e3)} KB`
    : bytes < 1e9
      ? `${number.format(bytes / 1e6)} MB`
      : `${number.format(bytes / 1e9)} GB`

const dates = new Intl.DateTimeFormat('en-GB', { day: 'numeric', month: 'short' })

export interface HealthRow {
  readonly name: string
  readonly value: string
  /** What to do about it, if anything is wrong. */
  readonly advice: string | null
}

const ofTool = (name: string, tool: Installed): HealthRow => {
  switch (tool._tag) {
    case 'Found': {
      const tested = tool.tested === undefined ? '' : `, tested with ${tool.tested}`
      return { name, value: `${tool.version}${tested} · ${tool.path}`, advice: null }
    }
    case 'TooOld':
      return {
        name,
        value: `${tool.version} · ${tool.path}`,
        advice: `Too old. Update it to ${tool.minimum} or newer.`,
      }
    case 'Broken':
      return tool.isSlow
        ? { name, value: tool.path, advice: `It did not answer within ${PATIENCE} seconds. Check again.` }
        : { name, value: tool.path, advice: `It does not start. ${tool.install}` }
    case 'Missing':
      return { name, value: 'Not found', advice: tool.install }
  }
}
const GITHUB: Record<NonNullable<Health['gitHub']>, Omit<HealthRow, 'name'>> = {
  signedIn: { value: 'Signed in', advice: null },
  signedOut: { value: 'Not signed in', advice: 'Run gh auth login in a terminal.' },
  unknown: { value: 'Unknown', advice: 'gh could not check the login. Are you online?' },
}

const WAIT =
  'It takes versions the minute they come out. To wait three days, run npm config set min-release-age=3 in a terminal.'
const ofNpm = ({ installed, takesNewest }: NonNullable<Health['npm']>): HealthRow => {
  const row = ofTool('npm', installed)
  return { ...row, advice: row.advice ?? (takesNewest ? WAIT : null) }
}
const NO_TIMEOUT: HealthRow = {
  name: 'timeout',
  value: 'Not found',
  advice: 'Agents often start commands with it, but macOS has none. Run brew install coreutils in a terminal.',
}

const ofBackups = ({ bytes, count, newest }: Health['backups'], now: Date): HealthRow => {
  const name = 'Backups'
  if (count === 0) return { name, value: 'None', advice: null }
  const size = `${count} · ${sizeOf(bytes)}`
  if (newest === null) return { name, value: size, advice: null }
  return {
    name,
    value: `${size} · newest ${dates.format(new Date(`${newest}T12:00`))}`,
    advice:
      newest < dayOf(addDays(now, -3))
        ? 'Too old. A new one is made within minutes of a start; if not, the log says why.'
        : null,
  }
}

/** What the page shows and the report has. */
export const healthRows = (health: Health, now = new Date()): ReadonlyArray<HealthRow> => {
  const { backups, running } = health
  return [
    { name: 'Hearthside', value: health.app, advice: null },
    { name: 'Electron', value: health.electron, advice: null },
    ...health.agents.map(({ installed, provider }) => ofTool(PROVIDER_NAMES[provider], installed)),
    ofTool('git', health.git),
    ofTool('gh', health.gh),
    ...(health.gitHub === null ? [] : [{ name: 'GitHub', ...GITHUB[health.gitHub] }]),
    ...(health.npm === null ? [] : [ofNpm(health.npm)]),
    ...(health.hasTimeout ? [] : [NO_TIMEOUT]),
    {
      name: 'Language servers',
      value: health.languages.map(({ name, server, wanted }) => `${name}: ${server ?? `no ${wanted}`}`).join(' · '),
      advice: null,
    },
    {
      name: 'Login shell',
      value: health.shell,
      advice: health.shellAnswered
        ? null
        : 'It has not told your environment, so what is on your PATH may be missing. Check again in a minute.',
    },
    { name: 'Database', value: sizeOf(health.database), advice: null },
    { name: 'Images', value: sizeOf(health.images), advice: null },
    ofBackups(backups, now),
    { name: 'Running', value: `Agents: ${running.agents} · Terminals: ${running.terminals}`, advice: null },
  ]
}

export const reportOf = (health: Health, now?: Date) =>
  healthRows(health, now)
    .map(({ advice, name, value }) => `${name}: ${value}${advice === null ? '' : ` (${advice})`}`)
    .join('\n')
