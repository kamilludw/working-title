import { useEffect, useState } from 'react'
import { IconButton } from './Icon.tsx'

export const CopyButton = ({
  disabled = false,
  label,
  text,
}: {
  readonly disabled?: boolean
  readonly label: string
  readonly text: string
}) => {
  const [copied, setCopied] = useState(false)
  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(setCopied, 1_500, false)
    return () => clearTimeout(timer)
  }, [copied])
  return (
    <IconButton
      icon={copied ? 'check' : 'copy'}
      label={copied ? 'Copied' : label}
      disabled={disabled}
      onClick={() => void window.bridge.copy(text).then(() => setCopied(true))}
    />
  )
}
