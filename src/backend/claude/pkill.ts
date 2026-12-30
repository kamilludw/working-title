/**
 * What `pkill` and `killall` are for the commands of a chat's Claude: they end what fits and this chat started, and name
 * the rest. All on the usual output, as Claude often hides the other one.
 *
 * The chat's own are what comes from its Claude, but for its MCP servers, which are in Claude's own process group, and all
 * they start, and what has the chat's mark in its environment, or a parent with it. Not an installed app or what comes
 * from one: `open` hands the mark on.
 * What nobody can tell, such as when `ps` fails, isn't the chat's.
 *
 * Paths and variables come from macOS itself (`sysctl` with `KERN_PROCARGS2`): in `ps`, a program that gives itself a
 * title, as `next-server` does, has neither.
 */
export const PKILL = String.raw`#!/bin/sh
PATH=/usr/bin:/bin
nothing() {
  echo "Nothing ended. $1"
  exit 1
}

signal=-TERM
did=Ended
is=
before=0
named=$(printf %s "$1" | sed -E 's/^-([Ss][Ii][Gg])?//')
case $1 in
  -[0-9]*) is=signal ;;
  -?*) kill -l "$named" >/dev/null 2>&1 && is=signal ;;
esac
if [ "$is" = signal ]; then
  signal=-$named
  did="Sent $signal to"
  shift
fi

tool=$(basename "$0")
if [ "$tool" = killall ]; then
  case $1 in -*) nothing "Here killall takes a signal and names, not \"$1\"." ;; esac
else
  while getopts :finoxF:G:P:U:g:t:u: option; do
    case $option in [:?]) nothing "Here pkill doesn't take \"-$OPTARG\" like that." ;; esac
  done
  before=$((OPTIND - 1))
fi
at=0
for word; do
  at=$((at + 1))
  [ $at -gt $((before + 1)) ] || continue
  case $word in -?*) nothing "After the name, macOS takes \"$word\" as another name.
Put options first." ;; esac
done
if [ "$tool" = killall ]; then
  [ $# -gt 0 ] || nothing "No name was given."
  # To pgrep a name is a pattern.
  for word; do
    shift
    set -- "$@" "$(printf %s "$word" | sed 's/[][\.^$*+?(){}|]/\\&/g')"
  done
  set -- -x -- "$@"
fi

found=$(pgrep "$@" 2>/dev/null)
case $? in
  0) ;;
  1) nothing "No program fits." ;;
  *) nothing "macOS doesn't understand these options." ;;
esac

sorted=$({
  ps -axo pid=,ppid=,pgid=
  echo
  ps -axo pid= | perl -ne '
    BEGIN { $mark = "\0HEARTHSIDE_STARTED_BY=$ENV{HEARTHSIDE_STARTED_BY}\0"; $all = "\0" x (1 << 20) }
    $size = pack "Q", length $all;
    next if syscall 202, pack("i3", 1, 49, $_), 3, $all, $size, 0, 0;
    $isMarked = index(substr($all, 0, unpack "Q", $size), $mark) >= 0;
    printf "%d %d %s\n", $_, $isMarked, unpack "x4 Z*", $all;'
} 2>/dev/null | found=$found awk '
  function isOwn(pid,   at, below, marked) {
    for (at = pid; at in parent; at = parent[at]) {
      if (at == claude) return below && group[below] != group[claude]
      if (!(at in program)) return 0
      # What is in Xcode for developers, such as its Python, is no app.
      if (program[at] ~ /(^|\/)Applications\// && program[at] !~ /\/Contents\/Developer\//) return 0
      if (at in marks) marked = 1
      below = at
    }
    return at == 1 && marked
  }
  BEGIN {
    claude = ENVIRON["CLAUDE_PID"]
    chat = ENVIRON["HEARTHSIDE_STARTED_BY"]
  }
  NF == 0 { isTree = 1; next }
  !isTree && $1 > 1 {
    parent[$1] = $2
    group[$1] = $3
  }
  isTree {
    if ($2 && chat != "") marks[$1]
    program[$1] = $0
    sub(/^[0-9]+ [01] /, "", program[$1])
  }
  END {
    count = split(ENVIRON["found"], pids, "\n")
    for (i = 1; i <= count; i++) print (isOwn(pids[i]) ? "own" : "left"), pids[i]
  }')

ended=0
for pid in $(echo "$sorted" | sed -n 's/^own //p'); do
  /bin/kill "$signal" "$pid" 2>/dev/null && ended=$((ended + 1))
done
others=$(echo "$sorted" | sed -n 's/^left //p')
left=$(echo "$others" | grep -c .)
if [ $ended -gt 0 ]; then said="$did $ended."; else said="Nothing ended."; fi
case $left in
  0) echo "$said" ;;
  1) echo "$said Left 1 that is not this chat's:" ;;
  *) echo "$said Left $left that are not this chat's:" ;;
esac
if [ "$left" -gt 0 ]; then
  # Without their variables, which can be secrets.
  ps -ww -o command= -p "$(echo "$others" | head -5 | paste -sd , -)" | cut -c 1-100 | sed 's/^/  /'
  [ "$left" -le 5 ] || echo "  and $((left - 5)) more"
fi
[ $ended -gt 0 ]
`
