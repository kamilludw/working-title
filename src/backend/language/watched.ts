/** A pattern of the protocol as a regular expression for whole paths. Names that start with a dot are like any other. */
export const globToRegExp = (glob: string): RegExp => {
  let depth = 0
  const source = glob.replace(/\*\*\/|\*\*|[*?{},]|\[!?[^\]]+\]|[\\^$+.()|[\]]/g, (part) => {
    switch (part) {
      case '**/':
        return '(?:.*/)?'
      case '**':
        return '.*'
      case '*':
        return '[^/]*'
      case '?':
        return '[^/]'
      case '{':
        depth++
        return '(?:'
      case '}':
        if (depth === 0) return '\\}'
        depth--
        return ')'
      case ',':
        return depth > 0 ? '|' : ','
      default:
        if (part.length > 1) return part.replace('[!', '[^')
        return `\\${part}`
    }
  })
  try {
    return new RegExp(`^${source}$`)
  } catch {
    // Better to tell a server too much.
    return /^/
  }
}
