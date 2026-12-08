import { api, fetch } from 'sdk';
import {
  getExchangeRate,
  getWorkerConfig,
  getFallbackProviders,
  listProviders,
  getProvider,
  createRenderJob,
  updateJob,
  getManusKeyIndex,
  setManusKeyIndex,
  setManusTaskProvider,
} from './db.js';
import {
  buildWorkerPayload,
  triggerRenderWorker,
  sanitizeErrorText,
  formatWorkerTriggerError,
} from './jobs.js';
import { manusKeyPool, rotationActive, rotateIndex, poolAt } from './rotation.js';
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
  manusProviderId = null,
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
    const fallbackProviders = await getFallbackProviders(provider.id);
    // Manus key rotation: a NEW Manus chat opens with the next key in the
    // pool (round-robin); regenerating an existing chat (manusTaskId)
    // reuses the account that created it, since the key must match the
    // task's owner. Only the admin can add keys to the pool (/admin).
    let effectiveProvider = provider;
    if (provider.kind === 'manus') {
      const pool = manusKeyPool(await listProviders());
      if (manusTaskId) {
        // "دوباره بساز" continues the SAME Manus chat — it must run with
        // the account that created it (passed from the old job's mapping).
        const saved = manusProviderId ? await getProvider(manusProviderId) : null;
        if (saved && saved.kind === 'manus' && String(saved.apiKey || '').trim()) {
          effectiveProvider = saved;
        }
      } else if (rotationActive(pool)) {
        const idx = rotateIndex(pool.length, await getManusKeyIndex());
        const rotated = poolAt(pool, idx);
        if (rotated) {
          effectiveProvider = rotated;
          await setManusKeyIndex(idx);
        }
      }
    }
    const secrets = [
      workerCfg.secret,
      effectiveProvider.apiKey,
      ...fallbackProviders.map((p) => p.apiKey),
    ];
    try {
      const rate = await getExchangeRate();
      const payload = buildWorkerPayload({
        jobId: job && job.id,
        chatId,
        model: { key: model.key, nameFa: model.nameFa },
        roomFileId,
        sofaFileIds: sofaFileIds || [],
        provider: effectiveProvider,
        caption: formatRenderCaption(model, rate),
        replyMarkup: afterRenderKeyboard(job && job.id, model.key),
        statusMessageId: statusMsgId,
        isAdmin,
        manusTaskId,
        fallbackProviders,
      });
      const res = await triggerRenderWorker(workerCfg, payload, fetch);
      if (res.ok && job && job.id) {
        await updateJob(job.id, { status: 'dispatched' });
        // Remember which Manus account owns this chat so a later
        // "دوباره بساز" continues it with the same key (works for both a
        // brand-new chat and a continued one).
        if (effectiveProvider.kind === 'manus' && effectiveProvider.id) {
          await setManusTaskProvider(job.id, effectiveProvider.id);
        }
      } else if (!res.ok) {
        failError = sanitizeErrorText(res.error || `HTTP ${res.status || 0}`, secrets);
      }
    } catch (err) {
      failError = sanitizeErrorText(
        err && err.message ? err.message : 'worker trigger exception',
        secrets,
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
