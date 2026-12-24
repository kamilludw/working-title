#!/bin/sh
# Puts the packaged app in Applications (or the folder given), in place of the one there.
set -eu
cd "$(dirname "$0")/.."
into="${1:-/Applications}/Hearthside.app"
made="dist/mac-$(uname -m | sed 's/x86_64/x64/')/Hearthside.app"
[ "$made" = dist/mac-x64/Hearthside.app ] && made=dist/mac/Hearthside.app

# Replacing it while it runs would break it, and stop agents.
# With `-a`, or pgrep leaves out what it was started by: the app, in one of its own terminals.
if pgrep -a -f "^$into/Contents/MacOS/Hearthside" > /dev/null; then
  echo "Hearthside is running. Quit it first (⌘Q), once no agent is working." >&2
  exit 1
fi
# Next to it first, so that there is never half an app.
new="$into.new"
rm -rf "$new"
ditto "$made" "$new"
rm -rf "$into"
mv "$new" "$into"
echo "Installed in $into"
