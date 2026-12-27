/** A block of code. Its language isn't shown. */
export const BLOCK =
  /^[ \t>*+\-\d.)]*(?<fence>~{3,}|`{3,}(?=[^`\n]*$)).*(?<code>(?:\n.*)*?)(?:\n[ \t>]*\k<fence>[`~]*[ \t]*$|(?![\s\S]))/
/** Code in a line. */
export const CODE = /(?<!`)(?<ticks>`+)(?!`)(?:.|\n(?![ \t]*\n))*?(?<!`)\k<ticks>(?!`)/
/**
 * From the root, the home folder, or with an ending that isn't only a number, as in `(see section 2.1)`. What is in
 * parentheses belongs to it. Not right after a name or a bracket, as in `handlers[name](event, this.state)`: that is code,
 * unless the bracket ends another link.
 */
export const PATH =
  /\]\((?<!(?:[^\W_]_*|\]|\?\.|(?<!(?<!\w)\[[^[\]\n]*\]\((?:[^()\n]|\([^()\n]*\))*?)\))\[[^[\]\n]*\]\()(?<path>(?:file:\/\/)?(?:~?\/|(?=[^()<>\n]*\.\d*[a-zA-Z]\w*(?:[:#][\w:,-]*)?\)))\S(?:[^()<>\n]|\([^()<>\n]*\))*)\)/
const PARTS = new RegExp([BLOCK, CODE, PATH].map(({ source }) => source).join('|'), 'gm')
/** `(/a "the title")`, a link as it should be. */
const TITLED = /^\S+\s+(?:"[^"]*"|'[^']*'|\([^()]*\))\s*$/

/** For Markdown, a space ends an address. Agents forget that for the files of a folder such as `My work`. */
export const markSpacedPaths = (text: string): string =>
  /\]\([^\n]* /.test(text)
    ? text.replace(PARTS, (found, ...more) => {
        const { path } = more.at(-1) as Partial<Record<string, string>>
        return path === undefined || !/\s/.test(path.trim()) || TITLED.test(path) ? found : `](<${path.trim()}>)`
      })
    : text
