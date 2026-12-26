export function isValidUpworkJobUrl(rawUrl) {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || /[\u0000-\u001f\u007f\s]/.test(trimmed)) return false;

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return false;
  }

  if (parsed.protocol !== 'https:') return false;
  if (parsed.hostname.toLowerCase() !== 'www.upwork.com') return false;
  if (!parsed.pathname.startsWith('/jobs/')) return false;
  return /~[0-9a-zA-Z]+/.test(parsed.pathname);
}

export function buildConsoleFetchScript(jobUrl, reqId) {
  if (!isValidUpworkJobUrl(jobUrl)) {
    throw new Error('Invalid Upwork job URL.');
  }
  const safeUrl = JSON.stringify(jobUrl.trim());
  const safeReqId = JSON.stringify(String(reqId || ''));

  return `(() => {
  const url = ${safeUrl};
  const reqId = ${safeReqId};
  (async () => {
    try {
      const response = await fetch(url, {
        method: "GET",
        credentials: "include",
        headers: {
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8"
        }
      });
      const cfMitigated = response.headers.get("cf-mitigated") || "";
      const html = await response.text();
      copy(JSON.stringify({
        reqId,
        ok: response.ok,
        status: response.status,
        url: response.url || url,
        cfMitigated,
        html
      }));
    } catch (error) {
      copy(JSON.stringify({
        reqId,
        ok: false,
        status: 0,
        url,
        cfMitigated: "",
        html: "",
        error: String(error)
      }));
    }
  })();
})();`;
}

export function buildPasteProbeScript(probeToken) {
  return `copy(${JSON.stringify(String(probeToken || ''))});`;
}

export function parseClipboardPayload(rawText, expectedReqId) {
  if (typeof rawText !== 'string' || !rawText.trim()) return null;
  let parsed;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  if (expectedReqId && parsed.reqId !== expectedReqId) return null;

  return {
    reqId: String(parsed.reqId || ''),
    ok: Boolean(parsed.ok),
    status: typeof parsed.status === 'number' ? parsed.status : 0,
    url: typeof parsed.url === 'string' ? parsed.url : '',
    cfMitigated: typeof parsed.cfMitigated === 'string' ? parsed.cfMitigated : '',
    html: typeof parsed.html === 'string' ? parsed.html : '',
    error: typeof parsed.error === 'string' ? parsed.error : ''
  };
}

export function extractHtmlTitle(html) {
  if (typeof html !== 'string' || !html) return '';
  const match = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  if (!match || !match[1]) return '';
  return match[1].replace(/\s+/g, ' ').trim().slice(0, 120);
}

export function detectCloudflareResponse({ status = 0, cfMitigated = '', html = '', title = '' } = {}) {
  if (status === 403 || status === 429) return true;
  if (String(cfMitigated || '').trim()) return true;

  const lowerTitle = String(title || '').toLowerCase();
  const lowerSnippet = String(html || '').slice(0, 4000).toLowerCase();
  return (
    lowerTitle.includes('just a moment') ||
    lowerTitle.includes('attention required') ||
    lowerTitle.includes('tunggu sebentar') ||
    lowerSnippet.includes('just a moment') ||
    lowerSnippet.includes('attention required') ||
    lowerSnippet.includes('tunggu sebentar') ||
    lowerSnippet.includes('cf-turnstile') ||
    lowerSnippet.includes('challenge-stage') ||
    lowerSnippet.includes('challenge-running') ||
    lowerSnippet.includes('verify you are human') ||
    lowerSnippet.includes('verifikasi bahwa anda manusia')
  );
}
