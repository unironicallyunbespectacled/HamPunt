import { useEffect, useMemo, useRef, useState } from 'react';
import {
  addCustomJob,
  applyHealedPlan,
  fetchState,
  formatMinutes,
  formatUsd,
  formatYen,
  resetDomain,
  runDisruption,
  runRecovery,
  shortModelName,
  toggleJobFlex,
} from './api.js';

const ROW_HEIGHT = 74;

const ACTION_LABELS = {
  repacked_to_slack_gap: 'Re-packed into an open slack gap to eliminate downstream contention.',
  moved_to_end_of_day: 'Moved to end-of-day buffer to protect high-priority clinic/atelier slots.',
  cascade_eliminated: 'Upstream contention cleared; appointment returns to its original promised slot.',
  delay_reduced: 'Upstream shift partially absorbed; residual delay minimized.',
  kept_in_queue: 'Retained in original sequence; no better conflict-free slot available.',
};

function getSpeechConstructor() {
  if (typeof window === 'undefined') return null;
  return window.SpeechRecognition || window.webkitSpeechRecognition || null;
}

export default function App() {
  const [domain, setDomain] = useState('clinic');
  const [scheduleState, setScheduleState] = useState(null);
  const [loadingState, setLoadingState] = useState(true);

  const [inputText, setInputText] = useState('');
  const [activePresetId, setActivePresetId] = useState(null);
  const [disrupting, setDisrupting] = useState(false);
  const [disruption, setDisruption] = useState(null);

  const [viewMode, setViewMode] = useState('chaos');
  const [selectedJobId, setSelectedJobId] = useState(null);

  const [recovering, setRecovering] = useState(false);
  const [recovery, setRecovery] = useState(null);
  const [noticeLangMap, setNoticeLangMap] = useState({});
  const [selectedOptionMap, setSelectedOptionMap] = useState({});
  const [copiedId, setCopiedId] = useState(null);

  const [error, setError] = useState('');
  const [statusNote, setStatusNote] = useState('');
  const [mutatingSchedule, setMutatingSchedule] = useState(false);

  const [showAddJob, setShowAddJob] = useState(false);
  const [newJobClient, setNewJobClient] = useState('');
  const [newJobTitle, setNewJobTitle] = useState('');
  const [newJobStart, setNewJobStart] = useState('15:00');
  const [newJobDuration, setNewJobDuration] = useState('30');
  const [newJobRevenue, setNewJobRevenue] = useState('25000');
  const [newJobFlexible, setNewJobFlexible] = useState(true);
  const [newJobResources, setNewJobResources] = useState([]);

  const [listeningLang, setListeningLang] = useState(null);
  const speechSupported = useMemo(() => Boolean(getSpeechConstructor()), []);
  const recognitionRef = useRef(null);

  const domainReqRef = useRef(0);
  const disruptReqRef = useRef(0);
  const recoverReqRef = useRef(0);
  const disruptInFlightRef = useRef(false);
  const recoverInFlightRef = useRef(false);
  const trackRef = useRef(null);
  const [trackWidth, setTrackWidth] = useState(800);

  // Load domain schedule state cleanly with stale-request guard
  useEffect(() => {
    const reqId = ++domainReqRef.current;
    disruptReqRef.current += 1;
    recoverReqRef.current += 1;
    disruptInFlightRef.current = false;
    recoverInFlightRef.current = false;
    setDisrupting(false);
    setRecovering(false);
    setLoadingState(true);
    setError('');
    setStatusNote('');
    setInputText('');
    setDisruption(null);
    setRecovery(null);
    setSelectedJobId(null);
    setActivePresetId(null);
    setViewMode('chaos');
    setShowAddJob(false);
    setNewJobResources([]);

    fetchState(domain)
      .then((data) => {
        if (domainReqRef.current !== reqId) return;
        setScheduleState(data);
      })
      .catch((err) => {
        if (domainReqRef.current !== reqId) return;
        setError(err.message || 'Failed to load schedule state.');
      })
      .finally(() => {
        if (domainReqRef.current === reqId) {
          setLoadingState(false);
        }
      });
  }, [domain]);

  // Track timeline container width for crisp SVG arc coordinates
  useEffect(() => {
    const el = trackRef.current;
    if (!el) return undefined;

    const updateWidth = () => {
      const w = el.clientWidth;
      if (w > 0) setTrackWidth(w);
    };

    updateWidth();
    if (typeof ResizeObserver === 'undefined') return undefined;

    const observer = new ResizeObserver(updateWidth);
    observer.observe(el);
    return () => observer.disconnect();
  }, [scheduleState]);

  // Close proof drawer on Escape
  useEffect(() => {
    if (!selectedJobId) return undefined;
    const onKeyDown = (e) => {
      if (e.key === 'Escape') setSelectedJobId(null);
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [selectedJobId]);

  // Stop any active speech recognition on unmount
  useEffect(() => {
    return () => {
      if (recognitionRef.current) {
        try {
          recognitionRef.current.stop();
        } catch {
          // ignore
        }
      }
    };
  }, []);

  const jobs = scheduleState?.jobs || [];
  const resourcesById = useMemo(() => {
    const map = {};
    for (const r of scheduleState?.resources || []) {
      map[r.id] = r;
    }
    return map;
  }, [scheduleState]);

  const impactedById = useMemo(() => {
    const map = {};
    for (const item of disruption?.impacted || []) {
      map[item.id] = item;
    }
    return map;
  }, [disruption]);

  const healedById = useMemo(() => {
    const map = {};
    for (const item of disruption?.healed_plan || []) {
      map[item.id] = item;
    }
    return map;
  }, [disruption]);

  const targetJob = useMemo(() => {
    if (!disruption?.extracted?.target_id) return null;
    return jobs.find((j) => j.id === disruption.extracted.target_id) || null;
  }, [disruption, jobs]);

  const activeRecoveryTargets = useMemo(() => {
    if (!disruption?.impacted?.length) return [];
    if (viewMode === 'healed') {
      const moved = [];
      for (const item of disruption.impacted) {
        const h = healedById[item.id];
        if (!h) continue;
        if (h.healed_start !== item.old_start || h.shift_min_after > 0) {
          moved.push({
            ...item,
            new_start: h.healed_start,
            shift_min: Math.abs(h.healed_start - item.old_start),
            action: h.action,
          });
        }
      }
      return moved;
    }
    return disruption.impacted;
  }, [disruption, viewMode, healedById]);

  // Compute timeline window (09:00 - 18:00, extending cleanly if cascade overflows)
  const { axisStart, axisEnd, ticks } = useMemo(() => {
    const start = scheduleState?.day_start_min ?? 540;
    let end = scheduleState?.day_end_min ?? 1080;

    for (const j of jobs) {
      const dur = Number(j.duration_min) || 0;
      const isTarget = disruption?.extracted?.target_id === j.id;
      const overrun = isTarget ? Number(disruption?.extracted?.delay_minutes || 0) : 0;
      const imp = impactedById[j.id];
      const healed = healedById[j.id];

      const maxJobEnd = Math.max(
        j.start_min + dur + overrun,
        imp ? imp.new_start + dur : 0,
        healed ? healed.healed_start + dur : 0,
      );
      if (maxJobEnd > end) {
        end = Math.ceil(maxJobEnd / 30) * 30;
      }
    }

    const tickStep = trackWidth < 560 ? 120 : 60;
    const hourTicks = [];
    for (let m = start; m <= end; m += tickStep) {
      hourTicks.push(m);
    }
    if (hourTicks[hourTicks.length - 1] !== end) {
      if (hourTicks.length >= 2 && end - hourTicks[hourTicks.length - 1] < tickStep * 0.75) {
        hourTicks.pop();
      }
      hourTicks.push(end);
    }

    return { axisStart: start, axisEnd: end, ticks: hourTicks };
  }, [scheduleState, jobs, disruption, impactedById, healedById, trackWidth]);

  const axisSpan = Math.max(60, axisEnd - axisStart);

  // Aggregate Nebius live cost & flagship savings across Tier-1 and Tier-2 calls
  const nebiusAggregate = useMemo(() => {
    const calls = [disruption?.telemetry, recovery?.telemetry].filter(Boolean);
    if (calls.length === 0) return null;

    let cost = 0;
    let saved = 0;
    for (const t of calls) {
      cost += Number(t.cost_usd) || 0;
      saved += Number(t.saved_vs_flagship_usd) || 0;
    }
    const flagshipTotal = cost + saved;
    const savedPct = flagshipTotal > 0 ? Math.round((saved / flagshipTotal) * 100) : 0;
    return { cost, savedPct };
  }, [disruption, recovery]);

  // Extract unique dependency edges from impacted paths for SVG ripple arcs
  const rippleArcs = useMemo(() => {
    if (!disruption?.impacted?.length || !jobs.length) return [];

    const jobIdxByTitle = {};
    const jobByTitle = {};
    jobs.forEach((j, idx) => {
      jobIdxByTitle[j.title] = idx;
      jobByTitle[j.title] = j;
    });

    const seen = new Set();
    const edges = [];

    for (const item of disruption.impacted) {
      const path = item.path || [];
      for (let i = 0; i + 2 < path.length; i += 2) {
        const fromTitle = path[i];
        const connector = path[i + 1];
        const toTitle = path[i + 2];
        const key = `${fromTitle}=>${toTitle}`;
        if (seen.has(key)) continue;
        seen.add(key);

        const fromIdx = jobIdxByTitle[fromTitle];
        const toIdx = jobIdxByTitle[toTitle];
        const fromJob = jobByTitle[fromTitle];
        const toJob = jobByTitle[toTitle];
        if (fromIdx === undefined || toIdx === undefined || !fromJob || !toJob) continue;
        if (viewMode === 'healed' && healedById[toJob.id]?.shift_min_after === 0) continue;

        const getBarRange = (job) => {
          const dur = Number(job.duration_min) || 0;
          const isTarget = disruption.extracted?.target_id === job.id;
          const imp = impactedById[job.id];
          const healed = healedById[job.id];

          if (viewMode === 'healed' && healed) {
            return { start: healed.healed_start, end: healed.healed_start + dur };
          }
          if (imp) {
            return { start: imp.new_start, end: imp.new_start + dur };
          }
          const extra = isTarget ? Number(disruption.extracted?.delay_minutes || 0) : 0;
          return { start: job.start_min, end: job.start_min + dur + extra };
        };

        const fromRange = getBarRange(fromJob);
        const toRange = getBarRange(toJob);

        const x1 = ((fromRange.end - axisStart) / axisSpan) * trackWidth;
        const y1 = fromIdx * ROW_HEIGHT + ROW_HEIGHT * 0.5;
        const x2 = ((toRange.start - axisStart) / axisSpan) * trackWidth;
        const y2 = toIdx * ROW_HEIGHT + ROW_HEIGHT * 0.5;

        edges.push({ key, connector, x1, y1, x2, y2 });
      }
    }

    return edges;
  }, [disruption, jobs, impactedById, healedById, viewMode, axisStart, axisSpan, trackWidth]);

  function toggleVoice(langCode) {
    const SpeechRec = getSpeechConstructor();
    if (!SpeechRec) return;

    if (listeningLang) {
      try {
        recognitionRef.current?.stop();
      } catch {
        // ignore
      }
      setListeningLang(null);
      return;
    }

    const recognition = new SpeechRec();
    recognition.lang = langCode;
    recognition.interimResults = false;
    recognition.maxAlternatives = 1;

    recognition.onresult = (event) => {
      const transcript = event.results?.[0]?.[0]?.transcript || '';
      if (transcript) {
        setInputText((prev) => (prev ? `${prev.trim()} ${transcript}` : transcript));
      }
    };

    recognition.onerror = () => {
      setListeningLang(null);
    };

    recognition.onend = () => {
      setListeningLang(null);
    };

    recognitionRef.current = recognition;
    setListeningLang(langCode);
    try {
      recognition.start();
    } catch {
      setListeningLang(null);
      setError('Could not start voice dictation in this browser.');
    }
  }

  async function handleDisrupt({ text, presetId } = {}) {
    if (disruptInFlightRef.current || recoverInFlightRef.current || loadingState) return;
    const trimmed = (text ?? inputText).trim();
    if (!presetId && !trimmed) {
      setError('Enter a disruption report or select a Monday preset.');
      return;
    }

    const reqId = ++disruptReqRef.current;
    recoverReqRef.current += 1;
    disruptInFlightRef.current = true;
    setError('');
    setStatusNote('');
    setDisrupting(true);
    setRecovery(null);
    setSelectedJobId(null);
    setViewMode('chaos');
    if (presetId) {
      setActivePresetId(presetId);
    } else {
      setActivePresetId(null);
    }

    try {
      const data = await runDisruption({
        domain,
        text: presetId ? undefined : trimmed,
        presetId,
      });
      if (disruptReqRef.current !== reqId) return;
      setDisruption(data);
    } catch (err) {
      if (disruptReqRef.current !== reqId) return;
      setError(err.message || 'Disruption trace failed.');
    } finally {
      if (disruptReqRef.current === reqId) {
        disruptInFlightRef.current = false;
        setDisrupting(false);
      }
    }
  }

  async function handlePresetClick(preset) {
    if (disruptInFlightRef.current || recoverInFlightRef.current || loadingState) return;
    setInputText(preset.text);
    await handleDisrupt({ presetId: preset.id });
  }

  function handleViewModeChange(nextMode) {
    if (nextMode === viewMode) return;
    setViewMode(nextMode);
    setRecovery(null);
  }

  async function handleRecover() {
    if (
      recoverInFlightRef.current ||
      disruptInFlightRef.current ||
      !activeRecoveryTargets.length
    ) {
      return;
    }
    const reqId = ++recoverReqRef.current;
    recoverInFlightRef.current = true;
    setError('');
    setRecovering(true);
    try {
      const data = await runRecovery({
        domain,
        impactedJobs: activeRecoveryTargets,
      });
      if (recoverReqRef.current !== reqId) return;
      setRecovery(data);
      const nextLang = {};
      for (const n of data.notices || []) {
        nextLang[n.job_id] = 'jp';
      }
      setNoticeLangMap(nextLang);
      setSelectedOptionMap({});
    } catch (err) {
      if (recoverReqRef.current !== reqId) return;
      setError(err.message || 'Failed to draft bilingual notices.');
    } finally {
      if (recoverReqRef.current === reqId) {
        recoverInFlightRef.current = false;
        setRecovering(false);
      }
    }
  }

  async function handleReset() {
    if (loadingState || mutatingSchedule || disruptInFlightRef.current || recoverInFlightRef.current) return;
    const reqId = ++domainReqRef.current;
    disruptReqRef.current += 1;
    recoverReqRef.current += 1;
    setError('');
    setStatusNote('');
    setDisruption(null);
    setRecovery(null);
    setSelectedJobId(null);
    setActivePresetId(null);
    setInputText('');
    setViewMode('chaos');
    setShowAddJob(false);
    setLoadingState(true);
    try {
      const data = await resetDomain(domain);
      if (domainReqRef.current !== reqId) return;
      setScheduleState(data);
    } catch (err) {
      if (domainReqRef.current !== reqId) return;
      setError(err.message || 'Failed to reset domain state.');
    } finally {
      if (domainReqRef.current === reqId) {
        setLoadingState(false);
      }
    }
  }

  async function handleToggleFlex(e, jobId) {
    e.stopPropagation();
    if (mutatingSchedule || loadingState || disrupting || recovering) return;
    setError('');
    setStatusNote('');
    setMutatingSchedule(true);
    try {
      const data = await toggleJobFlex({ domain, jobId });
      setScheduleState(data);
      setDisruption(null);
      setRecovery(null);
      setSelectedJobId(null);
      setViewMode('chaos');
    } catch (err) {
      setError(err.message || 'Failed to toggle job flexibility.');
    } finally {
      setMutatingSchedule(false);
    }
  }

  async function handleCommitHeal() {
    if (!disruption?.extracted?.target_id || mutatingSchedule || disrupting || recovering) return;
    setError('');
    setMutatingSchedule(true);
    try {
      const data = await applyHealedPlan({
        domain,
        targetId: disruption.extracted.target_id,
        delayMinutes: disruption.extracted.delay_minutes,
        healedPlan: disruption.healed_plan || [],
      });
      setScheduleState(data);
      setDisruption(null);
      setRecovery(null);
      setSelectedJobId(null);
      setViewMode('chaos');
      setStatusNote(
        'Healed schedule committed to live ledger — ready for next update, or click Reset to restore Monday baseline.',
      );
    } catch (err) {
      setError(err.message || 'Failed to commit healed schedule.');
    } finally {
      setMutatingSchedule(false);
    }
  }

  async function handleAddJobSubmit(e) {
    e.preventDefault();
    if (mutatingSchedule || loadingState || disrupting || recovering) return;
    const parts = String(newJobStart || '15:00').split(':');
    const hh = Math.min(23, Math.max(0, parseInt(parts[0] || '15', 10) || 0));
    const mm = Math.min(59, Math.max(0, parseInt(parts[1] || '0', 10) || 0));
    const startMin = hh * 60 + mm;

    setError('');
    setStatusNote('');
    setMutatingSchedule(true);
    try {
      const data = await addCustomJob({
        domain,
        title: newJobTitle,
        client: newJobClient,
        startMin,
        durationMin: parseInt(newJobDuration, 10) || 30,
        revenueYen: parseInt(newJobRevenue, 10) || 0,
        flexible: newJobFlexible,
        resources: newJobResources,
      });
      setScheduleState(data);
      setDisruption(null);
      setRecovery(null);
      setSelectedJobId(null);
      setShowAddJob(false);
      setNewJobClient('');
      setNewJobTitle('');
      setNewJobResources([]);
      setStatusNote('Custom appointment added to live schedule.');
    } catch (err) {
      setError(err.message || 'Failed to add custom appointment.');
    } finally {
      setMutatingSchedule(false);
    }
  }

  async function handleCopyNotice(notice) {
    const lang = noticeLangMap[notice.job_id] || 'jp';
    const baseText = lang === 'jp' ? notice.jp_keigo : notice.en_message;
    const pickedIdx = selectedOptionMap[notice.job_id];
    const opts = notice.options || [];

    const optionsText =
      pickedIdx !== undefined && opts[pickedIdx]
        ? `Selected Option: ${opts[pickedIdx]}`
        : opts.map((o, idx) => `Option ${idx + 1}: ${o}`).join('\n');

    const fullText = `${baseText}\n\n${optionsText}`.trim();

    try {
      await navigator.clipboard.writeText(fullText);
      setCopiedId(notice.job_id);
      setTimeout(() => {
        setCopiedId((cur) => (cur === notice.job_id ? null : cur));
      }, 1800);
    } catch {
      setError('Clipboard permission denied in this browser context.');
    }
  }

  const drawerJob = useMemo(
    () => jobs.find((j) => j.id === selectedJobId) || null,
    [jobs, selectedJobId],
  );
  const drawerImpact = selectedJobId ? impactedById[selectedJobId] || null : null;
  const drawerHeal = selectedJobId ? healedById[selectedJobId] || null : null;

  const isNeo4jLive = scheduleState?.graph_backend === 'neo4j_live';

  return (
    <div className="ledger-shell">
      {/* Zone 1: Top Ledger Bar */}
      <header className="top-bar">
        <div className="brand-lockup">
          <div>
            <div className="brand-title-row">
              <span className="brand-en">Hamon</span>
              <span className="hanko-seal" aria-label="Hamon seal">
                波紋
              </span>
            </div>
            <p className="brand-sub">Promise-Debt &amp; Domino Recovery Ledger</p>
          </div>
        </div>

        <nav className="domain-switcher" aria-label="Domain selector">
          <button
            type="button"
            className={`domain-tab ${domain === 'clinic' ? 'is-active' : ''}`}
            onClick={() => setDomain('clinic')}
            disabled={disrupting || recovering}
          >
            Dental Clinic · <span className="jp">歯科</span>
          </button>
          <button
            type="button"
            className={`domain-tab ${domain === 'tailor' ? 'is-active' : ''}`}
            onClick={() => setDomain('tailor')}
            disabled={disrupting || recovering}
          >
            Tailor Atelier · <span className="jp">工房</span>
          </button>
        </nav>

        <div className="telemetry-bar">
          <span className={`pill ${isNeo4jLive ? 'pill-cedar' : 'pill-ochre'}`}>
            <span className="pill-dot" />
            {isNeo4jLive ? 'Neo4j Aura · LIVE' : 'Local Graph'}
          </span>

          <span className="pill pill-ink">
            {nebiusAggregate
              ? `Nebius ${formatUsd(nebiusAggregate.cost)} · Saved ${nebiusAggregate.savedPct}%`
              : 'Nebius 2-Tier · Ready'}
          </span>

          <button
            type="button"
            className="btn-reset"
            onClick={handleReset}
            disabled={loadingState || disrupting || recovering}
          >
            Reset
          </button>
        </div>
      </header>

      {error && (
        <div className="error-banner" role="alert">
          <span>{error}</span>
          <button type="button" className="error-dismiss" onClick={() => setError('')}>
            Dismiss
          </button>
        </div>
      )}

      {statusNote && (
        <div className="status-banner" role="status">
          <span>{statusNote}</span>
          <button type="button" className="error-dismiss" onClick={() => setStatusNote('')}>
            Dismiss
          </button>
        </div>
      )}

      <main className="ledger-grid">
        {/* Zone 2: Left Intake Column (30%) */}
        <section className="intake-col" aria-label="Disruption Intake">
          <div className="ledger-card">
            <div className="section-header">
              <h2 className="section-title">Messy Reality In</h2>
              <span className="section-kicker">Tier-1 Extract</span>
            </div>

            <textarea
              className="intake-textarea"
              value={inputText}
              onChange={(e) => setInputText(e.target.value)}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                  e.preventDefault();
                  if (!disrupting && !recovering && !loadingState) {
                    handleDisrupt();
                  }
                }
              }}
              placeholder={
                domain === 'clinic'
                  ? 'e.g. Tanaka-san 10:30 root canal hit a complication (+35 min) and needs the X-Ray Room.'
                  : 'e.g. Sato-san 11:00 wedding suit fitting needs full lapel recutting (+40 min).'
              }
              disabled={disrupting || recovering}
            />

            <div className="voice-row">
              <div className="voice-group">
                <button
                  type="button"
                  className={`btn-voice ${listeningLang === 'en-US' ? 'is-listening' : ''}`}
                  onClick={() => toggleVoice('en-US')}
                  disabled={!speechSupported || disrupting || recovering}
                  title={speechSupported ? 'Dictate in English' : 'Web Speech API unsupported'}
                >
                  {listeningLang === 'en-US' ? 'Listening EN...' : 'Voice EN'}
                </button>
                <button
                  type="button"
                  className={`btn-voice ${listeningLang === 'ja-JP' ? 'is-listening' : ''}`}
                  onClick={() => toggleVoice('ja-JP')}
                  disabled={!speechSupported || disrupting || recovering}
                  title={speechSupported ? 'Dictate in Japanese' : 'Web Speech API unsupported'}
                >
                  {listeningLang === 'ja-JP' ? 'Listening JP...' : 'Voice JP'}
                </button>
              </div>
              <span className="voice-hint">
                {speechSupported ? 'Ctrl+Enter to trace' : 'Voice unavailable'}
              </span>
            </div>

            <button
              type="button"
              className="btn-primary-vermilion"
              onClick={() => handleDisrupt()}
              disabled={disrupting || recovering || loadingState}
            >
              {disrupting ? 'Tracing Ripple...' : 'Trace Ripple · 波紋を解析'}
            </button>

            <div className="presets-block">
              <p className="presets-label">Monday Presets</p>
              <div className="presets-list">
                {(scheduleState?.presets || []).map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    className={`preset-btn ${activePresetId === preset.id ? 'is-active' : ''}`}
                    onClick={() => handlePresetClick(preset)}
                    disabled={disrupting || recovering || loadingState}
                  >
                    <span>{preset.label}</span>
                    <span className="preset-arrow">
                      {disrupting && activePresetId === preset.id ? '...' : '->'}
                    </span>
                  </button>
                ))}
              </div>
            </div>
          </div>

          {/* Extracted Evidence Card (appears ONLY after a disruption runs) */}
          {disruption && (
            <div className="ledger-card evidence-card">
              <div className="section-header">
                <h2 className="section-title">Extracted Evidence</h2>
                <span className="section-kicker">Verified</span>
              </div>

              <blockquote className="evidence-quote">
                &ldquo;{disruption.extracted.quoted_evidence}&rdquo;
              </blockquote>

              <div className="evidence-meta-grid">
                <div>
                  <div className="evidence-node-title">
                    {targetJob ? targetJob.title : disruption.extracted.target_id}
                  </div>
                  {targetJob && (
                    <div className="evidence-node-sub mono">
                      {formatMinutes(targetJob.start_min)} · {targetJob.client}
                    </div>
                  )}
                </div>
                <span className="delta-badge">+{disruption.extracted.delay_minutes}m</span>
              </div>

              <p className="evidence-reason">{disruption.extracted.reason}</p>

              <div className="evidence-telemetry">
                <span>{shortModelName(disruption.telemetry?.model)}</span>
                <span>
                  {Math.round(disruption.telemetry?.latency_ms || 0)}ms ·{' '}
                  {(disruption.telemetry?.prompt_tokens || 0) +
                    (disruption.telemetry?.completion_tokens || 0)}{' '}
                  tok
                </span>
              </div>
            </div>
          )}
        </section>

        {/* Zone 3: Main Living Stage (70%) */}
        <section className="stage-col" aria-label="Domino Schedule Stage">
          <div className="stage-top-bar">
            <h1 className="venue-title">
              {scheduleState ? scheduleState.name_en : 'Loading Ledger...'}
              {scheduleState?.name_jp && (
                <span className="venue-jp">{scheduleState.name_jp}</span>
              )}
            </h1>

            {disruption && (
              <div className="stage-actions">
                <div className="view-toggle" role="tablist" aria-label="Schedule view mode">
                  <button
                    type="button"
                    role="tab"
                    aria-selected={viewMode === 'chaos'}
                    className={`view-toggle-btn ${viewMode === 'chaos' ? 'is-chaos' : ''}`}
                    onClick={() => handleViewModeChange('chaos')}
                  >
                    Chaos Ripple
                  </button>
                  <button
                    type="button"
                    role="tab"
                    aria-selected={viewMode === 'healed'}
                    className={`view-toggle-btn ${viewMode === 'healed' ? 'is-healed' : ''}`}
                    onClick={() => handleViewModeChange('healed')}
                  >
                    Healed Re-Pack
                  </button>
                </div>
                {viewMode === 'healed' && (
                  <button
                    type="button"
                    className="btn-commit-heal"
                    onClick={handleCommitHeal}
                    disabled={mutatingSchedule || disrupting || recovering}
                  >
                    {mutatingSchedule ? 'Committing...' : 'Commit Healed Schedule'}
                  </button>
                )}
              </div>
            )}
          </div>

          {/* Impact Summary Strip (3 high-contrast ledger numbers ONLY) */}
          {disruption && (
            <div className="impact-strip">
              <div className="impact-cell">
                <div className="impact-label">Jobs Impacted</div>
                <div className="impact-value is-vermilion">{disruption.impacted.length}</div>
                <div className="impact-sub">Downstream nodes shifted</div>
              </div>
              <div className="impact-cell">
                <div className="impact-label">Waiting-Room Delay (Before -&gt; After Heal)</div>
                <div className="impact-value">
                  {disruption.total_delay_before}m -&gt; {disruption.total_delay_after}m
                </div>
                <div className="impact-sub">
                  {disruption.repacked_count > 0
                    ? `${disruption.kept_on_time_count ?? 0} kept on time · ${disruption.repacked_count} flex moved proactively`
                    : disruption.total_delay_before > 0
                      ? `${Math.round(
                          ((disruption.total_delay_before - disruption.total_delay_after) /
                            disruption.total_delay_before) *
                            100,
                        )}% delay absorbed`
                      : 'Zero cascade'}
                </div>
              </div>
              <div className="impact-cell">
                <div className="impact-label">Revenue Protected</div>
                <div className="impact-value is-cedar">
                  {formatYen(disruption.revenue_protected_yen)}
                </div>
                <div className="impact-sub">
                  At-risk baseline {formatYen(disruption.revenue_at_risk_yen)}
                </div>
              </div>
            </div>
          )}

          {/* Visual Horizontal Timeline + Animated SVG Ripple Arcs */}
          <div className="timeline-wrapper">
            <div className="timeline-inner">
              <div className="timeline-head">
                <div className="timeline-head-left">
                  <span>Scheduled Commitments ({jobs.length})</span>
                  <button
                    type="button"
                    className="btn-add-job"
                    onClick={() => setShowAddJob((v) => !v)}
                    disabled={mutatingSchedule || disrupting || recovering}
                  >
                    {showAddJob ? 'Cancel' : '+ Add Job'}
                  </button>
                </div>
                <div className="timeline-axis">
                  {ticks.map((m, idx) => {
                    const pct = ((m - axisStart) / axisSpan) * 100;
                    const cls =
                      idx === 0
                        ? 'axis-tick is-start'
                        : idx === ticks.length - 1
                          ? 'axis-tick is-end'
                          : 'axis-tick';
                    return (
                      <span key={m} className={cls} style={{ left: `${pct}%` }}>
                        {formatMinutes(m)}
                      </span>
                    );
                  })}
                </div>
              </div>

              {showAddJob && (
                <form className="add-job-bar" onSubmit={handleAddJobSubmit}>
                  <input
                    type="text"
                    className="add-job-input"
                    placeholder="Client name (e.g. Tanaka-sama)"
                    value={newJobClient}
                    onChange={(e) => setNewJobClient(e.target.value)}
                    required
                  />
                  <input
                    type="text"
                    className="add-job-input"
                    placeholder="Job title"
                    value={newJobTitle}
                    onChange={(e) => setNewJobTitle(e.target.value)}
                    required
                  />
                  <input
                    type="time"
                    className="add-job-input is-compact"
                    value={newJobStart}
                    onChange={(e) => setNewJobStart(e.target.value)}
                    aria-label="Start time"
                    required
                  />
                  <input
                    type="number"
                    className="add-job-input is-compact"
                    min="10"
                    max="480"
                    step="5"
                    value={newJobDuration}
                    onChange={(e) => setNewJobDuration(e.target.value)}
                    aria-label="Duration minutes"
                    required
                  />
                  <input
                    type="number"
                    className="add-job-input is-compact"
                    min="0"
                    step="500"
                    value={newJobRevenue}
                    onChange={(e) => setNewJobRevenue(e.target.value)}
                    aria-label="Revenue yen"
                  />
                  <div className="add-job-resources">
                    {(scheduleState?.resources || []).map((r) => {
                      const active = newJobResources.includes(r.id);
                      return (
                        <button
                          key={r.id}
                          type="button"
                          className={`add-job-res-chip ${active ? 'is-active' : ''}`}
                          onClick={() =>
                            setNewJobResources((prev) =>
                              prev.includes(r.id)
                                ? prev.filter((x) => x !== r.id)
                                : [...prev, r.id],
                            )
                          }
                        >
                          {r.name_en}
                        </button>
                      );
                    })}
                  </div>
                  <label className="add-job-flex">
                    <input
                      type="checkbox"
                      checked={newJobFlexible}
                      onChange={(e) => setNewJobFlexible(e.target.checked)}
                    />
                    Flex
                  </label>
                  <button
                    type="submit"
                    className="btn-primary-ink"
                    disabled={mutatingSchedule}
                  >
                    {mutatingSchedule ? 'Adding...' : 'Add'}
                  </button>
                </form>
              )}

              <div className="timeline-body">
                {/* Left Job Rows */}
                <div className="timeline-labels">
                  {jobs.map((job) => {
                    const imp = impactedById[job.id];
                    const isTarget = disruption?.extracted?.target_id === job.id;
                    const clickable = Boolean(imp || isTarget);
                    const isSelected = selectedJobId === job.id;

                    return (
                      <div
                        key={job.id}
                        className={`job-meta-row ${clickable ? 'is-clickable' : ''} ${
                          isSelected ? 'is-selected' : ''
                        }`}
                        onClick={() => clickable && setSelectedJobId(job.id)}
                        role={clickable ? 'button' : undefined}
                        tabIndex={clickable ? 0 : undefined}
                        onKeyDown={(e) => {
                          if (clickable && (e.key === 'Enter' || e.key === ' ')) {
                            e.preventDefault();
                            setSelectedJobId(job.id);
                          }
                        }}
                      >
                        <div className="job-meta-top">
                          <span className="job-time">
                            {formatMinutes(job.start_min)} -{' '}
                            {formatMinutes(job.start_min + job.duration_min)}
                          </span>
                          <span className="job-yen">{formatYen(job.revenue_yen)}</span>
                        </div>
                        <div className="job-title" title={job.title}>
                          {job.title}
                        </div>
                        <div className="job-tags-row">
                          {(job.resources || []).map((rid) => (
                            <span key={rid} className="res-tag">
                              {resourcesById[rid]?.name_en || rid}
                            </span>
                          ))}
                          <button
                            type="button"
                            className={`flex-tag ${job.flexible ? 'is-flex' : 'is-locked'}`}
                            onClick={(e) => handleToggleFlex(e, job.id)}
                            title="Click to toggle Flexible vs Locked"
                            disabled={mutatingSchedule || disrupting || recovering}
                          >
                            {job.flexible ? 'Flex' : 'Locked'}
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* Right Horizontal Bars + SVG Arcs */}
                <div className="timeline-track" ref={trackRef}>
                  {ticks.map((m) => {
                    const pct = ((m - axisStart) / axisSpan) * 100;
                    return <div key={m} className="grid-line" style={{ left: `${pct}%` }} />;
                  })}

                  {jobs.map((job) => {
                    const dur = Number(job.duration_min) || 0;
                    const isTarget = disruption?.extracted?.target_id === job.id;
                    const imp = impactedById[job.id];
                    const healed = healedById[job.id];
                    const clickable = Boolean(imp || isTarget);

                    const origLeftPct = ((job.start_min - axisStart) / axisSpan) * 100;
                    const widthPct = (dur / axisSpan) * 100;

                    let activeStart = job.start_min;
                    let barClass = 'bar-main';
                    let badgeText = `${dur}m`;
                    let calloutStateClass = '';

                    if (isTarget && disruption) {
                      barClass += ' is-origin';
                      badgeText = 'Origin';
                    } else if (imp) {
                      if (viewMode === 'healed' && healed) {
                        activeStart = healed.healed_start;
                        if (healed.shift_min_after === 0) {
                          barClass += ' is-healed';
                          calloutStateClass = 'is-healed';
                          badgeText =
                            healed.action === 'repacked_to_slack_gap' ||
                            healed.action === 'moved_to_end_of_day'
                              ? `Moved -> ${formatMinutes(healed.healed_start)}`
                              : 'On Time · 0m';
                        } else {
                          barClass += ' is-reduced';
                          calloutStateClass = 'is-reduced';
                          badgeText = `${formatMinutes(healed.healed_start)} · +${healed.shift_min_after}m`;
                        }
                      } else {
                        activeStart = imp.new_start;
                        barClass += ' is-chaos';
                        calloutStateClass = 'is-chaos';
                        badgeText = `${formatMinutes(imp.new_start)} · +${imp.shift_min}m · Hop ${imp.hop}`;
                      }
                    }

                    const activeLeftPct = ((activeStart - axisStart) / axisSpan) * 100;
                    const barEndPct = activeLeftPct + widthPct;
                    const placeCalloutLeft = barEndPct > 78;
                    const calloutStyle = placeCalloutLeft
                      ? { right: `${100 - activeLeftPct}%` }
                      : { left: `${barEndPct}%` };
                    const calloutClass = `bar-callout ${calloutStateClass} ${
                      placeCalloutLeft ? 'is-left' : ''
                    }`;
                    const barPx = (widthPct / 100) * trackWidth;
                    const barInnerText =
                      isTarget && disruption
                        ? barPx >= 56
                          ? 'Origin'
                          : `${dur}m`
                        : `${dur}m`;

                    const overrunMin = isTarget
                      ? Number(disruption?.extracted?.delay_minutes || 0)
                      : 0;
                    const overrunWidthPct = (overrunMin / axisSpan) * 100;

                    return (
                      <div
                        key={job.id}
                        className={`track-row ${clickable ? 'is-clickable' : ''}`}
                        onClick={() => clickable && setSelectedJobId(job.id)}
                      >
                        {imp && (
                          <div
                            className="bar-ghost"
                            style={{ left: `${origLeftPct}%`, width: `${widthPct}%` }}
                            title={`Original slot: ${formatMinutes(job.start_min)}`}
                          />
                        )}

                        <div
                          className={barClass}
                          style={{ left: `${activeLeftPct}%`, width: `${widthPct}%` }}
                          title={`${job.client} · ${formatMinutes(activeStart)} (${badgeText})`}
                        >
                          <span className="bar-label">{barInnerText}</span>
                        </div>

                        {imp && (
                          <span className={calloutClass} style={calloutStyle}>
                            {badgeText}
                          </span>
                        )}

                        {isTarget && overrunMin > 0 && (
                          <div
                            className="bar-overrun"
                            style={{
                              left: `${origLeftPct + widthPct}%`,
                              width: `${overrunWidthPct}%`,
                            }}
                          >
                            +{overrunMin}m
                          </div>
                        )}
                      </div>
                    );
                  })}

                  {/* Animated SVG Ripple Connector Arcs */}
                  {rippleArcs.length > 0 && (
                    <svg
                      className={`ripple-svg ${viewMode === 'healed' ? 'is-healed-mode' : ''}`}
                      viewBox={`0 0 ${trackWidth} ${jobs.length * ROW_HEIGHT}`}
                      aria-hidden="true"
                    >
                      <defs>
                        <marker
                          id="vermilion-arrow"
                          viewBox="0 0 10 10"
                          refX="8"
                          refY="5"
                          markerWidth="6"
                          markerHeight="6"
                          orient="auto-start-reverse"
                        >
                          <path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="#C83428" />
                        </marker>
                      </defs>
                      {rippleArcs.map((arc, idx) => {
                        const deltaX = arc.x2 - arc.x1;
                        let d;
                        if (Math.abs(deltaX) < 24) {
                          const midY = (arc.y1 + arc.y2) * 0.5;
                          d = `M ${arc.x1} ${arc.y1} C ${arc.x1} ${midY}, ${arc.x2} ${midY}, ${arc.x2} ${arc.y2}`;
                        } else {
                          const dir = deltaX >= 0 ? 1 : -1;
                          const dx = Math.min(48, Math.abs(deltaX) * 0.45) * dir;
                          d = `M ${arc.x1} ${arc.y1} C ${arc.x1 + dx} ${arc.y1}, ${arc.x2 - dx} ${arc.y2}, ${arc.x2} ${arc.y2}`;
                        }
                        return (
                          <path
                            key={`${arc.key}-${viewMode}`}
                            d={d}
                            pathLength="1"
                            className="ripple-arc-path"
                            style={{ animationDelay: `${idx * 85}ms` }}
                            markerEnd="url(#vermilion-arrow)"
                          />
                        );
                      })}
                    </svg>
                  )}
                </div>
              </div>
            </div>

            <div className="timeline-legend">
              <div className="legend-items">
                <span className="legend-item">
                  <span className="legend-swatch" /> Baseline Slot
                </span>
                <span className="legend-item">
                  <span className="legend-swatch is-ghost" /> Original Promise
                </span>
                <span className="legend-item">
                  <span className="legend-swatch is-vermilion" /> Chaos Shift
                </span>
                <span className="legend-item">
                  <span className="legend-swatch is-cedar" /> Healed Slot
                </span>
              </div>
              <span>
                {disruption
                  ? 'Click any impacted row to inspect dependency proof'
                  : 'Run a preset or custom disruption to trace ripple'}
              </span>
            </div>
          </div>

          {/* Primary Action CTA & Bilingual Recovery Notices */}
          {disruption && disruption.impacted.length > 0 && (
            <div className="ledger-card">
              <div className="recovery-cta-bar">
                <div>
                  <h2 className="section-title">Proactive Client Recovery</h2>
                  <p className="brand-sub">
                    Escalate to Nebius Tier-2 for polite Japanese keigo &amp; English
                    choice-architecture notices.
                  </p>
                </div>

                <button
                  type="button"
                  className="btn-cedar-cta"
                  onClick={handleRecover}
                  disabled={recovering || activeRecoveryTargets.length === 0}
                >
                  {recovering
                    ? 'Drafting Bilingual Notices...'
                    : activeRecoveryTargets.length === 0
                      ? 'All Clients On Time — No Notice Needed'
                      : viewMode === 'healed'
                        ? `Draft Notice for ${activeRecoveryTargets.length} Moved Client${activeRecoveryTargets.length === 1 ? '' : 's'} (Healed Plan · Escalate Tier-2)`
                        : `Draft Notices for ${activeRecoveryTargets.length} Impacted Client${activeRecoveryTargets.length === 1 ? '' : 's'} (Chaos Plan · Escalate Tier-2)`}
                </button>
              </div>

              {recovery && (
                <>
                  <div className="evidence-telemetry" style={{ marginTop: 12 }}>
                    <span>
                      Tier-2 Model: <strong>{shortModelName(recovery.telemetry?.model)}</strong>
                    </span>
                    <span>
                      {Math.round(recovery.telemetry?.latency_ms || 0)}ms ·{' '}
                      {(recovery.telemetry?.prompt_tokens || 0) +
                        (recovery.telemetry?.completion_tokens || 0)}{' '}
                      tok · {formatUsd(recovery.telemetry?.cost_usd)}
                    </span>
                  </div>

                  <div className="recovery-grid">
                    {(recovery.notices || []).map((notice) => {
                      const lang = noticeLangMap[notice.job_id] || 'jp';
                      const pickedIdx = selectedOptionMap[notice.job_id];
                      const isCopied = copiedId === notice.job_id;

                      return (
                        <article key={notice.job_id} className="notice-card">
                          <div className="notice-head">
                            <span className="notice-client">{notice.client}</span>
                            <div className="lang-toggle" role="group" aria-label="Notice language">
                              <button
                                type="button"
                                className={`lang-btn jp ${lang === 'jp' ? 'is-active' : ''}`}
                                onClick={() =>
                                  setNoticeLangMap((prev) => ({ ...prev, [notice.job_id]: 'jp' }))
                                }
                              >
                                日本語 敬語
                              </button>
                              <button
                                type="button"
                                className={`lang-btn ${lang === 'en' ? 'is-active' : ''}`}
                                onClick={() =>
                                  setNoticeLangMap((prev) => ({ ...prev, [notice.job_id]: 'en' }))
                                }
                              >
                                English
                              </button>
                            </div>
                          </div>

                          <p className={`notice-body ${lang === 'jp' ? 'is-jp' : ''}`}>
                            {lang === 'jp' ? notice.jp_keigo : notice.en_message}
                          </p>

                          <div className="notice-options">
                            {(notice.options || []).map((opt, idx) => (
                              <button
                                key={idx}
                                type="button"
                                className={`option-chip ${pickedIdx === idx ? 'is-picked' : ''}`}
                                onClick={() =>
                                  setSelectedOptionMap((prev) => ({
                                    ...prev,
                                    [notice.job_id]: idx,
                                  }))
                                }
                              >
                                <span className="mono">Option {idx + 1}:</span> {opt}
                              </button>
                            ))}
                          </div>

                          <div className="notice-foot">
                            <button
                              type="button"
                              className={`btn-copy ${isCopied ? 'is-copied' : ''}`}
                              onClick={() => handleCopyNotice(notice)}
                            >
                              {isCopied ? 'Copied' : 'Copy Notice'}
                            </button>
                          </div>
                        </article>
                      );
                    })}
                  </div>
                </>
              )}
            </div>
          )}
        </section>
      </main>

      {/* Slide-Over Proof Drawer */}
      {drawerJob && (
        <div
          className="drawer-backdrop"
          onClick={() => setSelectedJobId(null)}
          role="dialog"
          aria-modal="true"
          aria-label="Dependency proof drawer"
        >
          <aside className="proof-drawer" onClick={(e) => e.stopPropagation()}>
            <div className="drawer-header">
              <div>
                <h2 className="drawer-title">{drawerJob.title}</h2>
                <div className="evidence-node-sub jp">{drawerJob.title_jp}</div>
              </div>
              <button
                type="button"
                className="drawer-close"
                onClick={() => setSelectedJobId(null)}
              >
                Close
              </button>
            </div>

            {drawerImpact ? (
              <>
                <div className="drawer-graph-pill">
                  <span>
                    Graph:{' '}
                    {disruption?.graph_backend === 'neo4j_live'
                      ? 'Neo4j Aura · LIVE'
                      : 'Local Graph'}
                  </span>
                  <span>
                    Reachable Edges:{' '}
                    {disruption?.reachable_count ?? (disruption?.graph_edges?.length || 0)}
                  </span>
                </div>

                <div>
                  <p className="presets-label">Dependency Hop Chain (Hop {drawerImpact.hop})</p>
                  <div className="hop-chain">
                    {(drawerImpact.path || []).map((token, idx) => {
                      const isEdge = idx % 2 === 1;
                      return (
                        <span key={`${token}-${idx}`} style={{ display: 'contents' }}>
                          {idx > 0 && <span className="chain-arrow">-&gt;</span>}
                          <span className={isEdge ? 'chain-edge' : 'chain-node'}>{token}</span>
                        </span>
                      );
                    })}
                  </div>
                </div>

                <div>
                  <p className="presets-label">Deterministic Cascade Math</p>
                  <table className="math-table">
                    <tbody>
                      <tr>
                        <th>Original Promise</th>
                        <td>{formatMinutes(drawerImpact.old_start)}</td>
                      </tr>
                      <tr>
                        <th>Chaos Ripple Slot</th>
                        <td>{formatMinutes(drawerImpact.new_start)}</td>
                      </tr>
                      <tr>
                        <th>Cascade Shift</th>
                        <td>+{drawerImpact.shift_min}m</td>
                      </tr>
                      <tr>
                        <th>Walkout Risk (&gt;= 20m)</th>
                        <td>{drawerImpact.walkout_risk ? 'HIGH RISK' : 'Low'}</td>
                      </tr>
                      {drawerHeal && (
                        <>
                          <tr>
                            <th>Healed Slot</th>
                            <td>{formatMinutes(drawerHeal.healed_start)}</td>
                          </tr>
                          <tr>
                            <th>Unplanned Delay After Heal</th>
                            <td>+{drawerHeal.shift_min_after}m</td>
                          </tr>
                        </>
                      )}
                      <tr>
                        <th>Appointment Value</th>
                        <td>{formatYen(drawerImpact.revenue_yen)}</td>
                      </tr>
                    </tbody>
                  </table>
                </div>

                {drawerHeal && (
                  <div className="action-box">
                    <div className="action-box-label">
                      Healed Action: {drawerHeal.action.replace(/_/g, ' ')}
                    </div>
                    <div>{ACTION_LABELS[drawerHeal.action] || drawerHeal.action}</div>
                  </div>
                )}
              </>
            ) : (
              <div>
                <p className="presets-label">Disruption Origin Node</p>
                <table className="math-table">
                  <tbody>
                    <tr>
                      <th>Promised Start</th>
                      <td>{formatMinutes(drawerJob.start_min)}</td>
                    </tr>
                    <tr>
                      <th>Baseline Duration</th>
                      <td>{drawerJob.duration_min}m</td>
                    </tr>
                    <tr>
                      <th>Extracted Overrun</th>
                      <td>+{disruption?.extracted?.delay_minutes || 0}m</td>
                    </tr>
                    <tr>
                      <th>Appointment Value</th>
                      <td>{formatYen(drawerJob.revenue_yen)}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            )}
          </aside>
        </div>
      )}
    </div>
  );
}
