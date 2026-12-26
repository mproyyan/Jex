import crypto from 'node:crypto';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { loadConfig } from './config.js';
import { createAutomationRunner } from './runner.js';
import { isValidUpworkJobUrl } from './validators.js';
import { createX11Controller } from './x11.js';

function tokensMatch(expected, provided) {
  if (!expected) return true;
  if (typeof provided !== 'string' || !provided) return false;
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(provided, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function readJsonBody(req, maxBytes = 64 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Request body too large.'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('Invalid JSON body.'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body)
  });
  res.end(body);
}

export function createAutomationServer({ config, runner }) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url || '/', `http://${config.host}:${config.port}`);
    const authHeader = String(req.headers.authorization || '');
    const bearerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    const providedToken = String(req.headers['x-automation-token'] || bearerToken || '').trim();

    if (!tokensMatch(config.token, providedToken)) {
      sendJson(res, 401, { ok: false, error: 'Unauthorized: invalid automation token.' });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/status') {
      sendJson(res, 200, runner.getStatus());
      return;
    }

    if (req.method === 'POST' && url.pathname === '/fetch-job') {
      let body;
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: String(err?.message || err) });
        return;
      }

      if (!isValidUpworkJobUrl(body.url)) {
        sendJson(res, 400, {
          ok: false,
          status: 'invalid_url',
          error: 'Only valid https://www.upwork.com/jobs/... URLs are allowed.'
        });
        return;
      }

      const result = await runner.enqueueFetchJob({
        url: body.url,
        jobId: body.jobId || '',
        title: body.title || ''
      });
      const statusCode = result.ok
        ? 200
        : (result.status === 'awaiting_paste_confirmation' || result.status === 'cloudflare_challenge')
          ? 409
          : result.status === 'timeout'
            ? 504
            : 502;
      sendJson(res, statusCode, result);
      return;
    }

    if (req.method === 'POST' && url.pathname === '/resume') {
      let body = {};
      try {
        body = await readJsonBody(req);
      } catch (err) {
        sendJson(res, 400, { ok: false, error: String(err?.message || err) });
        return;
      }
      const result = await runner.resume({
        confirmPasting: body.confirmPasting !== false
      });
      sendJson(res, result.ok ? 200 : 409, result);
      return;
    }

    if (req.method === 'POST' && url.pathname === '/clear-pause') {
      sendJson(res, 200, runner.clearPause());
      return;
    }

    sendJson(res, 404, { ok: false, error: 'Not found.' });
  });

  return server;
}

const isDirectRun =
  process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;

if (isDirectRun) {
  const config = loadConfig(process.env);
  const x11 = createX11Controller({
    display: config.display,
    xauthority: config.xauthority,
    stepTimeoutMs: config.stepTimeoutMs
  });
  const runner = createAutomationRunner({
    x11,
    stateFile: config.stateFile,
    jobTimeoutMs: config.jobTimeoutMs,
    clipboardPollMs: config.clipboardPollMs
  });
  const server = createAutomationServer({ config, runner });

  const shutdown = (signal) => {
    console.info(`[Automation] Received ${signal}, shutting down...`);
    x11.cleanupChildren();
    server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 2_000).unref();
  };

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));

  server.listen(config.port, config.host, () => {
    console.info(
      `[Automation] Listening on http://${config.host}:${config.port} (auth: ${config.token ? 'enabled' : 'disabled'})`
    );
  });
}
