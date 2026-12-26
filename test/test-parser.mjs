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

  // Skip script and style contents cleanly, while preserving <script id="__NUXT_DATA__">
  const tokenRe = /<!--[\s\S]*?-->|<script\b([^>]*)>([\s\S]*?)<\/script>|<style\b[^>]*>[\s\S]*?<\/style>|<\/([a-zA-Z0-9-]+)\s*>|<([a-zA-Z0-9-]+)([^>]*?)(\/?)>|([^<]+)/gi;
  let m;
  while ((m = tokenRe.exec(markup)) !== null) {
    if (m[0].startsWith('<!--') || /^<style\b/i.test(m[0])) {
      continue;
    }
    if (/^<script\b/i.test(m[0])) {
      const scriptAttrs = parseAttributes(m[1] || '');
      if (scriptAttrs.id === '__NUXT_DATA__') {
        const scriptEl = new LiteNode('element', 'script', scriptAttrs);
        const parent = stack[stack.length - 1];
        scriptEl.parentElement = parent;
        scriptEl.childNodes.push(new LiteNode('text', '#text', {}, m[2] || ''));
        parent.childNodes.push(scriptEl);
      }
      continue;
    }
    if (m[3]) {
      const endTag = m[3].toLowerCase();
      for (let i = stack.length - 1; i > 0; i -= 1) {
        if (stack[i].tagName === endTag) {
          stack.length = i;
          break;
        }
      }
    } else if (m[4]) {
      const tag = m[4].toLowerCase();
      const attrs = parseAttributes(m[5] || '');
      const selfClosing = m[6] === '/' || VOID_TAGS.has(tag);
      const el = new LiteNode('element', tag, attrs);
      const parent = stack[stack.length - 1];
      el.parentElement = parent;
      parent.childNodes.push(el);
      if (!selfClosing) {
        stack.push(el);
      }
    } else if (m[7]) {
      const textNode = new LiteNode('text', '#text', {}, decodeEntities(m[7]));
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

// Drawer detail parsing test against real sidebar.html fixture
const sidebarHtml = fs.readFileSync(path.join(rootDir, 'sidebar.html'), 'utf8');
const sidebarDoc = buildDom(sidebarHtml);
const sidebarDetail = JSON.parse(JSON.stringify(sandbox.UpworkFeedParser.extractJobDetailFromDrawer(sidebarDoc)));

assert.ok(sidebarDetail, 'Expected sidebarDetail to be extracted from sidebar.html');
assert.equal(sidebarDetail.jobId, '2136753562284582953');
assert.equal(
  sidebarDetail.url,
  'https://www.upwork.com/jobs/~022136753562284582953?referrer_url_path=%2Fnx%2Ffind-work%2Fmy-feed'
);
assert.equal(sidebarDetail.title, 'Beta software development');
assert.equal(sidebarDetail.postedText, 'Posted 1 hour ago');
assert.equal(sidebarDetail.locationScope, 'Worldwide');
assert.equal(sidebarDetail.connectsRequired, 20);
assert.equal(sidebarDetail.availableConnects, 86);
assert.equal(sidebarDetail.projectType, 'Ongoing project');
assert.equal(sidebarDetail.budget, 'Fixed-price: $5,000.00');
assert.equal(sidebarDetail.experienceLevel, 'Intermediate');
assert.equal(sidebarDetail.proposalsTier, '50+');
assert.equal(sidebarDetail.interviewsCount, 0);
assert.equal(sidebarDetail.invitesSent, 0);
assert.equal(sidebarDetail.unansweredInvites, 0);
assert.equal(sidebarDetail.hiresCount, 0);
assert.equal(sidebarDetail.lastViewedByClient, '1 hour ago');
assert.equal(sidebarDetail.paymentVerified, true);
assert.equal(sidebarDetail.phoneVerified, true);
assert.equal(sidebarDetail.clientReviewsText, '4.96 of 3 reviews');
assert.equal(sidebarDetail.clientRating, '4.9');
assert.equal(sidebarDetail.clientLocation, 'Canada');
assert.equal(sidebarDetail.clientCity, 'Toronto');
assert.equal(sidebarDetail.clientLocalTime, '7:08 PM');
assert.equal(sidebarDetail.clientJobsPosted, '10 jobs posted');
assert.equal(sidebarDetail.clientHireRate, '50% hire rate, 1 open job');
assert.equal(sidebarDetail.clientTotalSpent, '$783 total spent');
assert.equal(sidebarDetail.clientHires, '5 hires, 1 active');
assert.equal(sidebarDetail.clientCompanyProfile, 'Media & Entertainment • Small company (2-9 people)');
assert.equal(sidebarDetail.clientMemberSince, 'Member since Oct 21, 2025');
assert.deepEqual(sidebarDetail.skills, ['JavaScript', 'HTML']);
assert.equal(sidebarDetail.clientHistoryCount, 3);
assert.equal(sidebarDetail.clientHistory.length, 2);
assert.equal(
  sidebarDetail.clientHistory[0].title,
  'Minimalist High-End Product Showcase Website (Clean & Artistic Design)'
);
assert.equal(sidebarDetail.clientHistory[0].rating, '5.0');
assert.ok(sidebarDetail.clientHistory[0].feedback.startsWith('Mei is one of the best clients'));
assert.ok(!sidebarDetail.clientHistory[0].feedback.includes('more'), 'Truncation button leaked into feedback');
assert.ok(!sidebarDetail.clientHistory[0].feedback.includes('5.00 stars'), 'Popper tooltip leaked into feedback');
assert.equal(sidebarDetail.clientHistory[0].freelancerName, 'Gabriel C.');
assert.equal(sidebarDetail.clientHistory[0].ratingToFreelancer, '5.0');
assert.ok(sidebarDetail.clientHistory[0].feedbackToFreelancer.startsWith('Very happy with the final result.'));
assert.ok(!sidebarDetail.clientHistory[0].feedbackToFreelancer.includes('more'));
assert.equal(sidebarDetail.clientHistory[0].dateRange, 'May 2026 - Jul 2026');
assert.equal(sidebarDetail.clientHistory[0].stats, 'Fixed-price $183.39');

assert.equal(
  sidebarDetail.clientHistory[1].title,
  'Visual + Social Media Creative for Branding & Marketing'
);
assert.equal(sidebarDetail.clientHistory[1].rating, '4.8');
assert.equal(sidebarDetail.clientHistory[1].feedback, '');
assert.equal(sidebarDetail.clientHistory[1].freelancerName, 'Isha J.');
assert.equal(sidebarDetail.clientHistory[1].ratingToFreelancer, '5.0');
assert.ok(sidebarDetail.clientHistory[1].feedbackToFreelancer.startsWith('She demonstrated strong technical competence'));
assert.equal(sidebarDetail.clientHistory[1].dateRange, 'Nov 2025 - Jan 2026');
assert.equal(sidebarDetail.clientHistory[1].stats, 'Fixed-price');
assert.ok(sidebarDetail.description.includes('LOOM'));

// Ensure tooltip / popper junk never leaked into extracted fields
const serializedDetail = JSON.stringify(sidebarDetail);
assert.ok(!serializedDetail.includes('Upgrade to unlock'), 'Popper tooltip text leaked into detail');
assert.ok(!serializedDetail.includes('Learn how this affects'), 'Payment popper tooltip leaked into detail');

// Synthetic experienced-client drawer fixture
const experiencedDrawerHtml = `
  <div class="ngm-drawer-content">
    <a data-test="job-details-slider-new-window" href="/jobs/~0221399999999999999?referrer_url_path=%2Fnx%2Ffind-work%2Fmy-feed">Open</a>
    <div data-ev-opening_uid="2139999999999999999">
      <section class="air3-card-section">
        <h4><span class="text-base">Staff Full-Stack Engineer</span></h4>
        <div class="posted-on-line">Posted 3 minutes ago</div>
        <p class="text-light-on-muted">United States only</p>
        <div>Send a proposal for: <strong>16 Connects</strong></div>
        <div>Available Connects: <strong>120</strong></div>
      </section>
      <section class="air3-card-section">
        <div data-test="Description"><p class="multiline-text">Line one.\nLine two.</p></div>
      </section>
      <section class="air3-card-section">
        <ul class="features">
          <li><div data-cy="clock-hourly"></div><strong>$60.00 - $90.00</strong></li>
          <li><div data-cy="expertise"></div><strong>Expert</strong></li>
          <li><div data-cy="duration2"></div><strong>More than 6 months</strong></li>
          <li><div data-cy="clock-timelog"></div><strong>30+ hrs/week</strong></li>
        </ul>
      </section>
      <section class="air3-card-section">
        <ul class="segmentations"><li><strong>Project Type:</strong><span>Complex project</span></li></ul>
      </section>
      <div class="skills-list"><span class="air3-badge">TypeScript</span><span class="air3-badge">React</span></div>
      <section class="air3-card-section">
        <ul class="qualification-items">
          <li><strong>Job Success Score:</strong><span>At least 90%</span><span class="icons"><div class="air3-icon md text-success" title="You meet this qualification"></div></span></li>
        </ul>
      </section>
      <section class="air3-card-section">
        <p><strong>You will be asked to answer the following questions when submitting a proposal:</strong></p>
        <ol class="list-styled">
          <li>What is your rate?</li>
        </ol>
      </section>
      <div data-test="about-client-container">
        <strong>Payment method verified</strong>
        <strong>Phone number verified</strong>
        <li data-qa="client-location"><strong>United States</strong><span>Austin</span><span>10:15 AM</span></li>
        <li data-qa="client-job-posting-stats"><strong>24 jobs posted</strong><div>88% hire rate, 2 open jobs</div></li>
        <li data-qa="client-spend"><strong>$85K</strong> total spent</li>
        <li data-qa="client-hourly-rate">$52.30 /hr avg hourly rate paid</li>
        <li data-qa="client-company-profile">Tech &amp; IT • Mid-sized company</li>
        <li data-qa="client-reviews">4.92 of 18 reviews</li>
        <li data-qa="client-contract-date"><small>Member since Jan 12, 2021</small></li>
      </div>
    </div>
  </div>
`;
const expDoc = buildDom(experiencedDrawerHtml);
const expDetail = JSON.parse(JSON.stringify(sandbox.UpworkFeedParser.extractJobDetailFromDrawer(expDoc)));
assert.equal(expDetail.jobId, '2139999999999999999');
assert.equal(expDetail.connectsRequired, 16);
assert.equal(expDetail.availableConnects, 120);
assert.equal(expDetail.locationScope, 'United States only');
assert.equal(expDetail.budget, 'Hourly: $60.00 - $90.00');
assert.equal(expDetail.experienceLevel, 'Expert');
assert.equal(expDetail.estTime, 'More than 6 months');
assert.equal(expDetail.hoursPerWeek, '30+ hrs/week');
assert.equal(expDetail.projectType, 'Complex project');
assert.equal(expDetail.clientLocation, 'United States');
assert.equal(expDetail.clientCity, 'Austin');
assert.equal(expDetail.clientLocalTime, '10:15 AM');
assert.equal(expDetail.clientJobsPosted, '24 jobs posted');
assert.equal(expDetail.clientHireRate, '88% hire rate, 2 open jobs');
assert.equal(expDetail.clientTotalSpent, '$85K total spent');
assert.equal(expDetail.clientAvgHourlyRate, '$52.30 /hr avg hourly rate paid');
assert.equal(expDetail.clientCompanyProfile, 'Tech & IT • Mid-sized company');
assert.equal(expDetail.clientReviewsText, '4.92 of 18 reviews');
assert.equal(expDetail.clientRating, '4.9');
assert.equal(expDetail.clientMemberSince, 'Member since Jan 12, 2021');
assert.deepEqual(expDetail.skills, ['TypeScript', 'React']);
assert.deepEqual(expDetail.preferredQualifications, [
  { label: 'Job Success Score', value: 'At least 90%', met: true }
]);
assert.deepEqual(expDetail.screeningQuestions, ['What is your rate?']);

// Synthetic fixed-price drawer fixture
const fixedDrawerHtml = `
  <div class="ngm-drawer-content">
    <div data-ev-opening_uid="2138888888888888888">
      <section class="air3-card-section">
        <h4><span class="text-base">Landing Page Redesign</span></h4>
      </section>
      <section class="air3-card-section">
        <ul class="features">
          <li><div data-cy="fixed-price"></div><strong>$500.00</strong></li>
          <li><div data-cy="duration2"></div><strong><span class="d-none d-lg-inline">Less than 1 month</span><span class="d-lg-none">&lt;1 mo</span></strong></li>
        </ul>
      </section>
    </div>
  </div>
`;
const fixedDetail = JSON.parse(JSON.stringify(sandbox.UpworkFeedParser.extractJobDetailFromDrawer(buildDom(fixedDrawerHtml))));
assert.equal(fixedDetail.budget, 'Fixed-price: $500.00');
assert.equal(fixedDetail.estTime, 'Less than 1 month');

// Synthetic screening questions + unmet qualification + hourly-without-rate drawer fixture
const screeningDrawerHtml = `
  <div class="ngm-drawer-content">
    <div data-ev-opening_uid="2137777777777777777">
      <section class="air3-card-section">
        <h4><span class="text-base">Flutter Wellbeing App</span></h4>
      </section>
      <section class="air3-card-section">
        <ul class="features">
          <li><div data-cy="clock-hourly"></div><strong>More than 30 hrs/week</strong><div class="description">Hourly</div></li>
          <li><div data-cy="duration2"></div><strong><span class="d-none d-lg-inline">1 to 3 months</span><span class="d-lg-none">1-3 months</span></strong></li>
        </ul>
      </section>
      <section class="air3-card-section">
        <p class="text-base mb-4x"><strong>You will be asked to answer the following questions when submitting a proposal:</strong></p>
        <ol class="list-styled mb-0">
          <li>Share links to two live Flutter apps.</li>
          <li>How do you keep private health data safe?</li>
        </ol>
      </section>
      <section class="air3-card-section">
        <ul class="qualification-items">
          <li><strong>Location:</strong><span>India</span><span class="icons"><div class="air3-icon md text-danger" title="You do not meet this qualification"></div></span></li>
        </ul>
      </section>
    </div>
  </div>
`;
const screeningDetail = JSON.parse(
  JSON.stringify(sandbox.UpworkFeedParser.extractJobDetailFromDrawer(buildDom(screeningDrawerHtml)))
);
assert.equal(screeningDetail.budget, 'Hourly');
assert.equal(screeningDetail.hoursPerWeek, 'More than 30 hrs/week');
assert.equal(screeningDetail.estTime, '1 to 3 months');
assert.deepEqual(screeningDetail.screeningQuestions, [
  'Share links to two live Flutter apps.',
  'How do you keep private health data safe?'
]);
assert.deepEqual(screeningDetail.preferredQualifications, [
  { label: 'Location', value: 'India', met: false }
]);

// Visitor / incognito job detail test against real upwork-job.html fixture
const upworkJobHtml = fs.readFileSync(path.join(rootDir, 'upwork-job.html'), 'utf8');
const upworkJobDoc = buildDom(upworkJobHtml);
const visitorDetail = JSON.parse(
  JSON.stringify(sandbox.UpworkFeedParser.extractJobDetailFromVisitorPage(upworkJobDoc))
);

assert.ok(visitorDetail, 'Expected visitorDetail to be extracted from upwork-job.html');
assert.equal(visitorDetail.jobId, '2136788530034767806');
assert.equal(
  visitorDetail.url,
  'https://www.upwork.com/jobs/~022136788530034767806?referrer_url_path=%2Fnx%2Ffind-work%2Fmy-feed'
);
assert.equal(visitorDetail.title, 'Full-Stack Developer – Remote, Project-Based Opportunity at Inside Brain');
assert.equal(visitorDetail.budget, 'Hourly: $5-$10');
assert.equal(visitorDetail.experienceLevel, 'Expert');
assert.equal(visitorDetail.estTime, 'More than 6 months');
assert.equal(visitorDetail.hoursPerWeek, 'More than 30 hrs/week');
assert.equal(visitorDetail.projectType, 'Ongoing project');
assert.equal(visitorDetail.locationScope, 'Worldwide');
assert.equal(visitorDetail.proposalsTier, '50+');
assert.equal(visitorDetail.proposalCount, 52);
assert.equal(visitorDetail.interviewsCount, 15);
assert.equal(visitorDetail.invitesSent, 18);
assert.equal(visitorDetail.unansweredInvites, 3);
assert.equal(visitorDetail.hiresCount, 0);
assert.equal(visitorDetail.lastViewedByClient, '18 minutes ago');
assert.equal(visitorDetail.paymentVerified, true);
assert.equal(visitorDetail.clientRating, '5.0');
assert.equal(visitorDetail.clientReviewsText, '5.0 of 26 reviews');
assert.equal(visitorDetail.clientLocation, 'United Arab Emirates');
assert.equal(visitorDetail.clientCity, 'Dubai');
assert.equal(visitorDetail.clientLocalTime, '7:23 PM');
assert.equal(visitorDetail.clientTotalSpent, '$18K total spent');
assert.equal(visitorDetail.clientHires, '36 hires, 7 active');
assert.equal(visitorDetail.clientCompanyProfile, 'Art & Design • Small company (2-9 people)');
assert.equal(visitorDetail.clientMemberSince, 'Member since Oct 9, 2024');
assert.equal(visitorDetail.postedAt, Date.parse('2026-12-26T11:37:40.239Z'));
assert.equal(visitorDetail.postedAtExact, true);
assert.equal(visitorDetail.skills.length, 10);
assert.ok(visitorDetail.skills.includes('Full-Stack Development'));
assert.ok(visitorDetail.skills.includes('React'));
assert.ok(visitorDetail.skills.includes('Node.js'));
assert.ok(visitorDetail.skills.includes('Python'));
assert.ok(visitorDetail.skills.includes('SaaS Development'));
assert.ok(!visitorDetail.description.includes('&NoBreak;'), 'Expected &NoBreak; to be stripped from description');

// DOM-only visitor page fallback (without __NUXT_DATA__)
const domOnlyVisitorHtml = `
  <html><body>
    <h1>DOM Fallback Job Title</h1>
    <div data-test="Description"><p>Simple visitor DOM description.</p></div>
    <ul class="client-activity-items">
      <li class="ca-item"><span class="title">Proposals:</span><span class="value">20 to 50</span></li>
      <li class="ca-item"><span class="title">Last viewed by client:</span><span class="value">5 minutes ago</span></li>
      <li class="ca-item"><span class="title">Interviewing:</span><div class="value">2</div></li>
      <li class="ca-item"><span class="title">Invites sent:</span><div class="value">4</div></li>
      <li class="ca-item"><span class="title">Unanswered invites:</span><div class="value">1</div></li>
    </ul>
    <div class="cfe-about-client-v2">
      <div data-qa="client-contract-date"><small>Member since Feb 1, 2022</small></div>
      <li data-qa="client-location"><strong>Singapore</strong><span>Singapore</span><span>8:00 PM</span></li>
      <strong data-qa="client-spend">$5K total spent</strong>
      <div data-qa="client-hires">12 hires, 3 active</div>
      <li data-qa="client-company-profile">
        <strong data-qa="client-company-profile-industry">Tech &amp; IT</strong>
        <div data-qa="client-company-profile-size">Individual client</div>
      </li>
    </div>
    <div class="skills-list"><span class="air3-badge">Vue.js</span></div>
  </body></html>
`;
const domOnlyDetail = JSON.parse(
  JSON.stringify(sandbox.UpworkFeedParser.extractJobDetailFromVisitorPage(buildDom(domOnlyVisitorHtml)))
);
assert.equal(domOnlyDetail.title, 'DOM Fallback Job Title');
assert.equal(domOnlyDetail.description, 'Simple visitor DOM description.');
assert.equal(domOnlyDetail.proposalsTier, '20 to 50');
assert.equal(domOnlyDetail.lastViewedByClient, '5 minutes ago');
assert.equal(domOnlyDetail.interviewsCount, 2);
assert.equal(domOnlyDetail.invitesSent, 4);
assert.equal(domOnlyDetail.unansweredInvites, 1);
assert.equal(domOnlyDetail.clientMemberSince, 'Member since Feb 1, 2022');
assert.equal(domOnlyDetail.clientLocation, 'Singapore');
assert.equal(domOnlyDetail.clientLocalTime, '8:00 PM');
assert.equal(domOnlyDetail.clientTotalSpent, '$5K total spent');
assert.equal(domOnlyDetail.clientHires, '12 hires, 3 active');
assert.equal(domOnlyDetail.clientCompanyProfile, 'Tech & IT • Individual client');
assert.deepEqual(domOnlyDetail.skills, ['Vue.js']);

// Unified entry point against incognito upwork-job.html
const unifiedVisitorDetail = JSON.parse(
  JSON.stringify(sandbox.UpworkFeedParser.extractJobDetailFromJobPage(upworkJobDoc))
);
assert.equal(unifiedVisitorDetail.jobId, '2136788530034767806');
assert.equal(unifiedVisitorDetail.proposalCount, 52);
assert.equal(unifiedVisitorDetail.clientTotalSpent, '$18K total spent');

// Unified entry point against logged-in full page upwork-job-login.html
const loginJobHtml = fs.readFileSync(path.join(rootDir, 'upwork-job-login.html'), 'utf8');
const loginJobDoc = buildDom(loginJobHtml);
const loginDetail = JSON.parse(
  JSON.stringify(sandbox.UpworkFeedParser.extractJobDetailFromJobPage(loginJobDoc))
);

assert.ok(loginDetail, 'Expected loginDetail to be extracted from upwork-job-login.html');
assert.equal(loginDetail.jobId, '2136668848229977372');
assert.equal(loginDetail.title, 'Manual Testers For A Mobile App (iOS)');
assert.equal(loginDetail.connectsRequired, 11);
assert.equal(loginDetail.availableConnects, 86);
assert.equal(loginDetail.budget, 'Fixed-price: $5');
assert.equal(loginDetail.experienceLevel, 'Entry level');
assert.equal(loginDetail.projectType, 'One-time project');
assert.equal(loginDetail.locationScope, 'Worldwide');
assert.equal(loginDetail.proposalsTier, '20 to 50');
assert.equal(loginDetail.proposalCount, 32);
assert.equal(loginDetail.interviewsCount, 0);
assert.equal(loginDetail.invitesSent, 0);
assert.equal(loginDetail.unansweredInvites, 0);
assert.equal(loginDetail.hiresCount, 0);
assert.equal(loginDetail.lastViewedByClient, '11 hours ago');
assert.equal(loginDetail.paymentVerified, true);
assert.equal(loginDetail.phoneVerified, true);
assert.equal(loginDetail.clientReviewsText, '4.99 of 1,639 reviews');
assert.equal(loginDetail.clientLocation, 'ARE');
assert.equal(loginDetail.clientCity, 'Abu Dhabi');
assert.equal(loginDetail.clientLocalTime, '3:31 PM');
assert.equal(loginDetail.clientJobsPosted, '102 jobs posted');
assert.equal(loginDetail.clientHireRate, '100% hire rate, 5 open jobs');
assert.equal(loginDetail.clientTotalSpent, '$23K total spent');
assert.equal(loginDetail.clientHires, '2,113 hires, 59 active');
assert.equal(loginDetail.clientAvgHourlyRate, '$27.24 /hr avg hourly rate paid');
assert.equal(loginDetail.clientMemberSince, 'Member since Nov 21, 2024');
assert.equal(loginDetail.postedAt, Date.parse('2026-12-26T03:42:05.859Z'));
assert.equal(loginDetail.postedAtExact, true);
assert.ok(loginDetail.skills.includes('Bug Tracking & Reports'));
assert.ok(loginDetail.skills.includes('Mobile App Testing'));
assert.ok(loginDetail.skills.includes('Manual Testing'));
assert.ok(loginDetail.skills.includes('Functional Testing'));
assert.equal(loginDetail.clientHistoryCount, 50);
assert.equal(loginDetail.clientHistory.length, 5);
assert.equal(loginDetail.clientHistory[0].feedback, '');
assert.equal(loginDetail.clientHistory[0].freelancerName, 'Alireza K.');
assert.equal(loginDetail.clientHistory[0].stats, 'Fixed-price $5.00');
assert.equal(loginDetail.clientHistory[1].rating, '5.0');
assert.ok(loginDetail.clientHistory[1].feedback.includes('Stephanie'));
assert.equal(loginDetail.clientHistory[1].freelancerName, 'Iryna N.');

console.log(`ALL parser tests passed! (${jobs.length} jobs extracted cleanly + sidebar drawer, visitor & login pages verified)`);
for (const [i, j] of jobs.entries()) {
  console.log(
    `[${i}] ${j.id} | ${j.budget} | ${j.experienceLevel} | ${j.postedText} | Proposals: ${j.proposalsTier} (${j.proposalCount}) | ${j.paymentVerified ? 'Verified' : 'Unverified'} | ★${j.clientRating ?? '-'} | ${j.clientLocation} | ${j.title}`
  );
}
