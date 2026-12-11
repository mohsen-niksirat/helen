// Pure render-job state machine (no 'sdk' import — testable with plain node).
//
// Statuses: pending -> processing -> done | failed
//   - create: one pending job per user (a second render while one is
//     pending/processing is rejected with BUSY).
//   - claim: pending -> processing (only if still pending; stale
//     processing jobs older than STALE_MS are re-queued, up to MAX_ATTEMPTS).
//   - finish: processing -> done | failed.

export const MAX_ATTEMPTS = 3;
export const STALE_PROCESSING_MS = 10 * 60 * 1000; // 10 minutes
export const ACTIVE_JOB_TTL_SEC = 120; // 2 minutes
export const MAX_PENDING_PER_CLAIM = 5;

export function nowSec() {
  return Math.floor(Date.now() / 1000);
}

export function buildJob({ userTgId, chatId, modelKey, modelName, sofaFileIds, roomFileId, statusMessageId }) {
  return {
    userTgId,
    chatId,
    modelKey,
    modelName: modelName || '',
    sofaFileIds: [...(sofaFileIds || [])].slice(0, 3),
    roomFileId,
    statusMessageId: statusMessageId || null,
    status: 'pending',
    attempts: 0,
    error: null,
    createdAt: nowSec(),
    updatedAt: nowSec(),
  };
}

// Is a job still actively blocking new renders? (pending/processing within TTL)
export function isJobActive(job, nowSecVal = nowSec(), ttlSec = ACTIVE_JOB_TTL_SEC) {
  if (!job) return false;
  if (job.status !== 'pending' && job.status !== 'processing') return false;
  const ts = job.updatedAt || job.createdAt || 0;
  if (ts > 0 && nowSecVal - ts > ttlSec) return false;
  return true;
}

// Is this user allowed to start a new render? (no active pending/processing job)
export function userMayStart(jobsForUser, nowSecVal = nowSec()) {
  return !jobsForUser.some((j) => isJobActive(j, nowSecVal));
}

// Claim step (runs inside the listPending cron job):
// returns { claim: [...jobs to process], requeue: [...stale jobs] }.
export function pickClaimable(jobs, nowMs = Date.now()) {
  const claim = [];
  const requeue = [];
  const seenUsers = new Set();
  for (const job of jobs) {
    if (job.status === 'pending') {
      if (claim.length >= MAX_PENDING_PER_CLAIM) continue;
      if (seenUsers.has(job.userTgId)) continue; // one render per user per tick
      seenUsers.add(job.userTgId);
      claim.push({ ...job, status: 'processing', attempts: (job.attempts || 0) + 1, updatedAt: nowSec() });
    } else if (job.status === 'processing') {
      const ageMs = nowMs - (job.updatedAt || job.createdAt || 0) * 1000;
      if (ageMs > STALE_PROCESSING_MS) {
        if ((job.attempts || 0) >= MAX_ATTEMPTS) {
          requeue.push({ ...job, status: 'failed', error: 'stale: worker never finished', updatedAt: nowSec() });
        } else {
          requeue.push({ ...job, status: 'pending', updatedAt: nowSec() });
        }
      }
    }
  }
  return { claim, requeue };
}

// Parse markJob args flexibly: object, JSON string, or [id, status].
export function parseMarkArgs(args) {
  if (!args) return null;
  if (typeof args === 'string') {
    try {
      args = JSON.parse(args);
    } catch {
      return null;
    }
  }
  if (Array.isArray(args)) {
    const [jobId, status] = args;
    return { jobId: Number(jobId), status: String(status || '') };
  }
  if (typeof args === 'object') {
    return {
      jobId: Number(args.jobId ?? args.job_id ?? args.id),
      status: String(args.status || ''),
      error: args.error ? String(args.error) : null,
    };
  }
  return null;
}

export function validFinishStatus(status) {
  return status === 'done' || status === 'failed';
}

export function parseSetWorkerArgs(text) {
  const parts = String(text || '').trim().split(/\s+/);
  if (parts.length < 3 || parts[0] !== '/setworker') return null;
  const url = parts[1];
  const secret = parts.slice(2).join(' ').trim();
  if (!url || !secret) return null;
  return { url, secret };
}

export function sanitizeErrorText(msg, secrets = []) {
  let out = String(msg || '').replace(/[\r\n]+/g, ' ').trim();
  for (const s of secrets) {
    if (s && String(s).length >= 4) {
      out = out.split(String(s)).join('[REDACTED]');
    }
  }
  out = out
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, '[REDACTED]')
    .replace(/sk-[0-9A-Za-z_-]{10,}/g, '[REDACTED]')
    .replace(/bot\d+:[0-9A-Za-z_-]+/g, 'bot[REDACTED]');
  return out.slice(0, 200);
}

export function formatWorkerTriggerError(baseText, detail, isAdmin = false) {
  if (!isAdmin || !detail) return baseText;
  return `${baseText}\n\nجزئیات فنی [worker_trigger]: ${detail}`;
}

export function buildWorkerPayload({
  jobId,
  chatId,
  model,
  roomFileId,
  sofaFileIds,
  provider,
  caption,
  replyMarkup,
  statusMessageId = null,
  isAdmin = false,
  manusTaskId = null,
  fallbackProviders = [],
}) {
  const payload = {
    jobId,
    chatId,
    model,
    roomFileId,
    sofaFileIds: [...(sofaFileIds || [])].slice(0, 3),
    provider,
    caption,
    replyMarkup,
    statusMessageId,
    isAdmin: Boolean(isAdmin),
  };
  if (manusTaskId) payload.manusTaskId = String(manusTaskId);
  const mid = model && (model.telegramMessageId || model.firstId);
  if (mid) {
    payload.productUrl = `https://mohsen-niksirat.github.io/helen-web/products/tg-${mid}/`;
  }
  const fallbacks = (fallbackProviders || [])
    .filter((p) => p && p.kind && p.baseUrl && p.model && p.apiKey)
    .slice(0, 4)
    .map((p) => ({
      id: p.id,
      name: p.name || p.kind,
      kind: p.kind,
      baseUrl: p.baseUrl,
      model: p.model,
      apiKey: p.apiKey,
    }));
  if (fallbacks.length > 0) payload.fallbackProviders = fallbacks;
  return payload;
}

export async function triggerRenderWorker(workerCfg, payload, fetchImpl = null) {
  if (!workerCfg || !workerCfg.url || !workerCfg.secret || typeof fetchImpl !== 'function') {
    return { ok: false, error: 'worker not configured' };
  }
  const secrets = [workerCfg.secret, payload && payload.provider && payload.provider.apiKey];
  try {
    const res = await fetchImpl(workerCfg.url, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${workerCfg.secret}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(payload),
    });
    if (res && res.status >= 200 && res.status < 300) return { ok: true };
    const status = res ? res.status : 0;
    let bodyText = '';
    if (res && typeof res.text === 'function') {
      try {
        bodyText = sanitizeErrorText(await res.text(), secrets);
      } catch {}
    }
    const error = bodyText ? `HTTP ${status}: ${bodyText}` : `HTTP ${status}`;
    return { ok: false, status, error };
  } catch (err) {
    return {
      ok: false,
      error: sanitizeErrorText(err && err.message ? err.message : 'fetch failed', secrets),
    };
  }
}
