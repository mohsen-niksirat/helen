// Cron job: listPending — run by GitHub Actions every 2 minutes
// (see .github/workflows/render-worker.yml).
//
// Runs ON the tgcloud platform (management API via `npx tgcron run`),
// so it can read the real SQLite database. It does NOT render anything
// (renders take 30-90s; the isolate cap is ~5-10s). It only:
//   1. claims up to 5 pending jobs (pending -> processing),
//   2. re-queues stale processing jobs (worker died mid-render),
//   3. returns the claimed jobs + the ACTIVE provider config + rate,
//      so the GitHub Actions worker can render them off-platform.
import {
  listJobsByStatus,
  updateJob,
  getActiveProvider,
  getExchangeRate,
  listProviders,
  getManusKeyIndex,
  setManusKeyIndex,
} from '../db.js';
import { pickClaimable } from '../jobs.js';
import { manusKeyPool, rotationActive, rotateIndex, poolAt } from '../rotation.js';
import { uniqueModels } from '../catalog.js';
import { formatRenderCaption } from '../formatters.js';

export default async function (args, tick) {
  const pending = await listJobsByStatus('pending', 50);
  const processing = await listJobsByStatus('processing', 50);
  const { claim, requeue } = pickClaimable([...pending, ...processing]);

  for (const job of requeue) {
    await updateJob(job.id, { status: job.status, error: job.error || null });
  }
  for (const job of claim) {
    await updateJob(job.id, { status: 'processing', attempts: job.attempts });
  }

  if (claim.length === 0) {
    return { jobs: [], claimed: 0, requeued: requeue.length };
  }

  const provider = await getActiveProvider();
  // Manus key rotation: every claimed job opens a NEW Manus chat, so each
  // job in the batch gets the next key round-robin (10 renders/day per
  // Manus account — see lib/rotation.js). Each job carries its own
  // provider override; the worker prefers job.provider.
  let manusPool = null;
  let keyStart = null;
  if (provider && provider.kind === 'manus') {
    manusPool = manusKeyPool(await listProviders());
    if (rotationActive(manusPool)) {
      keyStart = rotateIndex(manusPool.length, await getManusKeyIndex());
      // Persist the LAST used index; the next tick starts at (start + n).
      await setManusKeyIndex((keyStart + claim.length - 1) % manusPool.length);
    }
  }
  const toJobProvider = (i) => {
    if (keyStart == null) return null;
    const p = poolAt(manusPool, keyStart + i);
    return p
      ? { kind: p.kind, baseUrl: p.baseUrl, model: p.model, apiKey: p.apiKey }
      : null;
  };
  // Quota failover chain per job: the keys AFTER the assigned one, in
  // rotation order (max 4, like fallbackProviders). The worker moves to
  // the next key when Manus reports the account's daily quota is gone.
  const toJobFailover = (i) => {
    if (keyStart == null || manusPool.length < 2) return null;
    const rest = [];
    for (let k = 1; k < manusPool.length && rest.length < 4; k++) {
      const p = poolAt(manusPool, keyStart + i + k);
      if (p) rest.push({ kind: p.kind, baseUrl: p.baseUrl, model: p.model, apiKey: p.apiKey });
    }
    return rest;
  };
  const rate = await getExchangeRate();
  const models = uniqueModels();
  return {
    jobs: claim.map((j, i) => {
      const model = models.find((m) => m.key === j.modelKey);
      const jobProvider = toJobProvider(i);
      const jobFailover = toJobFailover(i);
      return {
        jobId: j.id,
        userTgId: j.userTgId,
        chatId: j.chatId,
        modelKey: j.modelKey,
        modelName: j.modelName,
        sofaFileIds: j.sofaFileIds || [],
        roomFileId: j.roomFileId,
        statusMessageId: j.statusMessageId || null,
        attempts: j.attempts,
        caption: model ? formatRenderCaption(model, rate) : `مدل «${j.modelName}» توی اتاق شما ✨`,
        ...(jobProvider ? { provider: jobProvider } : {}),
        ...(jobFailover && jobFailover.length ? { manusPool: jobFailover } : {}),
      };
    }),
    provider: provider
      ? { kind: provider.kind, baseUrl: provider.baseUrl, model: provider.model, apiKey: provider.apiKey }
      : null,
    exchangeRate: rate,
    claimed: claim.length,
    requeued: requeue.length,
  };
}
