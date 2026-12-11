import { api, fetch } from 'sdk';
import {
  getExchangeRate,
  getWorkerConfig,
  getFallbackProviders,
  listProviders,
  getProvider,
  createRenderJob,
  updateJob,
  getManusKeyExhausted,
  setManusTaskProvider,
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
    // Manus drain policy: use the FIRST key (top → bottom, order added in
    // /admin) that has no active exhaustion mark; when Manus refuses with
    // the daily quota message, markManusKey marks it and the workers fail
    // over to the next usable key. See lib/rotation.js.
    let effectiveProvider = provider;
    let manusFallbacks = null;
    let allKeysExhausted = false;
    if (provider.kind === 'manus') {
      const pool = manusKeyPool(await listProviders());
      const exhausted = {};
      for (const p of pool) {
        exhausted[p.id] = await getManusKeyExhausted(p.id);
      }
      const usable = usableKeys(pool, exhausted);
      if (manusTaskId) {
        // "دوباره بساز" continues the SAME Manus chat — it must run with
        // the account that created it (passed from the old job's mapping).
        const saved = manusProviderId ? await getProvider(manusProviderId) : null;
        if (saved && saved.kind === 'manus' && String(saved.apiKey || '').trim()) {
          effectiveProvider = saved;
        }
      } else if (usable.length > 0) {
        effectiveProvider = usable[0];
        manusFallbacks = usable.slice(1, 5);
      } else {
        allKeysExhausted = true;
      }
    }

    if (allKeysExhausted) {
      // Every key is drained — fail this job with a clear message. It will
      // succeed again after the 00:00 UTC (03:30 Tehran) reset.
      if (job && job.id) {
        await updateJob(job.id, { status: 'failed', error: 'all manus keys exhausted' });
      }
      const quotaText =
        'ظرفیت امروزِ همه‌ی کلیدهای مانوس پر شده (هر حساب ۱۰ رندر در روز) 🕐\n' +
        'سهمیه هر شب ساعت ۳:۳۰ بامداد به وقت ایران شارژ می‌شود؛ بعد از آن دوباره امتحان کن.';
      if (statusMsgId) {
        try {
          await api.editMessageText({ chat_id: chatId, message_id: statusMsgId, text: quotaText });
        } catch {
          await api.sendMessage({ chat_id: chatId, text: quotaText });
        }
      } else {
        await api.sendMessage({ chat_id: chatId, text: quotaText });
      }
      return job;
    }

    const fallbackProviders = manusFallbacks || (await getFallbackProviders(provider.id));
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
