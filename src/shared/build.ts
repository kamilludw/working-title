import { version } from '../../package.json'

/** The commit it was built from, such as `0dd301f, 24 Dec`. Set by the build. */
declare const __COMMIT__: string

export const VERSION = `${version} · ${__COMMIT__}`
