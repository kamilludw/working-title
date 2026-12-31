/** Within an emoji they are part of what is seen. */
const IN_EMOJI = String.raw`(?<=[\p{Extended_Pictographic}\p{Emoji_Modifier}\ufe0f])(?:\ufe0f|\u200d(?=\p{Extended_Pictographic}))`
/** What shows nothing, or only looks like a space. Flags like Scotland's and 1️⃣ have such characters too: those come first. */
const UNSEEN = new RegExp(
  String.raw`(\p{RGI_Emoji_Tag_Sequence}|\p{Emoji_Keycap_Sequence})|(?!\r\n|[ \n\t]|${IN_EMOJI})[\p{Cc}\p{Cf}\p{Z}\p{Default_Ignorable_Code_Point}]`,
  'gv',
)

/** Writes those out, as they can change the order in which a command is shown, or what seems to belong together. */
export const legible = (text: string) =>
  text.replace(UNSEEN, (it, emoji?: string) => emoji ?? `\\u{${it.codePointAt(0)?.toString(16)}}`)

/** Leaves them out, but for unusual spaces. */
export const withoutUnseen = (text: string) =>
  text.replace(UNSEEN, (it, emoji?: string) => emoji ?? (/\p{Z}/u.test(it) ? it : ''))
