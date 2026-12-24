/** Within an emoji they are part of what is seen. */
const IN_EMOJI = String.raw`(?<=[\p{Extended_Pictographic}\p{Emoji_Modifier}\ufe0f])(?:\ufe0f|\u200d(?=\p{Extended_Pictographic}))`
/** What shows nothing, or only looks like a space. */
const UNSEEN = new RegExp(
  String.raw`(?!\r\n|[ \n\t]|${IN_EMOJI})[\p{Cc}\p{Cf}\p{Z}\p{Default_Ignorable_Code_Point}]`,
  'gu',
)

/** Writes those out, as they can change the order in which a command is shown, or what seems to belong together. */
export const legible = (text: string) => text.replace(UNSEEN, (it) => `\\u{${it.codePointAt(0)?.toString(16)}}`)
