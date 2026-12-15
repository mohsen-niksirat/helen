import { api, fetch } from 'sdk';
import {
  getExchangeRate,
  getWorkerConfig,
  getFallbackProviders,
  listProviders,
  createRenderJob,
  updateJob,
  getManusKeyExhausted,
  getMaxConcurrentRenders,
  countActiveDispatchedJobs,
  getQueuePosition,
} from './db.js';
import {
  buildWorkerPayload,
  triggerRenderWorker,
  sanitizeErrorText,
  formatWorkerTriggerError,
} from './jobs.js';
import { manusKeyPool, usableKeys } from './rotation.js';
import { TEXTS } from './texts.js';
import { formatRenderCaption } from './formatters.js';
import { afterRenderKeyboard } from './keyboards.js';

export async function dispatchExistingJobToWorker({
  jobId,
  chatId,
  model,
  sofaFileIds,
  roomFileId,
  provider,
  statusMsgId = null,
  isAdmin = false,
  manusTaskId = null,
  manusProviderId = null,
}) {
  const workerCfg = await getWorkerConfig();
  if (workerCfg && provider) {
    let failError = null;
    let effectiveProvider = provider;
    let manusFallbacks = null;
    let allKeysExhausted = false;
    if (provider.kind === 'manus') {
      const pool = manusKeyPool(await listProviders());
      const nowSec = Math.floor(Date.now() / 1000);
      const exhausted = {};
      for (const p of pool) exhausted[p.id] = await getManusKeyExhausted(p.id);
      let ordered = usableKeys(pool, exhausted, nowSec);
      if (manusProviderId) {
        const owner = pool.find((p) => p.id === manusProviderId);
        if (owner && !(exhausted[owner.id] > nowSec)) {
          ordered = [owner, ...ordered.filter((p) => p.id !== owner.id)];
        }
      }
      if (ordered.length > 0) {
        effectiveProvider = ordered[0];
        manusFallbacks = ordered.slice(1);
      } else if (pool.length > 0) {
        allKeysExhausted = true;
        failError = 'همه‌ی کلیدهای مانوس امروز مصرف شده‌اند.';
      }
    }

    if (!allKeysExhausted) {
      const fallbackProviders = manusFallbacks !== null
        ? manusFallbacks
        : await getFallbackProviders(effectiveProvider.id);
      const secrets = [
        workerCfg.secret,
        effectiveProvider.apiKey,
        ...fallbackProviders.map((p) => p.apiKey),
      ];
      try {
        const rate = await getExchangeRate();
        const payload = buildWorkerPayload({
          jobId,
          chatId,
          model: {
            key: model.key,
            nameFa: model.nameFa,
            telegramMessageId: model.telegramMessageId || null,
            firstId: model.firstId || null,
          },
          roomFileId,
          sofaFileIds: sofaFileIds || [],
          provider: effectiveProvider,
          caption: formatRenderCaption(model, rate),
          replyMarkup: afterRenderKeyboard(jobId, model.key),
          statusMessageId: statusMsgId,
          isAdmin,
          manusTaskId,
          fallbackProviders,
        });
        const res = await triggerRenderWorker(workerCfg, payload, fetch);
        if (res.ok && jobId) {
          await updateJob(jobId, { status: 'dispatched' });
          return { dispatched: true };
        } else if (!res.ok) {
          failError = sanitizeErrorText(res.error || `HTTP ${res.status || 0}`, secrets);
        }
      } catch (err) {
        failError = sanitizeErrorText(
          err && err.message ? err.message : 'worker trigger exception',
          secrets,
        );
      }
    }

    if (failError) {
      console.error(`Worker trigger failed for job ${jobId}: ${failError}`);
      if (jobId) {
        await updateJob(jobId, { status: 'failed', error: failError });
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
  return { dispatched: false };
}

/**
 * Create a render job, send the initial status message, and trigger the
 * Cloudflare Worker if configured (or queue with live position if congested).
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
  const activeCount = workerCfg ? await countActiveDispatchedJobs() : 0;
  const maxConc = workerCfg ? await getMaxConcurrentRenders() : 3;
  const congested = !!(workerCfg && activeCount >= maxConc);

  const statusMsg = await api.sendMessage({
    chat_id: chatId,
    text: congested
      ? '⏳ صف رندر شلوغه! در حال ثبت نوبت شما…'
      : (workerCfg ? TEXTS.renderQueuedFast : TEXTS.renderQueued),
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

  if (congested && job && job.id) {
    const pos = await getQueuePosition(job.id);
    const qText = `⏳ صف رندر شلوغه! شما نفر ${pos} در صف هستید.`;
    const qMarkup = {
      inline_keyboard: [[{ text: '🔄 بروزرسانی صف', callback_data: `q_pos:${job.id}` }]],
    };
    if (statusMsgId) {
      try {
        await api.editMessageText({
          chat_id: chatId,
          message_id: statusMsgId,
          text: qText,
          reply_markup: qMarkup,
        });
      } catch {
        await api.sendMessage({ chat_id: chatId, text: qText, reply_markup: qMarkup });
      }
    } else {
      await api.sendMessage({ chat_id: chatId, text: qText, reply_markup: qMarkup });
    }
    return job;
  }

  await dispatchExistingJobToWorker({
    jobId: job && job.id,
    chatId,
    model,
    sofaFileIds,
    roomFileId,
    provider,
    statusMsgId,
    isAdmin,
    manusTaskId,
    manusProviderId,
  });

  return job;
}
