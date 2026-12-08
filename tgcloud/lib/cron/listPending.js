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
  getManusKeyExhausted,
} from '../db.js';
import { pickClaimable } from '../jobs.js';
import { manusKeyPool, usableKeys } from '../rotation.js';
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
  // Manus drain policy (lib/rotation.js): every claimed job uses the FIRST
  // key (top → bottom) without an active exhaustion mark. The rest of the
  // usable keys ride along as the failover chain — the worker moves to the
  // next one when Manus reports the account's daily quota (10/10).
  let manusPrimary = null;
  let manusRest = [];
  if (provider && provider.kind === 'manus') {
    const pool = manusKeyPool(await listProviders());
    const exhausted = {};
    for (const p of pool) {
      exhausted[p.id] = await getManusKeyExhausted(p.id);
    }
    const usable = usableKeys(pool, exhausted);
    if (usable.length === 0) {
      // All keys drained — leave the jobs PENDING (they render
      // automatically after the 00:00 UTC reset) and skip this tick.
      return {
        jobs: [],
        claimed: 0,
        requeued: requeue.length,
        allKeysExhausted: true,
      };
    }
    const toCfg = (p) => ({
      id: p.id,
      name: p.name,
      kind: p.kind,
      baseUrl: p.baseUrl,
      model: p.model,
      apiKey: p.apiKey,
    });
    manusPrimary = toCfg(usable[0]);
    manusRest = usable.slice(1, 5).map(toCfg);
  }
  const toJobProvider = () => manusPrimary;
  const rate = await getExchangeRate();
  const models = uniqueModels();
  return {
    jobs: claim.map((j, i) => {
      const model = models.find((m) => m.key === j.modelKey);
      const jobProvider = manusPrimary ? toJobProvider() : null;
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
        ...(manusPrimary && manusRest.length ? { manusPool: manusRest } : {}),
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
