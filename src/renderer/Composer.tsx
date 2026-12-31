import { RegistryContext, useAtom, useAtomValue } from '@effect/atom-react'
import { Effect, Exit } from 'effect'
import {
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react'
import {
  type ImageId,
  type Item,
  isRestoring,
  type Message,
  PROVIDER_NAMES,
  type Printed,
  type QueuedMessage,
  queuesForCheck,
  type Thread,
} from '../shared/domain.ts'
import { lineCommand } from '../shared/lineCommand.ts'
import { wakesText } from '../shared/obstacleText.ts'
import { type ListNow, linesIn } from '../shared/oneByOne.ts'
import { blankLeft, fill, namesIn, nextBlank, type Range } from '../shared/placeholders.ts'
import { branchIn } from '../shared/rpc/worktrees.ts'
import { ticketIn } from '../shared/ticket.ts'
import { isAct } from './areas.ts'
import type { Call } from './backend.ts'
import { CompletionMenu } from './CompletionMenu.tsx'
import { reporting } from './call.ts'
import { relativeTo } from './files/links.ts'
import { Icon, IconButton } from './Icon.tsx'
import { HARD_TO_READ, isPicture, isText, readImage } from './imageFile.ts'
import { isTooEarly, markedIn, typedIn, withTemplates } from './matching.ts'
import { mentionAt, mentionFile, putFiles } from './mentions.ts'
import { nowAtom } from './now.ts'
import { once } from './once.ts'
import { Picture } from './Picture.tsx'
import { ago } from './pullRequests.ts'
import type { useStay } from './QuestionCard.tsx'
import { QueuedMessages } from './QueuedMessages.tsx'
import { RunningLines } from './RunLine.tsx'
import { forgetSelection, lastSelection } from './selection.ts'
import { templatesAtom } from './startAtoms.ts'
import {
  commandInBoxAtom,
  draftAtom,
  draftImagesAtom,
  openedProjectAtom,
  placeOf,
  putBackAtom,
  setAsideAtom,
} from './ui.ts'
import { useCommands } from './useCommands.ts'
import { useFiles } from './useFiles.ts'
import { useIsOver } from './useIsOver.ts'
import { headAtom, makingAtom } from './worktrees.ts'

/** The new name in `/rename new name`, empty without one. Null for any other message. */
export const renameCommand = ({ images, text }: Message) => {
  const [command, ...rest] = text.trim().split(/\s+/)
  return command === '/rename' && images.length === 0 ? rest.join(' ') : null
}

/** What is asked in `/btw why?`, empty without a question. Null for any other message. */
export const sideCommand = ({ text }: Message) => {
  const [command, rest = ''] = /^\/btw(?:\s+(.*))?$/s.exec(text.trim()) ?? []
  return command === undefined ? null : rest
}

type Deliver = (message: Message) => Promise<boolean>
/** Empties the box and brings what was in it somewhere. It is back when that fails. */
export type Send = (deliver: Deliver) => Promise<void>

/** How soon a second Escape has to follow, in milliseconds. */
const TWICE = 1_000

/** Whether something above the box, such as a plan, waits for the user and has a button to go to. A limit may have none. */
const isAsked = () => document.querySelector('[data-asks] button:enabled') !== null

/** Whether a key takes over the words that stand in grey. Held down, it was pressed elsewhere. */
const isTaking = ({ altKey, ctrlKey, key, metaKey, repeat, shiftKey }: KeyboardEvent) =>
  (key === 'Tab' || key === 'ArrowRight') && !(altKey || ctrlKey || metaKey || repeat || shiftKey)

/** Selects a blank and brings it in sight, which a browser only does for what is typed. */
const showBlank = (box: HTMLTextAreaElement, { from, to }: Range) => {
  box.focus()
  box.setSelectionRange(from, to)
  // Only the height of a text that ends there says where it is.
  const upTo = box.cloneNode() as HTMLTextAreaElement
  upTo.value = box.value.slice(0, to)
  box.after(upTo)
  box.scrollTop = upTo.scrollHeight - box.clientHeight / 2
  upTo.remove()
}

/** What a command in the background printed last, and how long ago once that is a while. */
const Newest = ({ at, line }: Printed) => {
  const now = useAtomValue(nowAtom)
  return (
    <>
      <code className="flex-1 truncate font-mono text-muted">{line}</code>
      {now - at >= 60_000 && <span className="shrink-0 text-muted">{ago(at, now)}</span>}
    </>
  )
}

export const Composer = (props: {
  /** What else is shown between the chat and the box. */
  readonly above: ReactNode
  readonly input: RefObject<HTMLTextAreaElement | null>
  /** For what the user clicks and types in. */
  readonly stay: ReturnType<typeof useStay>
  readonly thread: Thread
  readonly active: boolean
  /** Whether a message goes to the agent during its turn, without ⌘. */
  readonly joins: boolean
  readonly printed: ReadonlyArray<Printed>
  /** What the user may well write next. Null while that has no place. */
  readonly guess: string | null
  /** The user's newest message. */
  readonly latest: Item | undefined
  readonly call: (request: Call) => Promise<boolean>
  /** `now` doesn't wait for the turn to end. */
  readonly onSend: (message: Message, now: boolean) => Promise<boolean>
  /** How far the user's list is. */
  readonly list: ListNow | null
  /** Sends each line of the list in it as a message of its own. */
  readonly onSendLines: Deliver
  /** Whether that answers the questions on a card. */
  readonly isAnswer: (message: Message) => boolean
  /** Sends it to other models too, by `send` once the user has chosen those. Null when that can't be. */
  readonly others: {
    readonly label: string
    readonly title: string
    readonly onAsk: (send: Send) => void
  } | null
  readonly onStop: () => void
  readonly onPlanning: (planning: boolean) => void
  /** The choices below the box. */
  readonly children: ReactNode
}) => {
  const { active, call, input, joins, others, printed, thread } = props
  // Files that are being put back can't be left halfway.
  const mayStop = active && !isRestoring(thread.state)
  const forCheck = queuesForCheck(thread.state)
  const { background, handed, id: threadId, projectId, provider, queue } = thread
  const preparing = useAtomValue(makingAtom(threadId))
  const making = preparing !== null
  const hasWoken = useIsOver(thread.timer?.at ?? null)
  const project = useAtomValue(openedProjectAtom)
  const folder = thread.worktree?.path ?? project?.path ?? null
  const head = useAtomValue(headAtom(folder))
  const templates = useAtomValue(templatesAtom)
  const [text, setText] = useAtom(draftAtom(threadId))
  const [images, setImages] = useAtom(draftImagesAtom(threadId))
  const [setAside, putAside] = useAtom(setAsideAtom(threadId))
  const line = lineCommand({ text })
  const registry = useContext(RegistryContext)
  /** Images on their way to the app's folder. */
  const [adding, setAdding] = useState(0)
  const [hardToRead, setHardToRead] = useState<ReadonlyArray<ImageId>>([])
  const [over, setOver] = useState(false)
  const escaped = useRef(Number.NEGATIVE_INFINITY)
  const isEmpty = text.trim() === '' && images.length === 0
  const blocked = adding > 0 || isEmpty || line === ''
  const guess = text === '' && images.length === 0 && adding === 0 ? props.guess : null
  const lines = useMemo(() => linesIn(text), [text])
  const isAnswer = !isEmpty && line === null && props.isAnswer({ text, images })

  const menu = useId()
  const [closed, setClosed] = useState(false)
  const [moved, setMoved] = useState<string | null>(null)
  const [caret, setCaret] = useState(text.length)
  /** What is selected once the text that was put there is shown. At first the end: a draft is there to go on with. */
  const nextSelection = useRef<Range | null>({ from: text.length, to: text.length })
  useLayoutEffect(() => {
    const next = nextSelection.current
    nextSelection.current = null
    const box = input.current
    if (!box) return
    if (next && next.from !== next.to) showBlank(box, next)
    else if (next) box.setSelectionRange(next.from, next.to)
    // Only typing brings the cursor in sight by itself.
    if (box.selectionStart === text.length) box.scrollTop = box.scrollHeight
  }, [text, input])

  useEffect(() => {
    const last = setAside.at(-1)
    if (last === undefined || text !== '' || images.length > 0) return
    putAside(setAside.slice(0, -1))
    change(last.text)
    setImages(last.images)
    nextSelection.current = { from: last.text.length, to: last.text.length }
  }, [setAside, text, images])

  const own = templates.filter((template) => template.projectId === null || template.projectId === projectId)
  // Or Enter on `! npm i @types/node` would pick a file.
  const mention = closed || line !== null ? null : mentionAt(text, caret)
  const typed = closed ? null : typedIn(text, own)
  // Chats in the project's folder share a list, which is then there at once.
  const skillsPlace = placeOf(projectId, thread.worktree && threadId)
  const {
    commands: skills,
    isLoading,
    note,
    query,
  } = useCommands({ place: skillsPlace, accountId: thread.account }, typed)
  const commands = query === null ? [] : withTemplates(skills, own, query)
  const {
    files,
    isLoading: isLoadingFiles,
    note: filesNote,
  } = useFiles(placeOf(projectId, threadId), mention?.query ?? null)

  const change = (value: string, at = value.length) => {
    setClosed(false)
    setMoved(null)
    setText(value)
    setCaret(at)
  }
  const put = (value: string, selected: Range = { from: value.length, to: value.length }) => {
    change(value, selected.from)
    nextSelection.current = selected
    input.current?.focus()
  }
  /** Puts it in the box, with what the app knows filled in and the first thing it doesn't selected. */
  const putTemplate = async (template: string) => {
    const clipboard = namesIn(template).includes('clipboard') ? await window.bridge.readClipboard() : ''
    const branch = preparing?.branch ?? branchIn(head)
    const values = {
      branch,
      ticket: branch && ticketIn(branch),
      selection: lastSelection() || null,
      clipboard: clipboard || null,
    }
    const value = fill(template, values)
    put(value, nextBlank(value, { from: 0, to: 0 }) ?? undefined)
  }
  const completing = mention
    ? {
        label: 'Files',
        note: filesNote,
        isLoading: isLoadingFiles,
        completions: files.map((path) => {
          const from = path.lastIndexOf('/') + 1
          return { id: path, name: path.slice(from), detail: path.slice(0, from) }
        }),
        marked: Math.max(0, files.indexOf(moved ?? '')),
        choose: (path: string) => {
          const { caret, text: next } = mentionFile(text, mention, path)
          put(next, { from: caret, to: caret })
        },
      }
    : {
        label: 'Commands',
        note,
        isLoading,
        completions: commands.map(({ detail, id, name, template }) => ({
          id,
          name: template ? name : `/${name}`,
          detail,
          aside: template ? 'Template' : undefined,
        })),
        marked: markedIn(commands, query ?? '', moved),
        choose: (id: string) => {
          const template = commands.find((command) => command.id === id)?.template
          if (template) void putTemplate(template.text)
          else put(`/${id} `)
        },
      }
  const { choose, completions, marked } = completing
  const choice = completions[marked]
  const isWaiting = isTooEarly({ choice, isLoading: completing.isLoading, moved, query })

  /** Shows the first blank that is left to fill in, if any. */
  const isUnfinished = () => {
    const box = input.current
    if (blocked || !box) return true
    const names = own.flatMap((template) => namesIn(template.text))
    const left = blankLeft(text, names, { from: box.selectionStart, to: box.selectionEnd })
    if (left) showBlank(box, left)
    return left !== null
  }
  const sendAway: Send = async (deliver) => {
    // At once, or what is typed next would go too.
    change('')
    setImages([])
    if (await deliver({ text: text.trimEnd(), images })) return forgetSelection()
    if (line === null) return registry.set(putBackAtom, { id: threadId, message: { text, images } })
    // What is in the box by now would be part of the command.
    registry.set(commandInBoxAtom, { id: threadId, line, isOffered: false })
    setImages(images)
  }
  const send = async (deliver: Deliver) => {
    if (!isUnfinished()) await sendAway(deliver)
  }
  /**
   * The text that Enter was pressed on before the list, or an image, was there. Whatever the user does next takes that
   * back.
   */
  const [early, setEarly] = useState<{ readonly text: string; readonly now: boolean } | null>(null)
  useEffect(() => {
    if (early === null || completing.isLoading || adding > 0) return
    setEarly(null)
    if (early.text !== text) return
    if (!early.now && choice && choice.id !== query) choose(choice.id)
    else void send((message) => props.onSend(message, early.now))
  }, [early, completing.isLoading, adding])
  const addImages = async (files: ReadonlyArray<File>) => {
    setAdding((n) => n + files.length)
    const added: Array<ImageId> = []
    const read = await Promise.allSettled(files.map(readImage))
    // In one request: the next image that works would take away what was wrong with this one.
    const isSaved = await call((client) =>
      Effect.forEach(
        read.flatMap((image) =>
          image.status === 'fulfilled' ? image.value.parts.map((base64) => ({ ...image.value, base64 })) : [],
        ),
        ({ base64, isHardToRead }) =>
          Effect.exit(
            Effect.map(client('AddImage', { threadId, base64 }), (id) => {
              added.push(id)
              if (isHardToRead) setHardToRead((before) => [...before, id])
            }),
          ),
      ).pipe(Effect.flatMap((exits) => Exit.asVoidAll(exits))),
    )
    const unread = read.find((image) => image.status === 'rejected')
    if (unread) reporting(registry)(new Set(['AddImage']), Exit.fail(unread.reason))
    // The message may mean nothing without it.
    if (unread || !isSaved) setEarly(null)
    setImages((before) => [...before, ...added])
    setAdding((n) => n - files.length)
  }
  /** Those in the chat's folder as `@` writes them. */
  const putPaths = (paths: ReadonlyArray<string>) => {
    const known = paths.filter((path) => path !== '')
    if (known.length === 0 || !input.current) return
    const { selectionEnd: to, selectionStart: from } = input.current
    const short = known.map((path) => (folder && relativeTo(folder, path)) ?? path)
    const { caret, text: next } = putFiles(text, { from, to }, short)
    put(next, { from: caret, to: caret })
  }
  const take = (files: ReadonlyArray<File>) => {
    void addImages(files.filter(isPicture))
    putPaths(files.filter((file) => !isPicture(file)).map(window.bridge.pathOf))
  }
  /** Puts an earlier message in the box, to go on with. */
  const edit = (message: Message) => {
    registry.set(putBackAtom, { id: threadId, message })
    input.current?.focus()
    if (message.text === '') return
    setCaret(message.text.length)
    nextSelection.current = { from: message.text.length, to: message.text.length }
  }
  const takeBack = async (message: QueuedMessage) => {
    if (!(await call((client) => client('UnqueueMessage', { threadId, id: message.id })))) return
    // The switch came with it, and does so again if it is sent.
    if (message.leaves) await call((client) => client('KeepGoing', { threadId, going: null }))
    edit(message)
  }
  const editLatest = () => {
    const queued = queue.findLast(({ id }) => !handed.includes(id))
    if (queued && !queued.ran) return void takeBack(queued)
    const { content } = props.latest ?? {}
    const latest = queued ?? (content?._tag === 'UserMessage' ? content : null)
    if (latest?.ran) edit({ text: `! ${latest.ran.command}`, images: [] })
    else if (latest) edit({ text: latest.text, images: latest.images ?? [] })
  }

  /** Whether the menu took the key. */
  const inMenu = ({ key, nativeEvent, shiftKey }: KeyboardEvent) => {
    if ((query === null && mention === null) || nativeEvent.isComposing) return false
    const next = {
      ArrowDown: completions[marked + 1] ?? completions[0],
      ArrowUp: completions[marked - 1] ?? completions.at(-1),
    }[key]
    // A name that is complete needs no more than Enter.
    const picked = { Enter: isWaiting || choice?.id === query ? undefined : choice, Tab: choice ?? completions[0] }[key]
    if (next) setMoved(next.id)
    else if (key === 'Escape' && (completions.length > 0 || completing.note !== null)) setClosed(true)
    else if (picked && !shiftKey) choose(picked.id)
    else return false
    return true
  }
  const onKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    const { key, metaKey } = event
    if (isAct(event)) setEarly(null)
    if (!metaKey && inMenu(event)) return event.preventDefault()
    // `isComposing`: Enter also confirms a word in Japanese, Chinese and Korean input.
    if (event.nativeEvent.isComposing) return
    const { selectionEnd: to, selectionStart: from } = event.currentTarget
    const blank = key === 'Tab' ? nextBlank(text, { from, to }, event.shiftKey ? -1 : 1) : null
    if (blank) {
      event.preventDefault()
      showBlank(event.currentTarget, blank)
    } else if (guess !== null && isTaking(event)) {
      event.preventDefault()
      put(guess)
    } else if (key === 'Escape' && mayStop && !event.repeat) {
      if (event.timeStamp - escaped.current < TWICE) props.onStop()
      escaped.current = event.timeStamp
    } else if (key === 'ArrowUp' && metaKey && text === '' && images.length === 0) {
      event.preventDefault()
      editLatest()
    } else if (key === 'Tab' && event.shiftKey && !active && !isAsked() && !event.repeat) {
      event.preventDefault()
      props.onPlanning(!thread.planning)
    } else if (key === 'Enter' && !event.shiftKey) {
      event.preventDefault()
      // An Enter held down from elsewhere, say after renaming the thread, must not send the draft.
      if (event.repeat) return
      if (adding > 0 || (isWaiting && !metaKey)) setEarly({ text, now: metaKey })
      else void send((message) => props.onSend(message, metaKey))
    }
  }
  return (
    <div className="flex min-h-0 flex-col">
      {/*
        Scrolls once there is no room for all of it, or the box would be out of sight. `relative`, or words for screen
        readers would stick out of the window. The room at its top is for a focus ring.
      */}
      <div className="relative -mt-1 min-h-0 overflow-y-auto pt-1">
        {props.above}
        <div className="mx-auto w-full max-w-3xl px-5">
          {thread.timer && !active && !hasWoken && (
            <p className="flex items-center gap-1 pb-2 text-xs text-muted">
              <Icon name="history" />
              {wakesText(thread.timer)}
            </p>
          )}
          {background.length > 0 && (
            <ul data-keep aria-label="Running in the background" className="mb-2 rounded-lg border border-line text-xs">
              {background.map(({ id, name }) => {
                const newest = printed.find((it) => it.id === id)
                return (
                  <li
                    key={id}
                    className="flex items-center gap-2 py-0.5 pr-1 pl-3 not-first:border-t not-first:border-line"
                  >
                    <Icon name="terminal" className="shrink-0 text-muted" />
                    <span className={newest ? 'max-w-1/2 shrink-0 truncate' : 'flex-1 truncate'} title={name}>
                      {name}
                    </span>
                    {newest && <Newest {...newest} />}
                    <button
                      type="button"
                      className="rounded px-2 py-1 text-muted hover:bg-panel hover:text-text"
                      onClick={() => void call((client) => client('StopTask', { threadId, id }))}
                    >
                      Stop<span className="sr-only"> {name}</span>
                    </button>
                  </li>
                )
              })}
            </ul>
          )}
          <RunningLines place={placeOf(projectId, threadId)} />
          {(queue.length > 0 || props.list) && (
            <QueuedMessages
              list={props.list}
              queue={queue}
              handed={handed}
              waiting={!active && !making}
              forCheck={forCheck}
              onEdit={takeBack}
              onDelete={({ id }) => void call((client) => client('UnqueueMessage', { threadId, id }))}
              onSend={() => void call((client) => client('SendQueued', { threadId }))}
            />
          )}
        </div>
      </div>
      <div className="mx-auto w-full max-w-3xl shrink-0 px-5 pb-3">
        <div className="flex items-end gap-2">
          {/* biome-ignore lint/a11y/noStaticElementInteractions: pasting does the same with the keyboard. */}
          <div
            {...props.stay}
            className={`relative flex max-h-[36vh] min-w-0 flex-1 flex-col rounded-lg border bg-panel outline-offset-1 outline-accent has-[textarea:focus-visible]:outline-2 ${over ? 'border-accent' : 'border-line'}`}
            onDragOver={(event) => {
              if (!event.dataTransfer.types.includes('Files')) return
              event.preventDefault()
              setOver(true)
            }}
            onDragLeave={() => setOver(false)}
            onDrop={(event) => {
              setOver(false)
              const files = [...event.dataTransfer.files]
              if (files.length === 0) return
              event.preventDefault()
              take(files)
            }}
          >
            <CompletionMenu
              id={menu}
              label={completing.label}
              completions={completions}
              marked={marked}
              note={completing.note}
              onMark={setMoved}
              onChoose={choose}
            />
            {(images.length > 0 || adding > 0) && (
              <ul
                aria-label="Images"
                className="-mb-1 flex max-h-[20vh] shrink-0 flex-wrap gap-2 overflow-y-auto px-3 pt-3 pb-1"
              >
                {images.map((id, at) => (
                  <li key={id} className="relative">
                    <Picture threadId={threadId} id={id} className="size-16" />
                    <span className="absolute right-0.5 bottom-0.5 flex rounded bg-panel">
                      <IconButton
                        icon="trash"
                        label="Remove image"
                        onClick={() => setImages(images.toSpliced(at, 1))}
                      />
                    </span>
                  </li>
                ))}
                {adding > 0 && (
                  <li role="status" className="grid size-16 place-items-center text-xs text-muted">
                    Adding…
                  </li>
                )}
                {images.some((id) => hardToRead.includes(id)) && (
                  <li role="status" className="w-full text-xs text-muted">
                    {HARD_TO_READ}
                  </li>
                )}
              </ul>
            )}
            <textarea
              ref={input}
              data-start
              aria-label="Message"
              aria-autocomplete="list"
              aria-controls={completions.length > 0 ? menu : undefined}
              aria-activedescendant={choice && `${menu}-${marked}`}
              placeholder={guess ?? `Ask ${PROVIDER_NAMES[provider]} to do something`}
              aria-description={guess === null ? undefined : 'Tab takes the suggestion'}
              className={`field-sizing-content max-h-[min(15rem,32vh)] min-h-10.5 resize-none rounded-lg bg-transparent px-3 py-2.5 ${line === null ? '' : 'font-mono'}`}
              // The whole box shows it.
              style={{ outline: 'none' }}
              value={text}
              onChange={({ target }) => change(target.value, target.selectionStart)}
              onSelect={({ currentTarget }) => setCaret(currentTarget.selectionStart)}
              onPaste={(event) => {
                const files = [...event.clipboardData.files]
                if (files.length === 0 || isText(event.clipboardData)) return
                event.preventDefault()
                take(files)
              }}
              onKeyDown={onKeyDown}
              onPointerDown={() => setEarly(null)}
              onBlur={({ currentTarget }) => {
                // Only the window lost it, to another app.
                if (document.activeElement === currentTarget) return
                setEarly(null)
                setClosed(true)
              }}
            />
          </div>
          {mayStop && (
            <button
              type="button"
              className="h-11 rounded-lg border border-line px-4 hover:bg-panel"
              title="Stop (Esc twice)"
              onClick={(event) => {
                // Send was here a moment ago.
                once(props.onStop)(event)
                // At once: when the button goes, the user may be elsewhere.
                input.current?.focus()
              }}
            >
              Stop
            </button>
          )}
          {(!mayStop || !isEmpty) && (
            <button
              type="button"
              disabled={blocked}
              className="h-11 rounded-lg bg-accent px-4 text-bg disabled:opacity-40"
              title={
                isAnswer
                  ? 'Answers the questions, with what you chose there'
                  : ((active && !joins) || forCheck) && line === null
                    ? `Send when ${forCheck ? 'the check has passed' : 'the agent is done'} (⌘⏎ sends now)`
                    : undefined
              }
              onClick={() => {
                // For what comes to mind next.
                input.current?.focus()
                void send((message) => props.onSend(message, false))
              }}
            >
              {line !== null
                ? 'Run'
                : isAnswer
                  ? 'Answer'
                  : (active && !joins) || making || forCheck
                    ? 'Queue'
                    : 'Send'}
            </button>
          )}
        </div>
        <div className="flex flex-wrap items-center gap-x-3 pt-2 text-xs text-muted *:min-h-6">
          {props.children}
          {lines && !isAnswer && line === null && (
            <button
              type="button"
              disabled={blocked}
              className="order-last rounded border border-line px-2 py-0.5 hover:bg-panel disabled:opacity-40"
              title="Each line goes as a message of its own, once the one before is done"
              onClick={() => {
                input.current?.focus()
                void send(props.onSendLines)
              }}
            >
              Queue {lines.length} one by one
            </button>
          )}
          {others && !making && line === null && (
            <button
              type="button"
              disabled={blocked}
              className="order-last rounded border border-line px-2 py-0.5 hover:bg-panel disabled:opacity-40"
              title={others.title}
              onClick={() => {
                if (!isUnfinished()) others.onAsk(sendAway)
              }}
            >
              {others.label}
            </button>
          )}
        </div>
      </div>
    </div>
  )
}
