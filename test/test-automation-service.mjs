import assert from 'node:assert/strict';
import { createAutomationRunner } from '../automation-service/runner.js';
import { createAutomationServer } from '../automation-service/server.js';
import {
  buildConsoleFetchScript,
  buildPasteProbeScript,
  detectCloudflareResponse,
  extractHtmlTitle,
  isValidUpworkJobUrl,
  parseClipboardPayload
} from '../automation-service/validators.js';

// 1. URL validation
assert.equal(isValidUpworkJobUrl('https://www.upwork.com/jobs/~022136449555436243836?referrer_url_path=%2Fnx%2Ffind-work%2Fmy-feed'), true);
assert.equal(isValidUpworkJobUrl('https://www.upwork.com/jobs/Node-Dev_~02123456/'), true);
assert.equal(isValidUpworkJobUrl('http://www.upwork.com/jobs/~02123'), false);
assert.equal(isValidUpworkJobUrl('https://evil.com/jobs/~02123'), false);
assert.equal(isValidUpworkJobUrl('https://www.upwork.com/nx/find-work/my-feed'), false);
assert.equal(isValidUpworkJobUrl('https://www.upwork.com/jobs/~02123";alert(1)//'), true); // parsed safely via JSON.stringify below
assert.equal(isValidUpworkJobUrl('https://www.upwork.com/jobs/~02123\nrm -rf /'), false);

// 2. Safe script serialization (no unescaped injection)
const trickyUrl = 'https://www.upwork.com/jobs/~02123?x="test"&y=1';
const script = buildConsoleFetchScript(trickyUrl, 'req-1');
assert.ok(script.includes(`const url = ${JSON.stringify(trickyUrl)};`));
assert.ok(script.includes('credentials: "include"'));
assert.ok(script.includes('_copy(JSON.stringify({'));
assert.ok(script.endsWith('})(copy);'));

const probe = buildPasteProbeScript('TOKEN_123');
assert.equal(probe, 'copy("TOKEN_123");');

// 3. Clipboard payload validation & Cloudflare detection
assert.equal(parseClipboardPayload('not json', 'r1'), null);
assert.equal(parseClipboardPayload(JSON.stringify({ reqId: 'other', ok: true }), 'r1'), null);
const validClip = parseClipboardPayload(
  JSON.stringify({ reqId: 'r1', ok: true, status: 200, url: trickyUrl, cfMitigated: '', html: '<title>Upwork</title>' }),
  'r1'
);
assert.equal(validClip.status, 200);
assert.equal(extractHtmlTitle(validClip.html), 'Upwork');

assert.equal(detectCloudflareResponse({ status: 403 }), true);
assert.equal(detectCloudflareResponse({ status: 429 }), true);
assert.equal(detectCloudflareResponse({ status: 200, cfMitigated: 'challenge' }), true);
assert.equal(detectCloudflareResponse({ status: 200, title: 'Just a moment...' }), true);
assert.equal(detectCloudflareResponse({ status: 200, title: 'Upwork Job', html: '<div>Normal</div>' }), false);

// 4. Mock X11 controller verifying Self-XSS pause -> manual allow pasting -> resume -> Cloudflare pause
function createMockX11() {
  let clipboard = '';
  let pastingAllowed = false;
  let nextFetchResponse = { ok: true, status: 200, cfMitigated: '', html: '<title>Job OK</title><div id="ok"></div>' };
  const keysSent = [];
  const typedCommands = [];

  return {
    keysSent,
    typedCommands,
    setPastingAllowed(v) { pastingAllowed = v; },
    setNextFetchResponse(r) { nextFetchResponse = r; },
    async focusChromiumWindow() {
      return { windowId: '0x1', title: 'Upwork - Chromium', wmClass: 'chromium', isDevToolsWindow: false };
    },
    async sendKey(combo) {
      keysSent.push(combo);
      if (combo === 'Return' && pastingAllowed) {
        if (clipboard.startsWith('copy("UPWORK_RADAR_PASTE_OK_')) {
          const m = clipboard.match(/copy\("([^"]+)"\)/);
          if (m) clipboard = m[1];
        } else if (clipboard.includes('const reqId = ')) {
          const m = clipboard.match(/const reqId = "([^"]+)";/);
          const reqId = m ? m[1] : '';
          clipboard = JSON.stringify({ reqId, ...nextFetchResponse });
        }
      }
    },
    async writeClipboard(text) {
      typedCommands.push(text);
      clipboard = text;
    },
    async readClipboard() {
      return clipboard;
    },
    async clearClipboard() {
      clipboard = '';
    },
    cleanupChildren() {}
  };
}

