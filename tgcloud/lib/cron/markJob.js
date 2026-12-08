// Cron job: markJob — called by the GitHub Actions worker after it
// finishes (or fails) a render, to write the result back to the DB.
//
// Args (flexible — see lib/jobs.js parseMarkArgs):
//   { "jobId": 12, "status": "done" }
//   { "jobId": 12, "status": "failed", "error": "..." }
// or a JSON string, or [jobId, status].
//
// NOTE: `npx tgcron run markJob` CANNOT pass these args — the CLI only
// passes the static `args` from tgcron.json. The worker therefore invokes
// this module through the management API directly (worker/tgcloudRun.mjs),
// which sends dynamic args with the /run call. That is why markJob has
// no schedule in tgcron.json.
import { updateJob, logRequest, getJobById, setManusTaskProvider } from '../db.js';
import { parseMarkArgs, validFinishStatus } from '../jobs.js';

export default async function (args, tick) {
  const parsed = parseMarkArgs(args);
  if (!parsed || !parsed.jobId || !validFinishStatus(parsed.status)) {
    return { ok: false, error: 'bad args: need { jobId, status: done|failed }' };
  }
  const job = await getJobById(parsed.jobId);
  if (!job) return { ok: false, error: `job ${parsed.jobId} not found` };
  if (job.status === 'done' || job.status === 'failed') {
    return { ok: true, jobId: job.id, status: job.status, note: 'already finished' };
  }
  await updateJob(job.id, { status: parsed.status, error: parsed.error || null });
  await logRequest(job.id, job.userTgId, job.modelKey, parsed.status === 'done');
  // The job is finished — its Manus chat → key mapping is no longer needed.
  await setManusTaskProvider(job.id, null);
  return { ok: true, jobId: job.id, status: parsed.status };
}
