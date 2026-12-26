#!/usr/bin/env bash
set -euo pipefail

# Scoped exclusively to the UI automation process (not set globally in Compose)
export DISPLAY="${DISPLAY:-:1}"
export XAUTHORITY="${XAUTHORITY:-/config/.XDG/Xauthority}"
export AUTOMATION_HOST="${AUTOMATION_HOST:-127.0.0.1}"
export AUTOMATION_PORT="${AUTOMATION_PORT:-3210}"
export AUTOMATION_STATE_FILE="${AUTOMATION_STATE_FILE:-/config/upwork-radar-automation-state.json}"

exec node /opt/upwork-automation/server.js
