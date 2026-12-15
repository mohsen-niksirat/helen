import { api, fetch } from 'sdk';
import {
  getOrCreateUser,
  setUserState,
  getSession,
  setSession,
  getProviderDraft,
  setProviderDraft,
  clearProviderDraft,
  listProviders,
  listProvidersByRole,
  getActiveProvider,
  setActiveProvider,
  getActiveChatProvider,
  setActiveChatProvider,
  saveProvider,
  removeProvider,
  removeProviderFromRole,
  moveProviderUp,
  toggleProviderRole,
  getExchangeRate,
  getSalesConfig,
  getAllModels,
  addCustomModel,
  getCustomCodedItems,
  addCustomCodedItems,
  getExtraAdmins,
  removeExtraAdmin,
  isAdminUser,
  getKeyPolicy,
  setKeyPolicy,
  getBotStats,
  getDailyRenderLimit,
  getMaxConcurrentRenders,
  countActiveDispatchedJobs,
  getQueuePosition,
  getUserActiveJob,
  getJobById,
  listRecentLogs,
  getManusTaskProvider,
  getManusKeyExhausted,
  ADMIN_ID,
} from '../lib/db.js';
import { uniqueModels, itemsForModel, resolveProductPhotoUrl } from '../lib/catalog.js';
import {
  PRESETS,
  createProviderDraft,
  suggestedModelsForPreset,
  maskKey,
  hasProviderRole,
  validateProvider,
  testProvider,
  providerSummary,
} from '../lib/providers.js';
import { manusKeyPool, usableKeys, formatTehranClock } from '../lib/rotation.js';
import { queueAndDispatchRender, dispatchExistingJobToWorker } from '../lib/renderDispatch.js';
import { TEXTS } from '../lib/texts.js';
import { formatWelcome, formatModelCard, formatContact } from '../lib/formatters.js';
import {
  mainMenuKeyboard,
  modelsListKeyboard,
  modelCardNavKeyboard,
  channelPublishListKeyboard,
  adminKeyboard,
  contactKeyboard,
  backToAdminKeyboard,
} from '../lib/keyboards.js';

