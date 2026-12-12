import { staticPreview } from './staticPreview.js';

function getApiBase() {
  if (typeof window !== 'undefined') {
    const override = new URLSearchParams(window.location.search).get('api');
    if (override) return override.replace(/\/+$/, '');
  }
  return import.meta.env.VITE_API_BASE || 'http://127.0.0.1:8000';
}

const API_BASE = getApiBase();

function isHostedStatic() {
  return typeof window !== 'undefined' && window.location.hostname.endsWith('github.io');
}

async function withHostedFallback(liveCall, fallbackCall) {
  try {
    return await liveCall();
  } catch (err) {
    if (isHostedStatic()) {
      return fallbackCall();
    }
    throw err;
  }
}

async function request(path, options = {}) {
  const { timeoutMs = 35000, ...fetchOptions } = options;
  const headers = {
    ...(fetchOptions.body ? { 'Content-Type': 'application/json' } : {}),
    ...(fetchOptions.headers || {}),
  };

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  let response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      ...fetchOptions,
      headers,
      signal: controller.signal,
    });
  } catch (err) {
    if (err?.name === 'AbortError') {
      throw new Error('Request timed out waiting for Hamon API / Nebius. Please retry.');
    }
    throw new Error(
      `Cannot reach Hamon API at ${API_BASE}. Ensure the FastAPI server is running.`,
    );
  } finally {
    clearTimeout(timer);
  }

  let payload = null;
  const text = await response.text();
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = { detail: text };
    }
  }

  if (!response.ok) {
    const detail = payload?.detail || `Request failed with HTTP ${response.status}`;
    throw new Error(detail);
  }

  return payload;
}

export function fetchState(domain) {
  return withHostedFallback(
    () =>
      request(`/api/state?domain=${encodeURIComponent(domain)}`, {
        timeoutMs: isHostedStatic() ? 2200 : 35000,
      }),
    () => staticPreview.fetchState(domain),
  );
}

export function runDisruption({ domain, text, presetId }) {
  const body = {
    domain,
    ...(presetId ? { preset_id: presetId } : { text }),
  };
  return withHostedFallback(
    () =>
      request('/api/disrupt', {
        method: 'POST',
        body: JSON.stringify(body),
      }),
    () => staticPreview.runDisruption({ domain, text, presetId }),
  );
}

export function runRecovery({ domain, impactedJobs }) {
  return withHostedFallback(
    () =>
      request('/api/recover', {
        method: 'POST',
        body: JSON.stringify({
          domain,
          impacted_jobs: impactedJobs,
        }),
      }),
    () => staticPreview.runRecovery({ domain, impactedJobs }),
  );
}

export function resetDomain(domain) {
  return withHostedFallback(
    () =>
      request(`/api/reset?domain=${encodeURIComponent(domain)}`, {
        method: 'POST',
      }),
    () => staticPreview.resetDomain(domain),
  );
}

export function toggleJobFlex({ domain, jobId }) {
  return withHostedFallback(
    () =>
      request('/api/jobs/toggle-flex', {
        method: 'POST',
        body: JSON.stringify({ domain, job_id: jobId }),
      }),
    () => staticPreview.toggleJobFlex({ domain, jobId }),
  );
}

export function applyHealedPlan({ domain, targetId, delayMinutes, healedPlan }) {
  return withHostedFallback(
    () =>
      request('/api/apply-heal', {
        method: 'POST',
        body: JSON.stringify({
          domain,
          target_id: targetId,
          delay_minutes: delayMinutes,
          healed_plan: healedPlan,
        }),
      }),
    () => staticPreview.applyHealedPlan({ domain, healedPlan }),
  );
}

export function addCustomJob({
  domain,
  title,
  client,
  startMin,
  durationMin,
  revenueYen,
  flexible,
  resources,
}) {
  return withHostedFallback(
    () =>
      request('/api/jobs', {
        method: 'POST',
        body: JSON.stringify({
          domain,
          title,
          client,
          start_min: startMin,
          duration_min: durationMin,
          revenue_yen: revenueYen,
          flexible,
          resources,
        }),
      }),
    () =>
      staticPreview.addCustomJob({
        domain,
        title,
        client,
        startMin,
        durationMin,
        revenueYen,
        flexible,
        resources,
      }),
  );
}

export function formatMinutes(totalMinutes) {
  const safe = Math.max(0, Math.round(Number(totalMinutes) || 0));
  const hours = Math.floor(safe / 60);
  const mins = safe % 60;
  return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}`;
}

export function formatYen(amount) {
  const num = Math.round(Number(amount) || 0);
  return `¥${num.toLocaleString('en-US')}`;
}

export function formatUsd(usd) {
  const val = Number(usd) || 0;
  if (val === 0) return '$0.0000';
  if (val < 0.0001) return `$${val.toFixed(5)}`;
  return `$${val.toFixed(4)}`;
}

export function shortModelName(model) {
  if (!model) return 'Nebius';
  const parts = String(model).split('/');
  return parts[parts.length - 1];
}
