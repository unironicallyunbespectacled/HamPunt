import seedDomains from './staticSeed.json';

function deepClone(obj) {
  return JSON.parse(JSON.stringify(obj));
}

const PREVIEW_STATE = deepClone(seedDomains);

function formatClock(totalMin) {
  const safe = Math.max(0, Math.round(Number(totalMin) || 0));
  const h = Math.floor(safe / 60);
  const m = safe % 60;
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`;
}

function getDomain(domain) {
  if (!PREVIEW_STATE[domain]) {
    PREVIEW_STATE[domain] = deepClone(seedDomains[domain] || seedDomains.clinic);
  }
  return PREVIEW_STATE[domain];
}

function buildStatePayload(domain) {
  const dom = getDomain(domain);
  return {
    domain,
    name_en: dom.name_en,
    name_jp: dom.name_jp,
    day_start_min: dom.day_start_min,
    day_end_min: dom.day_end_min,
    graph_backend: 'static_preview',
    resources: deepClone(dom.resources),
    jobs: deepClone(dom.jobs),
    presets: deepClone(dom.presets),
  };
}

function parseMinutes(text) {
  const m = String(text || '').match(/(\d{1,3})\s*(?:min|mins|minutes|m|分)/i);
  if (m) return Math.max(5, Math.min(180, Number(m[1])));
  return 30;
}

function parseDisruptionText(domain, text, presetId) {
  const dom = getDomain(domain);
  const raw = String(text || '').trim();
  const preset = presetId ? dom.presets.find((p) => p.id === presetId) : null;
  const sourceText = preset ? preset.text : raw;
  const lower = sourceText.toLowerCase();

  // Match explicit job id or client/title keywords
  let targetJob = dom.jobs.find((j) => lower.includes(j.id.toLowerCase()));
  if (!targetJob) {
    targetJob = dom.jobs.find((j) => {
      const clientStem = j.client.toLowerCase().replace(/-san|-sama/g, '');
      return (
        lower.includes(clientStem) ||
        lower.includes(j.title.toLowerCase()) ||
        (j.title_jp && sourceText.includes(j.title_jp.slice(0, 4)))
      );
    });
  }

  let targetResource = null;
  if (!targetJob) {
    targetResource = dom.resources.find(
      (r) => lower.includes(r.name_en.toLowerCase()) || (r.name_jp && sourceText.includes(r.name_jp))
    );
  }

  if (!targetJob && !targetResource) {
    targetJob = dom.jobs[1] || dom.jobs[0];
  }

  return {
    target_id: targetJob ? targetJob.id : targetResource.id,
    target_type: targetJob ? 'job' : 'resource',
    delay_minutes: parseMinutes(sourceText),
    reason: sourceText || 'Schedule delay reported',
    quoted_evidence: sourceText.slice(0, 140) || 'Preview input',
  };
}

function propagate(jobs, targetId, delayMinutes) {
  const working = deepClone(jobs).sort((a, b) => a.start_min - b.start_min);
  const byId = Object.fromEntries(working.map((j) => [j.id, j]));
  const deltaMap = {};
  const hops = {};
  const reasonMap = {};

  const seeds = [];
  if (byId[targetId]) {
    seeds.push(byId[targetId]);
  } else {
    for (const j of working) {
      if ((j.resources || []).includes(targetId)) {
        seeds.push(j);
        break;
      }
    }
  }
  if (!seeds.length && working.length) seeds.push(working[0]);

  const queue = [];
  for (const s of seeds) {
    deltaMap[s.id] = delayMinutes;
    hops[s.id] = 0;
    reasonMap[s.id] = 'Root disruption';
    queue.push(s.id);
  }

  while (queue.length) {
    const curId = queue.shift();
    const cur = byId[curId];
    const curStart = cur.start_min + (deltaMap[curId] || 0);
    const curEnd = curStart + cur.duration_min;
    const curHop = hops[curId] || 0;

    // Explicit precedes edges
    for (const nextId of cur.precedes || []) {
      const nxt = byId[nextId];
      if (!nxt) continue;
      const nxtStart = nxt.start_min + (deltaMap[nextId] || 0);
      if (curEnd > nxtStart) {
        const neededDelta = curEnd - nxt.start_min;
        if (neededDelta > (deltaMap[nextId] || 0)) {
          deltaMap[nextId] = neededDelta;
          hops[nextId] = curHop + 1;
          reasonMap[nextId] = `Preceded by ${cur.title}`;
          queue.push(nextId);
        }
      }
    }

    // Shared resource overlaps
    for (const other of working) {
      if (other.id === curId) continue;
      const shared = (cur.resources || []).filter((r) => (other.resources || []).includes(r));
      if (!shared.length) continue;
      const otherOrigEnd = other.start_min + other.duration_min;
      const otherShiftedStart = other.start_min + (deltaMap[other.id] || 0);
      if (other.start_min >= cur.start_min && curEnd > otherShiftedStart) {
        const neededDelta = curEnd - other.start_min;
        if (neededDelta > (deltaMap[other.id] || 0)) {
          deltaMap[other.id] = neededDelta;
          hops[other.id] = curHop + 1;
          reasonMap[other.id] = `Shared resource (${shared.join(', ')})`;
          queue.push(other.id);
        }
      } else if (otherOrigEnd > curStart && other.start_min < cur.start_min) {
        // earlier job doesn't push cur back here
      }
    }
  }

  return working.map((j) => {
    const shift = deltaMap[j.id] || 0;
    return {
      ...j,
      original_start_min: j.start_min,
      new_start_min: j.start_min + shift,
      delay_delta: shift,
      hop: hops[j.id] ?? null,
      impact_reason: reasonMap[j.id] || null,
      impacted: shift > 0,
    };
  });
}

function buildHealedPlan(jobs, impactedJobs, dayStartMin, dayEndMin) {
  const shiftedById = Object.fromEntries(impactedJobs.map((j) => [j.id, j]));
  const sorted = deepClone(jobs).sort((a, b) => a.start_min - b.start_min);
  const fixedIntervals = [];
  const placed = [];

  // Place anchored (non-flexible) jobs first
  for (const j of sorted) {
    const shifted = shiftedById[j.id];
    const start = shifted ? shifted.new_start_min : j.start_min;
    if (!j.flexible || (shifted && shifted.hop === 0)) {
      fixedIntervals.push({ id: j.id, resources: j.resources || [], start, end: start + j.duration_min });
      placed.push({
        ...j,
        original_start_min: j.start_min,
        new_start_min: start,
        delay_delta: start - j.start_min,
        hop: shifted?.hop ?? null,
        impacted: start > j.start_min,
        healed: false,
      });
    }
  }

  // Pack flexible jobs into earliest clean gap
  for (const j of sorted) {
    const shifted = shiftedById[j.id];
    if (!j.flexible || (shifted && shifted.hop === 0)) continue;
    let candidate = Math.max(dayStartMin, j.start_min);
    while (candidate + j.duration_min <= dayEndMin + 120) {
      const conflict = fixedIntervals.find(
        (f) =>
          (f.resources || []).some((r) => (j.resources || []).includes(r)) &&
          !(candidate + j.duration_min <= f.start || candidate >= f.end)
      );
      if (!conflict) break;
      candidate = conflict.end + 5;
    }
    fixedIntervals.push({ id: j.id, resources: j.resources || [], start: candidate, end: candidate + j.duration_min });
    placed.push({
      ...j,
      original_start_min: j.start_min,
      new_start_min: candidate,
      delay_delta: candidate - j.start_min,
      hop: shifted?.hop ?? null,
      impacted: candidate > j.start_min,
      healed: shifted ? candidate !== shifted.new_start_min : false,
    });
  }

  return placed.sort((a, b) => a.new_start_min - b.new_start_min);
}

export const staticPreview = {
  fetchState(domain) {
    return buildStatePayload(domain);
  },

  runDisruption({ domain, text, presetId }) {
    const dom = getDomain(domain);
    const parsed = parseDisruptionText(domain, text, presetId);
    const baseline = deepClone(dom.jobs);
    const propagated = propagate(dom.jobs, parsed.target_id, parsed.delay_minutes);
    const impactedOnly = propagated.filter((j) => j.impacted);
    const protectedYen = impactedOnly.reduce((acc, j) => acc + (Number(j.revenue_yen) || 0), 0);
    const healed = buildHealedPlan(dom.jobs, propagated, dom.day_start_min, dom.day_end_min);

    return {
      domain,
      graph_backend: 'static_preview',
      parsed_disruption: parsed,
      baseline_jobs: baseline,
      impacted_jobs: impactedOnly,
      all_propagated_jobs: propagated,
      impacted_count: impactedOnly.length,
      protected_revenue_yen: protectedYen,
      healed_plan: healed,
      routing: {
        tier: 1,
        model: 'static-preview (start backend for live Nebius)',
        latency_ms: 0,
        prompt_tokens: 0,
        completion_tokens: 0,
        cost_usd: 0,
        saved_vs_flagship_usd: 0,
      },
    };
  },

  runRecovery({ domain, impactedJobs }) {
    const list = (impactedJobs || []).filter((j) => (j.delay_delta || 0) > 0 || j.impacted);
    const notices = list.map((j) => {
      const oldT = formatClock(j.original_start_min ?? j.start_min);
      const newT = formatClock(j.new_start_min ?? j.start_min);
      return {
        job_id: j.id,
        client: j.client,
        title: j.title,
        original_time: oldT,
        new_time: newT,
        message_jp: `${j.client}様、本日の「${j.title_jp || j.title}」につきまして、前の処置延長に伴い開始予定が${oldT}から${newT}頃へ変更となる見込みです。ご都合が難しい場合は別枠へ優先振替いたしますのでご希望をお知らせください。`,
        message_en: `Hi ${j.client}, due to an earlier overrun, your ${j.title} is projected to shift from ${oldT} to ${newT}. Reply 1 to keep ${newT}, or 2 for a priority flexible slot.`,
        options: [`Keep ${newT} slot`, 'Move to priority flexible slot'],
      };
    });

    return {
      domain,
      notices,
      routing: {
        tier: 2,
        model: 'static-preview (start backend for live Nebius)',
        latency_ms: 0,
        prompt_tokens: 0,
        completion_tokens: 0,
        cost_usd: 0,
        saved_vs_flagship_usd: 0,
      },
    };
  },

  resetDomain(domain) {
    PREVIEW_STATE[domain] = deepClone(seedDomains[domain] || seedDomains.clinic);
    return buildStatePayload(domain);
  },

  toggleJobFlex({ domain, jobId }) {
    const dom = getDomain(domain);
    const target = dom.jobs.find((j) => j.id === jobId);
    if (target) target.flexible = !target.flexible;
    return buildStatePayload(domain);
  },

  applyHealedPlan({ domain, healedPlan }) {
    const dom = getDomain(domain);
    const byId = Object.fromEntries((healedPlan || []).map((j) => [j.id, j]));
    for (const j of dom.jobs) {
      if (byId[j.id] && typeof byId[j.id].new_start_min === 'number') {
        j.start_min = byId[j.id].new_start_min;
      }
    }
    return buildStatePayload(domain);
  },

  addCustomJob({ domain, title, client, startMin, durationMin, revenueYen, flexible, resources }) {
    const dom = getDomain(domain);
    dom.jobs.push({
      id: `${domain}_custom_${Date.now()}`,
      title,
      title_jp: title,
      client,
      start_min: Number(startMin),
      duration_min: Number(durationMin),
      revenue_yen: Number(revenueYen),
      flexible: Boolean(flexible),
      resources: resources || [],
      precedes: [],
    });
    return buildStatePayload(domain);
  },
};
