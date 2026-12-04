#!/bin/bash
# Double-click to start the Kalshi bot on a Mac: it opens in Terminal, and the bot opens its own browser tab once every coin has loaded.
# Press Ctrl+C in this window (or close the window) to stop the bot; its browser tab closes too. Closing the tab also stops the bot.
# First time only: if macOS says it cannot open this file, right-click it and choose Open (or run: chmod +x "Start Kalshi Bot.command").

cd "$(dirname "$0")" || exit 1
export PORT="${PORT:-5173}"
printf '\033]0;Kalshi Trading Bot\007' # the window's title

pause() { read -r -p "Press Return to close this window." _; }

# When the script ends (the bot stopped, or it could not start), this Terminal window closes too instead of showing "[Process completed]".
# Terminal asks before closing a window that still runs something, so the close is requested from the background, detached from this window,
# a moment after the script has ended. It finds the window by this script's terminal (tty), so no other Terminal window is touched.
MY_TTY="$(tty 2>/dev/null)"
close_this_window() {
  [ "$TERM_PROGRAM" = "Apple_Terminal" ] || return 0
  case "$MY_TTY" in /dev/*) ;; *) return 0 ;; esac
  command -v osascript >/dev/null 2>&1 || return 0
  perl -MPOSIX -e 'POSIX::setsid(); exec @ARGV' /bin/sh -c '
    sleep 0.7
    osascript \
      -e "on run argv" \
      -e "tell application \"Terminal\"" \
      -e "repeat with w in windows" \
      -e "try" \
      -e "repeat with t in tabs of w" \
      -e "if tty of t is (item 1 of argv) then" \
      -e "close w" \
      -e "return" \
      -e "end if" \
      -e "end repeat" \
      -e "end try" \
      -e "end repeat" \
      -e "end tell" \
      -e "end run" "$1"
  ' close-window "$MY_TTY" </dev/null >/dev/null 2>&1 &
}
trap close_this_window EXIT

# Node: a script opened from Finder may not see Node's folder (Homebrew, nvm), so look in the usual places too
if ! command -v node >/dev/null 2>&1; then
  for d in /opt/homebrew/bin /usr/local/bin "$HOME"/.nvm/versions/node/*/bin "$HOME"/.volta/bin; do
    [ -x "$d/node" ] && PATH="$d:$PATH"
  done
fi
if ! command -v node >/dev/null 2>&1; then
  echo "Node.js was not found. Install Node 22.18 or newer from https://nodejs.org and try again."
  pause
  exit 1
fi
# the bot runs its .ts files directly, which needs Node 22.18 or newer
if ! node -e 'const [a, b] = process.versions.node.split(".").map(Number); process.exit(a > 22 || (a === 22 && b >= 18) ? 0 : 1)'; then
  echo "This bot needs Node 22.18 or newer (this Mac has $(node -v)). Install it from https://nodejs.org and try again."
  pause
  exit 1
fi

# already running? just open the page
if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  echo "The bot is already running. Opening http://localhost:$PORT ..."
  open "http://localhost:$PORT"
  exit 0
fi

if [ ! -d node_modules ]; then
  echo "First run: installing packages..."
  if ! npm install; then
    echo "Installing the packages failed."
    pause
    exit 1
  fi
fi

echo "Starting the Kalshi bot on http://localhost:$PORT"
echo "The browser opens once every coin has loaded. Press Ctrl+C or close this window to stop it, and its tab closes too. Closing the tab also stops it."
echo
# the server opens the browser tab itself, and stops by itself when that tab is closed
node src/server/supervise.ts
code=$?
# stopped normally (Ctrl+C, the tab closed): done. Stopped by an error: keep the window open so the message can be read.
if [ "$code" -ne 0 ] && [ "$code" -ne 130 ]; then
  echo
  echo "The server stopped with an error."
  pause
fi
exit 0