export default async function (query) {
  if (!query || !query.data) return;
  const data = query.data;
  const from = query.from;
  const message = query.message;
  if (!message || !message.chat) return;
  const chatId = message.chat.id;
  const messageId = message.message_id;

  const toastPrefixes = ['admin_use:', 'admin_use_img:', 'admin_use_chat:', 'admin_up:', 'admin_del_role:', 'admin_tog:', 'admin_del:', 'admin_del_adm:', 'ch_pub:', 'q_pos:'];
  const answer = async (text = '') => {
    try {
      await api.answerCallbackQuery(
        text ? { callback_query_id: query.id, text } : { callback_query_id: query.id },
      );
    } catch {}
  };
  if (!toastPrefixes.some((p) => data.startsWith(p))) {
    await answer();
  }

  const { user } = await getOrCreateUser(from);
  const isAdmin = user.isAdmin || (await isAdminUser(from.id));

  if (data === 'noop') return;

  const edit = async (text, replyMarkup, parseMode = 'HTML') => {
    try {
      await api.editMessageText({
        chat_id: chatId, message_id: messageId, text,
        parse_mode: parseMode, reply_markup: replyMarkup,
        disable_web_page_preview: true,
      });
    } catch {
      await api.sendMessage({ chat_id: chatId, text, parse_mode: parseMode, reply_markup: replyMarkup });
    }
  };

  if (data === 'm:menu') {
    await setUserState(from.id, 'idle');
    await edit(formatWelcome(from.first_name), mainMenuKeyboard(isAdmin));
    return;
  }
  if (data === 'm:models') {
    const allModels = await getAllModels();
    const totalPages = Math.max(1, Math.ceil(allModels.length / 10));
    await edit(
      `مدل‌های مبل هلن (صفحه 1 از ${totalPages}) — یکی رو انتخاب کن 👇`,
      modelsListKeyboard(allModels, 0),
    );
    return;
  }
  if (data.startsWith('models_page:')) {
    const allModels = await getAllModels();
    const totalPages = Math.max(1, Math.ceil(allModels.length / 10));
    const reqPage = Number(data.split(':')[1]) || 0;
    const safePage = Math.max(0, Math.min(reqPage, totalPages - 1));
    await edit(
      `مدل‌های مبل هلن (صفحه ${safePage + 1} از ${totalPages}) — یکی رو انتخاب کن 👇`,
      modelsListKeyboard(allModels, safePage),
    );
    return;
  }
  if (data === 'm:help') {
    await edit(TEXTS.help, mainMenuKeyboard(isAdmin));
    return;
  }
  if (data === 'm:admin') {
    if (!isAdmin) {
      await edit(TEXTS.adminDenied, mainMenuKeyboard(false));
      return;
    }
    await edit(await adminPanelText(), adminKeyboard(await getActiveProvider()));
    return;
  }

  // ---- model selection
  if (data.startsWith('model:') || data.startsWith('model_m:') || data.startsWith('model_idx:')) {
    const allModels = await getAllModels();
    const target = data.split(':')[1];
    let idx = -1;
    if (data.startsWith('model_idx:')) {
      idx = Number(target);
    } else if (data.startsWith('model_m:')) {
      idx = allModels.findIndex((m) => String(m.telegramMessageId || m.firstId) === target);
      if (idx === -1) idx = Number(target);
    } else {
      idx = allModels.findIndex((m) => m.key === target);
    }
    const model = allModels[idx];
    if (!model) return;
    const prev = await getSession(from.id);
    const defaultSofaIds = Array.isArray(model.sofaFileIds) ? model.sofaFileIds : [];
    await setSession(from.id, {
      modelKey: model.key,
      sofaFileIds: prev.modelKey === model.key ? (prev.sofaFileIds || defaultSofaIds) : defaultSofaIds,
      roomFileId: null,
    });
    await setUserState(from.id, 'awaiting_room');
    const rate = await getExchangeRate();
    await edit(formatModelCard(model, rate), modelCardNavKeyboard(idx, allModels.length, 10));
    const sampleMid = model.telegramMessageId || model.firstId || (model.messageIds && model.messageIds[0]);
    if (sampleMid) {
      try {
        await api.copyMessage({
          chat_id: chatId,
          from_chat_id: '@moble_helen',
          message_id: sampleMid,
        });
      } catch {
        await api.forwardMessage({
          chat_id: chatId,
          from_chat_id: '@moble_helen',
          message_id: sampleMid,
        }).catch(() => {});
      }
    }
    await api.sendMessage({ chat_id: chatId, text: TEXTS.askRoom(model.nameFa), parse_mode: 'HTML' });
    return;
  }

  // ---- render again (from a finished job)
  if (data.startsWith('again:')) {
    const [, jobIdStr, manusTaskId] = data.split(':');
    const jobId = Number(jobIdStr);
    const old = await getJobById(jobId);
    if (!old || old.userTgId !== from.id) return;
    const busy = await getUserActiveJob(from.id);
    if (busy) {
      await api.sendMessage({ chat_id: chatId, text: TEXTS.renderBusy });
      return;
    }
    const provider = await getActiveProvider();
    if (!provider) {
      await api.sendMessage({ chat_id: chatId, text: TEXTS.noProvider });
      return;
    }
    const model = uniqueModels().find((m) => m.key === old.modelKey) || {
      key: old.modelKey,
      nameFa: old.modelName || old.modelKey,
    };
    // Continue the same Manus chat → reuse the account that created it.
    const manusProviderId = await getManusTaskProvider(jobId);
    await queueAndDispatchRender({
      userTgId: from.id,
      chatId,
      model,
      sofaFileIds: old.sofaFileIds || [],
      roomFileId: old.roomFileId,
      provider,
      isAdmin,
      manusTaskId: manusTaskId || null,
      manusProviderId: manusProviderId || null,
    });
    return;
  }

  if (data.startsWith('q_pos:')) {
    const jobId = Number(data.split(':')[1]);
    const job = await getJobById(jobId);
    if (!job || job.userTgId !== from.id) {
      await answer('سفارش پیدا نشد.');
      return;
    }
    if (job.status !== 'pending') {
      await answer('این رندر قبلاً پردازش شده است.');
      return;
    }
    const activeCount = await countActiveDispatchedJobs();
    const maxConc = await getMaxConcurrentRenders();
    if (activeCount < maxConc) {
      const provider = await getActiveProvider();
      if (!provider) {
        await answer('ارائه‌دهنده تنظیم نشده.');
        return;
      }
      const allModels = await getAllModels();
      const model = allModels.find((m) => m.key === job.modelKey) || {
        key: job.modelKey,
        nameFa: job.modelName || job.modelKey,
      };
      await answer('نوبت شما رسید! در حال شروع رندر… 🎨');
      await edit(TEXTS.renderQueuedFast, { inline_keyboard: [] });
      await dispatchExistingJobToWorker({
        jobId: job.id,
        chatId,
        model,
        sofaFileIds: job.sofaFileIds || [],
        roomFileId: job.roomFileId,
        provider,
        statusMsgId: messageId,
        isAdmin,
      });
    } else {
      const pos = await getQueuePosition(job.id);
      await answer(`هنوز نفر ${pos} در صف هستید.`);
      await edit(`⏳ صف رندر شلوغه! شما نفر ${pos} در صف هستید.`, {
        inline_keyboard: [[{ text: '🔄 بروزرسانی صف', callback_data: `q_pos:${job.id}` }]],
      });
    }
    return;
  }

  if (data.startsWith('contact:')) {
    const model = uniqueModels().find((m) => m.key === data.split(':')[1]);
    await api.sendMessage({
      chat_id: chatId,
      text: formatContact(model ? model.nameFa : ''),
      parse_mode: 'HTML',
      reply_markup: contactKeyboard(),
    });
    return;
  }

  // ---- admin-only callbacks below
  if (!isAdmin) return;

  if (data === 'admin:add') {
    await edit(
      'این کلید برای کدام بخش اضافه شود؟',
      {
        inline_keyboard: [
          [{ text: '🎨 تولید عکس', callback_data: 'admin_add_role:image' }],
          [{ text: '💬 چت فروشنده', callback_data: 'admin_add_role:chat' }],
          [{ text: '🎨💬 هر دو', callback_data: 'admin_add_role:both' }],
          [{ text: '⬅️ بازگشت', callback_data: 'm:admin' }],
        ],
      },
    );
    return;
  }

  if (data.startsWith('admin_add_role:') || data.startsWith('admin_add_direct:')) {
    const roleChoice = data.split(':')[1];
    const roles = roleChoice === 'image' ? ['image'] : roleChoice === 'chat' ? ['chat'] : ['image', 'chat'];
    await setProviderDraft(from.id, { roles });
    const rows = Object.entries(PRESETS).map(([id, p]) => [
      { text: `${p.name} — ${p.hint}`, callback_data: `preset:${id}` },
    ]);
    rows.push([{ text: '⬅️ بازگشت', callback_data: data.startsWith('admin_add_direct:') ? (roleChoice === 'chat' ? 'admin:list_chat' : 'admin:list_img') : 'admin:add' }]);
    await edit(
      'کدوم ارائه‌دهنده رو اضافه کنم؟\nپیش‌فرض‌ها فقط کلید می‌خوان؛ کاستوم هر سه فیلد رو می‌خواد.',
      { inline_keyboard: rows },
    );
    return;
  }

  if (data.startsWith('preset:')) {
    const presetId = data.split(':')[1];
    const preset = PRESETS[presetId];
    const prevDraft = await getProviderDraft(from.id);
    const roles = Array.isArray(prevDraft?.roles) && prevDraft.roles.length ? prevDraft.roles : ['image', 'chat'];
    const draft = createProviderDraft(presetId, undefined, roles);
    if (!preset || !draft) return;
    await setProviderDraft(from.id, draft);
    await setUserState(from.id, 'admin_provider_base');
    if (presetId === 'custom') {
      await edit(
        'Base URL ارائه‌دهنده را بفرست.\nمثلاً: https://api.example.com/v1',
        { inline_keyboard: [[{ text: '❌ لغو', callback_data: 'admin:cancel' }]] },
      );
    } else {
      await edit(
        `ارائه‌دهنده: ${preset.name}\nBase URL پیش‌فرض: ${draft.baseUrl}\nمدل پیش‌فرض: ${draft.model}\n\n` +
          `اگه همین‌ها خوبه، «همین» رو بزن؛ وگرنه Base URL جدید رو بفرست.`,
        { inline_keyboard: [[{ text: '✅ همین', callback_data: 'keep_base' }]] },
      );
    }
    return;
  }

  if (data === 'keep_base') {
    const draft = await getProviderDraft(from.id);
    if (!draft) {
      await setUserState(from.id, 'idle');
      await edit('پیش‌نویس منقضی شده؛ دوباره از پنل ادمین شروع کن.', backToAdminKeyboard());
      return;
    }
    await setUserState(from.id, 'admin_provider_model');
    const suggestions = suggestedModelsForPreset(draft.preset, draft.roles);
    const rows = suggestions.map((m, idx) => [
      { text: `✨ ${m}`, callback_data: `pick_model:${idx}` },
    ]);
    rows.push([
      { text: '✅ همین', callback_data: 'keep_model' },
      { text: '❌ لغو', callback_data: 'admin:cancel' },
    ]);
    await edit(
      `مدل را انتخاب کن یا دستی بفرست (پیش‌فرض: ${draft.model || '—'}):`,
      { inline_keyboard: rows },
    );
    return;
  }

  if (data.startsWith('pick_model:')) {
    const draft = await getProviderDraft(from.id);
    if (!draft) {
      await setUserState(from.id, 'idle');
      await edit('پیش‌نویس منقضی شده؛ دوباره از پنل ادمین شروع کن.', backToAdminKeyboard());
      return;
    }
    const idx = Number(data.split(':')[1]);
    const suggestions = suggestedModelsForPreset(draft.preset, draft.roles);
    const chosen = suggestions[idx];
    if (chosen) {
      draft.model = chosen;
      await setProviderDraft(from.id, draft);
    }
    await setUserState(from.id, 'admin_provider_key');
    await edit(
      `مدل انتخاب شد: ${draft.model}\n\nحالا کلید API را بفرست 🔑\nپیام تو بعد از خواندن حذف می‌شود و کلید هیچ‌جا نمایش داده نمی‌شود.`,
      { inline_keyboard: [[{ text: '❌ لغو', callback_data: 'admin:cancel' }]] },
    );
    return;
  }

  if (data === 'keep_model') {
    const draft = await getProviderDraft(from.id);
    if (!draft) {
      await setUserState(from.id, 'idle');
      await edit('پیش‌نویس منقضی شده؛ دوباره از پنل ادمین شروع کن.', backToAdminKeyboard());
      return;
    }
    await setUserState(from.id, 'admin_provider_key');
    await edit(
      'حالا کلید API را بفرست 🔑\nپیام تو بعد از خواندن حذف می‌شود و کلید هیچ‌جا نمایش داده نمی‌شود.',
      { inline_keyboard: [[{ text: '❌ لغو', callback_data: 'admin:cancel' }]] },
    );
    return;
  }

  if (data === 'admin:test_save' || data === 'admin:save_anyway') {
    const draft = await getProviderDraft(from.id);
    if (!draft) {
      await edit('چیزی برای ذخیره نیست.', backToAdminKeyboard());
      return;
    }
    const roles = Array.isArray(draft.roles) && draft.roles.length ? draft.roles : ['image', 'chat'];
    const cfg = {
      id: draft.id, name: draft.name, kind: draft.kind,
      baseUrl: draft.baseUrl, model: draft.model, apiKey: draft.apiKey,
      roles,
      createdAt: Math.floor(Date.now() / 1000),
    };
    const err = validateProvider(cfg);
    if (err) {
      await edit(`❌ ${err}`, backToAdminKeyboard());
      return;
    }
    if (data === 'admin:test_save') {
      await edit('در حال تست اتصال… ⏳', { inline_keyboard: [] });
      const res = await testProvider(cfg, fetch);
      if (!res.ok) {
        await edit(
          `❌ تست ناموفق بود: ${res.msg}\nمی‌خوای با همین تنظیمات ذخیره‌اش کنم یا اصلاحش کنی؟`,
          {
            inline_keyboard: [
              [{ text: '💾 همین‌طور ذخیره کن', callback_data: 'admin:save_anyway' }],
              [{ text: '❌ لغو', callback_data: 'admin:cancel' }],
            ],
          },
        );
        return;
      }
    }
    await saveProvider(cfg);
    if (roles.includes('image')) await setActiveProvider(cfg.id);
    if (roles.includes('chat')) await setActiveChatProvider(cfg.id);
    await clearProviderDraft(from.id);
    await setUserState(from.id, 'idle');
    await edit(
      `✅ ذخیره و فعال شد:\n\n${providerSummary(cfg)}` +
        (cfg.kind === 'manus'
          ? `\n\n🔑 کلید به استخر مانوس اضافه شد — به ترتیب از بالا استفاده می‌شود و بعد از پرشدن سهمیه، کلید بعدی ادامه می‌دهد.`
          : ''),
      adminKeyboard(cfg),
    );
    return;
  }

  if (data === 'admin:cancel') {
    await clearProviderDraft(from.id);
    await setUserState(from.id, 'idle');
    await edit(await adminPanelText(), adminKeyboard(await getActiveProvider()));
    return;
  }

  if (data === 'admin:list') {
    await edit(
      'کدام بخش را مدیریت می‌کنی؟',
      {
        inline_keyboard: [
          [{ text: '🎨 کلیدهای تولید عکس', callback_data: 'admin:list_img' }],
          [{ text: '💬 کلیدهای چت فروشنده', callback_data: 'admin:list_chat' }],
          [{ text: '🔑 همه‌ی کلیدها (تغییر بخش)', callback_data: 'admin:list_all' }],
          [{ text: '⬅️ بازگشت', callback_data: 'm:admin' }],
        ],
      },
    );
    return;
  }

  const renderRoleList = async (role) => {
    const providers = await listProvidersByRole(role);
    const activeId = role === 'image'
      ? (await getActiveProvider())?.id
      : (await getActiveChatProvider())?.id;
    const policy = await getKeyPolicy(role);
    const policyLabel = policy === 'rotate' ? '🔀 چرخشی' : '🔄 اول به آخر';
    const title = role === 'image' ? '🎨 کلیدهای تولید عکس' : '💬 کلیدهای چت فروشنده';
    const actionRows = [
      [{ text: '➕ افزودن کلید به این بخش', callback_data: `admin_add_direct:${role}` }],
      [{ text: `سیاست: ${policyLabel}`, callback_data: `admin_pol:${role}` }],
    ];
    if (providers.length === 0) {
      await edit(`${title}\nسیاست فعلی: ${policyLabel}\n\nهنوز کلیدی برای این بخش اضافه نشده.`, {
        inline_keyboard: [...actionRows, [{ text: '⬅️ بازگشت', callback_data: 'admin:list' }]],
      });
      return;
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const lines = [];
    const rows = [];
    for (const p of providers) {
      const ex = role === 'image' && p.kind === 'manus' ? await getManusKeyExhausted(p.id) : 0;
      const drained = ex > nowSec;
      lines.push(
        `• ${p.name} — ${p.model} — ${maskKey(p.apiKey)}` +
          (drained ? ` ⏸ تا ساعت ${formatTehranClock(ex)}` : '') +
          (p.id === activeId ? ' ✅ فعال' : ''),
      );
      rows.push([
        {
          text: `${p.id === activeId ? '✅ ' : ''}${p.name} (${maskKey(p.apiKey)})${drained ? ' ⏸' : ''}`,
          callback_data: role === 'image' ? `admin_use:${p.id}` : `admin_use_chat:${p.id}`,
        },
        { text: '⬆️ اولویت', callback_data: `admin_up:${role}:${p.id}` },
        { text: '🗑 حذف', callback_data: `admin_del_role:${role}:${p.id}` },
      ]);
    }
    rows.push(...actionRows, [{ text: '⬅️ بازگشت', callback_data: 'admin:list' }]);
    await edit(`${title}\nسیاست فعلی: ${policyLabel}\n\n` + lines.join('\n'), { inline_keyboard: rows });
  };

  if (data.startsWith('admin_pol:')) {
    const role = data.split(':')[1] === 'chat' ? 'chat' : 'image';
    const cur = await getKeyPolicy(role);
    const next = await setKeyPolicy(role, cur === 'drain' ? 'rotate' : 'drain');
    await answer(next === 'rotate' ? 'سیاست روی چرخشی تنظیم شد 🔀' : 'سیاست روی اول به آخر تنظیم شد 🔄');
    await renderRoleList(role);
    return;
  }

  const renderAllList = async () => {
    const providers = await listProviders();
    if (providers.length === 0) {
      await edit('🔑 همه‌ی کلیدها\n\nهنوز ارائه‌دهنده‌ای اضافه نشده.', {
        inline_keyboard: [[{ text: '⬅️ بازگشت', callback_data: 'admin:list' }]],
      });
      return;
    }
    const lines = [];
    const rows = [];
    for (const p of providers) {
      const hasImg = hasProviderRole(p, 'image');
      const hasChat = hasProviderRole(p, 'chat');
      lines.push(`• ${p.name} — ${p.model} — ${maskKey(p.apiKey)}`);
      rows.push([
        { text: `🎨 عکس ${hasImg ? '✅' : '❌'}`, callback_data: `admin_tog:image:${p.id}` },
        { text: `💬 چت ${hasChat ? '✅' : '❌'}`, callback_data: `admin_tog:chat:${p.id}` },
        { text: '🗑', callback_data: `admin_del:${p.id}` },
      ]);
    }
    rows.push([{ text: '⬅️ بازگشت', callback_data: 'admin:list' }]);
    await edit('🔑 همه‌ی کلیدها (تغییر بخش):\n' + lines.join('\n'), { inline_keyboard: rows });
  };

  if (data === 'admin:list_img') {
    await renderRoleList('image');
    return;
  }

  if (data === 'admin:list_chat') {
    await renderRoleList('chat');
    return;
  }

  if (data === 'admin:list_all') {
    await renderAllList();
    return;
  }

  if (data.startsWith('admin_up:')) {
    const [, role, id] = data.split(':');
    const r = role === 'chat' ? 'chat' : 'image';
    await moveProviderUp(id, r);
    await answer('اولویت بروزرسانی شد ⬆️');
    await renderRoleList(r);
    return;
  }

  if (data.startsWith('admin_del_role:')) {
    const [, role, id] = data.split(':');
    const r = role === 'chat' ? 'chat' : 'image';
    await removeProviderFromRole(id, r);
    await answer('از این بخش حذف شد 🗑');
    await renderRoleList(r);
    return;
  }

  if (data.startsWith('admin_tog:')) {
    const [, role, id] = data.split(':');
    const r = role === 'chat' ? 'chat' : 'image';
    await toggleProviderRole(id, r);
    await answer('تغییر بخش ذخیره شد ✅');
    await renderAllList();
    return;
  }

  if (data.startsWith('admin_use:') || data.startsWith('admin_use_img:')) {
    const ok = await setActiveProvider(data.split(':')[1]);
    await answer(ok ? 'ارائه‌دهنده‌ی عکس فعال شد 🎨✅' : 'پیدا نشد.');
    await renderRoleList('image');
    return;
  }

  if (data.startsWith('admin_use_chat:')) {
    const ok = await setActiveChatProvider(data.split(':')[1]);
    await answer(ok ? 'ارائه‌دهنده‌ی چت فعال شد 💬✅' : 'پیدا نشد.');
    await renderRoleList('chat');
    return;
  }

  if (data.startsWith('admin_del:')) {
    await removeProvider(data.split(':')[1]);
    await answer('ارائه‌دهنده حذف شد 🗑');
    await renderAllList();
    return;
  }

  if (data === 'admin:sales_cfg') {
    const cfg = await getSalesConfig();
    const notesPreview = cfg.salesNotes ? cfg.salesNotes : '(خالی)';
    await edit(
      `🧠 حافظه و تنظیمات فروش:\n\n` +
        `🏷 حداکثر تخفیف مجاز: ${cfg.maxDiscountPercent > 0 ? `${cfg.maxDiscountPercent}٪` : 'تنظیم نشده (۰٪)'}\n` +
        `📝 حافظه فروشگاه:\n${notesPreview}`,
      {
        inline_keyboard: [
          [{ text: '🏷 تنظیم حداکثر تخفیف (%)', callback_data: 'admin:set_discount' }],
          [{ text: '📝 افزودن/ویرایش حافظه فروشگاه', callback_data: 'admin:set_notes' }],
          [{ text: '⬅️ بازگشت', callback_data: 'm:admin' }],
        ],
      },
    );
    return;
  }

  if (data === 'admin:set_discount') {
    await setUserState(from.id, 'admin_sales_discount');
    await edit(
      'حداکثر درصد تخفیف مجاز برای فروشنده را بفرست (عدد بین ۰ تا ۵۰، مثلاً ۱۰).\nبرای غیرفعال کردن، ۰ بفرست.',
      { inline_keyboard: [[{ text: '❌ لغو', callback_data: 'admin:cancel' }]] },
    );
    return;
  }

  if (data === 'admin:set_notes') {
    await setUserState(from.id, 'admin_sales_notes');
    await edit(
      'توضیحات، قوانین یا نکات فروشگاه را برای حافظه فروشنده بفرست.\nبرای پاک کردن حافظه، «0» یا «-» بفرست.',
      { inline_keyboard: [[{ text: '❌ لغو', callback_data: 'admin:cancel' }]] },
    );
    return;
  }

  const renderAdminsList = async () => {
    const extras = await getExtraAdmins();
    const lines = [`• ${ADMIN_ID} (ادمین اصلی 🔒)`];
    const rows = [];
    for (const id of extras) {
      lines.push(`• ${id}`);
      rows.push([{ text: `🗑 حذف ${id}`, callback_data: `admin_del_adm:${id}` }]);
    }
    rows.push([{ text: '➕ افزودن ادمین جدید', callback_data: 'admin:add_adm' }]);
    rows.push([{ text: '⬅️ بازگشت', callback_data: 'm:admin' }]);
    await edit(`👥 مدیریت ادمین‌ها:\n\n${lines.join('\n')}`, { inline_keyboard: rows });
  };

  if (data === 'admin:admins') {
    await renderAdminsList();
    return;
  }

  if (data === 'admin:add_adm') {
    await setUserState(from.id, 'admin_add_adm');
    await edit(
      'آیدی عددی تلگرام ادمین جدید را بفرست (مثلاً 123456789).',
      { inline_keyboard: [[{ text: '❌ لغو', callback_data: 'admin:cancel' }]] },
    );
    return;
  }

  if (data.startsWith('admin_del_adm:')) {
    const id = Number(data.split(':')[1]);
    const removed = await removeExtraAdmin(id);
    await answer(removed ? 'ادمین حذف شد 🗑' : 'امکان حذف نیست.');
    await renderAdminsList();
    return;
  }

  if (data === 'admin:new_post') {
    const prev = await getSession(from.id);
    await setSession(from.id, { ...prev, new_post_draft: null });
    await setUserState(from.id, 'admin_new_post_name');
    await edit(
      '➕ ساخت پست جدید کانال\n\nنام مدل جدید را بفرست (مثلاً: مهراگین ۱۴۰۵):',
      { inline_keyboard: [[{ text: '❌ لغو', callback_data: 'admin:cancel' }]] },
    );
    return;
  }

  if (data === 'admin:new_post_done') {
    const session = await getSession(from.id);
    const draft = session?.new_post_draft;
    if (!draft || !draft.nameFa || !Array.isArray(draft.items) || draft.items.length === 0) {
      await answer('حداقل یک عکس بفرست!');
      return;
    }
    const parentKey = `c-${Date.now().toString(36)}`;
    const catCounts = {};
    const codedItems = draft.items.map((it) => {
      catCounts[it.category] = (catCounts[it.category] || 0) + 1;
      const suffix = catCounts[it.category] > 1 ? String(catCounts[it.category]) : '';
      return {
        code: `${parentKey}-${it.category}${suffix}`,
        parentKey,
        nameFa: it.caption ? `${draft.nameFa} — ${it.caption.slice(0, 30)}` : draft.nameFa,
        category: it.category,
        priceM: it.priceM || null,
        fileId: it.fileId,
        buttonText: it.buttonText,
      };
    });
    const firstSofa = codedItems.find((it) => it.category === 'sofa') || codedItems[0];
    await addCustomModel({
      key: parentKey,
      nameFa: draft.nameFa,
      messageIds: [],
      prices: firstSofa.priceM ? { set: firstSofa.priceM } : {},
      caption: draft.items.map((it) => it.caption).filter(Boolean).join(' — ').slice(0, 220),
      fileId: firstSofa.fileId,
      sofaFileIds: codedItems.map((it) => it.fileId).slice(0, 3),
      firstId: Math.floor(Date.now() / 1000),
    });
    await addCustomCodedItems(codedItems);
    await setSession(from.id, { ...session, new_post_draft: null });
    await setUserState(from.id, 'idle');
    await edit(
      `✅ مدل «${draft.nameFa}» با ${codedItems.length} قلم کدگذاری و ثبت شد!`,
      {
        inline_keyboard: [
          [{ text: '📣 ارسال به کانال الان', callback_data: `ch_pub_key:${parentKey}` }],
          [{ text: '⬅️ بازگشت', callback_data: 'm:admin' }],
        ],
      },
    );
    return;
  }

  if (data === 'admin:post_ch' || data.startsWith('ch_page:')) {
    const customCoded = await getCustomCodedItems();
    const pubModels = (await getAllModels())
      .map((m) => ({ ...m, _itemCount: itemsForModel(m.key, customCoded).length }))
      .filter((m) => m._itemCount > 0);
    const totalPages = Math.max(1, Math.ceil(pubModels.length / 10));
    const reqPage = data.startsWith('ch_page:') ? (Number(data.split(':')[1]) || 0) : 0;
    const safePage = Math.max(0, Math.min(reqPage, totalPages - 1));
    await edit(
      `📣 ارسال پست به کانال @aaaabbbccccccdd (صفحه ${safePage + 1} از ${totalPages}):`,
      channelPublishListKeyboard(pubModels, safePage, 10),
    );
    return;
  }

  if (data.startsWith('ch_pub:') || data.startsWith('ch_pub_key:')) {
    const customCoded = await getCustomCodedItems();
    const allModels = await getAllModels();
    let model = null;
    if (data.startsWith('ch_pub_key:')) {
      const key = data.split(':')[1];
      model = allModels.find((m) => m.key === key);
    } else {
      const idx = Number(data.split(':')[1]);
      const pubModels = allModels.filter((m) => itemsForModel(m.key, customCoded).length > 0);
      model = pubModels[idx];
    }
    if (!model) {
      await answer('مدل پیدا نشد.');
      return;
    }
    const coded = itemsForModel(model.key, customCoded);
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
    const rate = await getExchangeRate();
    const cardText = formatModelCard(model, rate);
    const targetChannel = '@aaaabbbccccccdd';
    const photos = [...new Set([
      ...coded.map((it) => it.fileId || it.refPhotoUrl).filter(Boolean),
      resolveProductPhotoUrl(model),
    ])].slice(0, 10);
    try {
      let sentAlbum = false;
      if (photos.length >= 2) {
        try {
          await api.sendMediaGroup({
            chat_id: targetChannel,
            media: photos.map((url) => ({ type: 'photo', media: url })),
          });
          await api.sendMessage({
            chat_id: targetChannel,
            text: cardText,
            parse_mode: 'HTML',
            disable_web_page_preview: true,
            reply_markup: replyMarkup,
          });
          sentAlbum = true;
        } catch {}
      }
      if (!sentAlbum) {
        try {
          await api.sendPhoto({
            chat_id: targetChannel,
            photo: resolveProductPhotoUrl(model),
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
      }
      await answer('✅ در کانال منتشر شد');
    } catch {
      await answer('❌ خطا در ارسال به کانال');
    }
    return;
  }

  if (data === 'admin:sync_post') {
    await setUserState(from.id, 'admin_sync_post');
    await edit(
      '📢 همگام‌سازی پست کانال:\n\nپست جدید را از کانال @moble_helen به اینجا فوروارد کن تا به ربات (و در صورت تنظیم گیت‌هاب، به وب‌سایت) اضافه شود.',
      { inline_keyboard: [[{ text: '❌ لغو', callback_data: 'admin:cancel' }]] },
    );
    return;
  }

  if (data === 'admin:stats') {
    const s = await getBotStats();
    const imgInfo = s.activeImg ? `${s.activeImg.name} (${maskKey(s.activeImg.apiKey)})` : '—';
    const chatInfo = s.activeChat ? `${s.activeChat.name} (${maskKey(s.activeChat.apiKey)})` : '—';
    await edit(
      `📊 آمار ربات مبل هلن:\n\n` +
        `👤 کاربران: ${s.usersCount}\n` +
        `🎨 کل رندرها: ${s.jobsTotal} (✅ ${s.jobsDone} | ⏳ ${s.jobsActive} | ❌ ${s.jobsFailed})\n` +
        `🧾 لاگ درخواست‌ها: ${s.logsCount}\n\n` +
        `🔑 کلیدهای عکس: ${s.imgProvidersCount} (فعال: ${imgInfo})\n` +
        `💬 کلیدهای چت: ${s.chatProvidersCount} (فعال: ${chatInfo})`,
      {
        inline_keyboard: [
          [{ text: '🔄 بروزرسانی', callback_data: 'admin:stats' }],
          [{ text: '⬅️ بازگشت', callback_data: 'm:admin' }],
        ],
      },
    );
    return;
  }

  if (data === 'admin:limits') {
    const daily = await getDailyRenderLimit();
    const conc = await getMaxConcurrentRenders();
    await edit(
      `⏱ سقف مصرف روزانه و صف:\n\n` +
        `• سقف روزانه هر کاربر: ${daily > 0 ? `${daily} رندر` : 'نامحدود (۰)'}\n` +
        `• حداکثر رندر همزمان: ${conc}`,
      {
        inline_keyboard: [
          [{ text: '🔢 تغییر سقف روزانه عمومی', callback_data: 'admin:set_daily_limit' }],
          [{ text: '👤 تغییر سقف کاربر خاص', callback_data: 'admin:set_user_limit' }],
          [{ text: '⚡ تغییر سقف همزمانی صف', callback_data: 'admin:set_conc_limit' }],
          [{ text: '⬅️ بازگشت', callback_data: 'm:admin' }],
        ],
      },
    );
    return;
  }

  if (data === 'admin:set_daily_limit') {
    await setUserState(from.id, 'admin_daily_limit');
    await edit(
      'سقف رندر روزانه برای هر کاربر را بفرست (مثلاً 3، یا 0 برای نامحدود):',
      { inline_keyboard: [[{ text: '❌ لغو', callback_data: 'admin:cancel' }]] },
    );
    return;
  }

  if (data === 'admin:set_user_limit') {
    await setUserState(from.id, 'admin_user_limit');
    await edit(
      'آیدی عددی کاربر و سقف روزانه‌اش را با فاصله بفرست (مثلاً: 123456789 10):',
      { inline_keyboard: [[{ text: '❌ لغو', callback_data: 'admin:cancel' }]] },
    );
    return;
  }

  if (data === 'admin:set_conc_limit') {
    await setUserState(from.id, 'admin_conc_limit');
    await edit(
      'حداکثر تعداد رندر همزمان را بفرست (حداقل 1، مثلاً 3):',
      { inline_keyboard: [[{ text: '❌ لغو', callback_data: 'admin:cancel' }]] },
    );
    return;
  }

  if (data === 'admin:broadcast') {
    await setUserState(from.id, 'admin_broadcast');
    await edit(
      '📢 پیام همگانی:\n\nمتن (یا عکس همراه کپشن) که می‌خواهی برای همه کاربران ربات ارسال شود را بفرست:',
      { inline_keyboard: [[{ text: '❌ لغو', callback_data: 'admin:cancel' }]] },
    );
    return;
  }

  if (data === 'admin:rate') {
    await setUserState(from.id, 'admin_rate');
    await edit(
      'نرخ دلار (تومان برای هر ۱ دلار) را بفرست.\nمثلاً: ۱۲۰۰۰۰\nبرای حذف نرخ، ۰ بفرست.',
      { inline_keyboard: [[{ text: '❌ لغو', callback_data: 'admin:cancel' }]] },
    );
    return;
  }

  if (data === 'admin:log') {
    const logs = await listRecentLogs(10);
    if (logs.length === 0) {
      await edit('هنوز درخواستی ثبت نشده.', backToAdminKeyboard());
      return;
    }
    const lines = logs.map((e) => {
      const ts = new Date((e.createdAt || 0) * 1000).toISOString().slice(5, 16).replace('T', ' ');
      return `• ${ts} — ${e.modelKey || '—'} — ${e.ok ? '✅' : '❌'}`;
    });
    await edit('۱۰ درخواست اخیر:\n' + lines.join('\n'), backToAdminKeyboard());
    return;
  }
}

async function adminPanelText() {
  const provider = await getActiveProvider();
  const chatProvider = await getActiveChatProvider();
  const rate = await getExchangeRate();
  const pool = manusKeyPool(await listProviders());
  const nowSec = Math.floor(Date.now() / 1000);
  const exhausted = {};
  let exhaustedUntil = '';
  for (const p of pool) {
    exhausted[p.id] = await getManusKeyExhausted(p.id);
    if (exhausted[p.id] > nowSec) exhaustedUntil = formatTehranClock(exhausted[p.id]);
  }
  const usable = usableKeys(pool, exhausted, nowSec).length;
  const manusLine =
    provider && provider.kind === 'manus' && pool.length
      ? `کلیدهای مانوس: ${usable} از ${pool.length} آماده${usable < pool.length ? ` (بقیه تا ساعت ${exhaustedUntil})` : ''}\n`
      : '';
  return (
    `پنل ادمین ⚙️\n\n` +
    `🎨 ارائه‌دهنده‌ی عکس: ${provider ? `${provider.name} (${provider.model})` : '—'}\n` +
    `💬 ارائه‌دهنده‌ی چت (فروشنده): ${chatProvider ? `${chatProvider.name} (${chatProvider.model})` : '—'}\n` +
    manusLine +
    `نرخ دلار: ${rate ? `${rate.toLocaleString('en-US')} تومان` : 'تنظیم نشده'}`
  );
}
