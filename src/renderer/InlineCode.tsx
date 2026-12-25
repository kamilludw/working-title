/** Text from an agent that isn't Markdown, but often names code between backticks. */
export const InlineCode = ({ text }: { readonly text: string }) =>
  // Every second part is what the group caught.
  text.split(/(?<!`)`([^`\n]+)`(?!`)/).map((part, at) =>
    at % 2 === 1 ? (
      <code key={at} className="rounded bg-line/50 px-1 font-mono text-[0.9em]">
        {part}
      </code>
    ) : (
      part
    ),
  )
