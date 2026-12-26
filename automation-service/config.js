import fs from 'node:fs';
import path from 'node:path';

function parsePositiveInt(value, fallback) {
  const n = Number.parseInt(String(value ?? ''), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function readTokenFromFile(filePath) {
  if (!filePath) return '';
  try {
    return fs.readFileSync(filePath, 'utf8').trim();
  } catch {
    return '';
  }
}

export function loadConfig(env = process.env) {
  const host = String(env.AUTOMATION_HOST || '127.0.0.1').trim() || '127.0.0.1';
  const port = parsePositiveInt(env.AUTOMATION_PORT, 3210);
  const token = String(
    env.AUTOMATION_TOKEN || readTokenFromFile(env.AUTOMATION_TOKEN_FILE) || ''
  ).trim();
  const display = String(env.DISPLAY || ':1').trim() || ':1';
  const xauthority = String(env.XAUTHORITY || '/config/.XDG/Xauthority').trim() || '/config/.XDG/Xauthority';
  const stateFile = String(env.AUTOMATION_STATE_FILE || path.join('/tmp', 'upwork-radar-automation-state.json')).trim();
  const jobTimeoutMs = parsePositiveInt(env.AUTOMATION_JOB_TIMEOUT_MS, 25_000);
  const stepTimeoutMs = parsePositiveInt(env.AUTOMATION_STEP_TIMEOUT_MS, 5_000);
  const clipboardPollMs = parsePositiveInt(env.AUTOMATION_CLIPBOARD_POLL_MS, 300);

  return {
    host,
    port,
    token,
    display,
    xauthority,
    stateFile,
    jobTimeoutMs,
    stepTimeoutMs,
    clipboardPollMs
  };
}
