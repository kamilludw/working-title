import { useEffect, useState } from 'react'
import { IconButton } from './Icon.tsx'

const htmlOf = async (text: string, { ticketAddress }: Formatting) => {
  // Loaded apart from the page, which starts faster without it.
  const { formatted } = await import('./formatted.ts')
  return formatted(text, ticketAddress)
}
/** For Markdown, which other apps then get formatted too. Keys of tickets become links where they have an address. */
interface Formatting {
  readonly ticketAddress?: string | undefined
}

export const CopyButton = ({
  disabled = false,
  formatting,
  label,
  text,
}: {
  readonly disabled?: boolean
  readonly label: string
  readonly text: string
  /** Only text goes without it. */
  readonly formatting?: Formatting | false
}) => {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(setCopied, 1_500, false)
    return () => clearTimeout(timer)
  }, [copied])
  const copy = async () => {
    // When it can't be formatted, the text goes alone.
    const html = formatting ? await htmlOf(text, formatting).catch(() => null) : null
    await window.bridge.copy(text, html)
    setCopied(true)
  }
  return (
    <IconButton
      icon={copied ? 'check' : 'copy'}
      label={copied ? 'Copied' : label}
      disabled={disabled}
      onClick={() => void copy()}
    />
  )
}
