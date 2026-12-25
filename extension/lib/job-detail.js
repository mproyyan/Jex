const NUXT_DATA_SCRIPT_RE = /<script[^>]*id=["']__NUXT_DATA__["'][^>]*>([\s\S]*?)<\/script>/i;

const QUALIFICATION_LABELS = {
  0: 'Talent Type',
  1: 'Country/Region',
  2: 'Hours Worked',
  3: 'Location',
  4: 'English Level',
  5: 'Group',
  6: 'Job Success Score',
  7: 'Rising Talent',
  8: 'Earnings',
  9: 'Portfolio',
  10: 'Language'
};

function toNumber(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function toAmount(value) {
  const direct = toNumber(value);
  if (direct != null) return direct;
  if (value && typeof value === 'object') {
    return toNumber(value.amount);
  }
  return null;
}

function toNonEmptyString(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed ? trimmed : null;
}

function extractQuestions(rawQuestions) {
  if (!Array.isArray(rawQuestions)) return [];
  const out = [];
  for (const q of rawQuestions) {
    if (typeof q === 'string') {
      const s = q.trim();
      if (s) out.push(s);
    } else if (q && typeof q === 'object') {
      const s = toNonEmptyString(q.question || q.text || q.label);
      if (s) out.push(s);
    }
  }
  return out;
}

function extractBidRange(stats) {
  if (!stats || typeof stats !== 'object') return null;
  const min = toAmount(stats.minRateBid ?? stats.min);
  const avg = toAmount(stats.avgRateBid ?? stats.avg);
  const max = toAmount(stats.maxRateBid ?? stats.max);
  if (min == null && avg == null && max == null) return null;
  return { min, avg, max };
}

function summarizeQualifications(rawMatches) {
  if (!Array.isArray(rawMatches) || rawMatches.length === 0) return null;
  let matched = 0;
  const unmatchedLabels = [];

  for (const m of rawMatches) {
    if (!m || typeof m !== 'object') continue;
    if (m.qualified === true) {
      matched += 1;
      continue;
    }
    const baseLabel = QUALIFICATION_LABELS[m.qualification] || `Kualifikasi #${m.qualification ?? '?'}`;
    const preferred = toNonEmptyString(m.clientPreferredLabel || m.clientPreferred);
    unmatchedLabels.push(preferred ? `${baseLabel} (${preferred})` : baseLabel);
  }

  return {
    total: rawMatches.length,
    matched,
    unmatchedLabels
  };
}

export function parseNuxtDataFromHtml(html) {
  if (typeof html !== 'string' || !html) return null;
  const match = html.match(NUXT_DATA_SCRIPT_RE);
  if (!match || !match[1]) return null;

  let arr;
  try {
    arr = JSON.parse(match[1]);
  } catch {
    return null;
  }

  if (!Array.isArray(arr) || arr.length === 0) return null;

  const memo = new Map();

  function hydrate(idx) {
    if (typeof idx !== 'number' || !Number.isInteger(idx)) return idx;
    if (idx < 0 || idx >= arr.length) return undefined;
    if (memo.has(idx)) return memo.get(idx);

    const raw = arr[idx];
    if (raw === null || typeof raw !== 'object') {
      memo.set(idx, raw);
      return raw;
    }

    if (Array.isArray(raw)) {
      if (
        raw.length === 2 &&
        (raw[0] === 'Reactive' || raw[0] === 'ShallowReactive' || raw[0] === 'Ref' || raw[0] === 'ShallowRef')
      ) {
        const val = hydrate(raw[1]);
        memo.set(idx, val);
        return val;
      }
      if (raw[0] === 'Set') {
        const list = [];
        memo.set(idx, list);
        for (let i = 1; i < raw.length; i += 1) {
          list.push(hydrate(raw[i]));
        }
        return list;
      }
      const list = [];
      memo.set(idx, list);
      for (let i = 0; i < raw.length; i += 1) {
        list.push(hydrate(raw[i]));
      }
      return list;
    }

    const obj = {};
    memo.set(idx, obj);
    for (const [k, v] of Object.entries(raw)) {
      obj[k] = hydrate(v);
    }
    return obj;
  }

  try {
    return hydrate(0);
  } catch {
    return null;
  }
}

export function extractJobDetailFromHtml(html) {
  const root = parseNuxtDataFromHtml(html);
  const jobDetails = root?.vuex?.jobDetails;
  const job = jobDetails?.job;
  if (!job || typeof job !== 'object') return null;

  const connects = jobDetails.connects || {};
  const buyer = jobDetails.buyer || {};
  const buyerStats = buyer.stats || {};
  const buyerLocation = buyer.location || {};
  const buyerCompany = buyer.company || {};
  const buyerCompanyProfile = buyerCompany.profile || {};
  const buyerJobs = buyer.jobs || {};
  const clientActivity = job.clientActivity || {};
  const tags = Array.isArray(job.annotations?.tags) ? job.annotations.tags : [];

  const postedCount = toNumber(buyerJobs.postedCount);
  const totalJobsWithHires = toNumber(buyerStats.totalJobsWithHires);
  const hireRatePercent =
    postedCount != null && postedCount > 0 && totalJobsWithHires != null
      ? Math.round((totalJobsWithHires / postedCount) * 100)
      : null;

  const rawQualifications = jobDetails.currentUserInfo?.freelancerInfo?.qualificationsMatches?.matches;

  return {
    requiredConnects: toNumber(connects.requiredConnects ?? connects.pricing?.price),
    availableConnects: toNumber(connects.availableConnects),
    publishTime: toNonEmptyString(job.publishTime || job.postedOn || job.createdOn),
    description: toNonEmptyString(job.description),
    category: toNonEmptyString(job.category?.name),
    durationLabel: toNonEmptyString(job.durationLabel || job.engagementDuration?.label),
    isContractToHire: Boolean(job.isContractToHire),
    numberOfPositionsToHire: toNumber(job.numberOfPositionsToHire ?? clientActivity.numberOfPositionsToHire),
    questions: extractQuestions(job.questions),
    isFirstJobPost: tags.includes('firstJobPost'),
    client: {
      paymentVerified: typeof buyer.isPaymentMethodVerified === 'boolean' ? buyer.isPaymentMethodVerified : null,
      phoneVerified: typeof jobDetails.isPhoneVerified === 'boolean' ? jobDetails.isPhoneVerified : null,
      country: toNonEmptyString(buyerLocation.country),
      city: toNonEmptyString(buyerLocation.city),
      countryTimezone: toNonEmptyString(buyerLocation.countryTimezone),
      offsetFromUtcMillis: toNumber(buyerLocation.offsetFromUtcMillis),
      postedCount,
      openCount: toNumber(buyerJobs.openCount),
      totalJobsWithHires,
      hireRatePercent,
      totalSpent: toAmount(buyerStats.totalCharges),
      avgHourlyRate: toAmount(buyer.avgHourlyJobsRate),
      hoursCount: toNumber(buyerStats.hoursCount),
      rating: toNumber(buyerStats.score),
      feedbackCount: toNumber(buyerStats.feedbackCount),
      totalAssignments: toNumber(buyerStats.totalAssignments),
      activeAssignments: toNumber(buyerStats.activeAssignmentsCount),
      memberSince: toNonEmptyString(buyerCompany.contractDate),
      industry: toNonEmptyString(buyerCompanyProfile.industry),
      companySize: toNonEmptyString(buyerCompanyProfile.size),
      isEnterprise: Boolean(buyer.isEnterprise),
      isTopClient: Boolean(buyer.isTopClient)
    },
    activity: {
      totalApplicants: toNumber(clientActivity.totalApplicants),
      interviews: toNumber(clientActivity.totalInvitedToInterview),
      invitesSent: toNumber(clientActivity.invitationsSent),
      unansweredInvites: toNumber(clientActivity.unansweredInvites),
      hires: toNumber(clientActivity.totalHired),
      lastViewedAt: toNonEmptyString(clientActivity.lastBuyerActivity),
      bidRange: extractBidRange(jobDetails.applicants?.applicantsBidsStats)
    },
    qualifications: summarizeQualifications(rawQualifications)
  };
}

export function mergeJobWithDetail(job, detail) {
  if (!job || !detail) return job;

  const merged = { ...job, detail };

  if (detail.publishTime) {
    const parsedMs = Date.parse(detail.publishTime);
    if (Number.isFinite(parsedMs)) {
      merged.postedAt = parsedMs;
      merged.postedAtExact = true;
    }
  }

  if (detail.description && detail.description.length > String(job.description || '').length) {
    merged.description = detail.description;
  }

  if (typeof detail.activity?.totalApplicants === 'number' && Number.isFinite(detail.activity.totalApplicants)) {
    merged.proposalCount = detail.activity.totalApplicants;
  }

  if (typeof detail.client?.paymentVerified === 'boolean') {
    merged.paymentVerified = detail.client.paymentVerified;
  }

  if (!merged.clientRating && typeof detail.client?.rating === 'number' && detail.client.rating > 0) {
    merged.clientRating = detail.client.rating.toFixed(1);
  }

  return merged;
}
