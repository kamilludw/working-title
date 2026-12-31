import { RegistryContext, useAtom, useAtomSet } from '@effect/atom-react'
import { Cause, Effect } from 'effect'
import { Atom } from 'effect/reactivity'
import { type RefObject, useContext, useEffect, useRef, useState } from 'react'
import { flushSync } from 'react-dom'
import { PROVIDER_NAMES, type SideAnswer, type Thread, type ThreadId } from '../shared/domain.ts'
import { asksHere } from './askFrom.ts'
import { Backend } from './backend.ts'
import { messageOf } from './call.ts'
import { useAppCommands } from './commands.ts'
import { IconButton } from './Icon.tsx'
import { once } from './once.ts'
import { Prose } from './Prose.tsx'
import { withLines } from './review.ts'
import { forgetSelection, selectedNow } from './selection.ts'
import { revealChatAtom } from './ui.ts'

interface Side {
  readonly typed: string
  /** The lines of a diff that it was opened with, by what stands for them in a question. */
  readonly lines: Readonly<Record<string, string>>
  /** What was answered before the newest question, oldest first. */
  readonly earlier: ReadonlyArray<SideAnswer>
  readonly asked: {
    readonly question: string
    readonly outcome: 'waiting' | { readonly answer: string } | { readonly why: string }
  } | null
}
const NOTHING: Side = { typed: '', lines: {}, earlier: [], asked: null }

/** What a chat's agent is asked beside the conversation. Null while that is closed. Gone after a restart. */
const sideAtom = Atom.family((_: ThreadId) => Atom.make<Side | null>(null).pipe(Atom.keepAlive))

/** Another chat may have written them. */
const NOT_KNOWN = 'If the reason isn’t in this conversation, say so.'

/** One at a time: the next question calls off the one before. */
const askAtom = Atom.family((threadId: ThreadId) =>
  Backend.runtime
    .fn((question: string, get) => {
      const { asked, earlier: before, lines } = get(sideAtom(threadId)) ?? NOTHING
      const isAnswered = asked !== null && typeof asked.outcome === 'object' && 'answer' in asked.outcome
      const earlier = isAnswered
        ? [...before, { question: withLines(asked.question, lines), answer: asked.outcome.answer }]
        : before
      const tell = (outcome: NonNullable<Side['asked']>['outcome']) =>
        get.set(sideAtom(threadId), {
          // The user may type the next one already.
          ...(get(sideAtom(threadId)) ?? NOTHING),
          earlier,
          asked: { question, outcome },
        })
      tell('waiting')
      const full = withLines(question, lines)
      const payload = { threadId, question: full === question ? full : `${full}\n\n${NOT_KNOWN}`, earlier }
      return Backend.use((client) => client('AskSide', payload)).pipe(
        Effect.matchCause({
          onSuccess: (answer) => tell({ answer }),
          onFailure: (cause) => Cause.hasInterruptsOnly(cause) || tell({ why: messageOf(cause) }),
        }),
      )
    })
    .pipe(Atom.keepAlive),
)

const FIELD = 'Ask on the side'
/** Opens the questions of a chat with lines of a diff, for the user to say what about them. */
export const useAskAbout = () => {
  const registry = useContext(RegistryContext)
  return (threadId: ThreadId, place: string, quote: string) => {
    // Drawn at once, or what is typed next would get lost until the field has the focus.
    flushSync(() => {
      registry.update(sideAtom(threadId), (side) => {
        const { typed, ...now } = side ?? NOTHING
        const before = typed === '' || /\s$/.test(typed) ? typed : `${typed} `
        return { ...now, typed: `${before}${place} `, lines: { ...now.lines, [place]: quote } }
      })
      registry.set(revealChatAtom, undefined)
    })
    const field = document.querySelector<HTMLTextAreaElement>(`textarea[aria-label="${FIELD}"]`)
    field?.focus()
    field?.setSelectionRange(field.value.length, field.value.length)
  }
}

/** What the user selected, as a quote to ask about. */
const quoted = (text: string) => {
  if (text === '') return ''
  return `“${text.length > 500 ? `${text.slice(0, 500).toWellFormed()}…` : text}” `
}

