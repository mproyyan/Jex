import assert from 'node:assert/strict';
import {
  buildScorePayload,
  isSemanticConfigured,
  normalizeSemanticEndpoint,
  parseCardLines,
  scoreJobsWithMatcher,
  testMatcherConnection,
  testSinglePair
} from '../extension/lib/semanticMatcher.js';

// parseCardLines
assert.deepEqual(parseCardLines(''), []);
assert.deepEqual(parseCardLines('  Line 1  \r\n\n  Line 2\n   '), ['Line 1', 'Line 2']);

// normalizeSemanticEndpoint
assert.equal(normalizeSemanticEndpoint('http://matcher:8787///'), 'http://matcher:8787');
assert.equal(normalizeSemanticEndpoint('https://matcher.local/api/'), 'https://matcher.local/api');
assert.equal(normalizeSemanticEndpoint('ftp://matcher:8787'), '');
assert.equal(normalizeSemanticEndpoint('not-a-url'), '');
assert.equal(normalizeSemanticEndpoint(''), '');

// isSemanticConfigured
assert.equal(isSemanticConfigured({ semanticEnabled: false, semanticEndpoint: 'http://matcher:8787' }), false);
assert.equal(isSemanticConfigured({ semanticEnabled: true, semanticEndpoint: '' }), false);
assert.equal(isSemanticConfigured({ semanticEnabled: true, semanticEndpoint: 'http://matcher:8787' }), true);

// buildScorePayload excludes volatile fields and parses cards
const payload = buildScorePayload(
  [
    {
      id: '101',
      title: 'Website for selling glasses',
      description: 'Online store with variants.',
      skills: ['Web Development', '  '],
      screeningQuestions: ['Share examples'],
      proposalsTier: '10 to 15',
      postedText: '5 min ago'
    }
  ],
  {
    semanticExperiences: 'Built Laravel e-commerce\nBuilt Go API',
    semanticNegatives: 'Figma-only mockups',
    semanticThreshold: 0.70
  }
);
assert.equal(payload.jobs.length, 1);
assert.equal('proposalsTier' in payload.jobs[0], false);
assert.equal('postedText' in payload.jobs[0], false);
assert.deepEqual(payload.jobs[0].skills, ['Web Development']);
assert.deepEqual(payload.profile.experiences, ['Built Laravel e-commerce', 'Built Go API']);
assert.deepEqual(payload.profile.negatives, ['Figma-only mockups']);
assert.equal(payload.profile.threshold, 0.70);

// scoreJobsWithMatcher skips cleanly when disabled
{
  let called = false;
  const res = await scoreJobsWithMatcher(
    [{ id: '1', title: 'Job' }],
    { semanticEnabled: false, semanticEndpoint: 'http://matcher:8787' },
    { fetchImpl: async () => { called = true; throw new Error('Should not call'); } }
  );
  assert.equal(res.ok, true);
  assert.equal(res.skipped, true);
  assert.equal(called, false);
}

// scoreJobsWithMatcher happy path attaches semanticMatch preserving order
{
  const jobs = [
    { id: '1', title: 'Glasses store' },
    { id: '2', title: 'Logo design' }
  ];
  const res = await scoreJobsWithMatcher(
    jobs,
    { semanticEnabled: true, semanticEndpoint: 'http://matcher:8787', semanticThreshold: 0.70 },
    {
      fetchImpl: async (url, opts) => {
        assert.equal(url, 'http://matcher:8787/score');
        assert.equal(opts.method, 'POST');
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({
            totalLatencyMs: 32.5,
            results: [
              { id: '2', score: 0.0, scorePercent: 0, matched: false },
              { id: '1', score: 0.75, scorePercent: 75, matched: true, bestExperience: 'Built Laravel store' }
            ]
          })
        };
      }
    }
  );
  assert.equal(res.ok, true);
  assert.equal(res.skipped, false);
  assert.equal(res.jobsWithMatch[0].id, '1');
  assert.equal(res.jobsWithMatch[0].semanticMatch.matched, true);
  assert.equal(res.jobsWithMatch[0].semanticMatch.scorePercent, 75);
  assert.equal(res.jobsWithMatch[1].id, '2');
  assert.equal(res.jobsWithMatch[1].semanticMatch.matched, false);
}

// scoreJobsWithMatcher fail-open on HTTP 500
{
  const jobs = [{ id: '1', title: 'Glasses store' }];
  const res = await scoreJobsWithMatcher(
    jobs,
    { semanticEnabled: true, semanticEndpoint: 'http://matcher:8787' },
    {
      fetchImpl: async () => ({
        ok: false,
        status: 500,
        text: async () => JSON.stringify({ detail: 'Model error' })
      })
    }
  );
  assert.equal(res.ok, false);
  assert.equal(res.jobsWithMatch, jobs);
  assert.match(res.error, /500/);
}

// scoreJobsWithMatcher fail-open on timeout
{
  const jobs = [{ id: '1', title: 'Glasses store' }];
  const res = await scoreJobsWithMatcher(
    jobs,
    { semanticEnabled: true, semanticEndpoint: 'http://matcher:8787' },
    {
      timeoutMs: 20,
      fetchImpl: (_url, opts) => new Promise((_resolve, reject) => {
        opts.signal.addEventListener('abort', () => {
          const e = new Error('aborted');
          e.name = 'AbortError';
          reject(e);
        });
      })
    }
  );
  assert.equal(res.ok, false);
  assert.equal(res.jobsWithMatch, jobs);
  assert.match(res.error, /timed out/i);
}

// testMatcherConnection
{
  const okRes = await testMatcherConnection('http://matcher:8787', {
    fetchImpl: async (url) => {
      assert.equal(url, 'http://matcher:8787/health');
      return {
        ok: true,
        status: 200,
        text: async () => JSON.stringify({ status: 'ok', modelsLoaded: true })
      };
    }
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.health.modelsLoaded, true);

  const badRes = await testMatcherConnection('invalid');
  assert.equal(badRes.ok, false);
}

// testSinglePair
{
  const pairRes = await testSinglePair(
    { title: 'Glasses store', description: 'Selling glasses online' },
    { semanticEndpoint: 'http://matcher:8787', semanticThreshold: 0.70, semanticExperiences: 'Built Laravel store' },
    {
      fetchImpl: async (url, opts) => {
        assert.equal(url, 'http://matcher:8787/test-pair');
        const body = JSON.parse(opts.body);
        assert.equal(body.threshold, 0.70);
        assert.deepEqual(body.experiences, ['Built Laravel store']);
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ id: 'test-pair', scorePercent: 75, matched: true })
        };
      }
    }
  );
  assert.equal(pairRes.ok, true);
  assert.equal(pairRes.result.matched, true);
}

console.log('ALL semantic matcher tests passed!');
