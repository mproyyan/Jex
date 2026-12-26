(function attachUpworkFeedParser(root) {
  'use strict';

  const UPWORK_ORIGIN = 'https://www.upwork.com';
  const FEED_REFERRER_QUERY = 'referrer_url_path=%2Fnx%2Ffind-work%2Fmy-feed';
  const JOB_TILE_SELECTORS = [
    '[data-test="job-tile"]',
    '[data-test="JobTile"]',
    'article[data-ev-label="visible_job_tile_impression"]',
    'section[data-ev-sublocation="job_feed_tile"]',
    '[data-ev-sublocation="job_feed_tile"]'
  ];

  function findJobTiles(doc) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return [];
    for (const selector of JOB_TILE_SELECTORS) {
      const matched = Array.from(doc.querySelectorAll(selector));
      if (matched.length > 0) return matched;
    }
    return [];
  }

  function findTitleLink(tile) {
    if (!tile || typeof tile.querySelector !== 'function') return null;
    const direct = tile.querySelector(
      '[data-test="job-title"] a.job-title-link, [data-test="job-title"] a, a.job-title-link, [data-test="job-tile-title-link"], a[data-test="job-tile-title-link"]'
    );
    if (direct) return direct;

    const links = Array.from(tile.querySelectorAll('a'));
    for (const link of links) {
      const href = String(link.getAttribute?.('href') || '');
      if (href.includes('/jobs/') || /~[0-9a-zA-Z]+/.test(href)) {
        return link;
      }
    }
    return null;
  }

  function cleanText(value) {
    return String(value || '').replace(/\s+/g, ' ').trim();
  }

  function cleanMultilineText(value) {
    return String(value || '')
      .replace(/&NoBreak;/gi, '')
      .replace(/\u2060/g, '')
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .map((line) => line.replace(/[ \t\f\v]+/g, ' ').trim())
      .join('\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim();
  }

  function isPopperOrIgnoredNode(node) {
    if (!node) return false;
    const tag = String(node.tagName || '').toLowerCase();
    if (tag === 'svg' || tag === 'script' || tag === 'style' || tag === 'noscript') return true;
    const dataTest = String(node.getAttribute?.('data-test') || '');
    if (dataTest === 'popper') return true;
    if (hasClass(node, 'air3-popper')) return true;
    return false;
  }

  function getTextWithoutPoppers(node) {
    if (!node) return '';
    if (node.type === 'text' || node.nodeType === 3) {
      return String(node.text ?? node.nodeValue ?? node.textContent ?? '');
    }
    if (isPopperOrIgnoredNode(node)) return '';
    const children = node.childNodes;
    if (!children || typeof children.length !== 'number') {
      return String(node.textContent || '');
    }
    let out = '';
    for (let i = 0; i < children.length; i += 1) {
      out += getTextWithoutPoppers(children[i]);
    }
    return out;
  }

  function isInsideNode(node, ancestor) {
    if (!node || !ancestor) return false;
    let cur = node.parentElement;
    while (cur) {
      if (cur === ancestor) return true;
      cur = cur.parentElement;
    }
    return false;
  }

  function parseOptionalInt(value) {
    if (value == null || value === '') return null;
    const cleaned = String(value).replace(/,/g, '').trim();
    const n = Number.parseInt(cleaned, 10);
    return Number.isNaN(n) ? null : n;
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
    const openingUid =
      tracker?.getAttribute('data-ev-opening_uid') ||
      tile.getAttribute?.('data-ev-opening_uid') ||
      tile.getAttribute?.('data-ev-job-uid');
    if (openingUid && openingUid.trim()) {
      return openingUid.trim();
    }

    const linkEl = findTitleLink(tile);
    const href = linkEl?.getAttribute('href') || url || '';
    const match = href.match(/(?:_|\/)~(?:02)?([0-9a-zA-Z]+)/);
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
    const fallbackEl = tile.querySelector(
      '[data-test="posted-on"], [data-test="job-pubilshed-date"], [data-test="job-published-date"], small'
    );
    const fallbackText = cleanText(fallbackEl?.textContent || '');
    if (fallbackText) {
      return fallbackText;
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

    if (!result.budget) {
      const jobTypeText = cleanText(tile.querySelector('[data-test="job-type"]')?.textContent || '');
      const budgetText = cleanText(tile.querySelector('[data-test="budget"]')?.textContent || '');
      const isFixedText = cleanText(tile.querySelector('[data-test="is-fixed-price"]')?.textContent || '');
      if (jobTypeText && budgetText && !jobTypeText.includes(budgetText)) {
        result.budget = `${jobTypeText}: ${budgetText}`;
      } else if (isFixedText && budgetText && !isFixedText.includes(budgetText)) {
        result.budget = `${isFixedText}: ${budgetText}`;
      } else if (jobTypeText) {
        result.budget = jobTypeText;
      } else if (budgetText) {
        result.budget = budgetText;
      }
    }

    if (!result.experienceLevel) {
      result.experienceLevel = cleanText(tile.querySelector('[data-test="contractor-tier"]')?.textContent || '');
    }

    if (!result.estTime) {
      result.estTime = cleanText(tile.querySelector('[data-test="duration"]')?.textContent || '');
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

    if (paymentVerified === null) {
      const verifyText = cleanText(tile.querySelector('[data-test="payment-verification-status"]')?.textContent || '');
      if (/Payment verified/i.test(verifyText)) {
        paymentVerified = true;
      } else if (/Payment unverified/i.test(verifyText)) {
        paymentVerified = false;
      }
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

    if (!clientLocation) {
      clientLocation = cleanText(
        tile.querySelector('[data-test="client-country"], [data-test="location"]')?.textContent || ''
      );
    }

    return { paymentVerified, clientRating, clientLocation };
  }

  function extractJobsFromDocument(doc) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return [];
    const tiles = findJobTiles(doc);
    const jobs = [];
    const seenInPage = new Set();

    for (const tile of tiles) {
      const titleLink = findTitleLink(tile);
      const title = cleanText(titleLink?.textContent || tile.querySelector('[data-test="job-title"]')?.textContent || '');
      const tracker = tile.querySelector('.impression-tracker');
      const openingUid =
        tracker?.getAttribute('data-ev-opening_uid') ||
        tile.getAttribute?.('data-ev-opening_uid') ||
        tile.getAttribute?.('data-ev-job-uid') ||
        '';
      const url = normalizeJobUrl(titleLink?.getAttribute('href') || '', openingUid);
      if (!title || !url) continue;

      const id = extractJobId(tile, title, url);
      if (seenInPage.has(id)) continue;
      seenInPage.add(id);

      const proposalCountRaw = tracker?.getAttribute('data-ev-proposal_count');
      const parsedCount = proposalCountRaw != null && proposalCountRaw !== '' ? Number.parseInt(proposalCountRaw, 10) : NaN;
      const proposalCount = Number.isNaN(parsedCount) ? null : parsedCount;

      const postedText = extractPostedText(tile);
      const proposalsTier = cleanText(tile.querySelector('[data-test="proposals-tier"], [data-test="proposals"]')?.textContent || '');
      const isHiringNow = Boolean(tile.querySelector('[data-test="badge-hiring-now"], [data-test="job-tile-upwork-now-cta"]'));
      const isApplied = Boolean(tile.querySelector('[data-test="badge-applied"]'));
      const is15in24 = Boolean(tile.querySelector('[data-test="badge-15in24"]'));

      const { budget, experienceLevel, estTime, hoursPerWeek } = parseMetaLine(tile);

      const descEl = tile.querySelector(
        'p.body-medium.line-clamp, p.body-medium, [data-test="job-description-text"], [data-test="job-description"]'
      );
      const description = cleanText(descEl?.textContent || '');

      let skills = Array.from(tile.querySelectorAll('[data-test="attr-item"]'))
        .map((el) => cleanText(el.textContent))
        .filter(Boolean);
      if (skills.length === 0) {
        skills = Array.from(tile.querySelectorAll('[data-test="token"], [data-test="ontology-skill"]'))
          .map((el) => cleanText(el.textContent))
          .filter(Boolean);
      }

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

  function extractJobDetailFromDrawer(docOrDrawer) {
    if (!docOrDrawer || typeof docOrDrawer.querySelector !== 'function') return null;
    const isDrawerSelf =
      hasClass(docOrDrawer, 'ngm-drawer-content') ||
      docOrDrawer.getAttribute?.('data-test') === 'job-details-slider' ||
      hasClass(docOrDrawer, 'job-details-content') ||
      hasClass(docOrDrawer, 'job-details');
    const drawer = isDrawerSelf
      ? docOrDrawer
      : docOrDrawer.querySelector('.ngm-drawer-content, [data-test="job-details-slider"], .job-details, .job-details-content');
    if (!drawer) return null;

    const newWindowLink = drawer.querySelector('a[data-test="job-details-slider-new-window"]');
    const newWindowHref = String(newWindowLink?.getAttribute?.('href') || '');
    const uidEl = drawer.querySelector('[data-ev-opening_uid]');
    const jobUidEl = drawer.querySelector('[job-uid]');

    let jobId =
      cleanText(uidEl?.getAttribute?.('data-ev-opening_uid') || '') ||
      cleanText(jobUidEl?.getAttribute?.('job-uid') || '');
    if (!jobId && newWindowHref) {
      const m = newWindowHref.match(/(?:_|\/)~(?:02)?([0-9a-zA-Z]+)/);
      if (m && m[1]) jobId = m[1];
    }

    const url = newWindowHref ? normalizeJobUrl(newWindowHref, jobId) : (jobId ? normalizeJobUrl('', jobId) : '');

    const firstSection = drawer.querySelector('.air3-card-section');
    const titleEl =
      firstSection?.querySelector('h4 span.text-base, h4, h1') ||
      drawer.querySelector('h4 span.text-base, h4, h1');
    const title = cleanText(getTextWithoutPoppers(titleEl));

    const postedEl = drawer.querySelector('.posted-on-line');
    const postedText = cleanText(getTextWithoutPoppers(postedEl));

    let locationScope = '';
    if (firstSection) {
      const pCandidates = Array.from(firstSection.querySelectorAll('p.text-light-on-muted, p'));
      for (const p of pCandidates) {
        const txt = cleanText(getTextWithoutPoppers(p));
        if (!txt) continue;
        if (/Connects/i.test(txt) || /^Posted\b/i.test(txt)) continue;
        locationScope = txt;
        break;
      }
    }

    const drawerTextClean = cleanText(getTextWithoutPoppers(drawer));
    const connectsReqMatch = drawerTextClean.match(/Send a proposal for:\s*(\d+)\s*Connects?/i);
    const connectsRequired = connectsReqMatch ? parseOptionalInt(connectsReqMatch[1]) : null;
    const connectsAvailMatch = drawerTextClean.match(/Available Connects:\s*(\d+)/i);
    const availableConnects = connectsAvailMatch ? parseOptionalInt(connectsAvailMatch[1]) : null;

    const descEl = drawer.querySelector('[data-test="Description"] p.multiline-text, [data-test="Description"] p');
    const description = descEl ? cleanMultilineText(getTextWithoutPoppers(descEl)) : '';

    let projectType = '';
    const segItems = Array.from(drawer.querySelectorAll('ul.segmentations li'));
    for (const li of segItems) {
      const txt = cleanText(getTextWithoutPoppers(li));
      const m = txt.match(/^Project Type:\s*(.+)$/i);
      if (m && m[1]) {
        projectType = cleanText(m[1]);
        break;
      }
    }

    const aboutClient = drawer.querySelector('[data-test="about-client-container"]');

    let budget = '';
    let experienceLevel = '';
    let estTime = '';
    let hoursPerWeek = '';
    const featureLists = Array.from(drawer.querySelectorAll('ul.features'));
    for (const ul of featureLists) {
      if (aboutClient && (ul === aboutClient || isInsideNode(ul, aboutClient))) continue;
      const items = Array.from(ul.querySelectorAll('li'));
      for (const li of items) {
        const strongText = cleanText(getTextWithoutPoppers(li.querySelector('strong')));
        const liText = cleanText(getTextWithoutPoppers(li));
        if (!budget && li.querySelector('[data-cy="fixed-price"]')) {
          budget = strongText ? `Fixed-price: ${strongText}` : 'Fixed-price';
        } else if (li.querySelector('[data-cy="clock-hourly"], [data-cy="hourly"]')) {
          if (/hrs\/week/i.test(strongText)) {
            if (!hoursPerWeek) hoursPerWeek = strongText;
            if (!budget) budget = 'Hourly';
          } else if (!budget) {
            budget = strongText ? `Hourly: ${strongText}` : 'Hourly';
          }
        } else if (!experienceLevel && li.querySelector('[data-cy="expertise"]')) {
          experienceLevel = strongText;
        } else if (!estTime && li.querySelector('[data-cy="duration2"], [data-cy="duration"]')) {
          const durationDesktop = li.querySelector('strong span.d-lg-inline');
          const durationMobile = li.querySelector('strong span.d-lg-none');
          estTime = cleanText(getTextWithoutPoppers(durationDesktop || durationMobile || li.querySelector('strong')));
        } else if (!hoursPerWeek && (li.querySelector('[data-cy="clock-timelog"]') || /hrs\/week/i.test(liText))) {
          hoursPerWeek = strongText || liText;
        }
      }
    }

    let proposalsTier = '';
    let interviewsCount = null;
    let invitesSent = null;
    let unansweredInvites = null;
    let hiresCount = null;
    let lastViewedByClient = '';

    const activityRoot = drawer.querySelector('[data-test="proposals-insights-v2-job-activity-upsell"]');
    const activitySections = Array.from(
      (activityRoot || drawer).querySelectorAll('[data-test="proposals-insights-v2-job-activity-section"]')
    );

    if (activitySections.length > 0) {
      for (const sec of activitySections) {
        const secText = cleanText(getTextWithoutPoppers(sec));
        if (/^Proposals\b/i.test(secText)) {
          const m = secText.match(/^Proposals\s*\(([^)]+)\)/i);
          if (m && m[1]) proposalsTier = cleanText(m[1]);
        } else if (/^Interviews\b/i.test(secText)) {
          const m = secText.match(/^Interviews\s*\((\d+)\)/i);
          if (m && m[1]) interviewsCount = parseOptionalInt(m[1]);
        } else if (/^Hires\b/i.test(secText)) {
          const m = secText.match(/^Hires\s*\((\d+)\)/i);
          if (m && m[1]) hiresCount = parseOptionalInt(m[1]);
        } else if (/^Invites\b/i.test(secText)) {
          const sentMatch = secText.match(/Sent:\s*(\d+)/i);
          const pendingMatch = secText.match(/Pending:\s*(\d+)/i);
          const headerMatch = secText.match(/^Invites\s*\((\d+)\)/i);
          if (sentMatch) invitesSent = parseOptionalInt(sentMatch[1]);
          else if (headerMatch) invitesSent = parseOptionalInt(headerMatch[1]);
          if (pendingMatch) unansweredInvites = parseOptionalInt(pendingMatch[1]);
        }
      }
    }

    const searchScopeForLastViewed = activityRoot || drawer;
    const lastViewedCandidates = Array.from(searchScopeForLastViewed.querySelectorAll('div, li'));
    for (const el of lastViewedCandidates) {
      const txt = cleanText(getTextWithoutPoppers(el));
      if (!/^Last viewed by client:/i.test(txt)) continue;
      if (txt.length > 80) continue;
      const m = txt.match(/^Last viewed by client:\s*(.+)$/i);
      if (m && m[1]) {
        lastViewedByClient = cleanText(m[1]);
        break;
      }
    }

    // Classic activity fallback
    if (activitySections.length === 0) {
      const pMatch = drawerTextClean.match(/Proposals:\s*(Less than 5|Fewer than 5|\d+\s+to\s+\d+|\d+\+)/i);
      if (pMatch && !proposalsTier) proposalsTier = cleanText(pMatch[1]);
      const intMatch = drawerTextClean.match(/Interviewing:\s*(\d+)/i);
      if (intMatch && interviewsCount === null) interviewsCount = parseOptionalInt(intMatch[1]);
      const invMatch = drawerTextClean.match(/Invites sent:\s*(\d+)/i);
      if (invMatch && invitesSent === null) invitesSent = parseOptionalInt(invMatch[1]);
      const unMatch = drawerTextClean.match(/Unanswered invites:\s*(\d+)/i);
      if (unMatch && unansweredInvites === null) unansweredInvites = parseOptionalInt(unMatch[1]);
      const hMatch = drawerTextClean.match(/Hired:\s*(\d+)/i);
      if (hMatch && hiresCount === null) hiresCount = parseOptionalInt(hMatch[1]);
    }

    let paymentVerified = null;
    let phoneVerified = null;
    let clientLocation = '';
    let clientCity = '';
    let clientLocalTime = '';
    let clientJobsPosted = '';
    let clientHireRate = '';
    let clientTotalSpent = '';
    let clientHires = '';
    let clientAvgHourlyRate = '';
    let clientCompanyProfile = '';
    let clientMemberSince = '';
    let clientReviewsText = '';
    let clientRating = null;

    if (aboutClient) {
      const clientText = cleanText(getTextWithoutPoppers(aboutClient));
      if (/Payment method verified/i.test(clientText)) {
        paymentVerified = true;
      } else if (/Payment method not verified|Payment unverified/i.test(clientText)) {
        paymentVerified = false;
      }
      if (/Phone number verified/i.test(clientText)) {
        phoneVerified = true;
      }

      const locEl = aboutClient.querySelector('[data-qa="client-location"]');
      if (locEl) {
        clientLocation = cleanText(getTextWithoutPoppers(locEl.querySelector('strong')));
        const locSpans = Array.from(locEl.querySelectorAll('span'));
        for (const span of locSpans) {
          const stxt = cleanText(getTextWithoutPoppers(span));
          if (!stxt) continue;
          if (!clientLocalTime && /\b\d{1,2}:\d{2}\s*(?:AM|PM)\b/i.test(stxt)) {
            const tm = stxt.match(/\b(\d{1,2}:\d{2}\s*(?:AM|PM))\b/i);
            clientLocalTime = tm ? tm[1].toUpperCase() : stxt;
          } else if (!clientCity && stxt !== clientLocation) {
            clientCity = stxt;
          }
        }
      }

      const statsEl = aboutClient.querySelector('[data-qa="client-job-posting-stats"]');
      if (statsEl) {
        clientJobsPosted = cleanText(getTextWithoutPoppers(statsEl.querySelector('strong')));
        clientHireRate = cleanText(getTextWithoutPoppers(statsEl.querySelector('div')));
      }

      const spendEl = aboutClient.querySelector('[data-qa="client-spend"]');
      if (spendEl) clientTotalSpent = cleanText(getTextWithoutPoppers(spendEl));

      const hiresEl = aboutClient.querySelector('[data-qa="client-hires"]');
      if (hiresEl) clientHires = cleanText(getTextWithoutPoppers(hiresEl));

      const rateEl = aboutClient.querySelector('[data-qa="client-hourly-rate"]');
      if (rateEl) clientAvgHourlyRate = cleanText(getTextWithoutPoppers(rateEl));

      const industryEl = aboutClient.querySelector('[data-qa="client-company-profile-industry"]');
      const sizeEl = aboutClient.querySelector('[data-qa="client-company-profile-size"]');
      if (industryEl || sizeEl) {
        clientCompanyProfile = [
          cleanText(getTextWithoutPoppers(industryEl)),
          cleanText(getTextWithoutPoppers(sizeEl))
        ].filter(Boolean).join(' • ');
      } else {
        const companyEl = aboutClient.querySelector('[data-qa="client-company-profile"]');
        if (companyEl) clientCompanyProfile = cleanText(getTextWithoutPoppers(companyEl));
      }

      const dateEl = aboutClient.querySelector('[data-qa="client-contract-date"]');
      if (dateEl) clientMemberSince = cleanText(getTextWithoutPoppers(dateEl));

      const reviewsEl = aboutClient.querySelector('[data-qa="client-reviews"], [data-testid="buyer-rating"], [data-test="buyer-rating"]');
      if (reviewsEl) {
        const nowrapEl = reviewsEl.querySelector('span.nowrap');
        clientReviewsText = cleanText(getTextWithoutPoppers(nowrapEl || reviewsEl));
        const rMatch = clientReviewsText.match(/\b([0-5]\.\d)\d?\b/);
        if (rMatch) clientRating = rMatch[1];
      }
    }

    const skills = [];
    const seenSkills = new Set();
    const skillEls = Array.from(
      drawer.querySelectorAll('.skills-list .air3-badge, [data-test="token"], [data-test="ontology-skill"]')
    );
    for (const el of skillEls) {
      if (aboutClient && isInsideNode(el, aboutClient)) continue;
      const txt = cleanText(getTextWithoutPoppers(el));
      if (!txt) continue;
      const key = txt.toLowerCase();
      if (!seenSkills.has(key)) {
        seenSkills.add(key);
        skills.push(txt);
      }
    }

    const screeningQuestions = [];
    const sections = Array.from(drawer.querySelectorAll('section.air3-card-section'));
    for (const sec of sections) {
      const secText = cleanText(getTextWithoutPoppers(sec));
      if (!/following questions when submitting a proposal|screening questions/i.test(secText)) continue;
      const qItems = Array.from(sec.querySelectorAll('ol li, ul li'));
      for (const li of qItems) {
        const qText = cleanText(getTextWithoutPoppers(li));
        if (qText) screeningQuestions.push(qText);
      }
      if (screeningQuestions.length > 0) break;
    }

    const preferredQualifications = [];
    const qualItems = Array.from(drawer.querySelectorAll('ul.qualification-items li'));
    for (const li of qualItems) {
      const labelRaw = cleanText(getTextWithoutPoppers(li.querySelector('strong')));
      const label = labelRaw.replace(/:\s*$/, '').trim();
      let value = '';
      const spans = Array.from(li.querySelectorAll('span'));
      for (const span of spans) {
        if (hasClass(span, 'icons') || span.querySelector('.air3-icon')) continue;
        const stxt = cleanText(getTextWithoutPoppers(span));
        if (stxt) {
          value = stxt;
          break;
        }
      }
      if (!value) {
        const fullTxt = cleanText(getTextWithoutPoppers(li));
        value = labelRaw ? cleanText(fullTxt.replace(labelRaw, '')) : fullTxt;
      }

      const iconEl = li.querySelector('.icons .air3-icon') || li.querySelector('.air3-icon');
      const iconTitle = String(iconEl?.getAttribute?.('title') || '').toLowerCase();
      let met = null;
      if (iconTitle.includes('do not meet') || iconTitle.includes("don't meet") || hasClass(iconEl, 'text-danger')) {
        met = false;
      } else if (iconTitle.includes('meet') || hasClass(iconEl, 'text-success')) {
        met = true;
      }

      if (label || value) {
        preferredQualifications.push({ label, value, met });
      }
    }

    let clientHistoryCount = null;
    const historyTitleEl = drawer.querySelector('[data-cy="work-history-title"]');
    if (historyTitleEl) {
      const hTitleText = cleanText(getTextWithoutPoppers(historyTitleEl));
      const cMatch = hTitleText.match(/\((\d+)\)/);
      if (cMatch) clientHistoryCount = parseOptionalInt(cMatch[1]);
    }

    const clientHistory = [];
    const historyItems = Array.from(drawer.querySelectorAll('[data-cy="jobs"] [data-cy="job"]'));
    for (const item of historyItems.slice(0, 5)) {
      const hTitle = cleanText(getTextWithoutPoppers(item.querySelector('[data-cy="job-title"]')));
      if (!hTitle) continue;

      let rating = '';
      let feedback = '';
      let freelancerName = '';
      let ratingToFreelancer = '';
      let feedbackToFreelancer = '';

      const textBlocks = Array.from(item.querySelectorAll('.main .text-body-sm'));
      for (const block of textBlocks) {
        const blockText = cleanText(getTextWithoutPoppers(block));
        const ratingVal = cleanText(getTextWithoutPoppers(block.querySelector('.air3-rating-value-text')));
        const truncEl = block.querySelector('.air3-truncation span[tabindex="-1"]');
        const truncText = cleanText(getTextWithoutPoppers(truncEl));

        if (/^To freelancer:/i.test(blockText)) {
          freelancerName = cleanText(getTextWithoutPoppers(block.querySelector('a')));
          if (!ratingToFreelancer) ratingToFreelancer = ratingVal;
          if (!feedbackToFreelancer) feedbackToFreelancer = truncText;
        } else {
          if (!rating) rating = ratingVal;
          if (!feedback) feedback = truncText;
        }
      }

      const dateRange = cleanText(getTextWithoutPoppers(item.querySelector('[data-cy="date"] .text-body-sm')));
      const stats = cleanText(getTextWithoutPoppers(item.querySelector('[data-cy="stats"]')));

      clientHistory.push({
        title: hTitle,
        rating,
        feedback,
        freelancerName,
        ratingToFreelancer,
        feedbackToFreelancer,
        dateRange,
        stats
      });
    }

    const hasMeaningfulData = Boolean(
      jobId ||
      title ||
      description ||
      connectsRequired !== null ||
      clientMemberSince ||
      clientHireRate ||
      interviewsCount !== null ||
      projectType ||
      screeningQuestions.length > 0 ||
      preferredQualifications.length > 0 ||
      clientHistory.length > 0
    );
    if (!hasMeaningfulData) return null;

    return {
      jobId,
      url,
      title,
      postedText,
      locationScope,
      connectsRequired,
      availableConnects,
      description,
      projectType,
      budget,
      experienceLevel,
      estTime,
      hoursPerWeek,
      proposalsTier,
      interviewsCount,
      invitesSent,
      unansweredInvites,
      hiresCount,
      lastViewedByClient,
      paymentVerified,
      phoneVerified,
      clientLocation,
      clientCity,
      clientLocalTime,
      clientJobsPosted,
      clientHireRate,
      clientTotalSpent,
      clientHires,
      clientAvgHourlyRate,
      clientCompanyProfile,
      clientMemberSince,
      clientReviewsText,
      clientRating,
      skills,
      screeningQuestions,
      preferredQualifications,
      clientHistoryCount,
      clientHistory
    };
  }

  const NUXT_WRAPPERS = new Set([
    'ShallowReactive',
    'Reactive',
    'Ref',
    'ShallowRef',
    'EmptyRef',
    'EmptyShallowRef',
    'Set',
    'Map'
  ]);

  function hydrateNuxtData(raw) {
    if (!Array.isArray(raw) || raw.length === 0) return null;

    function resolve(idx, depth, seen) {
      if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0 || idx >= raw.length) {
        return idx;
      }
      if (depth > 16 || seen.has(idx)) {
        return null;
      }
      const nextSeen = new Set(seen);
      nextSeen.add(idx);
      const val = raw[idx];

      if (Array.isArray(val)) {
        if (val.length === 2 && typeof val[0] === 'string' && NUXT_WRAPPERS.has(val[0])) {
          return resolve(val[1], depth + 1, nextSeen);
        }
        return val.map((item) => resolve(item, depth + 1, nextSeen));
      }

      if (val && typeof val === 'object') {
        const out = {};
        const keys = Object.keys(val);
        for (let i = 0; i < keys.length; i += 1) {
          const k = keys[i];
          out[k] = resolve(val[k], depth + 1, nextSeen);
        }
        return out;
      }

      return val;
    }

    try {
      return resolve(0, 0, new Set());
    } catch {
      return null;
    }
  }

  function formatUtcMemberSince(isoDate) {
    if (!isoDate) return '';
    const d = new Date(isoDate);
    if (Number.isNaN(d.getTime())) return '';
    const months = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    return `Member since ${months[d.getUTCMonth()]} ${d.getUTCDate()}, ${d.getUTCFullYear()}`;
  }

  function formatCompactDollar(amount) {
    const num = Number(amount);
    if (!Number.isFinite(num) || num <= 0) return '';
    if (num >= 1000) {
      return `$${Math.round(num / 1000)}K`;
    }
    return `$${Math.round(num).toLocaleString('en-US')}`;
  }

  function extractJobDetailFromVisitorPage(doc) {
    if (!doc || typeof doc.querySelector !== 'function') return null;

    let jobId = '';
    let url = '';
    let title = '';
    let postedText = '';
    let postedAt = null;
    let postedAtExact = false;
    let locationScope = '';
    let description = '';
    let projectType = '';
    let budget = '';
    let experienceLevel = '';
    let estTime = '';
    let hoursPerWeek = '';
    let connectsRequired = null;
    let availableConnects = null;
    let proposalsTier = '';
    let proposalCount = null;
    let interviewsCount = null;
    let invitesSent = null;
    let unansweredInvites = null;
    let hiresCount = null;
    let lastViewedByClient = '';
    let paymentVerified = null;
    let clientLocation = '';
    let clientCity = '';
    let clientLocalTime = '';
    let clientJobsPosted = '';
    let clientHireRate = '';
    let clientTotalSpent = '';
    let clientHires = '';
    let clientAvgHourlyRate = '';
    let clientCompanyProfile = '';
    let clientMemberSince = '';
    let clientReviewsText = '';
    let clientRating = null;
    const skills = [];
    const seenSkills = new Set();
    const screeningQuestions = [];
    const preferredQualifications = [];

    function pushSkill(name) {
      const clean = cleanText(name);
      if (!clean) return;
      const key = clean.toLowerCase();
      if (!seenSkills.has(key)) {
        seenSkills.add(key);
        skills.push(clean);
      }
    }

    // Source 1: __NUXT_DATA__ SSR payload
    const nuxtScript =
      doc.querySelector('script[id="__NUXT_DATA__"]') ||
      (typeof doc.getElementById === 'function' ? doc.getElementById('__NUXT_DATA__') : null);
    if (nuxtScript && nuxtScript.textContent) {
      try {
        const rawJson = JSON.parse(nuxtScript.textContent);
        const hydrated = hydrateNuxtData(rawJson);
        const jd = hydrated?.vuex?.jobDetails;
        const job = jd?.job;
        const buyer = jd?.buyer;
        const sands = jd?.sands;

        if (job && typeof job === 'object') {
          if (job.uid) jobId = cleanText(job.uid);
          url = normalizeJobUrl(job.ciphertext || jd?.seo?.url || '', jobId);
          if (job.title) title = cleanText(job.title);
          if (job.description) description = cleanMultilineText(job.description);

          const rawPosted = job.postedOn || job.publishTime || job.createdOn;
          if (rawPosted) {
            const parsedMs = Date.parse(rawPosted);
            if (Number.isFinite(parsedMs)) {
              postedAt = parsedMs;
              postedAtExact = true;
            }
          }

          if (job.type === 1 && Number(job.budget?.amount) > 0) {
            budget = `Fixed-price: $${Number(job.budget.amount).toLocaleString('en-US')}`;
          } else if (job.type === 2) {
            const min = job.extendedBudgetInfo?.hourlyBudgetMin;
            const max = job.extendedBudgetInfo?.hourlyBudgetMax;
            if (Number(min) > 0 && Number(max) > 0) {
              budget = `Hourly: $${min}-$${max}`;
            } else {
              budget = 'Hourly';
            }
          }

          if (job.contractorTier === 1) experienceLevel = 'Entry level';
          else if (job.contractorTier === 2) experienceLevel = 'Intermediate';
          else if (job.contractorTier === 3) experienceLevel = 'Expert';

          estTime = cleanText(job.durationLabel || job.engagementDuration?.label || '');
          hoursPerWeek = cleanText(job.workload || '');

          if (Array.isArray(job.segmentationData) && job.segmentationData.length > 0) {
            const firstSeg = job.segmentationData[0];
            if (firstSeg?.label) projectType = cleanText(firstSeg.label);
          }

          const quals = job.qualifications;
          if (quals && typeof quals === 'object') {
            const locParts = [];
            if (Array.isArray(quals.countries) && quals.countries.length > 0) {
              locParts.push(quals.countries.join(', '));
              preferredQualifications.push({ label: 'Location', value: quals.countries.join(', '), met: null });
            }
            if (Array.isArray(quals.regions) && quals.regions.length > 0) {
              locParts.push(quals.regions.join(', '));
              preferredQualifications.push({ label: 'Region', value: quals.regions.join(', '), met: null });
            }
            if (Array.isArray(quals.states) && quals.states.length > 0) {
              locParts.push(quals.states.join(', '));
            }
            if (Array.isArray(quals.timezones) && quals.timezones.length > 0) {
              preferredQualifications.push({ label: 'Timezone', value: quals.timezones.join(', '), met: null });
            }
            if (Number(quals.minJobSuccessScore) > 0) {
              preferredQualifications.push({ label: 'Job Success Score', value: `At least ${quals.minJobSuccessScore}%`, met: null });
            }
            if (Number(quals.minOdeskHours) > 0) {
              preferredQualifications.push({ label: 'Hours worked', value: `At least ${quals.minOdeskHours} hours`, met: null });
            }
            if (quals.risingTalent === true) {
              preferredQualifications.push({ label: 'Rising Talent', value: 'Yes', met: null });
            }
            if (quals.shouldHavePortfolio === true) {
              preferredQualifications.push({ label: 'Portfolio', value: 'Required', met: null });
            }

            if (locParts.length > 0) {
              locationScope = locParts.join(', ');
            } else if (quals.localMarket === false) {
              locationScope = 'Worldwide';
            }
          }

          const act = job.clientActivity;
          if (act && typeof act === 'object') {
            if (typeof act.totalApplicants === 'number' && !Number.isNaN(act.totalApplicants)) {
              proposalCount = act.totalApplicants;
            }
            if (typeof act.totalInvitedToInterview === 'number' && !Number.isNaN(act.totalInvitedToInterview)) {
              interviewsCount = act.totalInvitedToInterview;
            }
            if (typeof act.invitationsSent === 'number' && !Number.isNaN(act.invitationsSent)) {
              invitesSent = act.invitationsSent;
            }
            if (typeof act.unansweredInvites === 'number' && !Number.isNaN(act.unansweredInvites)) {
              unansweredInvites = act.unansweredInvites;
            }
            if (typeof act.totalHired === 'number' && !Number.isNaN(act.totalHired)) {
              hiresCount = act.totalHired;
            }
          }
        }

        if (sands && typeof sands === 'object') {
          if (Array.isArray(sands.additionalSkills)) {
            for (const s of sands.additionalSkills) {
              pushSkill(s?.name || s?.prefLabel || '');
            }
          }
          if (Array.isArray(sands.ontologySkills)) {
            for (const s of sands.ontologySkills) {
              pushSkill(s?.prefLabel || s?.name || '');
            }
          }
        }

        if (buyer && typeof buyer === 'object') {
          if (typeof buyer.isPaymentMethodVerified === 'boolean') {
            paymentVerified = buyer.isPaymentMethodVerified;
          }
          const stats = buyer.stats;
          if (stats && typeof stats === 'object') {
            if (Number(stats.feedbackCount) > 0 && Number(stats.score) > 0) {
              const scoreFixed = Number(stats.score).toFixed(1);
              clientRating = scoreFixed;
              clientReviewsText = `${scoreFixed} of ${stats.feedbackCount} reviews`;
            }
            if (Number(stats.totalCharges?.amount) > 0) {
              clientTotalSpent = `${formatCompactDollar(stats.totalCharges.amount)} total spent`;
            }
            if (Number(stats.totalAssignments) > 0) {
              const activePart = Number(stats.activeAssignmentsCount) > 0
                ? `, ${stats.activeAssignmentsCount} active`
                : '';
              clientHires = `${stats.totalAssignments} hires${activePart}`;
            }
          }
          if (buyer.location && typeof buyer.location === 'object') {
            if (buyer.location.country) clientLocation = cleanText(buyer.location.country);
            if (buyer.location.city) clientCity = cleanText(buyer.location.city);
          }
          if (Number(buyer.jobs?.postedCount) > 0) {
            clientJobsPosted = `${buyer.jobs.postedCount} jobs posted`;
          }
          if (Number(buyer.avgHourlyJobsRate?.amount) > 0) {
            clientAvgHourlyRate = `$${Number(buyer.avgHourlyJobsRate.amount).toFixed(2)} /hr avg hourly rate paid`;
          }
          if (buyer.company?.profile?.industry) {
            clientCompanyProfile = cleanText(buyer.company.profile.industry);
          }
          if (buyer.company?.contractDate) {
            clientMemberSince = formatUtcMemberSince(buyer.company.contractDate);
          }
        }

        if (jd?.connects && typeof jd.connects === 'object') {
          if (typeof jd.connects.requiredConnects === 'number' && !Number.isNaN(jd.connects.requiredConnects)) {
            connectsRequired = jd.connects.requiredConnects;
          }
          if (typeof jd.connects.availableConnects === 'number' && !Number.isNaN(jd.connects.availableConnects)) {
            availableConnects = jd.connects.availableConnects;
          }
        }

        if (Array.isArray(job?.questions) && job.questions.length > 0) {
          for (const q of job.questions) {
            const qText = typeof q === 'string' ? cleanText(q) : cleanText(q?.question || '');
            if (qText) screeningQuestions.push(qText);
          }
        }
      } catch {
        // Ignore invalid __NUXT_DATA__ JSON and rely on DOM fallback
      }
    }

    // Source 2: Rendered DOM (complements human-formatted values & acts as fallback)
    if (!title) {
      title = cleanText(getTextWithoutPoppers(doc.querySelector('h1, h4')));
    }
    if (!description) {
      const descEl = doc.querySelector('[data-test="Description"] p, [data-test="Description"]');
      if (descEl) description = cleanMultilineText(getTextWithoutPoppers(descEl));
    }

    // Activity on this job
    const caItems = Array.from(doc.querySelectorAll('ul.client-activity-items li.ca-item'));
    for (const li of caItems) {
      const label = cleanText(getTextWithoutPoppers(li.querySelector('.title')));
      const val = cleanText(getTextWithoutPoppers(li.querySelector('.value')));
      if (!label || !val) continue;
      if (/^Proposals:/i.test(label) && !proposalsTier) {
        proposalsTier = val;
      } else if (/^Last viewed by client:/i.test(label) && !lastViewedByClient) {
        lastViewedByClient = val;
      } else if (/^Interviewing:/i.test(label) && interviewsCount === null) {
        interviewsCount = parseOptionalInt(val);
      } else if (/^Invites sent:/i.test(label) && invitesSent === null) {
        invitesSent = parseOptionalInt(val);
      } else if (/^Unanswered invites:/i.test(label) && unansweredInvites === null) {
        unansweredInvites = parseOptionalInt(val);
      } else if (/^Hired:/i.test(label) && hiresCount === null) {
        hiresCount = parseOptionalInt(val);
      }
    }

    // About the client
    const aboutRoot = doc.querySelector('.cfe-about-client-v2') || doc;
    const domDate = cleanText(getTextWithoutPoppers(aboutRoot.querySelector('[data-qa="client-contract-date"]')));
    if (domDate) clientMemberSince = domDate;

    const locEl = aboutRoot.querySelector('[data-qa="client-location"]');
    if (locEl) {
      const domCountry = cleanText(getTextWithoutPoppers(locEl.querySelector('strong')));
      if (domCountry) clientLocation = domCountry;
      const locSpans = Array.from(locEl.querySelectorAll('span'));
      for (const span of locSpans) {
        const stxt = cleanText(getTextWithoutPoppers(span));
        if (!stxt) continue;
        if (!clientLocalTime && /\b\d{1,2}:\d{2}\s*(?:AM|PM)\b/i.test(stxt)) {
          const tm = stxt.match(/\b(\d{1,2}:\d{2}\s*(?:AM|PM))\b/i);
          clientLocalTime = tm ? tm[1].toUpperCase() : stxt;
        } else if (!clientCity && stxt !== clientLocation) {
          clientCity = stxt;
        }
      }
    }

    // Prefer DOM formatted strings (e.g. "$18K total spent", "36 hires, 7 active", industry • size)
    const domSpend = cleanText(getTextWithoutPoppers(aboutRoot.querySelector('[data-qa="client-spend"]')));
    if (domSpend) clientTotalSpent = domSpend;

    const domHires = cleanText(getTextWithoutPoppers(aboutRoot.querySelector('[data-qa="client-hires"]')));
    if (domHires) clientHires = domHires;

    const industryEl = aboutRoot.querySelector('[data-qa="client-company-profile-industry"]');
    const sizeEl = aboutRoot.querySelector('[data-qa="client-company-profile-size"]');
    if (industryEl || sizeEl) {
      const combined = [
        cleanText(getTextWithoutPoppers(industryEl)),
        cleanText(getTextWithoutPoppers(sizeEl))
      ].filter(Boolean).join(' • ');
      if (combined) clientCompanyProfile = combined;
    }

    // DOM skills fallback (avoid similar jobs cards)
    if (skills.length === 0) {
      const similarTiles = Array.from(doc.querySelectorAll('[data-test="job-tile"]'));
      const skillBadges = Array.from(doc.querySelectorAll('.skills-list .air3-badge, [data-test="token"], [data-test="ontology-skill"]'));
      for (const el of skillBadges) {
        if (similarTiles.some((t) => isInsideNode(el, t))) continue;
        pushSkill(getTextWithoutPoppers(el));
      }
    }

    const hasMeaningfulData = Boolean(
      jobId ||
      title ||
      description ||
      proposalsTier ||
      clientMemberSince ||
      clientTotalSpent ||
      interviewsCount !== null
    );
    if (!hasMeaningfulData) return null;

    return {
      jobId,
      url,
      title,
      postedText,
      postedAt,
      postedAtExact,
      locationScope,
      connectsRequired,
      availableConnects,
      description,
      projectType,
      budget,
      experienceLevel,
      estTime,
      hoursPerWeek,
      proposalsTier,
      proposalCount,
      interviewsCount,
      invitesSent,
      unansweredInvites,
      hiresCount,
      lastViewedByClient,
      paymentVerified,
      phoneVerified: null,
      clientLocation,
      clientCity,
      clientLocalTime,
      clientJobsPosted,
      clientHireRate,
      clientTotalSpent,
      clientHires,
      clientAvgHourlyRate,
      clientCompanyProfile,
      clientMemberSince,
      clientReviewsText,
      clientRating,
      skills,
      screeningQuestions,
      preferredQualifications,
      clientHistoryCount: null,
      clientHistory: []
    };
  }

  function extractJobDetailFromJobPage(doc) {
    if (!doc || typeof doc.querySelector !== 'function') return null;

    const visitorDetail = extractJobDetailFromVisitorPage(doc);
    const hasLoggedInDom = Boolean(
      doc.querySelector(
        '[data-test="about-client-container"], [data-test="proposals-insights-v2-job-activity-upsell"], .ngm-drawer-content, .job-details-content'
      )
    );
    const loggedInDetail = hasLoggedInDom ? extractJobDetailFromDrawer(doc) : null;

    if (visitorDetail && loggedInDetail) {
      return mergeJobWithDetail(visitorDetail, loggedInDetail);
    }
    return loggedInDetail || visitorDetail || null;
  }

  function mergeJobWithDetail(feedJob, detail) {
    const base = { ...(feedJob && typeof feedJob === 'object' ? feedJob : {}) };
    if (!detail || typeof detail !== 'object') {
      return { ...base, detailFetched: false };
    }

    const pickNonEmpty = (preferred, fallback) => {
      const p = preferred != null ? String(preferred).trim() : '';
      return p ? p : (fallback ?? '');
    };

    const mergedSkills = Array.isArray(base.skills) ? [...base.skills] : [];
    if (Array.isArray(detail.skills) && detail.skills.length > 0) {
      const seen = new Set(mergedSkills.map((s) => String(s).toLowerCase()));
      for (const skill of detail.skills) {
        const clean = String(skill || '').trim();
        if (!clean) continue;
        const key = clean.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          mergedSkills.push(clean);
        }
      }
    }

    const feedDesc = String(base.description || '').trim();
    const detailDesc = String(detail.description || '').trim();
    const description =
      detailDesc && detailDesc.length >= feedDesc.length * 0.8
        ? detailDesc
        : feedDesc;

    const hasDetailProposalCount =
      typeof detail.proposalCount === 'number' && !Number.isNaN(detail.proposalCount);
    const hasDetailPostedAt =
      typeof detail.postedAt === 'number' && Number.isFinite(detail.postedAt);
    const adoptDetailPostedAt =
      hasDetailPostedAt && (!base.postedAt || base.postedAtExact === false);

    return {
      ...base,
      url: pickNonEmpty(base.url, detail.url),
      postedText: pickNonEmpty(base.postedText, detail.postedText),
      postedAt: adoptDetailPostedAt ? detail.postedAt : base.postedAt,
      postedAtExact: adoptDetailPostedAt ? true : base.postedAtExact,
      budget: pickNonEmpty(base.budget, detail.budget),
      experienceLevel: pickNonEmpty(base.experienceLevel, detail.experienceLevel),
      estTime: pickNonEmpty(base.estTime, detail.estTime),
      hoursPerWeek: pickNonEmpty(base.hoursPerWeek, detail.hoursPerWeek),
      proposalsTier: pickNonEmpty(detail.proposalsTier, base.proposalsTier),
      proposalCount: hasDetailProposalCount ? detail.proposalCount : (base.proposalCount ?? null),
      description,
      skills: mergedSkills,
      paymentVerified: base.paymentVerified != null ? base.paymentVerified : (detail.paymentVerified ?? null),
      clientRating: pickNonEmpty(base.clientRating, detail.clientRating) || null,
      clientLocation: pickNonEmpty(base.clientLocation, detail.clientLocation),
      connectsRequired: typeof detail.connectsRequired === 'number' && !Number.isNaN(detail.connectsRequired)
        ? detail.connectsRequired
        : (base.connectsRequired ?? null),
      availableConnects: typeof detail.availableConnects === 'number' && !Number.isNaN(detail.availableConnects)
        ? detail.availableConnects
        : (base.availableConnects ?? null),
      locationScope: pickNonEmpty(detail.locationScope, base.locationScope),
      projectType: pickNonEmpty(detail.projectType, base.projectType),
      interviewsCount: typeof detail.interviewsCount === 'number' && !Number.isNaN(detail.interviewsCount)
        ? detail.interviewsCount
        : (base.interviewsCount ?? null),
      invitesSent: typeof detail.invitesSent === 'number' && !Number.isNaN(detail.invitesSent)
        ? detail.invitesSent
        : (base.invitesSent ?? null),
      unansweredInvites: typeof detail.unansweredInvites === 'number' && !Number.isNaN(detail.unansweredInvites)
        ? detail.unansweredInvites
        : (base.unansweredInvites ?? null),
      hiresCount: typeof detail.hiresCount === 'number' && !Number.isNaN(detail.hiresCount)
        ? detail.hiresCount
        : (base.hiresCount ?? null),
      lastViewedByClient: pickNonEmpty(detail.lastViewedByClient, base.lastViewedByClient),
      phoneVerified: detail.phoneVerified === true ? true : (base.phoneVerified ?? null),
      clientCity: pickNonEmpty(detail.clientCity, base.clientCity),
      clientLocalTime: pickNonEmpty(detail.clientLocalTime, base.clientLocalTime),
      clientJobsPosted: pickNonEmpty(detail.clientJobsPosted, base.clientJobsPosted),
      clientHireRate: pickNonEmpty(detail.clientHireRate, base.clientHireRate),
      clientTotalSpent: pickNonEmpty(detail.clientTotalSpent, base.clientTotalSpent),
      clientHires: pickNonEmpty(detail.clientHires, base.clientHires),
      clientAvgHourlyRate: pickNonEmpty(detail.clientAvgHourlyRate, base.clientAvgHourlyRate),
      clientCompanyProfile: pickNonEmpty(detail.clientCompanyProfile, base.clientCompanyProfile),
      clientMemberSince: pickNonEmpty(detail.clientMemberSince, base.clientMemberSince),
      clientReviewsText: pickNonEmpty(detail.clientReviewsText, base.clientReviewsText),
      screeningQuestions: Array.isArray(detail.screeningQuestions) && detail.screeningQuestions.length > 0
        ? detail.screeningQuestions
        : (Array.isArray(base.screeningQuestions) ? base.screeningQuestions : []),
      preferredQualifications: Array.isArray(detail.preferredQualifications) && detail.preferredQualifications.length > 0
        ? detail.preferredQualifications
        : (Array.isArray(base.preferredQualifications) ? base.preferredQualifications : []),
      clientHistoryCount: typeof detail.clientHistoryCount === 'number' && !Number.isNaN(detail.clientHistoryCount)
        ? detail.clientHistoryCount
        : (base.clientHistoryCount ?? null),
      clientHistory: Array.isArray(detail.clientHistory) && detail.clientHistory.length > 0
        ? detail.clientHistory
        : (Array.isArray(base.clientHistory) ? base.clientHistory : []),
      detailFetched: true
    };
  }

  root.UpworkFeedParser = {
    extractJobsFromDocument,
    extractJobDetailFromDrawer,
    extractJobDetailFromVisitorPage,
    extractJobDetailFromJobPage,
    hydrateNuxtData,
    mergeJobWithDetail,
    extractJobId,
    findJobTiles,
    normalizeJobUrl
  };
})(typeof globalThis !== 'undefined' ? globalThis : self);
