/** With a digit and a letter, so that it is no date and no word. Not a part of a longer word, path, address or UUID. */
const HASH = /(?<![\w./\\@#=%-])(?=[a-f]{0,39}\d)(?=\d{0,39}[a-f])[0-9a-f]{7,40}(?![\w/\\@=%^~-]|\.+\w)/

/** A text in pieces: every second one may be the hash of a commit. */
export const splitAtHashes = (text: string) => text.split(new RegExp(`(${HASH.source})`))

export const hashesIn = (text: string) => [...new Set(text.match(new RegExp(HASH, 'g')))]
