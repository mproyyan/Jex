(function attachUpworkFeedParser(root) {
  'use strict';

  const UPWORK_ORIGIN = 'https://www.upwork.com';
  const FEED_REFERRER_QUERY = 'referrer_url_path=%2Fnx%2Fs%2Ffind-work%2Fmy-feed';

  function cleanText(value) {
    return String(value || '').replace(/\s+/g, ' ').trim();
  }

  function normalizeJobUrl(href, openingUid = '') {
    const raw = String(href || '').trim();
    const uid = String(openingUid || '').trim();

    if (raw) {
      const cipherMatch = raw.match(/(~[0-9a-zA-Z]+)/);
      if (cipherMatch && cipherMatch[1]) {
        return `${UPWORK_ORIGIN}/jobs/${cipherMatch[1]}?${FEED_REFERRER_QUERY}`;
      }
    }

    if (/^\d+$/.test(uid)) {
      return `${UPWORK_ORIGIN}/jobs/~02${uid}?${FEED_REFERRER_QUERY}`;
    }

    if (!raw) return '';
    try {
      const parsed = new URL(raw, UPWORK_ORIGIN);
      return `${UPWORK_ORIGIN}${parsed.pathname}?${FEED_REFERRER_QUERY}`;
    } catch {
      const withoutQuery = raw.split('?')[0].split('#')[0];
      if (withoutQuery.startsWith('http://') || withoutQuery.startsWith('https://')) {
        return `${withoutQuery}?${FEED_REFERRER_QUERY}`;
      }
      return `${UPWORK_ORIGIN}${withoutQuery.startsWith('/') ? '' : '/'}${withoutQuery}?${FEED_REFERRER_QUERY}`;
    }
  }

  function extractJobId(tile, title, url) {
    const tracker = tile.querySelector('.impression-tracker');
    const openingUid = tracker?.getAttribute('data-ev-opening_uid');
    if (openingUid && openingUid.trim()) {
      return openingUid.trim();
    }

    const linkEl = tile.querySelector('[data-test="job-title"] a.job-title-link, [data-test="job-title"] a, a.job-title-link');
    const href = linkEl?.getAttribute('href') || url || '';
    const match = href.match(/_~(?:02)?([0-9a-zA-Z]+)/);
    if (match && match[1]) {
      return match[1];
    }

    return `${cleanText(title)}|${normalizeJobUrl(href)}`;
  }

  function extractPostedText(tile) {
    const spans = Array.from(tile.querySelectorAll('span'));
    for (const span of spans) {
      const txt = cleanText(span.textContent);
      if (/^Posted\s+/i.test(txt)) {
        return txt;
      }
    }
    return '';
  }

  function parseMetaLine(tile) {
    const result = {
      budget: '',
      experienceLevel: '',
      estTime: '',
      hoursPerWeek: ''
    };

    const metaContainers = [];
    const titleEl = tile.querySelector('[data-test="job-title"]');
    if (titleEl && titleEl.parentElement && titleEl.parentElement.nextElementSibling) {
      metaContainers.push(titleEl.parentElement.nextElementSibling);
    }

    const allDivs = Array.from(tile.querySelectorAll('div'));
    for (const div of allDivs) {
      if (div.querySelector('.meta-divider') && !metaContainers.includes(div)) {
        metaContainers.push(div);
      }
    }

    for (const container of metaContainers) {
      const children = Array.from(container.children || []);
      const parts = [];
      for (const child of children) {
        if (!child || String(child.tagName || '').toLowerCase() !== 'span') continue;
        const cls = String(child.getAttribute?.('class') || child.className || '');
        if (cls.includes('meta-divider')) continue;
        const txt = cleanText(child.textContent);
        if (txt) parts.push(txt);
      }
      if (parts.length > 0) {
        for (const txt of parts) {
          if (!result.budget && /^(Hourly|Fixed-price)/i.test(txt)) {
            result.budget = txt;
          } else if (!result.experienceLevel && /^(Entry level|Intermediate|Expert)$/i.test(txt)) {
            result.experienceLevel = txt;
          } else if (!result.estTime && /^Est\.\s*Time:/i.test(txt)) {
            result.estTime = txt;
          } else if (!result.hoursPerWeek && /hrs\/week/i.test(txt)) {
            result.hoursPerWeek = txt;
          }
        }
        if (result.budget || result.experienceLevel || result.estTime || result.hoursPerWeek) {
          break;
        }
      }
    }

    return result;
  }

  function hasClass(el, className) {
    if (!el) return false;
    if (el.classList && typeof el.classList.contains === 'function') {
      return el.classList.contains(className);
    }
    const cls = String(el.getAttribute?.('class') || el.className || '');
    return cls.split(/\s+/).includes(className);
  }

  function parseClientFooter(tile) {
    let paymentVerified = null;
    const footerCandidates = Array.from(tile.querySelectorAll('div')).filter(
      (div) =>
        hasClass(div, 'd-flex') &&
        hasClass(div, 'align-items-center') &&
        hasClass(div, 'gap-3') &&
        hasClass(div, 'flex-wrap')
    );
    const footer = footerCandidates.length > 0 ? footerCandidates[footerCandidates.length - 1] : null;
    const footerText = cleanText(footer ? footer.textContent : '');

    if (tile.querySelector('.ngm-tag-inline.is-verified') || /Payment verified/i.test(footerText)) {
      paymentVerified = true;
    } else if (tile.querySelector('.ngm-tag-inline.is-unverified') || /Payment unverified/i.test(footerText)) {
      paymentVerified = false;
    }

    const ratingText = cleanText(
      tile.querySelector('[data-test="rating-minimal"] .ngm-rating-minimal-text')?.textContent || ''
    );
    const clientRating = ratingText || null;

    let clientLocation = '';
    if (footer) {
      const spans = Array.from(footer.querySelectorAll('span'));
      for (const span of spans) {
        if (!(hasClass(span, 'body-medium') && hasClass(span, 'secondary-text-color'))) continue;
        const txt = cleanText(span.textContent);
        if (!txt) continue;
        if (/^Payment\s+(verified|unverified)$/i.test(txt)) continue;
        if (/^Number of freelancers/i.test(txt)) continue;
        if (/^\d+(\.\d+)?\+?$/.test(txt)) continue;
        clientLocation = txt;
        break;
      }
    }

    return { paymentVerified, clientRating, clientLocation };
  }

  function extractJobsFromDocument(doc) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return [];
    const tiles = Array.from(doc.querySelectorAll('[data-test="job-tile"]'));
    const jobs = [];
    const seenInPage = new Set();

    for (const tile of tiles) {
      const titleLink = tile.querySelector(
        '[data-test="job-title"] a.job-title-link, [data-test="job-title"] a, a.job-title-link'
      );
      const title = cleanText(titleLink?.textContent || tile.querySelector('[data-test="job-title"]')?.textContent || '');
      const tracker = tile.querySelector('.impression-tracker');
      const openingUid = tracker?.getAttribute('data-ev-opening_uid') || '';
      const url = normalizeJobUrl(titleLink?.getAttribute('href') || '', openingUid);
      if (!title || !url) continue;

      const id = extractJobId(tile, title, url);
      if (seenInPage.has(id)) continue;
      seenInPage.add(id);

      const proposalCountRaw = tracker?.getAttribute('data-ev-proposal_count');
      const parsedCount = proposalCountRaw != null && proposalCountRaw !== '' ? Number.parseInt(proposalCountRaw, 10) : NaN;
      const proposalCount = Number.isNaN(parsedCount) ? null : parsedCount;

      const postedText = extractPostedText(tile);
      const proposalsTier = cleanText(tile.querySelector('[data-test="proposals-tier"]')?.textContent || '');
      const isHiringNow = Boolean(tile.querySelector('[data-test="badge-hiring-now"], [data-test="job-tile-upwork-now-cta"]'));
      const isApplied = Boolean(tile.querySelector('[data-test="badge-applied"]'));
      const is15in24 = Boolean(tile.querySelector('[data-test="badge-15in24"]'));

      const { budget, experienceLevel, estTime, hoursPerWeek } = parseMetaLine(tile);

      const descEl = tile.querySelector('p.body-medium.line-clamp, p.body-medium');
      const description = cleanText(descEl?.textContent || '');

      const skills = Array.from(tile.querySelectorAll('[data-test="attr-item"]'))
        .map((el) => cleanText(el.textContent))
        .filter(Boolean);

      const { paymentVerified, clientRating, clientLocation } = parseClientFooter(tile);

      jobs.push({
        id,
        title,
        url,
        postedText,
        proposalsTier,
        proposalCount,
        budget,
        experienceLevel,
        estTime,
        hoursPerWeek,
        description,
        skills,
        paymentVerified,
        clientRating,
        clientLocation,
        isHiringNow,
        isApplied,
        is15in24
      });
    }

    return jobs;
  }

  root.UpworkFeedParser = {
    extractJobsFromDocument,
    extractJobId,
    normalizeJobUrl
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
