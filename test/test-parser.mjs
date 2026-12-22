import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const html = fs.readFileSync(path.join(rootDir, 'example.html'), 'utf8');
const parserCode = fs.readFileSync(path.join(rootDir, 'extension/lib/parser.js'), 'utf8');

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
  'path', 'rect', 'circle', 'line', 'polygon', 'polyline', 'ellipse'
]);

function decodeEntities(str) {
  return String(str || '')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#(\d+);/g, (_m, n) => String.fromCharCode(Number.parseInt(n, 10)))
    .replace(/&#x([0-9a-fA-F]+);/g, (_m, n) => String.fromCharCode(Number.parseInt(n, 16)));
}

function parseAttributes(raw) {
  const attrs = {};
  const attrRe = /([a-zA-Z0-9_:@.-]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;
  let m;
  while ((m = attrRe.exec(raw)) !== null) {
    const key = m[1].toLowerCase();
    const val = m[2] ?? m[3] ?? m[4] ?? '';
    attrs[key] = decodeEntities(val);
  }
  return attrs;
}

function matchesSimpleSelector(node, sel) {
  if (!node || node.type !== 'element') return false;
  let s = sel.trim();
  if (!s) return false;

  // Tag name at start
  const tagMatch = s.match(/^[a-zA-Z][a-zA-Z0-9_-]*/);
  if (tagMatch) {
    if (node.tagName !== tagMatch[0].toLowerCase()) return false;
    s = s.slice(tagMatch[0].length);
  }

  // Attribute selectors [attr] or [attr="value"]
  let failed = false;
  s = s.replace(/\[([a-zA-Z0-9_:-]+)(?:="([^"]*)")?\]/g, (_m, attr, val) => {
    const key = attr.toLowerCase();
    if (!(key in node.attrs)) {
      failed = true;
      return '';
    }
    if (val !== undefined && node.attrs[key] !== val) {
      failed = true;
    }
    return '';
  });
  if (failed) return false;

  // Class selectors
  const classMatches = s.match(/\.[a-zA-Z0-9_-]+/g) || [];
  if (classMatches.length > 0) {
    const nodeClasses = new Set(String(node.attrs.class || '').split(/\s+/).filter(Boolean));
    for (const cm of classMatches) {
      if (!nodeClasses.has(cm.slice(1))) return false;
    }
  }
  s = s.replace(/\.[a-zA-Z0-9_-]+/g, '');

  return s.trim() === '';
}

function matchesDescendantSelector(node, selector) {
  const parts = selector.trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return false;
  if (!matchesSimpleSelector(node, parts[parts.length - 1])) return false;

  let cur = node.parentElement;
  for (let i = parts.length - 2; i >= 0; i -= 1) {
    let found = false;
    while (cur) {
      if (matchesSimpleSelector(cur, parts[i])) {
        found = true;
        cur = cur.parentElement;
        break;
      }
      cur = cur.parentElement;
    }
    if (!found) return false;
  }
  return true;
}

class LiteNode {
  constructor(type, tagName = '', attrs = {}, text = '') {
    this.type = type;
    this.tagName = tagName;
    this.attrs = attrs;
    this.text = text;
    this.childNodes = [];
    this.parentElement = null;
  }

  get children() {
    return this.childNodes.filter((c) => c.type === 'element');
  }

  get nextElementSibling() {
    if (!this.parentElement) return null;
    const siblings = this.parentElement.children;
    const idx = siblings.indexOf(this);
    return idx >= 0 && idx + 1 < siblings.length ? siblings[idx + 1] : null;
  }

  get className() {
    return this.attrs.class || '';
  }

  get classList() {
    const set = new Set(String(this.attrs.class || '').split(/\s+/).filter(Boolean));
    return {
      contains: (c) => set.has(c)
    };
  }

  get textContent() {
    if (this.type === 'text') return this.text;
    return this.childNodes.map((c) => c.textContent).join('');
  }

  getAttribute(name) {
    const key = String(name).toLowerCase();
    return key in this.attrs ? this.attrs[key] : null;
  }

  querySelectorAll(selectorList) {
    const selectors = selectorList.split(',').map((s) => s.trim()).filter(Boolean);
    const results = [];
    const seen = new Set();

    const walk = (node) => {
      for (const child of node.childNodes) {
        if (child.type !== 'element') continue;
        for (const sel of selectors) {
          if (matchesDescendantSelector(child, sel) && !seen.has(child)) {
            seen.add(child);
            results.push(child);
            break;
          }
        }
        walk(child);
      }
    };

    walk(this);
    return results;
  }

  querySelector(selectorList) {
    const list = this.querySelectorAll(selectorList);
    return list.length > 0 ? list[0] : null;
  }
}

function buildDom(markup) {
  const doc = new LiteNode('document', '#document');
  const stack = [doc];

  // Skip script and style contents cleanly so CSS/JS doesn't confuse tag matching
  const tokenRe = /<!--[\s\S]*?-->|<script\b[^>]*>[\s\S]*?<\/script>|<style\b[^>]*>[\s\S]*?<\/style>|<\/([a-zA-Z0-9-]+)\s*>|<([a-zA-Z0-9-]+)([^>]*?)(\/?)>|([^<]+)/gi;
  let m;
  while ((m = tokenRe.exec(markup)) !== null) {
    if (m[0].startsWith('<!--') || /^<(script|style)\b/i.test(m[0])) {
      continue;
    }
    if (m[1]) {
      const endTag = m[1].toLowerCase();
      for (let i = stack.length - 1; i > 0; i -= 1) {
        if (stack[i].tagName === endTag) {
          stack.length = i;
          break;
        }
      }
    } else if (m[2]) {
      const tag = m[2].toLowerCase();
      const attrs = parseAttributes(m[3] || '');
      const selfClosing = m[4] === '/' || VOID_TAGS.has(tag);
      const el = new LiteNode('element', tag, attrs);
      const parent = stack[stack.length - 1];
      el.parentElement = parent;
      parent.childNodes.push(el);
      if (!selfClosing) {
        stack.push(el);
      }
    } else if (m[5]) {
      const textNode = new LiteNode('text', '#text', {}, decodeEntities(m[5]));
      stack[stack.length - 1].childNodes.push(textNode);
    }
  }

  return doc;
}

const sandbox = {
  globalThis: null,
  URL
};
sandbox.globalThis = sandbox;
vm.createContext(sandbox);
vm.runInContext(parserCode, sandbox);

const doc = buildDom(html);
const jobs = JSON.parse(JSON.stringify(sandbox.UpworkFeedParser.extractJobsFromDocument(doc)));

assert.equal(jobs.length, 10, `Expected 10 job tiles, got ${jobs.length}`);

// Check job 0
const j0 = jobs[0];
assert.equal(j0.id, '2135385190639732035');
assert.equal(j0.title, 'Node.js Backend Engineer · EU Time zone');
assert.equal(
  j0.url,
  'https://www.upwork.com/jobs/~022135385190639732035?referrer_url_path=%2Fnx%2Ffind-work%2Fmy-feed'
);
assert.equal(j0.postedText, 'Posted 7 minutes ago');
assert.equal(j0.proposalsTier, 'Fewer than 5');
assert.equal(j0.proposalCount, 1);
assert.equal(j0.budget, 'Hourly: $45-$70');
assert.equal(j0.experienceLevel, 'Expert');
assert.equal(j0.estTime, 'Est. Time: More than 6 months');
assert.equal(j0.hoursPerWeek, '30+ hrs/week');
assert.equal(j0.paymentVerified, true);
assert.equal(j0.clientRating, null);
assert.equal(j0.clientLocation, 'Philippines');
assert.equal(j0.isHiringNow, true);
assert.equal(j0.isApplied, false);
assert.deepEqual(j0.skills, ['Node.js', 'API', 'MongoDB', 'Blockchain', 'PostgreSQL', 'MySQL']);

// Check job 1 (unverified payment, Hourly without range)
const j1 = jobs[1];
assert.equal(j1.id, '2135384391117011408');
assert.equal(j1.budget, 'Hourly');
assert.equal(j1.experienceLevel, 'Entry level');
assert.equal(j1.paymentVerified, false);
assert.equal(j1.clientLocation, 'United Kingdom');
assert.equal(j1.proposalCount, 13);

// Check job 2 (applied badge)
const j2 = jobs[2];
assert.equal(j2.id, '2135382088855157200');
assert.equal(j2.isApplied, true);
assert.equal(j2.paymentVerified, true);
assert.equal(j2.clientLocation, 'Indonesia');

// Check job 5 (client rating + hourly + Saudi Arabia)
const j5 = jobs[5];
assert.equal(j5.id, '2135371849728918851');
assert.equal(j5.budget, 'Hourly: $8-$13');
assert.equal(j5.experienceLevel, 'Intermediate');
assert.equal(j5.clientRating, '4.7');
assert.equal(j5.clientLocation, 'Saudi Arabia');
assert.equal(j5.isHiringNow, false);
assert.equal(j5.isApplied, false);

// Check job 6 (fixed price + 5.0 rating + Poland)
const j6 = jobs[6];
assert.equal(j6.id, '2135369004320847868');
assert.equal(j6.budget, 'Fixed-price: $1,400');
assert.equal(j6.clientRating, '5.0');
assert.equal(j6.clientLocation, 'Poland');
assert.equal(j6.proposalsTier, '50+');

// Ensure all 10 jobs have required fields populated
for (const [idx, job] of jobs.entries()) {
  assert.ok(job.id, `Job ${idx} missing id`);
  assert.ok(job.title, `Job ${idx} missing title`);
  assert.match(
    job.url,
    /^https:\/\/www\.upwork\.com\/jobs\/~[0-9a-zA-Z]+\?referrer_url_path=%2Fnx%2Ffind-work%2Fmy-feed$/,
    `Job ${idx} invalid detail url: ${job.url}`
  );
  assert.ok(job.budget, `Job ${idx} missing budget`);
  assert.ok(job.experienceLevel, `Job ${idx} missing experienceLevel`);
  assert.ok(job.postedText.startsWith('Posted '), `Job ${idx} invalid postedText: ${job.postedText}`);
  assert.ok(job.proposalsTier, `Job ${idx} missing proposalsTier`);
  assert.equal(typeof job.proposalCount, 'number', `Job ${idx} proposalCount should be number`);
  assert.ok(job.skills.length > 0, `Job ${idx} missing skills`);
  assert.equal(typeof job.paymentVerified, 'boolean', `Job ${idx} paymentVerified should be boolean`);
  assert.ok(job.clientLocation, `Job ${idx} missing clientLocation`);
}

// Classic / Air3 fallback DOM structure test
const air3Html = `
  <section data-ev-sublocation="job_feed">
    <article data-test="JobTile" data-ev-job-uid="2135999999999999999">
      <h2>
        <a data-test="job-tile-title-link" href="/jobs/Senior-Vue-Developer_~0221359999999999999/?referrer_url_path=%2Fnx%2Ffind-work%2Fmy-feed">
          Senior Vue Developer
        </a>
      </h2>
      <small data-test="job-pubilshed-date">Posted 5 minutes ago</small>
      <span data-test="job-type">Hourly: $40-$60</span>
      <span data-test="contractor-tier">Expert</span>
      <span data-test="duration">Est. Time: 3 to 6 months</span>
      <span data-test="proposals">Less than 5</span>
      <div data-test="job-description-text">Build responsive SPA with Vue 3 and TypeScript.</div>
      <span data-test="token">Vue.js</span>
      <span data-test="token">TypeScript</span>
      <span data-test="payment-verification-status">Payment verified</span>
      <span data-test="client-country">United States</span>
    </article>
  </section>
`;
const air3Doc = buildDom(air3Html);
assert.equal(sandbox.UpworkFeedParser.findJobTiles(air3Doc).length, 1);
const air3Jobs = JSON.parse(JSON.stringify(sandbox.UpworkFeedParser.extractJobsFromDocument(air3Doc)));
assert.equal(air3Jobs.length, 1);
assert.equal(air3Jobs[0].id, '2135999999999999999');
assert.equal(air3Jobs[0].title, 'Senior Vue Developer');
assert.equal(
  air3Jobs[0].url,
  'https://www.upwork.com/jobs/~0221359999999999999?referrer_url_path=%2Fnx%2Ffind-work%2Fmy-feed'
);
assert.equal(air3Jobs[0].postedText, 'Posted 5 minutes ago');
assert.equal(air3Jobs[0].budget, 'Hourly: $40-$60');
assert.equal(air3Jobs[0].experienceLevel, 'Expert');
assert.equal(air3Jobs[0].estTime, 'Est. Time: 3 to 6 months');
assert.equal(air3Jobs[0].proposalsTier, 'Less than 5');
assert.equal(air3Jobs[0].description, 'Build responsive SPA with Vue 3 and TypeScript.');
assert.deepEqual(air3Jobs[0].skills, ['Vue.js', 'TypeScript']);
assert.equal(air3Jobs[0].paymentVerified, true);
assert.equal(air3Jobs[0].clientLocation, 'United States');

console.log(`ALL parser tests passed! (${jobs.length} jobs extracted cleanly)`);
for (const [i, j] of jobs.entries()) {
  console.log(
    `[${i}] ${j.id} | ${j.budget} | ${j.experienceLevel} | ${j.postedText} | Proposals: ${j.proposalsTier} (${j.proposalCount}) | ${j.paymentVerified ? 'Verified' : 'Unverified'} | ★${j.clientRating ?? '-'} | ${j.clientLocation} | ${j.title}`
  );
}