export interface SideQuestions {
  readonly side: Side | null
  readonly field: RefObject<HTMLTextAreaElement | null>
  readonly type: (typed: string) => void
  /** Asks it, or without a text only gives room to type one. */
  readonly ask: (question: string) => void
  readonly close: () => void
}

/** Questions beside the conversation of a chat, and the shortcut for them. */
export const useSideQuestions = (threadId: ThreadId): SideQuestions => {
  const [side, setSide] = useAtom(sideAtom(threadId))
  const run = useAtomSet(askAtom(threadId))
  const reveal = useAtomSet(revealChatAtom)
  const field = useRef<HTMLTextAreaElement>(null)
  /** How often it was gone to. */
  const [visits, setVisits] = useState(0)
  useEffect(() => {
    const box = field.current
    if (visits === 0 || !box) return
    box.focus()
    box.setSelectionRange(box.value.length, box.value.length)
    box.scrollTop = box.scrollHeight
  }, [visits])
  const open = (typed: string) => {
    setSide((side) => ({ ...(side ?? NOTHING), typed: (side?.typed ?? '') + typed }))
    setVisits((visits) => visits + 1)
  }
  useAppCommands([
    {
      id: 'side-question',
      run: () => {
        const here = document.activeElement && asksHere.get(document.activeElement)
        if (here) return here()
        reveal(undefined)
        open(quoted(selectedNow()))
        forgetSelection()
      },
    },
  ])
  return {
    side,
    field,
    type: (typed) => setSide((side) => side && { ...side, typed }),
    ask: (question) => {
      open('')
      if (question !== '') run(question)
    },
    close: () => {
      run(Atom.Interrupt)
      setSide(null)
    },
  }
}

/** Above the message box, with a field of its own, so that a draft stays. */
export const SideQuestion = (props: {
  readonly provider: Thread['provider']
  readonly questions: SideQuestions
  /** Sends it into the conversation. */
  readonly onSend: (text: string) => Promise<boolean>
  /** Once it is closed. */
  readonly onClosed: () => void
}) => {
  const { ask, close, field, side, type } = props.questions
  if (side === null) return null
  const { asked, lines, typed } = side
  const next = typed.trim() || asked?.question
  const leave = () => {
    close()
    props.onClosed()
  }
  return (
    <section
      aria-label="On the side"
      className="mx-auto w-full max-w-3xl px-5 pb-2"
      onKeyDown={(event) => {
        if (event.key !== 'Escape' || event.nativeEvent.isComposing) return
        event.preventDefault()
        leave()
      }}
    >
      <div className="space-y-2 rounded-lg border border-line p-3">
        {asked && (
          <>
            <p className="line-clamp-3 font-semibold whitespace-pre-wrap wrap-anywhere" title={asked.question}>
              {asked.question}
            </p>
            <div role="status" className="max-h-60 overflow-y-auto wrap-anywhere">
              {asked.outcome === 'waiting' ? (
                <p className="text-muted">Asking…</p>
              ) : 'answer' in asked.outcome ? (
                <Prose text={asked.outcome.answer} keepsLines />
              ) : (
                <p className="text-warn">{asked.outcome.why}</p>
              )}
            </div>
          </>
        )}
        <div className="flex items-center gap-2">
          <textarea
            ref={field}
            rows={1}
            aria-label={FIELD}
            placeholder={asked ? 'Ask on…' : `Ask ${PROVIDER_NAMES[props.provider]} on the side`}
            className="field-sizing-content max-h-40 min-w-0 flex-1 resize-none rounded border border-line bg-bg px-2 py-1"
            value={typed}
            onChange={({ target }) => type(target.value)}
            onKeyDown={(event) => {
              if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return
              event.preventDefault()
              if (event.repeat || typed.trim() === '') return
              type('')
              ask(typed.trim())
            }}
          />
          <button
            type="button"
            disabled={!next}
            title="Goes into the chat, for what needs a look at the files"
            className="rounded border border-line px-3 py-1 hover:bg-panel disabled:opacity-40"
            onClick={once(async () => {
              if (next && (await props.onSend(withLines(next, lines)))) leave()
            })}
          >
            Send as message
          </button>
          <IconButton icon="close" label="Close" title="Close (Esc)" onClick={leave} />
        </div>
      </div>
    </section>
  )
}
