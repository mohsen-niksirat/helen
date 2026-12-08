import { api, fetch } from 'sdk';
import {
  getExchangeRate,
  getWorkerConfig,
  createRenderJob,
  updateJob,
} from './db.js';
import {
  buildWorkerPayload,
  triggerRenderWorker,
  sanitizeErrorText,
  formatWorkerTriggerError,
} from './jobs.js';
import { TEXTS } from './texts.js';
import { formatRenderCaption } from './formatters.js';
import { afterRenderKeyboard } from './keyboards.js';

/**
 * Create a render job, send the initial status message, and trigger the
 * Cloudflare Worker if configured (marking the job dispatched or failed).
 */
export async function queueAndDispatchRender({
  userTgId,
  chatId,
  model,
  sofaFileIds,
  roomFileId,
  provider,
  isAdmin = false,
  manusTaskId = null,
}) {
  const workerCfg = await getWorkerConfig();
  const statusMsg = await api.sendMessage({
    chat_id: chatId,
    text: workerCfg ? TEXTS.renderQueuedFast : TEXTS.renderQueued,
  });
  const statusMsgId = statusMsg && statusMsg.message_id ? statusMsg.message_id : null;
  const job = await createRenderJob({
    userTgId,
    chatId,
    modelKey: model.key,
    modelName: model.nameFa,
    sofaFileIds: sofaFileIds || [],
    roomFileId,
    statusMessageId: statusMsgId,
  });

  if (workerCfg && provider) {
    let failError = null;
    try {
      const rate = await getExchangeRate();
      const payload = buildWorkerPayload({
        jobId: job && job.id,
        chatId,
        model: { key: model.key, nameFa: model.nameFa },
        roomFileId,
        sofaFileIds: sofaFileIds || [],
        provider,
        caption: formatRenderCaption(model, rate),
        replyMarkup: afterRenderKeyboard(job && job.id, model.key),
        statusMessageId: statusMsgId,
        isAdmin,
        manusTaskId,
      });
      const res = await triggerRenderWorker(workerCfg, payload, fetch);
      if (res.ok && job && job.id) {
        await updateJob(job.id, { status: 'dispatched' });
      } else if (!res.ok) {
        failError = sanitizeErrorText(
          res.error || `HTTP ${res.status || 0}`,
          [workerCfg.secret, provider.apiKey],
        );
      }
    } catch (err) {
      failError = sanitizeErrorText(
        err && err.message ? err.message : 'worker trigger exception',
        [workerCfg.secret, provider.apiKey],
      );
    }
    if (failError) {
      console.error(`Worker trigger failed for job ${job && job.id}: ${failError}`);
      if (job && job.id) {
        await updateJob(job.id, { status: 'failed', error: failError });
      }
      const errText = formatWorkerTriggerError(TEXTS.renderFailed, failError, isAdmin);
      if (statusMsgId) {
        try {
          await api.editMessageText({
            chat_id: chatId,
            message_id: statusMsgId,
            text: errText,
          });
        } catch {
          await api.sendMessage({ chat_id: chatId, text: errText });
        }
      } else {
        await api.sendMessage({ chat_id: chatId, text: errText });
      }
    }
  }

  return job;
}
