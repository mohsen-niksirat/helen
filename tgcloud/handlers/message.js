import { api, fetch } from 'sdk';
import {
  getOrCreateUser,
  setUserState,
  seedDatabaseIfNeeded,
  getSession,
  setSession,
  clearSession,
  claimMediaGroup,
  getProviderDraft,
  setProviderDraft,
  clearProviderDraft,
  getActiveProvider,
  getActiveChatProvider,
  getExchangeRate,
  setExchangeRate,
  getSalesConfig,
  setSalesConfig,
  getAllModels,
  addCustomModel,
  getCustomCodedItems,
  getGithubToken,
  setGithubToken,
  addExtraAdmin,
  isAdminUser,
  getDailyRenderLimit,
  setDailyRenderLimit,
  getUserDailyLimitOverride,
  setUserDailyLimitOverride,
  getUserTodayRenderCount,
  getUserPhone,
  setUserPhone,
  listAllUserIds,
  setMaxConcurrentRenders,
  setWorkerConfig,
  getUserActiveJob,
  listProviders,
  getManusKeyExhausted,
  ADMIN_ID,
} from '../lib/db.js';
import {
  uniqueModels,
  findByMessageId,
  findByText,
  mergeSofaFileIds,
  planForwardedChannelPost,
  parseSyncedChannelPost,
  parseNewPostItem,
  findCodedItem,
  itemsForModel,
  resolveProductPhotoUrl,
} from '../lib/catalog.js';
import { validateBaseUrl, validateProvider, suggestedModelsForPreset, maskKey } from '../lib/providers.js';
import { manusKeyPool, usableKeys, formatTehranClock } from '../lib/rotation.js';
import { parseSetWorkerArgs } from '../lib/jobs.js';
import { queueAndDispatchRender } from '../lib/renderDispatch.js';
import { askSalesAgent } from '../lib/salesAgent.js';
import { CHANNEL_USERNAME } from '../lib/constants.js';
import { TEXTS } from '../lib/texts.js';
import { formatWelcome, formatModelCard } from '../lib/formatters.js';
import {
  mainMenuKeyboard,
  mainReplyKeyboard,
  modelsListKeyboard,
  adminKeyboard,
  cancelOnlyKeyboard,
  contactRequestKeyboard,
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

  const { user } = await getOrCreateUser(from);
  const isAdmin = user.isAdmin || (await isAdminUser(from.id));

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
    const codedMatch = text.match(/^\/start\s+i_([a-zA-Z0-9_-]+)/);
    if (codedMatch) {
      const customCoded = await getCustomCodedItems();
      const item = findCodedItem(codedMatch[1], customCoded);
      if (item) {
        await confirmModel(
          chat.id,
          from.id,
          {
            key: item.code,
            nameFa: item.nameFa,
            telegramMessageId: item.telegramMessageId || null,
            firstId: item.telegramMessageId || null,
            refPhotoUrl: item.refPhotoUrl || null,
            fileId: item.fileId || null,
            prices: item.priceM ? { set: item.priceM } : {},
            caption: '',
          },
          item.fileId ? [item.fileId] : [],
          null,
          true,
        );
        return;
      }
    }
    const deep = text.match(/^\/start\s+(?:model_|m_)?([a-zA-Z0-9_-]+)/);
    if (deep) {
      const payload = deep[1];
      const allModels = await getAllModels();
      const model = allModels.find(
        (m) => m.key === payload || String(m.telegramMessageId || m.firstId) === payload,
      );
      if (model) {
        await confirmModel(chat.id, from.id, model, [], null, true);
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
    const allModels = await getAllModels();
    const totalPages = Math.max(1, Math.ceil(allModels.length / 10));
    await api.sendMessage({
      chat_id: chat.id,
      text: `مدل‌های مبل هلن (صفحه 1 از ${totalPages}) — یکی رو انتخاب کن 👇`,
      reply_markup: modelsListKeyboard(allModels, 0),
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
    if (!isAdmin) {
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

  // ---- /setgithub <token>
  if (text === '/setgithub' || text.startsWith('/setgithub ')) {
    if (!isAdmin) {
      await api.sendMessage({ chat_id: chat.id, text: TEXTS.adminDenied });
      return;
    }
    try {
      await api.deleteMessage({ chat_id: chat.id, message_id: message.message_id });
    } catch {}
    const token = text.replace(/^\/setgithub\s*/, '').trim();
    if (!token) {
      await api.sendMessage({ chat_id: chat.id, text: 'فرمت دستور: /setgithub <GITHUB_TOKEN>' });
      return;
    }
    await setGithubToken(token);
    await api.sendMessage({ chat_id: chat.id, text: '✅ توکن گیت‌هاب ذخیره شد (برای همگام‌سازی خودکار وب‌سایت).' });
    return;
  }

  // ---- /postchannel [modelKey] [channel]
  if (text === '/postchannel' || text.startsWith('/postchannel ')) {
    if (!isAdmin) {
      await api.sendMessage({ chat_id: chat.id, text: TEXTS.adminDenied });
      return;
    }
    const parts = text.trim().split(/\s+/);
    const targetKey = parts[1] || 'mehragin';
    const targetChannel = parts[2] || '@aaaabbbccccccdd';
    const allModels = await getAllModels();
    const model = allModels.find(
      (m) => m.key === targetKey || String(m.telegramMessageId || m.firstId) === targetKey,
    );
    if (!model) {
      await api.sendMessage({ chat_id: chat.id, text: `❌ مدل «${targetKey}» پیدا نشد.` });
      return;
    }
    const coded = itemsForModel(model.key);
    const replyMarkup = coded.length > 0
      ? {
          inline_keyboard: coded.map((it) => [
            { text: it.buttonText, url: `https://t.me/Helen_moblbot?start=i_${it.code}` },
          ]),
        }
      : {
          inline_keyboard: [[
            { text: '🛋 چیدمان در اتاق من (پیش‌نمایش)', url: `https://t.me/Helen_moblbot?start=m_${model.key}` },
          ]],
        };
    const photoUrl = resolveProductPhotoUrl(model);
    const rate = await getExchangeRate();
    const cardText = formatModelCard(model, rate);
    try {
      try {
        await api.sendPhoto({
          chat_id: targetChannel,
          photo: photoUrl,
          caption: cardText.slice(0, 1024),
          parse_mode: 'HTML',
          reply_markup: replyMarkup,
        });
      } catch {
        await api.sendMessage({
          chat_id: targetChannel,
          text: cardText,
          parse_mode: 'HTML',
          disable_web_page_preview: true,
          reply_markup: replyMarkup,
        });
      }
      await api.sendMessage({
        chat_id: chat.id,
        text: `✅ پست مدل «${model.nameFa}» در ${targetChannel} منتشر شد.`,
      });
    } catch (err) {
      await api.sendMessage({
        chat_id: chat.id,
        text: `❌ خطا در ارسال به ${targetChannel}: ${err && err.message ? err.message : 'unknown error'}`,
      });
    }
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
    const suggestions = suggestedModelsForPreset(draft.preset, draft.roles);
    if (suggestions.length > 0) {
      const rows = suggestions.map((m, idx) => [
        { text: `✨ ${m}`, callback_data: `pick_model:${idx}` },
      ]);
      rows.push([
        { text: '✅ همین', callback_data: 'keep_model' },
        { text: '❌ لغو', callback_data: 'admin:cancel' },
      ]);
      await api.sendMessage({
        chat_id: chat.id,
        text: `مدل را انتخاب کن یا دستی بفرست (پیش‌فرض: ${draft.model || '—'}):`,
        reply_markup: { inline_keyboard: rows },
      });
    } else {
      await api.sendMessage({
        chat_id: chat.id,
        text: `مدل را بفرست (پیش‌فرض: ${draft.model || '—'}).\nاگه همین پیش‌فرض خوبه، «همین» رو بفرست.`,
        reply_markup: cancelOnlyKeyboard(),
      });
    }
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
  if (isAdmin && user.state === 'admin_new_post_name') {
    if (!text) {
      await api.sendMessage({ chat_id: chat.id, text: 'لطفاً نام مدل را به صورت متن بفرست.' });
      return;
    }
    const session = await getSession(from.id);
    await setSession(from.id, { ...session, new_post_draft: { nameFa: text, items: [] } });
    await setUserState(from.id, 'admin_new_post_item');
    await api.sendMessage({
      chat_id: chat.id,
      text: 'عالیه! حالا عکس هر قلم رو همراه توضیح/نوعش (مثلاً: ست ۸ نفره 385 میلیون، یا ناهارخوری ۶ نفره 335 میلیون، یا جلومبلی 55 میلیون) یکی‌یکی بفرست. وقتی تموم شد دکمه‌ی زیر رو بزن 👇',
      reply_markup: {
        inline_keyboard: [
          [{ text: '✅ پایان و کدگذاری', callback_data: 'admin:new_post_done' }],
          [{ text: '❌ لغو', callback_data: 'admin:cancel' }],
        ],
      },
    });
    return;
  }
  if (isAdmin && user.state === 'admin_new_post_item') {
    if (!message.photo || !message.photo.length) {
      await api.sendMessage({
        chat_id: chat.id,
        text: 'لطفاً عکس قلم را بفرست (همراه کپشن اختیاری)، یا «✅ پایان و کدگذاری» را بزن.',
      });
      return;
    }
    const fileId = message.photo[message.photo.length - 1].file_id;
    const item = parseNewPostItem({ fileId, caption: text });
    const session = await getSession(from.id);
    const draft = session?.new_post_draft || { nameFa: 'مدل جدید', items: [] };
    draft.items = [...(draft.items || []), item];
    await setSession(from.id, { ...session, new_post_draft: draft });
    await api.sendMessage({
      chat_id: chat.id,
      text: `✅ قلم ${draft.items.length} (${item.category}) اضافه شد! عکس بعدی را بفرست یا پایان را بزن:`,
      reply_markup: {
        inline_keyboard: [
          [{ text: '✅ پایان و کدگذاری', callback_data: 'admin:new_post_done' }],
          [{ text: '❌ لغو', callback_data: 'admin:cancel' }],
        ],
      },
    });
    return;
  }
  if (isAdmin && user.state === 'admin_daily_limit') {
    const raw = toLatinDigits(text).trim();
    const n = parseInt(raw, 10);
    if (!/^\d+$/.test(raw) || !Number.isFinite(n) || n < 0) {
      await api.sendMessage({ chat_id: chat.id, text: 'عدد معتبر نیست؛ یک عدد صحیح (۰ برای نامحدود) بفرست.' });
      return;
    }
    const saved = await setDailyRenderLimit(n);
    await setUserState(from.id, 'idle');
    await api.sendMessage({
      chat_id: chat.id,
      text: saved > 0 ? `✅ سقف رندر روزانه روی ${saved} تنظیم شد.` : '✅ سقف رندر روزانه نامحدود شد.',
      reply_markup: adminKeyboard(await getActiveProvider()),
    });
    return;
  }
  if (isAdmin && user.state === 'admin_user_limit') {
    const parts = toLatinDigits(text).trim().split(/\s+/);
    const uid = Number(parts[0]);
    const lim = parseInt(parts[1], 10);
    if (parts.length < 2 || !Number.isSafeInteger(uid) || uid <= 0 || !Number.isFinite(lim) || lim < 0) {
      await api.sendMessage({ chat_id: chat.id, text: 'فرمت اشتباه است؛ مثال: 123456789 10' });
      return;
    }
    const saved = await setUserDailyLimitOverride(uid, lim);
    await setUserState(from.id, 'idle');
    await api.sendMessage({
      chat_id: chat.id,
      text: `✅ سقف روزانه کاربر ${uid} روی ${saved} تنظیم شد.`,
      reply_markup: adminKeyboard(await getActiveProvider()),
    });
    return;
  }
  if (isAdmin && user.state === 'admin_conc_limit') {
    const raw = toLatinDigits(text).trim();
    const n = parseInt(raw, 10);
    if (!/^\d+$/.test(raw) || !Number.isFinite(n) || n < 1) {
      await api.sendMessage({ chat_id: chat.id, text: 'عدد معتبر نیست؛ حداقل ۱ بفرست.' });
      return;
    }
    const saved = await setMaxConcurrentRenders(n);
    await setUserState(from.id, 'idle');
    await api.sendMessage({
      chat_id: chat.id,
      text: `✅ حداکثر رندر همزمان روی ${saved} تنظیم شد.`,
      reply_markup: adminKeyboard(await getActiveProvider()),
    });
    return;
  }
  if (isAdmin && user.state === 'admin_broadcast') {
    const userIds = await listAllUserIds();
    let okCount = 0;
    let failCount = 0;
    const photoId = message.photo && message.photo.length
      ? message.photo[message.photo.length - 1].file_id
      : null;
    for (const uid of userIds) {
      try {
        if (photoId) {
          await api.sendPhoto({ chat_id: uid, photo: photoId, caption: text || undefined });
        } else if (text) {
          await api.sendMessage({ chat_id: uid, text });
        }
        okCount++;
      } catch {
        failCount++;
      }
    }
    await setUserState(from.id, 'idle');
    await api.sendMessage({
      chat_id: chat.id,
      text: `✅ به ${okCount} نفر ارسال شد (${failCount} ناموفق).`,
      reply_markup: adminKeyboard(await getActiveProvider()),
    });
    return;
  }
  if (isAdmin && user.state === 'admin_add_adm') {
    const raw = toLatinDigits(text).trim();
    const newId = Number(raw);
    if (!/^\d+$/.test(raw) || !Number.isSafeInteger(newId) || newId <= 0) {
      await api.sendMessage({ chat_id: chat.id, text: 'آیدی عددی معتبر نیست؛ یک عدد مثبت بفرست (مثلاً 123456789).' });
      return;
    }
    await addExtraAdmin(newId);
    await setUserState(from.id, 'idle');
    await api.sendMessage({
      chat_id: chat.id,
      text: `✅ ادمین جدید اضافه شد: ${newId}`,
      reply_markup: adminKeyboard(await getActiveProvider()),
    });
    return;
  }
  if (isAdmin && user.state === 'admin_sync_post') {
    const syncMgid = message.media_group_id ? String(message.media_group_id) : null;
    const syncFwdMid =
      message.forward_from_message_id ||
      (message.forward_origin && message.forward_origin.type === 'channel'
        ? message.forward_origin.message_id
        : null);
    if (!syncFwdMid) {
      await api.sendMessage({
        chat_id: chat.id,
        text: 'لطفاً پست را مستقیم از کانال @moble_helen فوروارد کن یا «❌ انصراف» را بزن.',
        reply_markup: cancelOnlyKeyboard(),
      });
      return;
    }
    if (syncMgid) {
      const won = await claimMediaGroup(from.id, `sync:${syncMgid}`);
      if (!won) return;
    }
    const fileId = message.photo && message.photo.length
      ? message.photo[message.photo.length - 1].file_id
      : null;
    const parsed = parseSyncedChannelPost({ fwdMid: syncFwdMid, caption: text, fileId });
    await addCustomModel(parsed);
    await setUserState(from.id, 'idle');

    let webStatus = 'وب‌سایت: توکن گیت‌هاب تنظیم نشده (/setgithub).';
    const ghToken = await getGithubToken();
    if (ghToken) {
      try {
        const res = await fetch('https://api.github.com/repos/mohsen-niksirat/helen-web/dispatches', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${ghToken}`,
            Accept: 'application/vnd.github+json',
            'Content-Type': 'application/json',
            'User-Agent': 'helen-bot',
          },
          body: JSON.stringify({
            event_type: 'new-furniture-post',
            client_payload: {
              id: parsed.key,
              nameFa: parsed.nameFa,
              priceToman: parsed.priceToman,
              telegramMessageId: parsed.telegramMessageId,
              description: text,
            },
          }),
        });
        webStatus = res && res.status >= 200 && res.status < 300
          ? 'وب‌سایت: همگام‌سازی GitHub Pages شروع شد 🌐✅'
          : `وب‌سایت: خطا در ارسال به گیت‌هاب (HTTP ${res ? res.status : 0})`;
      } catch {
        webStatus = 'وب‌سایت: خطا در اتصال به گیت‌هاب';
      }
    }
    await api.sendMessage({
      chat_id: chat.id,
      text: `✅ مدل «${parsed.nameFa}» به ربات اضافه شد!\n${webStatus}`,
      reply_markup: adminKeyboard(await getActiveProvider()),
    });
    return;
  }
  if (isAdmin && user.state === 'admin_sales_discount') {
    const raw = toLatinDigits(text).replace(/[٪%\s]/g, '');
    const pct = parseFloat(raw);
    if (!Number.isFinite(pct) || pct < 0 || pct > 50) {
      await api.sendMessage({ chat_id: chat.id, text: 'عدد معتبر نیست؛ درصد تخفیف را بین ۰ تا ۵۰ بفرست (مثلاً ۱۰).' });
      return;
    }
    const saved = await setSalesConfig({ maxDiscountPercent: Math.round(pct) });
    await setUserState(from.id, 'idle');
    await api.sendMessage({
      chat_id: chat.id,
      text: saved.maxDiscountPercent > 0
        ? `✅ حداکثر تخفیف مجاز فروشنده ثبت شد: ${saved.maxDiscountPercent}٪`
        : '✅ تخفیف خودکار فروشنده غیرفعال شد (۰٪).',
      reply_markup: adminKeyboard(await getActiveProvider()),
    });
    return;
  }
  if (isAdmin && user.state === 'admin_sales_notes') {
    const cleared = text === '0' || text === '۰' || text === '-';
    await setSalesConfig({ salesNotes: cleared ? '' : text });
    await setUserState(from.id, 'idle');
    await api.sendMessage({
      chat_id: chat.id,
      text: cleared ? '✅ حافظه فروشگاه پاک شد.' : '✅ حافظه فروشگاه برای فروشنده ذخیره شد.',
      reply_markup: adminKeyboard(await getActiveProvider()),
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

  // ---- contact sharing
  if (message.contact && message.contact.phone_number) {
    const phone = String(message.contact.phone_number).trim();
    await setUserPhone(from.id, phone);
    await api.sendMessage({
      chat_id: ADMIN_ID,
      text: `📞 سرنخ جدید:\nنام: ${from.first_name || '—'}\nآیدی: ${from.username ? '@' + from.username : from.id}\nشماره: ${phone}`,
    }).catch(() => {});
    const session = await getSession(from.id);
    if (session.pending_room_file_id && session.modelKey) {
      const allModels = await getAllModels();
      const model = allModels.find((m) => m.key === session.modelKey);
      const provider = await getActiveProvider();
      if (model && provider) {
        await api.sendMessage({
          chat_id: chat.id,
          text: 'ممنون! شماره‌ات ثبت شد ✅ در حال شروع رندر…',
          reply_markup: mainReplyKeyboard(isAdmin),
        });
        const job = await queueAndDispatchRender({
          userTgId: from.id,
          chatId: chat.id,
          model,
          sofaFileIds: session.sofaFileIds || [],
          roomFileId: session.pending_room_file_id,
          provider,
          isAdmin,
        });
        await setUserState(from.id, 'idle');
        await clearSession(from.id);
        console.log(`Render job ${job && job.id} queued after contact for model ${model.key}`);
        return;
      }
    }
    await api.sendMessage({
      chat_id: chat.id,
      text: 'ممنون! شماره‌ات ثبت شد ✅ حالا می‌تونی عکس اتاقت رو بفرستی.',
      reply_markup: mainReplyKeyboard(isAdmin),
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
    const hasPhoto = !!(message.photo && message.photo.length);
    if (!hasPhoto) return;

    const fileId = message.photo[message.photo.length - 1].file_id;
    const model = findByMessageId(fwdMid);
    const wonLock = mediaGroupId ? await claimMediaGroup(from.id, mediaGroupId) : true;
    const session = await getSession(from.id);

    if (!wonLock) {
      if (model) {
        const baseIds = !session.modelKey || session.modelKey === model.key ? session.sofaFileIds : [];
        const merged = mergeSofaFileIds(baseIds, [fileId]);
        if (merged.length > (baseIds || []).length) {
          await setSession(from.id, {
            ...session,
            modelKey: model.key,
            sofaFileIds: merged,
            lastMediaGroupId: mediaGroupId,
          });
        }
      }
      return;
    }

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
      const wonLock = await claimMediaGroup(from.id, mediaGroupId);
      if (!wonLock) return;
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
    if (!isAdmin) {
      const phone = await getUserPhone(from.id);
      if (!phone) {
        await setSession(from.id, { ...session, pending_room_file_id: roomFileId });
        await api.sendMessage({
          chat_id: chat.id,
          text: 'برای دریافت پیش‌نمایش رایگان مبل در اتاق خودت، لطفاً شماره‌ی تماست رو با دکمه‌ی زیر به اشتراک بذار 👇',
          reply_markup: contactRequestKeyboard(),
        });
        return;
      }
      const override = await getUserDailyLimitOverride(from.id);
      const globalLimit = await getDailyRenderLimit();
      const effectiveLimit = override !== null ? override : globalLimit;
      if (effectiveLimit > 0) {
        const usedToday = await getUserTodayRenderCount(from.id);
        if (usedToday >= effectiveLimit) {
          await api.sendMessage({
            chat_id: chat.id,
            text: `سقف مصرف روزانه‌ی شما (${effectiveLimit} رندر) به پایان رسیده است 🙏 فردا دوباره امتحان کن یا با مشاورمون @moble_helen_admin2 هماهنگ کن.`,
          });
          return;
        }
      }
    }
    const job = await queueAndDispatchRender({
      userTgId: from.id,
      chatId: chat.id,
      model,
      sofaFileIds: session.sofaFileIds || [],
      roomFileId,
      provider,
      isAdmin,
    });
    await setUserState(from.id, 'idle');
    await clearSession(from.id);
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

  // ---- model name / code typed as text, or sales question
  if (text && !text.startsWith('/') && text.length >= 2) {
    const model = findByText(text);
    if (!model) {
      const provider = await getActiveChatProvider();
      if (provider) {
        const rate = await getExchangeRate();
        const salesConfig = await getSalesConfig();
        const sales = await askSalesAgent({
          provider,
          question: text,
          catalogModels: uniqueModels(),
          dollarRate: rate,
          salesConfig,
          fetchImpl: fetch,
        });
        if (sales.ok && sales.reply) {
          await api.sendMessage({ chat_id: chat.id, text: sales.reply });
          return;
        }
        const humanFallback = 'الان پیام‌تون درست به دستم نرسید؛ لطفاً یک بار دیگه بفرستید تا دقیق راهنمایی‌تون کنم 🙏';
        await api.sendMessage({
          chat_id: chat.id,
          text: isAdmin && sales.error
            ? `${humanFallback}\n\nجزئیات فنی [sales_agent]: ${sales.error}`
            : humanFallback,
        });
        return;
      }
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

async function confirmModel(chatId, tgId, model, sofaFileIds, mediaGroupId = null, sendSamplePhoto = false) {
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
  const cardText = formatModelCard(model, rate);
  if (sendSamplePhoto) {
    try {
      await api.sendPhoto({
        chat_id: chatId,
        photo: resolveProductPhotoUrl(model),
        caption: cardText.slice(0, 1024),
        parse_mode: 'HTML',
      });
    } catch {
      await api.sendMessage({
        chat_id: chatId,
        text: cardText,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      });
    }
  } else {
    await api.sendMessage({
      chat_id: chatId,
      text: cardText,
      parse_mode: 'HTML',
      disable_web_page_preview: true,
    });
  }
  await api.sendMessage({ chat_id: chatId, text: TEXTS.askRoom(model.nameFa), parse_mode: 'HTML' });
}

export async function sendAdminPanel(chatId) {
  const provider = await getActiveProvider();
  const chatProvider = await getActiveChatProvider();
  const rate = await getExchangeRate();
  const rateText = rate ? `${rate.toLocaleString('en-US')} تومان` : 'تنظیم نشده';
  let manusLine = '';
  if (provider && provider.kind === 'manus') {
    const pool = manusKeyPool(await listProviders());
    const nowSec = Math.floor(Date.now() / 1000);
    const exhausted = {};
    let exhaustedUntil = '';
    for (const p of pool) {
      exhausted[p.id] = await getManusKeyExhausted(p.id);
      if (exhausted[p.id] > nowSec) exhaustedUntil = formatTehranClock(exhausted[p.id]);
    }
    const usable = usableKeys(pool, exhausted, nowSec).length;
    if (pool.length) {
      manusLine = `کلیدهای مانوس: ${usable} از ${pool.length} آماده${usable < pool.length ? ` (بقیه تا ساعت ${exhaustedUntil})` : ''}\n`;
    }
  }
  await api.sendMessage({
    chat_id: chatId,
    text:
      `پنل ادمین ⚙️\n\n` +
      `🎨 ارائه‌دهنده‌ی عکس: ${provider ? `${provider.name} (${provider.model})` : '—'}\n` +
      `💬 ارائه‌دهنده‌ی چت (فروشنده): ${chatProvider ? `${chatProvider.name} (${chatProvider.model})` : '—'}\n` +
      manusLine +
      `نرخ دلار: ${rateText}`,
    reply_markup: adminKeyboard(provider),
  });
}
