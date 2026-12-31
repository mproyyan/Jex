export const DEFAULT_SEMANTIC_TIMEOUT_MS = 10_000;
export const DEFAULT_SEMANTIC_HEALTH_TIMEOUT_MS = 5_000;

export function parseCardLines(raw) {
  return String(raw || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function normalizeSemanticEndpoint(raw) {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
      return '';
    }
    return parsed.toString().replace(/\/+$/, '');
  } catch {
    return '';
  }
}

export function isSemanticConfigured(settings) {
  if (!settings?.semanticEnabled) return false;
  return Boolean(normalizeSemanticEndpoint(settings.semanticEndpoint));
}

export function buildScorePayload(jobs, settings) {
  const safeJobs = Array.isArray(jobs) ? jobs : [];
  const thresholdNum = Number(settings?.semanticThreshold);
  const threshold = Number.isFinite(thresholdNum)
    ? Math.min(0.95, Math.max(0.10, thresholdNum))
    : 0.70;

  return {
    jobs: safeJobs.map((job) => ({
      id: String(job?.id || ''),
      title: String(job?.title || ''),
      description: String(job?.description || ''),
      skills: Array.isArray(job?.skills) ? job.skills.map((s) => String(s || '').trim()).filter(Boolean) : [],
      screeningQuestions: Array.isArray(job?.screeningQuestions)
        ? job.screeningQuestions.map((q) => String(q || '').trim()).filter(Boolean)
        : []
    })),
    profile: {
      experiences: parseCardLines(settings?.semanticExperiences),
      negatives: parseCardLines(settings?.semanticNegatives),
      threshold
    }
  };
}

async function fetchJsonWithTimeout(url, options, timeoutMs, fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error(`Timeout after ${timeoutMs}ms`)), timeoutMs);
  try {
    const response = await fetchImpl(url, { ...options, signal: controller.signal });
    const text = await response.text();
    let json = null;
    if (text) {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    if (!response.ok) {
      const detail = json?.detail || text || `HTTP ${response.status}`;
      throw new Error(`HTTP ${response.status}: ${String(detail).slice(0, 200)}`);
    }
    return json;
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new Error(`Matcher request timed out after ${timeoutMs}ms`);
    }
    throw err;
  } finally {
    clearTimeout(timer);
  }
}

export async function scoreJobsWithMatcher(
  jobs,
  settings,
  { fetchImpl = fetch, timeoutMs = DEFAULT_SEMANTIC_TIMEOUT_MS } = {}
) {
  const safeJobs = Array.isArray(jobs) ? jobs : [];
  if (!isSemanticConfigured(settings) || safeJobs.length === 0) {
    return {
      ok: true,
      skipped: true,
      jobsWithMatch: safeJobs,
      error: ''
    };
  }

  const endpoint = normalizeSemanticEndpoint(settings.semanticEndpoint);
  const payload = buildScorePayload(safeJobs, settings);

  try {
    const data = await fetchJsonWithTimeout(
      `${endpoint}/score`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      },
      timeoutMs,
      fetchImpl
    );

    const results = Array.isArray(data?.results) ? data.results : [];
    const byId = new Map(results.map((r) => [String(r?.id || ''), r]));
    const jobsWithMatch = safeJobs.map((job) => {
      const match = byId.get(String(job?.id || '')) || null;
      return match ? { ...job, semanticMatch: match } : { ...job };
    });

    return {
      ok: true,
      skipped: false,
      jobsWithMatch,
      totalLatencyMs: data?.totalLatencyMs ?? null,
      error: ''
    };
  } catch (err) {
    return {
      ok: false,
      skipped: false,
      jobsWithMatch: safeJobs,
      error: String(err?.message || err || 'Gagal menghubungi semantic matcher.')
    };
  }
}

export async function testMatcherConnection(
  endpointRaw,
  { fetchImpl = fetch, timeoutMs = DEFAULT_SEMANTIC_HEALTH_TIMEOUT_MS } = {}
) {
  const endpoint = normalizeSemanticEndpoint(endpointRaw);
  if (!endpoint) {
    return { ok: false, error: 'Endpoint matcher tidak valid (gunakan http:// atau https://).' };
  }

  try {
    const data = await fetchJsonWithTimeout(
      `${endpoint}/health`,
      { method: 'GET' },
      timeoutMs,
      fetchImpl
    );
    return { ok: true, health: data };
  } catch (err) {
    return {
      ok: false,
      error: String(err?.message || err || 'Tidak dapat terhubung ke matcher.')
    };
  }
}

export async function testSinglePair(
  pairInput,
  settings,
  { fetchImpl = fetch, timeoutMs = DEFAULT_SEMANTIC_TIMEOUT_MS } = {}
) {
  const endpoint = normalizeSemanticEndpoint(settings?.semanticEndpoint);
  if (!endpoint) {
    return { ok: false, error: 'Endpoint matcher tidak valid (gunakan http:// atau https://).' };
  }

  const thresholdNum = Number(settings?.semanticThreshold);
  const threshold = Number.isFinite(thresholdNum)
    ? Math.min(0.95, Math.max(0.10, thresholdNum))
    : 0.70;

  const experiences = Array.isArray(pairInput?.experiences)
    ? pairInput.experiences.map((e) => String(e || '').trim()).filter(Boolean)
    : parseCardLines(settings?.semanticExperiences);
  const negatives = Array.isArray(pairInput?.negatives)
    ? pairInput.negatives.map((e) => String(e || '').trim()).filter(Boolean)
    : parseCardLines(settings?.semanticNegatives);

  const payload = {
    experience: pairInput?.experience ? String(pairInput.experience).trim() : null,
    experiences,
    negatives,
    title: String(pairInput?.title || ''),
    description: String(pairInput?.description || ''),
    skills: Array.isArray(pairInput?.skills) ? pairInput.skills : [],
    threshold
  };

  try {
    const result = await fetchJsonWithTimeout(
      `${endpoint}/test-pair`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      },
      timeoutMs,
      fetchImpl
    );
    return { ok: true, result };
  } catch (err) {
    return {
      ok: false,
      error: String(err?.message || err || 'Gagal menjalankan test match.')
    };
  }
}
