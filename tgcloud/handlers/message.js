import { api, fetch } from 'sdk';
import {
  getOrCreateUser,
  setUserState,
  seedDatabaseIfNeeded,
  getSession,
  setSession,
  clearSession,
  getProviderDraft,
  setProviderDraft,
  clearProviderDraft,
  getActiveProvider,
  getExchangeRate,
  setExchangeRate,
  getWorkerConfig,
  setWorkerConfig,
  createRenderJob,
  updateJob,
  getUserActiveJob,
  ADMIN_ID,
} from '../lib/db.js';
import {
  uniqueModels,
  findByMessageId,
  findByText,
  mergeSofaFileIds,
  planForwardedChannelPost,
} from '../lib/catalog.js';
import { validateBaseUrl, validateProvider, maskKey } from '../lib/providers.js';
import {
  parseSetWorkerArgs,
  buildWorkerPayload,
  triggerRenderWorker,
  sanitizeErrorText,
  formatWorkerTriggerError,
} from '../lib/jobs.js';
import { CHANNEL_USERNAME } from '../lib/constants.js';
import { TEXTS } from '../lib/texts.js';
import { formatWelcome, formatModelCard, formatRenderCaption } from '../lib/formatters.js';
import {
  mainMenuKeyboard,
  mainReplyKeyboard,
  modelsListKeyboard,
  afterRenderKeyboard,
  adminKeyboard,
  cancelOnlyKeyboard,
} from '../lib/keyboards.js';

const FA_DIGITS = { '۰': '0', '۱': '1', '۲': '2', '۳': '3', '۴': '4', '۵': '5', '۶': '6', '۷': '7', '۸': '8', '۹': '9' };

function toLatinDigits(s) {
  return String(s || '').replace(/[۰-۹]/g, (d) => FA_DIGITS[d]);
}

