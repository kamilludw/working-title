/** What its own app is told by a line like `::git-stage{cwd="/a"}`. Others, like a review's `::code-comment`, say something. */
const DIRECTIVE =
  /(^```.*?^```)|^::(?:browser-complete|page-preview|created-thread|git-[a-z-]+)\{[^\n]*\}[ \t]*(?:\n+|$)/gms

export const withoutDirectives = (text: string) =>
  text.replace(DIRECTIVE, (_, code: string | undefined) => code ?? '').trimEnd()