const mockX11 = createMockX11();
const runner = createAutomationRunner({
  x11: mockX11,
  jobTimeoutMs: 1_500,
  clipboardPollMs: 10,
  probeTimeoutMs: 80,
  keyDelayMs: 1,
  openDevToolsDelayMs: 1,
  sleep: () => Promise.resolve()
});

// First run: pasting blocked -> pauses with awaiting_paste_confirmation, never types 'allow pasting'
const pausedRes = await runner.enqueueFetchJob({
  url: 'https://www.upwork.com/jobs/~02123456',
  jobId: 'job-1',
  title: 'Test Job'
});
assert.equal(pausedRes.ok, false);
assert.equal(pausedRes.status, 'awaiting_paste_confirmation');
assert.ok(!mockX11.typedCommands.some((t) => t.toLowerCase().includes('allow pasting')));
assert.equal(runner.getStatus().pausedJob.jobId, 'job-1');

// User manually allows pasting, then clicks resume
mockX11.setPastingAllowed(true);
const resumedRes = await runner.resume({ confirmPasting: true });
assert.equal(resumedRes.ok, true);
assert.equal(resumedRes.status, 'ok');
assert.equal(resumedRes.httpStatus, 200);
assert.equal(runner.getStatus().pausedJob, null);
assert.equal(runner.getStatus().pastingConfirmed, true);

// Cloudflare response pauses job without bypassing
mockX11.setNextFetchResponse({ ok: false, status: 403, cfMitigated: 'challenge', html: '<title>Just a moment...</title>' });
const cfRes = await runner.enqueueFetchJob({
  url: 'https://www.upwork.com/jobs/~02999999',
  jobId: 'job-cf',
  title: 'CF Job'
});
assert.equal(cfRes.ok, false);
assert.equal(cfRes.status, 'cloudflare_challenge');
assert.equal(runner.getStatus().state, 'cloudflare_challenge');
runner.clearPause();

// 5. HTTP server auth + routing check on ephemeral port
const config = { host: '127.0.0.1', port: 0, token: 'test-secret' };
const server = createAutomationServer({ config, runner });
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
const { port } = server.address();
const baseUrl = `http://127.0.0.1:${port}`;

try {
  const unauth = await fetch(`${baseUrl}/status`);
  assert.equal(unauth.status, 401);

  const authStatus = await fetch(`${baseUrl}/status`, {
    headers: { 'X-Automation-Token': 'test-secret' }
  });
  assert.equal(authStatus.status, 200);
  const statusJson = await authStatus.json();
  assert.equal(statusJson.ok, true);

  const badUrlRes = await fetch(`${baseUrl}/fetch-job`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Automation-Token': 'test-secret' },
    body: JSON.stringify({ url: 'https://google.com' })
  });
  assert.equal(badUrlRes.status, 400);

  mockX11.setNextFetchResponse({ ok: true, status: 200, cfMitigated: '', html: '<title>HTTP OK</title>' });
  const goodRes = await fetch(`${baseUrl}/fetch-job`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Automation-Token': 'test-secret' },
    body: JSON.stringify({ url: 'https://www.upwork.com/jobs/~02777777', jobId: 'job-http' })
  });
  assert.equal(goodRes.status, 200);
  const goodJson = await goodRes.json();
  assert.equal(goodJson.ok, true);
  assert.equal(goodJson.httpStatus, 200);
} finally {
  server.close();
}

console.log('ALL automation-service tests passed!');
