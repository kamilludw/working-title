import { existsSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { NAMES_PLACE, nameOf, SHELL, startedIn, TWO_WORDS } from '../../shared/neverRun.ts'
import { isInside } from '../files/paths.ts'

type Words = ReadonlyArray<string>

/** What reaches others or can't be taken back, as a part of a name: `deploy:web`, `publishNow`. */
const GRAVE =
  /^(push|merge|publish|unpublish|deploy|release|upload|submit|yank|delete|destroy|drop|purge|prune|terminate|apply|rm|rmi)$/i
/** Only makes what a release takes, or puts it where only this Mac finds it. */
const BUILDS_RELEASE = /(build|[aA]ssemble|[bB]undle)[:_-]?[rR]elease(?![a-z])|publish\w*ToMavenLocal/
const partsOf = (name: string) => name.split(/[^a-zA-Z]+|(?<=[a-z])(?=[A-Z])/)
const isGrave = (name: string) => partsOf(name.replace(BUILDS_RELEASE, '')).some((part) => GRAVE.test(part))
/** Such as `test_delete`, which `cargo test` takes, or `check-release`. */
const IS_TEST =
  /[._-](test|spec)\.\w+$|(^|\/)test_(?!and_)\w+(\.py)?$|(^|\/)(check|lint|verify|validate)[:_-][a-z]+(\.\w+)?$/
/** Of what holds no commands. */
const IS_DATA = /\.(json|ya?ml|toml|lock|md|txt|tgz|zip|Dockerfile)$/
/** Of a file only its own name counts. */
const isGraveProgram = (name: string) => !IS_TEST.test(name) && isGrave(basename(name))

/** These reach others whatever they are given. */
const PUBLISHES =
  /^(np|now|vercel|surge|gh-pages|semantic-release|ngrok|localtunnel|sendmail|mailx?|mutt|msmtp|slackcat|twurl|s?ftp|dropdb)$/
/** Their first words say what they do. Of any other program those can be files or texts, so only its own name counts. */
const SAYS_IT = new Set([
  ...TWO_WORDS,
  ...'gcloud az argocd cdk serverless sls fly flyctl netlify heroku wrangler firebase supabase eas railway gradlew mvnw mise task fastlane cap kamal twine hatch flit goreleaser gem gt hub pod podman docker-compose podman-compose gsutil vsce ovsx lerna changeset prisma drizzle-kit'.split(
    ' ',
  ),
])
/** What these are only asked. Anything else may change what others use. */
const ONLY_ASKS: ReadonlyMap<string, RegExp> = new Map([
  [
    'kubectl',
    /^(get|describe|logs|top|explain|version|config|api-\w+|cluster-info|diff|auth|port-forward|wait|events|kustomize|rollout (status|history))\b/,
  ],
  [
    'helm',
    /^(template|lint|list|ls|get|show|search|status|history|repo|dep\w*|version|env|pull|package|create|test|diff)\b/,
  ],
  ...'terraform tofu terragrunt'
    .split(' ')
    .map(
      (name) =>
        [
          name,
          /^(plan|init|fmt|validate|output|show|graph|providers|version|get|console|test|workspace (list|show|select)|state (list|show|pull)|run-all (plan|init|validate|output))\b/,
        ] as const,
    ),
  ['pulumi', /^(preview|config|login|logs|new|about|whoami|version|install|stack( (ls|output|select|init))?$)/],
  [
    'aws',
    /^(configure|sso|sts|help)\b|^[\w-]+ (get|list|describe|batch-get|query|scan|head|lookup|search|filter|start-query|tail|ls|wait|presign|simulate|validate|update-kubeconfig|help)/,
  ],
])
/** Where these say what they do differs, so here it goes by what changes something. */
const CLOUDS = /^(gcloud|az|fly|flyctl|heroku|railway)$/
const CHANGES = /^(create|update|set|unset|scale|restart|stop|launch|up|cp|mv|rsync)$/
/** Options of these before what they are to do, with a value. */
const ASKED_WITH =
  /^(-n|--(namespace|context|kube-context|kubeconfig|cluster|profile|region|output|query|endpoint-url|terragrunt-working-dir))$/
/** An address on this Mac, which no other person uses. */
const IS_HERE =
  /^(https?:\/\/)?((\w[\w-]*\.)*(localhost|test)|127\.[\d.]+|0\.0\.0\.0|\[::1\]|host\.docker\.internal)?(:[\w${}]+)?([/?]|$)/
const DROPS = /\b(drop\w*|truncate|delete\s+from|delete(One|Many)|flush(all|db))\b/i
/** These also read what to do from a pipe or a text after them, so there the whole line counts. */
const DATABASE = /^(psql|mysql|mariadb|mongosh|redis-cli)$/
const FEEDS_DATABASE =
  /(?<!\|)\|(?!\|)[^|;]*\b(psql|mysql|mariadb|mongosh|redis-cli)\b|\b(psql|mysql|mariadb|mongosh|redis-cli)\b([^|;\n]|\\\n)*</
/** On another machine only these are sure to change nothing. */
const LOOKS =
  /^(cat|tail|head|less|ls|ll|pwd|e?grep|rg|wc|du|df|free|uptime|ps|w|who|whoami|id|uname|hostname|date|echo|env|printenv|stat|file|which|cd|test|\[|sort|uniq|awk|cut|tr|jq|diff|(sed -n.*)|sleep|exit|true|journalctl|((sudo )?systemctl (status|is-|list-|show|cat).*)|((sudo )?docker (compose )?(ps|logs|inspect|images|stats|version|info)\b.*)|(git (status|log|diff|show|rev-parse)\b.*))$/
/** Options of ssh with a value. */
const SSH_VALUE = /^-[BbcDEeFIiJLlmOoPpQRSWw]$/
/** What follows these is for them alone: which tests to run, or the names of packages. */
const RUNS_TESTS =
  /^(tests?|e2e|spec|vitest|jest|mocha|ava|playwright|cypress|nextest|pytest|rspec|phpunit|bench|eslint|prettier|tsc)$/
const TAKES_NAMES = /^(i|install|add|un|uninstall|why|info|help|generate|g)$/
/** These take several tasks in a row. */
const TAKES_TASKS = /^(make|gradlew?|mvnw?|rake|task|just|turbo|mise|nx|lerna|composer|gcloud|az)$/
/** Options whose value only names something. */
const NAMED = /^--([\w-]+-)?name$/
const HAS_PACKAGES = /^(npm|pnpm|yarn|bun|cargo|uv|poetry)$/
/** These only say what they would do when they get `--dry-run`. Of a script nobody knows. */
const TRIES = /^(npm|pnpm|bun|cargo|uv) publish\b|^(kubectl|helm|goreleaser) |^git push\b/
/** They run a text in their own language, with these before it. */
const RUNS_CODE = /^(node|deno|bun|tsx|python3?|ruby|perl|php)$/
const IS_CODE = /^(-[a-z]*[cep]|--eval|--print)$/
/** A command in such a text, also as a list of words. */
const CODE_REACHES =
  /\b(git|npm|pnpm|yarn|cargo|docker|gh|terraform|kubectl)\b(\W+[\w.=/-]+){0,4}?\W+(push|publish|merge|deploy|apply|release|delete|destroy)\b/
/** They start what follows, be it a program or a script. */
const STARTS =
  /^(npm|pnpm|yarn|bun|npx|bunx|pnpx|uvx|uv|pipx|poetry|bundle|deno|node|tsx|ts-node|python3?|ruby|perl|php|(ba|z|da|k)?sh)$/
/** Options of some of them before the script, with a value. */
const LOADS = /^(node|tsx|ts-node|bun|uv)$/
const LOADED = /^(-r|--(require|import|loader|experimental-loader|preload|env-file|env-file-if-exists))$/
const STEPS_TO_IT = /^(run|run-script|exec|x|dlx|task)$/
/** They run what they are given as text. */
const RUNS_TEXT = /^(eval|watch|parallel|su|script|osascript|trap|tmux|screen)$/
const GIT_RUNS = /^(submodule|rebase|bisect|filter-branch)$/
/** Options of git before its command that take the next word. */
const GIT_VALUE = /^(-[Cc]|--(git-dir|work-tree|namespace|exec-path|config-env))$/
const GIT_SENDS = /^(push|send-pack|send-email|http-push|imap-send)$/
const GIT_ALSO_SENDS = /^(subtree|lfs|annex|flow|svn|p4)$/
/** Any other may be an alias of the user's, for a push too. */
const GIT_KNOWN = new Set(
  'add am annotate apply archive bisect blame branch bundle cat-file check-attr check-ignore checkout cherry cherry-pick clean clone commit commit-tree config count-objects describe diff diff-files diff-index diff-tree difftool fetch filter-branch for-each-ref format-patch fsck gc grep hash-object help init log ls-files ls-remote ls-tree maintenance merge merge-base merge-file merge-tree mergetool mv name-rev notes patch-id pull range-diff read-tree rebase reflog remote repack replace rerere reset restore rev-list rev-parse revert rm shortlog show show-branch show-ref sparse-checkout stash status submodule switch symbolic-ref tag update-index update-ref var verify-commit verify-tag version whatchanged worktree write-tree'.split(
    ' ',
  ),
)
/** What loses files that git doesn't have. */
const GIT_LOSES = /^(clean|reset|checkout|switch|restore|rm|stash)$/

const isOption = (word: string) => word.startsWith('-')
const plain = (words: Words) => words.filter((word) => !isOption(word))

/** Whether it does more on GitHub or GitLab than read, or may. */
const writesOnGitHub = (args: Words) => {
  const [topic = '', action = ''] = plain(args.filter((_, at) => !/^(-R|--repo)$/.test(args[at - 1] ?? '')))
  if (topic === 'api') {
    const method = /(?:^| )(?:-X|--method)[ =]?(\w+)/.exec(args.join(' '))?.[1]
    if (method !== undefined) return !/^get$/i.test(method)
    // It is always a POST, but only a mutation changes something.
    const asked = args.find((arg) => arg.startsWith('query='))
    if (action === 'graphql' && asked)
      return !/^query=\s*(query\b|fragment\b|\{)/.test(asked) || /\bmutation\b/.test(asked)
    return args.some((arg) => /^(-[fF]|--(field|raw-field|input)(=|$))/.test(arg))
  }
  return (
    !/^(search|status|help|)$/.test(topic) &&
    !/^(view|list|status|checks|diff|watch|download|trace|lint)$/.test(action) &&
    !/^([pm]r checkout|repo clone)$/.test(`${topic} ${action}`)
  )
}

/** The command of git, what follows it, and the folder it works in. Null when it can be anything. */
const inGit = (args: Words, at: string | null) => {
  let folder = at
  let index = 0
  for (; isOption(args[index] ?? ''); index++) {
    const option = args[index] ?? ''
    const value = args[index + 1] ?? ''
    if (!GIT_VALUE.test(option)) continue
    index++
    if (option === '-c' && /^alias\./i.test(value)) return null
    if (option === '-C' || option === '--work-tree') folder = placeOf(value, folder)
  }
  const [command = '', ...rest] = args.slice(index)
  return command.includes('$') ? null : { command, rest, folder }
}

/** Where a word of a command leads. Null when only the shell knows. */
const placeOf = (word: string, at: string | null) => {
  if (at === null) return null
  const known = word
    .replace(/^\$(PWD|\{PWD\})(?=\/|$)/, () => at)
    // A name below a folder that is known, such as `packages/$name/dist`.
    .replace(/^[^$~{`][^$]*\/.*/, (path) => (path.includes('..') ? path : path.replace(/\$(\w+|\{\w+\})?/g, 'x')))
  return /^[~-]|[${`]/.test(known) ? null : resolve(at, known)
}
/** `src/{a,b}.ts` as the shell reads it. */
const spread = (word: string): Words => {
  const [, before, inside, after] = /^([^{}]*)\{([^{}]*,[^{}]*)\}(.*)$/s.exec(word) ?? []
  return inside === undefined ? [word] : inside.split(',').flatMap((one) => spread(`${before}${one}${after}`))
}

/** Whether something is sent to another place than this Mac. */
const sends = (name: string, args: Words) => {
  const places = args.filter((arg) => /^(https?:|localhost|127\.|:\d)/.test(arg))
  if (places.length > 0 && places.every((place) => IS_HERE.test(place))) return false
  const line = args.join(' ')
  if (name === 'curl') {
    // Those before it in the same word have no value.
    const method = /(?:^| )(?:-[sSfLkivgN]*X|--request)[ =]?(\w+)/.exec(line)?.[1]
    if (method !== undefined) return !/^(get|head|options)$/i.test(method)
    const hasBody = args.some((arg) => /^(-[sSfLkivgN]*[dFT]|--(data|json|form|upload-file))/.test(arg))
    return hasBody && !args.some((arg) => /^(-[sSfLkivgN]*G|--get)$/.test(arg))
  }
  if (name === 'wget') return /(^| )--(post-|body-|method[ =](?!get|head))/i.test(line)
  return args.some((arg) => /^(post|put|patch|delete|[\w-]+:?=.*)$/i.test(arg))
}

/** Whether files go to another machine: its place is the last, not one that is followed by where they go to, or `-`. */
const copiesAway = (args: Words, isAway: RegExp) =>
  args.some((arg, at) => isAway.test(arg) && !/^([^-]|-$)/.test(args[at + 1] ?? ''))

/** Whether a line may change something on the other machine that runs it. */
const changesThere = (line: string) =>
  />(?!&|\s*\/dev\/null)/.test(line) ||
  startedIn(line).some(
    (words) => !LOOKS.test(nameOf(words[0] ?? '')) && !LOOKS.test(words.join(' ').replace(/\n/g, ' ')),
  )

/** What `kubectl exec` runs, or the text that it gives to a shell. */
const runInPod = (args: Words) => {
  const words = args.slice(args.indexOf('--') + 1)
  const flag = SHELL.test(nameOf(words[0] ?? '')) ? words.findIndex((word) => /^-\w*c$/.test(word)) : -1
  return flag === -1 ? words.join(' ') : (words[flag + 1] ?? '')
}

/** The same for what ssh is given. */
const changesElsewhere = (args: Words) => {
  let at = 0
  for (; isOption(args[at] ?? ''); at++) if (SSH_VALUE.test(args[at] ?? '')) at++
  const [host = '', ...rest] = args.slice(at)
  const line = rest.join(' ')
  // It gets what to run from what is piped, but for a tunnel and a look at one's key.
  if (line === '') return !(args.some((arg) => /^-\w*[NVG]$/.test(arg)) || host.startsWith('git@'))
  return changesThere(line)
}

/** Whether a command, by what it is called, reaches others or loses what no Undo brings back. */
const reaches = ([program = '', ...given]: Words): boolean => {
  // Such as `vercel@latest`.
  const name = nameOf(program).replace(/(?<=.)@.*/, '')
  const args = LOADS.test(name) ? given.filter((_, at) => !LOADED.test(given[at - 1] ?? '')) : given
  const rest = plain(
    args.filter((arg, at) => {
      const before = args[at - 1] ?? ''
      const isMode = /^release$/i.test(arg) && /^(-c|--?configuration|--mode|--profile)$/.test(before)
      return !isMode && !NAMES_PLACE.test(before) && !NAMED.test(before)
    }),
  )
  // Of a script nobody knows.
  const isAsked = args.includes('--help') && (name === 'npm' ? rest[0] !== 'run' : !STARTS.test(name))
  if (isAsked && (SAYS_IT.has(name) || PUBLISHES.test(name))) return false
  if (
    args.some((arg) => /^--(dry-run(=(client|server|true))?|snapshot)$/.test(arg)) &&
    TRIES.test(`${name} ${rest.join(' ')}`)
  )
    return false
  if (/^(vercel|now)$/.test(name) && /^(env )?(ls|list|pull|logs|inspect|whoami|dev|build|link)\b/.test(rest.join(' ')))
    return false
  if (name.startsWith('$') || PUBLISHES.test(name) || isGraveProgram(name)) return !DELETES.test(name)
  if (name === 'git') {
    const git = inGit(args, '/')
    if (git === null) return true
    if (GIT_ALSO_SENDS.test(git.command)) return git.rest.some((arg) => /^(push|dcommit|submit)$/.test(arg))
    // The user's own may be among them: all worktrees share one stash.
    if (git.command === 'stash') return /^(drop|clear)$/.test(plain(git.rest)[0] ?? '')
    // The same for branches, and for what only the reflog has.
    if (git.command === 'branch')
      return git.rest.some((arg) => /^(-[a-z]*D|--force)$/.test(arg)) && /D|--delete/.test(git.rest.join(' '))
    if (git.command === 'reflog') return /^(expire|delete)$/.test(git.rest[0] ?? '')
    if (git.command === 'gc') return git.rest.some((arg) => /^--prune=(now|all)$/.test(arg))
    if (GIT_RUNS.test(git.command)) return hasReaching(git.rest)
    return GIT_SENDS.test(git.command) || (git.command !== '' && !GIT_KNOWN.has(git.command))
  }
  if (/^(gh|glab)$/.test(name)) return writesOnGitHub(args)
  if (name === 'ssh') return changesElsewhere(args)
  if (/^(curl|wget|https?|xhs?)$/.test(name)) return sends(name, args)
  if (/^(scp|rsync|rclone)$/.test(name)) return copiesAway(args, /^(rsync:\/\/|[\w.@$-]+:)/)
  if (name === 'ansible-playbook') return !args.some((arg) => /^(-C|--(check|syntax-check|list-\w+))$/.test(arg))
  if (DATABASE.test(name)) return args.some((arg) => DROPS.test(arg))
  if (name === 'osascript' && args.some((arg) => /\bsend\b/i.test(arg))) return true
  const asks = ONLY_ASKS.get(name)
  if (asks) {
    if (args.includes('--endpoint-url') && args.some((arg) => IS_HERE.test(arg))) return false
    const asked = plain(args.filter((_, at) => !ASKED_WITH.test(args[at - 1] ?? ''))).join(' ')
    if (name === 'aws' && /^s3 (cp|sync)\b/.test(asked)) return copiesAway(args, /^s3:/)
    if (name === 'kubectl' && /^exec\b/.test(asked)) return changesThere(runInPod(args))
    return asked !== '' && !asks.test(asked)
  }
  if (RUNS_TEXT.test(name)) return hasReaching(args)
  if (name === 'find')
    return args.some(
      (arg, at) =>
        /^-(exec|ok)(dir)?$/.test(arg) &&
        startedIn(args.slice(at + 1).join(' '))
          .flatMap(withStarted)
          .some(reaches),
    )
  // Only looks for mistakes in it.
  if (SHELL.test(name) && args[0] === '-n') return false
  const code = RUNS_CODE.test(name) ? args.findIndex((arg) => IS_CODE.test(arg) || !isOption(arg)) : -1
  if (IS_CODE.test(args[code] ?? '')) return CODE_REACHES.test(args.slice(code + 1).join(' '))
  if (HAS_PACKAGES.test(name) && /^(rm|remove|prune)$/.test(rest[0] ?? '')) return false
  // It fills a folder, unless it is told where else to.
  if (name === 'dotnet' && rest[0] === 'publish') return args.some((arg) => /PublishProfile|Registry/i.test(arg))
  // It reads what to run from what was piped or written after it.
  if (SHELL.test(name) && rest.length === 0) return !args.some((arg) => arg.startsWith('--'))
  if (STARTS.test(name)) {
    const next = rest.findIndex((arg) => !STEPS_TO_IT.test(arg))
    if (next !== -1 && !(SHELL.test(name) && args.some((arg) => /^-\w*c$/.test(arg)))) {
      const inner = args.slice(args.indexOf(rest[next] ?? ''))
      if (reaches(inner)) return true
    }
  }
  if (/^(docker|podman)(-compose)?$/.test(name)) {
    if (args.includes('--push')) return true
    // With its data.
    if (rest.includes('down') && args.some((arg) => /^(-v|--volumes)$/.test(arg))) return true
  }
  if (name === 'gsutil' && /^(cp|mv|rsync)$/.test(rest[0] ?? '')) return copiesAway(args, /^gs:/)
  if (CLOUDS.test(name) && !/^(config|account) set\b/.test(rest.join(' '))) {
    if (rest.slice(0, 5).some((word) => partsOf(word).some((part) => CHANGES.test(part)))) return true
  }
  if (name === 'fastlane' && /^(beta|testflight|pilot|deliver|supply)$/.test(rest.at(-1) ?? '')) return true
  if (/^p?npm$/.test(name) && /^(deprecate|dist-tag|owner|access)$/.test(rest[0] ?? ''))
    return !/^(ls|list)$/.test(rest[1] ?? '')
  if (/(^| )prisma(@\S+)? migrate reset\b/.test([name, ...rest].join(' '))) return true
  if (name === 'nx' && args.some((arg) => /^(-t|--targets?)=/.test(arg) && isGraveProgram(arg.replace(/^.*?=/, ''))))
    return true
  const takesTasks = TAKES_TASKS.test(name)
  const last = rest.findIndex((word) => TAKES_NAMES.test(word) || partsOf(word).some((part) => RUNS_TESTS.test(part)))
  return (
    SAYS_IT.has(name) &&
    rest.slice(0, takesTasks ? undefined : last === -1 ? 4 : last + 1).some((word) => {
      // Of a task of a module in Gradle, `:deploy:test`.
      const own = word.startsWith(':') ? word.slice(word.lastIndexOf(':') + 1) : word
      return !own.includes('/') && !IS_DATA.test(own) && isGraveProgram(own)
    })
  )
}
/** The same for words that may hold a command, from any of them on. */
const hasReaching = (words: Words): boolean => words.some((_, at) => startedIn(words.slice(at).join(' ')).some(reaches))

/** These take words as text or names. Any other may start what its words say, such as `caffeinate git push`. */
const TAKES_TEXT =
  /^(git|gh|find|echo|printf|cat|less|head|tail|e?grep|fgrep|rg|ag|sed|awk|jq|test|\[|which|type|whereis|command|man|tldr|brew|apt|apt-get|open|touch|mkdir|ls|wc|diff)$/
const STARTED =
  /^(git|gh|hub|glab|npm|pnpm|yarn|bun|npx|(docker|podman)(-compose)?|kubectl|scp|rsync|psql|mysql|dropdb|redis-cli|rm|rmdir|unlink|shred|trash|rimraf)$/
/** The same behind `--`, as in `aws-vault exec prod -- terraform apply`. By themselves these may be the name of a package. */
const STARTED_LAST = /^(helm|terraform|tofu|pulumi|aws|make|curl|ssh)$/
const isStarted = (word: string, before = '') =>
  STARTED.test(nameOf(word)) || (before === '--' && STARTED_LAST.test(nameOf(word)))
const withStarted = (words: Words): ReadonlyArray<Words> =>
  TAKES_TEXT.test(nameOf(words[0] ?? ''))
    ? [words]
    : [words, ...words.flatMap((word, at) => (at > 0 && isStarted(word, words[at - 1]) ? [words.slice(at)] : []))]

const DELETES = /^(rm|rmdir|unlink|shred|trash|srm|rimraf)$/
/** What a folder of git has. */
const IN_GIT = [
  '',
  ...'HEAD config index objects refs logs hooks info packed-refs'.split(' ').map((name) => `/${name}`),
]
/** What a pattern of `find` or a shell matches, or more. */
const matcherOf = (pattern: string) =>
  new RegExp(
    `^${pattern
      .replace(/\[[^\]]+\]/g, '?')
      .replace(/[\\^$.|+()[\]{}]/g, '\\$&')
      .replace(/\*/g, '.*')
      .replace(/\?/g, '.')}$`,
    'i',
  )
/** Whether what `find` finds from a folder can be what git has in there. */
const findsGit = (args: Words, from: string) => {
  const patterns = args.filter((_, at) => /^-i?(name|path|wholename)$/.test(args[at - 1] ?? ''))
  const isNot = (pattern: string) => /^(!|-not)$/.test(args[args.indexOf(pattern) - 2] ?? '')
  if (patterns.some((pattern) => isNot(pattern) && /\.git\/?\*$/.test(pattern))) return false
  if (args.includes('-prune') && patterns.some((pattern) => /(^|\/)\.git$/.test(pattern))) return false
  const wanted = patterns.filter((pattern) => !isNot(pattern)).map(matcherOf)
  const paths = IN_GIT.map((name) => `${from.replace(/\/+$/, '')}/.git${name}`)
  return wanted.length === 0 || wanted.some((is) => paths.some((path) => is.test(path) || is.test(basename(path))))
}
/** The places that a command takes files from. Null for one that only the shell knows. */
const losesFrom = ([program = '', ...args]: Words, at: string | null): ReadonlyArray<string | null> => {
  const name = nameOf(program)
  // With a slash at its end a link is followed.
  const places = (words: Words) =>
    words.flatMap(spread).map((word) => placeOf(word.endsWith('/') ? `${word}*` : word, at))
  const end = args.indexOf('--')
  const files = end === -1 ? plain(args) : [...plain(args.slice(0, end)), ...args.slice(end + 1)]
  // Without any it gets them from `xargs`.
  if (DELETES.test(name)) {
    // As the name of a package, not of a program.
    if (files.length === 0 && (name === 'rimraf' || args.includes('--help'))) return []
    return files.length === 0 ? [null] : places(files)
  }
  if (name === 'mv') return places(files.slice(0, -1))
  if (name === 'rsync') return args.some((arg) => arg.startsWith('--del')) ? places(files.slice(-1)) : []
  if (name === 'find') {
    const first = args.findIndex(isOption)
    const from = args.slice(0, first === -1 ? undefined : first)
    const isDeleting = args.some(
      (arg) => arg === '-delete' || startedIn(arg).some(([program = '']) => DELETES.test(nameOf(program))),
    )
    if (!isDeleting) return []
    // What is in the folder itself, not that.
    return (from.length === 0 ? ['.'] : from).map((word) => {
      const [place = null] = places([word])
      return place && join(place, findsGit(args, word) ? '.*' : '*')
    })
  }
  if (name !== 'git') return []
  const git = inGit(args, at)
  if (git === null) return []
  if (git.command === 'worktree' && git.rest[0] === 'remove')
    return plain(git.rest.slice(1)).map((word) => placeOf(word, git.folder))
  if (!GIT_LOSES.test(git.command)) return []
  const named = /^(clean|rm)$/.test(git.command) ? plain(git.rest) : []
  return ['.', ...named].map((word) => placeOf(word, git.folder)).map((place) => place && join(place, '*'))
}

const realOf = (path: string): Promise<string> =>
  realpath(path).catch(() =>
    dirname(path) === path ? path : realOf(dirname(path)).then((up) => join(up, basename(path))),
  )
/** A link itself is in the folder that it is in, but what is behind it isn't. */
const isWithin = async (folder: string, place: string) => {
  const real = join(await realOf(dirname(place)), basename(place))
  if (!isInside(folder, real) || real === folder) return false
  // What a git that was cut off left behind, and which stops every other.
  if (/\/\.git\/([\w-]+\/)*[\w-]+\.lock$/.test(real)) return true
  // Undo and all that wasn't pushed are in there.
  return !real
    .slice(folder.length + 1)
    .split(sep)
    .some(
      (part, at, parts) =>
        part === '.git' ||
        (/^\..*[*?[]/.test(part) &&
          matcherOf(part).test('.git') &&
          existsSync(join(folder, ...parts.slice(0, at), '.git'))),
    )
}

const VALUE = `"[^"$\`]*"|'[^']*'|[\\w./:@+-]+`
/** A line with what it says itself of its variables: `D=dist; rm -rf $D`. Only of those that get a value once. */
const filledIn = (line: string) => {
  let filled = line.replaceAll('$(pwd)', '$PWD')
  const given = [
    // A folder of its own, so deleting it is like deleting one in the folder.
    ...[...filled.matchAll(/(?<![\w$])(\w+)="?\$\(mktemp\b[^()]*\)"?/g)].map(
      ([, name = '']) => [name, 'mktemp'] as const,
    ),
    ...[...filled.matchAll(new RegExp(`(?<![\\w$-])(\\w+)=(${VALUE})(?=\\s*([;&\\n]|$))`, 'g'))].map(
      ([, name = '', value = '']) => [name, value.replace(/^["']|["']$/g, '')] as const,
    ),
    ...[...filled.matchAll(/\bfor\s+(\w+)\s+in\s+([\w./@*\s-]+?)\s*[;\n]/g)].map(([, name = '', all = '']) => {
      const values = all.split(/\s+/)
      return [name, values.length === 1 ? all : `{${values.join()}}`] as const
    }),
  ]
  for (const [name, value] of given) {
    // Such as a quote, which would make the rest of the line a text.
    if (!/^[\w./:@+ ,*{}-]*$/.test(value)) continue
    const times = filled.match(new RegExp(`(?<![\\w$-])${name}\\+?=|\\b(for|read)\\b[^;\\n]*\\b${name}\\b`, 'g'))
    if (times?.length === 1) filled = filled.replace(new RegExp(`\\$(${name}\\b|\\{${name}\\})`, 'g'), () => value)
  }
  return filled
}

/** Parts of a line may run in a shell of their own, whose `cd` doesn't move this one. */
const HAS_OTHER_SHELL = /[(`]|(?<!\|)\|(?!\|)|(?<![&>])&(?![&>])|sh\s+-\w*c\b/

/**
 * The first command in a line that waits for the user while nobody is there: one that pushes, publishes or changes
 * something for others, or deletes outside `folder`. `at`: where the shell is. It goes by names, and in doubt it waits,
 * but nothing tells what a script does.
 */
export const heldIn = async (told: string, at: string | null, folder: string): Promise<string | null> => {
  const root = await realOf(folder)
  const isTop = at !== null && isInside(root, await realOf(at)) && existsSync(join(root, '.git'))
  const line = filledIn(
    told.replaceAll(/(?:cd "?)?\$\(git rev-parse --show-toplevel\)/g, (all, before: number) =>
      isTop && !/\b(cd|pushd)\b/.test(told.slice(0, before)) ? all.replace(/\$\(.*/, () => root) : all,
    ),
  )
  const isOutside = async (place: string | null) => place === null || !(await isWithin(root, place))
  const isApart = HAS_OTHER_SHELL.test(line)
  const dropsByText = FEEDS_DATABASE.test(line) && DROPS.test(line)
  /** All that it may be in. */
  let here: ReadonlyArray<string | null> = [at]
  for (const words of startedIn(line).flatMap(withStarted)) {
    // What sets up a shell, such as `eval "$(fnm env)"`. The command itself is one of these too.
    if (words.join(' ') === 'eval $') continue
    const [program = '', ...args] = words
    const [to = ''] = args
    const places = here.flatMap((from) => losesFrom(words, from))
    if (dropsByText && DATABASE.test(nameOf(program))) return words.join(' ')
    if (reaches(words) || (await Promise.all(places.map(isOutside))).includes(true)) return words.join(' ')
    if (RUNS_TEXT.test(nameOf(program)))
      for (const from of here)
        for (const index of args.keys()) {
          const held = await heldIn(args.slice(index).join(' '), from, folder)
          if (held !== null) return held
        }
    if (/^(cd|pushd|popd)$/.test(program)) {
      const moved = here.map((from) => (to === '' ? null : placeOf(to, from)))
      here = isApart ? [...new Set([...here, ...moved])] : moved
      // Each `cd` may double them.
      if (here.length > 50) here = [null]
    }
  }
  return null
}

/** What others get in the user's name. */
const SPEAKS = /^(send|post|reply|respond|comment|invite|share|forward|notify|email|tweet)$/i
const READS = /^(get|list|read|search|find|fetch|view|show|describe)$/i
/** The same as a push, a pull request or a review of `gh`, or a message by another name. */
const WRITES_THERE = /(create|open|update)_?(pull|merge)_?request|create_or_update_file|review_write|add_?message$/i
/** The same for a tool of an MCP server, whose own name isn't about what it does. */
export const isHeldTool = (name: string) => {
  const [, tool] = /^mcp__.+?__(.+)$/.exec(name) ?? []
  if (tool === undefined) return false
  const parts = partsOf(tool)
  const [first = ''] = parts.filter((part) => READS.test(part) || GRAVE.test(part))
  if (READS.test(first) && !parts.includes('and')) return false
  return (
    isGrave(tool) ||
    WRITES_THERE.test(tool) ||
    (parts.some((part) => SPEAKS.test(part)) && !parts.some((part) => READS.test(part)))
  )
}
