/** Options that `npm install` takes in the same sense. Others, such as `--prefix` or `--workspace`, change where it works. */
const SWITCHES =
  'allow-scripts|audit|bin-links|dangerously-allow-all-scripts|engine-strict|force|foreground-scripts|fund|ignore-scripts|legacy-peer-deps|offline|prefer-offline|prefer-online|progress|quiet|silent|strict-allow-scripts|strict-peer-deps'
const OPTION = `--(?:no-)?(?:${SWITCHES})(?:=(?:true|false))?|--(?:include|loglevel|omit|registry)[= ][\\w:/.@-]+|-[dqs]+`
const NPM_CI = new RegExp(`^\\s*npm ci((?: +(?:${OPTION})(?= |&|$))*) *(?:&&\\s*(\\S[\\s\\S]*))?$`)

/** The options of a setup command that begins with a plain `npm ci`, and what comes after it. Null for any other. */
export const npmCiIn = (command: string) => {
  const [found, options = '', rest = null] = NPM_CI.exec(command.trimEnd()) ?? []
  return found === undefined ? null : { options: options.trim(), rest }
}
