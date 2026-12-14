#!/bin/bash
# Called by the private Codespace lifecycle. Closing the desktop is safe.
set -eu
root=$(CDPATH= cd -- "$(dirname -- "$0")/../.." && pwd)
config="$HOME/.config/orbit"
queue=/workspaces/x-social-buffer-hourly/待審留言
if [ ! -s "$config/runner-key" ]; then exit 0; fi
umask 077
export RUNNER_TOKEN
RUNNER_TOKEN=$(cat "$config/runner-key")
export PLATFORM_URL=https://your-worker.your-subdomain.workers.dev
export PATH="$HOME/.local/bin:$HOME/nvm/current/bin:/usr/local/share/nvm/current/bin:$HOME/.npm-global/bin:/usr/local/bin:/usr/bin:/bin:$PATH"
if [ -z "${AGY_BIN:-}" ]; then
  AGY_BIN="$(command -v agy 2>/dev/null || echo "$HOME/.local/bin/agy")"
fi
export AGY_BIN
export AGY_MODEL="${AGY_MODEL:-gemini-4-neon-medium}"
mkdir -p "$config" "$queue"
# Strictly rate-limited multi-reader scraping daemon:
# 90-150s randomized per-request delay, max 12 queries/day per reader, max 4/session, HKT daytime only.
output=/workspaces/x-social-buffer-hourly/藍V補庫/daily-social-100
mkdir -p "$output"
nohup /usr/bin/python3 -Bu "$root/platform/scripts/collect_social_inventory.py" --multi-reader --max-queries-per-reader 12 --session-queries 4 --min-interval 90 --jitter 60 --output-dir "$output" </dev/null >>"$output/service.log" 2>&1 &
if [ "${1:-}" = collect-social ]; then exit 0; fi
args=(--sync-dir "$queue")
if [ -f "$config/platform-collect" ]; then args+=(--collect); fi
nohup flock -n -F "$config/agent.lock" /usr/bin/python3 -Bu "$root/platform/scripts/cloud_agent.py" "${args[@]}" </dev/null >>"$config/agent.log" 2>&1 &
if [ -x /opt/x-operations/reader_profile.py ] && [ -n "${DISPLAY:-}" ]; then
  nohup flock -n -F "$config/reader-panel.lock" /usr/bin/python3 -Bu "$root/platform/scripts/login_panel.py" </dev/null >>"$config/panel.log" 2>&1 &
fi
if [ -x /opt/x-login/bin/twitter ]; then
  writer="$root/platform/scripts/writer_accounts.py"
  nohup flock -n -F "$config/writer-service.lock" /usr/bin/python3 -Bu "$writer" serve </dev/null >>"$config/writer-service.log" 2>&1 &
  nohup flock -n -F "$config/writer-check.lock" /usr/bin/python3 -Bu "$writer" check-both </dev/null >>"$config/writer.log" 2>&1 &
  DISPLAY="${DISPLAY:-:1}" nohup flock -n -F "$config/writer-panel.lock" bash -c '
    for attempt in {1..45}; do
      if xhost >/dev/null 2>&1; then exec /usr/bin/python3 -Bu "$1" panel; fi
      sleep 2
    done
  ' _ "$writer" </dev/null >>"$config/writer-panel.log" 2>&1 &
fi
