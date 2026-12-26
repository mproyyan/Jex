import { spawn } from 'node:child_process';

function parseWmctrlLines(stdout) {
  const lines = String(stdout || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

  const windows = [];
  for (const line of lines) {
    const match = line.match(/^(0x[0-9a-fA-F]+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(.*)$/);
    if (!match) continue;
    windows.push({
      id: match[1],
      desktop: match[2],
      wmClass: match[3],
      host: match[4],
      title: match[5]
    });
  }
  return windows;
}

export function createX11Controller({ display = ':1', xauthority = '/config/.XDG/Xauthority', stepTimeoutMs = 5_000 } = {}) {
  const activeChildren = new Set();

  function getEnv() {
    return {
      ...process.env,
      DISPLAY: display,
      XAUTHORITY: xauthority
    };
  }

  function runCommand(binary, args, { stdinText = null, timeoutMs = stepTimeoutMs, ignoreOutput = false } = {}) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let stdout = '';
      let stderr = '';
      let child;

      try {
        child = spawn(binary, args, {
          shell: false,
          env: getEnv(),
          stdio: [
            stdinText !== null ? 'pipe' : 'ignore',
            ignoreOutput ? 'ignore' : 'pipe',
            ignoreOutput ? 'ignore' : 'pipe'
          ]
        });
      } catch (err) {
        reject(new Error(`Failed to spawn ${binary}: ${String(err?.message || err)}`));
        return;
      }

      activeChildren.add(child);

      const finish = (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        activeChildren.delete(child);
        if (code === 0) {
          resolve({ stdout, stderr, code });
        } else {
          reject(new Error(`${binary} exited with code ${code}: ${stderr.trim() || stdout.trim()}`));
        }
      };

      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try {
          child.kill('SIGTERM');
          setTimeout(() => {
            try {
              child.kill('SIGKILL');
            } catch {
              // Already exited
            }
          }, 500);
        } catch {
          // Already exited
        }
        activeChildren.delete(child);
        reject(new Error(`${binary} timed out after ${timeoutMs}ms`));
      }, timeoutMs);

      if (child.stdout) {
        child.stdout.on('data', (chunk) => {
          stdout += chunk.toString('utf8');
        });
      }

      if (child.stderr) {
        child.stderr.on('data', (chunk) => {
          stderr += chunk.toString('utf8');
        });
      }

      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        activeChildren.delete(child);
        reject(new Error(`${binary} error: ${String(err?.message || err)}`));
      });

      if (ignoreOutput) {
        child.on('exit', (code) => finish(code));
      }
      child.on('close', (code) => finish(code));

      if (child.stdin) {
        if (stdinText !== null) {
          child.stdin.write(stdinText, 'utf8');
        }
        child.stdin.end();
      }
    });
  }

  async function listWindows() {
    const res = await runCommand('wmctrl', ['-lx']);
    return parseWmctrlLines(res.stdout);
  }

  async function focusChromiumWindow({ preferDevTools = true } = {}) {
    const windows = await listWindows();
    const devToolsWindow = windows.find(
      (w) =>
        /devtools/i.test(w.title) &&
        /(chrom|google-chrome)/i.test(`${w.wmClass} ${w.title}`)
    );
    const upworkWindow = windows.find(
      (w) =>
        /upwork/i.test(w.title) &&
        /(chrom|google-chrome)/i.test(`${w.wmClass} ${w.title}`)
    );
    const anyChromiumWindow = windows.find(
      (w) => /(chrom|google-chrome)/i.test(w.wmClass)
    );

    const target = (preferDevTools && devToolsWindow) || upworkWindow || devToolsWindow || anyChromiumWindow;
    if (!target) {
      throw new Error('No Chromium window found on X11 display.');
    }

    await runCommand('wmctrl', ['-i', '-a', target.id]);
    try {
      await runCommand('xdotool', ['windowactivate', '--sync', target.id]);
    } catch {
      // wmctrl activation already ran; xdotool sync is best-effort
    }

    return {
      windowId: target.id,
      title: target.title,
      wmClass: target.wmClass,
      isDevToolsWindow: /devtools/i.test(target.title)
    };
  }

  async function sendKey(combo) {
    const allowedCombos = new Set(['ctrl+shift+j', 'ctrl+v', 'Return', 'Escape']);
    if (!allowedCombos.has(combo)) {
      throw new Error(`Disallowed key combo: ${combo}`);
    }
    await runCommand('xdotool', ['key', '--clearmodifiers', combo]);
  }

  async function writeClipboard(text) {
    await runCommand('xclip', ['-selection', 'clipboard', '-i'], {
      stdinText: String(text ?? ''),
      ignoreOutput: true
    });
  }

  async function readClipboard() {
    try {
      const res = await runCommand('xclip', ['-selection', 'clipboard', '-o'], {
        timeoutMs: Math.max(stepTimeoutMs, 8_000)
      });
      return res.stdout;
    } catch (err) {
      // xclip returns exit code 1 when clipboard is empty
      if (/target STRING not available|exited with code 1/i.test(String(err?.message || ''))) {
        return '';
      }
      throw err;
    }
  }

  async function clearClipboard() {
    await writeClipboard('');
  }

  function cleanupChildren() {
    for (const child of activeChildren) {
      try {
        child.kill('SIGTERM');
      } catch {
        // Ignore
      }
    }
    activeChildren.clear();
  }

  return {
    listWindows,
    focusChromiumWindow,
    sendKey,
    writeClipboard,
    readClipboard,
    clearClipboard,
    cleanupChildren
  };
}