export default async function (message) {
  if (!message || !message.chat) return;
  const chat = message.chat;
  const from = message.from;
  if (!from || from.is_bot) return;

  const text = (message.text || message.caption || '').trim();

  try {
    await seedDatabaseIfNeeded();
  } catch (err) {
    console.error('Seed error:', err);
  }

  const { user } = await getOrCreateUser(from);
  const isAdmin = user.isAdmin || from.id === ADMIN_ID;

  // ---- cancel
  if (text === '❌ انصراف' || text === '/cancel') {
    await setUserState(from.id, 'idle');
    await clearSession(from.id);
    await clearProviderDraft(from.id);
    await api.sendMessage({
      chat_id: chat.id,
      text: TEXTS.cancelled,
      reply_markup: mainReplyKeyboard(isAdmin),
    });
    return;
  }

  // ---- /start
  if (text.startsWith('/start')) {
    await setUserState(from.id, 'idle');
    await clearSession(from.id);
    const deep = text.match(/^\/start\s+model_([a-z0-9-]+)/);
    if (deep) {
      const model = uniqueModels().find((m) => m.key === deep[1]);
      if (model) {
        await confirmModel(chat.id, from.id, model, []);
        return;
      }
    }
    await api.sendMessage({
      chat_id: chat.id,
      text: formatWelcome(from.first_name),
      parse_mode: 'HTML',
      reply_markup: mainMenuKeyboard(isAdmin),
      disable_web_page_preview: true,
    });
    await api.sendMessage({
      chat_id: chat.id,
      text: '👇 <b>کلیدهای دسترسی سریع</b> در نوار چت‌باکس شما فعال شد:',
      parse_mode: 'HTML',
      reply_markup: mainReplyKeyboard(isAdmin),
    });
    return;
  }

  if (text === '/help' || text === '📖 راهنما') {
    await api.sendMessage({ chat_id: chat.id, text: TEXTS.help, parse_mode: 'HTML' });
    return;
  }

  if (text === '/models' || text === '🛋 لیست مدل‌ها') {
    await api.sendMessage({
      chat_id: chat.id,
      text: 'مدل‌های مبل هلن — یکی رو انتخاب کن 👇',
      reply_markup: modelsListKeyboard(uniqueModels()),
    });
    return;
  }

  // ---- /admin
  if (text === '/admin' || text === '⚙️ پنل ادمین') {
    if (!isAdmin) {
      await api.sendMessage({ chat_id: chat.id, text: TEXTS.adminDenied });
      return;
    }
    await sendAdminPanel(chat.id);
    return;
  }

  // ---- /setworker <url> <secret>
  if (text === '/setworker' || text.startsWith('/setworker ')) {
    if (from.id !== ADMIN_ID) {
      await api.sendMessage({ chat_id: chat.id, text: TEXTS.adminDenied });
      return;
    }
    try {
      await api.deleteMessage({ chat_id: chat.id, message_id: message.message_id });
    } catch {}
    const parsed = parseSetWorkerArgs(text);
    if (!parsed) {
      await api.sendMessage({
        chat_id: chat.id,
        text: 'فرمت دستور اشتباه است.\nمثال: /setworker https://helen-render-worker.example.workers.dev/render SECRET',
      });
      return;
    }
    const urlErr = validateBaseUrl(parsed.url);
    if (urlErr) {
      await api.sendMessage({ chat_id: chat.id, text: `❌ ${urlErr}` });
      return;
    }
    await setWorkerConfig(parsed.url, parsed.secret);
    await api.sendMessage({
      chat_id: chat.id,
      text: `✅ آدرس و کلید ورکر ذخیره شد.\nURL: ${parsed.url}`,
    });
    return;
  }

  // ---- admin wizard: text steps (state machine)
  if (isAdmin && user.state === 'admin_provider_base') {
    const draft = await getProviderDraft(from.id);
    if (!draft) {
      await setUserState(from.id, 'idle');
      await api.sendMessage({ chat_id: chat.id, text: 'پیش‌نویس منقضی شده؛ دوباره /admin را بزن.' });
      return;
    }
    const nextBase = text === 'همین' ? draft.baseUrl : text;
    const baseErr = validateBaseUrl(nextBase);
    if (baseErr) {
      await api.sendMessage({
        chat_id: chat.id,
        text: `❌ ${baseErr}\nمثلاً: https://api.example.com/v1\nدوباره بفرست یا «❌ انصراف» را بزن.`,
        reply_markup: cancelOnlyKeyboard(),
      });
      return;
    }
    draft.baseUrl = String(nextBase).trim();
    await setProviderDraft(from.id, draft);
    await setUserState(from.id, 'admin_provider_model');
    await api.sendMessage({
      chat_id: chat.id,
      text: `مدل را بفرست (پیش‌فرض: ${draft.model || '—'}).\nاگه همین پیش‌فرض خوبه، «همین» رو بفرست.`,
      reply_markup: cancelOnlyKeyboard(),
    });
    return;
  }
  if (isAdmin && user.state === 'admin_provider_model') {
    const draft = await getProviderDraft(from.id);
    if (!draft) {
      await setUserState(from.id, 'idle');
      await api.sendMessage({ chat_id: chat.id, text: 'پیش‌نویس منقضی شده؛ دوباره /admin را بزن.' });
      return;
    }
    const nextModel = text === 'همین' ? draft.model : text;
    if (!String(nextModel || '').trim()) {
      await api.sendMessage({
        chat_id: chat.id,
        text: '❌ نام مدل خالی است.\nنام مدل را بفرست یا «❌ انصراف» را بزن.',
        reply_markup: cancelOnlyKeyboard(),
      });
      return;
    }
    draft.model = String(nextModel).trim();
    await setProviderDraft(from.id, draft);
    await setUserState(from.id, 'admin_provider_key');
    await api.sendMessage({
      chat_id: chat.id,
      text: 'حالا کلید API را بفرست 🔑\nپیام تو بعد از خواندن حذف می‌شود و کلید هیچ‌جا نمایش داده نمی‌شود.',
      reply_markup: cancelOnlyKeyboard(),
    });
    return;
  }
  if (isAdmin && user.state === 'admin_provider_key') {
    const draft = await getProviderDraft(from.id);
    if (!draft) {
      await setUserState(from.id, 'idle');
      await api.sendMessage({ chat_id: chat.id, text: 'پیش‌نویس منقضی شده؛ دوباره /admin را بزن.' });
      return;
    }
    if (!text) {
      await api.sendMessage({
        chat_id: chat.id,
        text: 'لطفاً کلید API را به صورت متن بفرست یا «❌ انصراف» را بزن.',
        reply_markup: cancelOnlyKeyboard(),
      });
      return;
    }
    draft.apiKey = text;
    await setProviderDraft(from.id, draft);
    // Delete the key message from the chat right away.
    try {
      await api.deleteMessage({ chat_id: chat.id, message_id: message.message_id });
    } catch {}
    const err = validateProvider({
      kind: draft.kind, baseUrl: draft.baseUrl, model: draft.model, apiKey: draft.apiKey,
    });
    if (err) {
      await setUserState(from.id, 'idle');
      await clearProviderDraft(from.id);
      await api.sendMessage({ chat_id: chat.id, text: `❌ ${err}\nدوباره /admin را بزن.` });
      return;
    }
    await setUserState(from.id, 'admin_provider_confirm');
    await api.sendMessage({
      chat_id: chat.id,
      text:
        `خلاصه‌ی ارائه‌دهنده:\n\n` +
        `${draft.name} | ${draft.kind}\nBase: ${draft.baseUrl}\nModel: ${draft.model}\n` +
        `Key: ${maskKey(draft.apiKey)}\n\n` +
        `برای تست اتصال و ذخیره، «تست و ذخیره» را بزن.`,
      reply_markup: {
        inline_keyboard: [
          [{ text: '🧪 تست و ذخیره', callback_data: 'admin:test_save' }],
          [{ text: '❌ لغو', callback_data: 'admin:cancel' }],
        ],
      },
    });
    return;
  }
  if (isAdmin && user.state === 'admin_rate') {
    const raw = toLatinDigits(text).replace(/[٬,\s]/g, '');
    const rate = parseFloat(raw);
    if (!Number.isFinite(rate) || rate < 0) {
      await api.sendMessage({ chat_id: chat.id, text: 'عدد معتبر نیست؛ نرخ را دوباره بفرست (مثلاً ۱۲۰۰۰۰).' });
      return;
    }
    await setExchangeRate(rate);
    await setUserState(from.id, 'idle');
    await api.sendMessage({
      chat_id: chat.id,
      text: rate ? `✅ نرخ دلار ثبت شد: ${rate.toLocaleString('en-US')} تومان` : '✅ نرخ دلار حذف شد.',
      reply_markup: adminKeyboard(await getActiveProvider()),
    });
    return;
  }

  // ---- forwarded channel post (photo or album item)
  const mediaGroupId = message.media_group_id ? String(message.media_group_id) : null;
  const fwdMid =
    message.forward_from_message_id ||
    (message.forward_origin && message.forward_origin.type === 'channel'
      ? message.forward_origin.message_id
      : null);
  const fwdChannel =
    (message.forward_from_chat && message.forward_from_chat.username) ||
    (message.forward_origin && message.forward_origin.chat && message.forward_origin.chat.username) ||
    '';
  if (fwdMid && fwdChannel.toLowerCase() === CHANNEL_USERNAME) {
    const session = await getSession(from.id);
    const hasPhoto = !!(message.photo && message.photo.length);
    const fileId = hasPhoto ? message.photo[message.photo.length - 1].file_id : null;
    const model = hasPhoto ? findByMessageId(fwdMid) : null;
    const plan = planForwardedChannelPost(session, { mediaGroupId, hasPhoto, fileId, model });

    if (plan.action === 'ignore') return;
    if (plan.action === 'append') {
      await setSession(from.id, plan.session);
      return;
    }
    if (plan.action === 'unknown') {
      if (mediaGroupId) await setSession(from.id, plan.session);
      await api.sendMessage({ chat_id: chat.id, text: TEXTS.forwardUnknown });
      return;
    }
    await confirmModel(chat.id, from.id, model, plan.session.sofaFileIds, mediaGroupId);
    return;
  }
  if (fwdMid) {
    // Forwarded from somewhere else — not the shop channel.
    if (mediaGroupId) {
      const session = await getSession(from.id);
      if (session.lastMediaGroupId === mediaGroupId) return;
      await setSession(from.id, { ...session, lastMediaGroupId: mediaGroupId });
    }
    await api.sendMessage({ chat_id: chat.id, text: TEXTS.forwardUnknown });
    return;
  }

  // ---- room photo (plain photo while a model is chosen)
  if (message.photo && user.state === 'awaiting_room') {
    const session = await getSession(from.id);
    if (!session.modelKey) {
      await api.sendMessage({ chat_id: chat.id, text: TEXTS.needModelFirst });
      return;
    }
    const model = uniqueModels().find((m) => m.key === session.modelKey);
    if (!model) {
      await api.sendMessage({ chat_id: chat.id, text: TEXTS.modelNotFound });
      return;
    }
    const provider = await getActiveProvider();
    if (!provider) {
      await api.sendMessage({ chat_id: chat.id, text: TEXTS.noProvider });
      return;
    }
    const busy = await getUserActiveJob(from.id);
    if (busy) {
      await api.sendMessage({ chat_id: chat.id, text: TEXTS.renderBusy });
      return;
    }
    const roomFileId = message.photo[message.photo.length - 1].file_id;
    const workerCfg = await getWorkerConfig();
    const statusMsg = await api.sendMessage({
      chat_id: chat.id,
      text: workerCfg ? TEXTS.renderQueuedFast : TEXTS.renderQueued,
    });
    const job = await createRenderJob({
      userTgId: from.id,
      chatId: chat.id,
      modelKey: model.key,
      modelName: model.nameFa,
      sofaFileIds: session.sofaFileIds || [],
      roomFileId,
      statusMessageId: statusMsg && statusMsg.message_id ? statusMsg.message_id : null,
    });
    await setUserState(from.id, 'idle');
    await clearSession(from.id);
    if (workerCfg && provider) {
      const isOwnerAdmin = from.id === ADMIN_ID;
      const statusMsgId = statusMsg && statusMsg.message_id ? statusMsg.message_id : null;
      let failError = null;
      try {
        const rate = await getExchangeRate();
        const payload = buildWorkerPayload({
          jobId: job && job.id,
          chatId: chat.id,
          model: { key: model.key, nameFa: model.nameFa },
          roomFileId,
          sofaFileIds: session.sofaFileIds || [],
          provider,
          caption: formatRenderCaption(model, rate),
          replyMarkup: afterRenderKeyboard(job && job.id, model.key),
          statusMessageId: statusMsgId,
          isAdmin: isOwnerAdmin,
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
        const errText = formatWorkerTriggerError(TEXTS.renderFailed, failError, isOwnerAdmin);
        if (statusMsgId) {
          try {
            await api.editMessageText({
              chat_id: chat.id,
              message_id: statusMsgId,
              text: errText,
            });
          } catch {
            await api.sendMessage({ chat_id: chat.id, text: errText });
          }
        } else {
          await api.sendMessage({ chat_id: chat.id, text: errText });
        }
      }
    }
    console.log(`Render job ${job && job.id} queued for model ${model.key}`);
    return;
  }

  // ---- plain photo without a model
  if (message.photo) {
    if (mediaGroupId) {
      const session = await getSession(from.id);
      if (session.lastMediaGroupId === mediaGroupId) return;
      await setSession(from.id, { ...session, lastMediaGroupId: mediaGroupId });
    }
    await api.sendMessage({ chat_id: chat.id, text: TEXTS.needModelFirst });
    return;
  }

  // ---- model name / code typed as text
  if (text && !text.startsWith('/') && text.length >= 2) {
    const model = findByText(text);
    if (!model) {
      await api.sendMessage({ chat_id: chat.id, text: TEXTS.modelNotFound });
      return;
    }
    await confirmModel(chat.id, from.id, model, []);
    return;
  }

  // ---- fallback
  await api.sendMessage({
    chat_id: chat.id,
    text: 'دستور نامشخص است. از منو استفاده کن یا /start را بزن.',
    reply_markup: mainMenuKeyboard(isAdmin),
  });
}

async function confirmModel(chatId, tgId, model, sofaFileIds, mediaGroupId = null) {
  const prev = await getSession(tgId);
  const baseIds = prev.modelKey === model.key ? prev.sofaFileIds : [];
  const merged = mergeSofaFileIds(baseIds, sofaFileIds);
  await setSession(tgId, {
    modelKey: model.key,
    sofaFileIds: merged,
    roomFileId: null,
    lastMediaGroupId: mediaGroupId,
  });
  await setUserState(tgId, 'awaiting_room');
  const rate = await getExchangeRate();
  await api.sendMessage({
    chat_id: chatId,
    text: formatModelCard(model, rate),
    parse_mode: 'HTML',
    disable_web_page_preview: true,
  });
  await api.sendMessage({ chat_id: chatId, text: TEXTS.askRoom(model.nameFa), parse_mode: 'HTML' });
}

export async function sendAdminPanel(chatId) {
  const provider = await getActiveProvider();
  const rate = await getExchangeRate();
  const rateText = rate ? `${rate.toLocaleString('en-US')} تومان` : 'تنظیم نشده';
  await api.sendMessage({
    chat_id: chatId,
    text:
      `پنل ادمین ⚙️\n\n` +
      `ارائه‌دهنده‌ی فعال: ${provider ? `${provider.name} (${provider.model})` : '—'}\n` +
      `نرخ دلار: ${rateText}`,
    reply_markup: adminKeyboard(provider),
  });
}
