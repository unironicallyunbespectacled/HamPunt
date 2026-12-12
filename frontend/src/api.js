const API_BASE = import.meta.env.VITE_API_BASE || 'http://127.0.0.1:8000';

async function request(path, options = {}) {
  const headers = {
    ...(options.body ? { 'Content-Type': 'application/json' } : {}),
    ...(options.headers || {}),
  };

  let response;
  try {
    response = await fetch(`${API_BASE}${path}`, {
      ...options,
      headers,
    });
  } catch (err) {
    throw new Error(
      `Cannot reach Hamon API at ${API_BASE}. Ensure the FastAPI server is running.`,
    );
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
  return request(`/api/state?domain=${encodeURIComponent(domain)}`);
}

export function runDisruption({ domain, text, presetId }) {
  const body = {
    domain,
    ...(presetId ? { preset_id: presetId } : { text }),
  };
  return request('/api/disrupt', {
    method: 'POST',
    body: JSON.stringify(body),
  });
}

export function runRecovery({ domain, impactedJobs }) {
  return request('/api/recover', {
    method: 'POST',
    body: JSON.stringify({
      domain,
      impacted_jobs: impactedJobs,
    }),
  });
}

export function resetDomain(domain) {
  return request(`/api/reset?domain=${encodeURIComponent(domain)}`, {
    method: 'POST',
  });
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
