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
} from '../db.js';
import { pickClaimable } from '../jobs.js';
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
  const rate = await getExchangeRate();
  const models = uniqueModels();
  return {
    jobs: claim.map((j) => {
      const model = models.find((m) => m.key === j.modelKey);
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
