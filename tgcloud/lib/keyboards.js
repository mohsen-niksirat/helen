// Inline / reply keyboards (plain objects, as in the reference bot).
import { ADVISOR_TEHRAN, ADVISOR_TEHRAN_2, ADVISOR_SHIRAZ } from './constants.js';

export function mainMenuKeyboard(isAdmin = false) {
  const keyboard = [
    [{ text: '🛋 دیدن مدل‌ها', callback_data: 'm:models' }],
    [{ text: '📖 راهنما', callback_data: 'm:help' }],
    [{ text: '📢 کانال مبل هلن', url: 'https://t.me/moble_helen' }],
  ];
  if (isAdmin) {
    keyboard.push([{ text: '⚙️ پنل ادمین', callback_data: 'm:admin' }]);
  }
  return { inline_keyboard: keyboard };
}

export function mainReplyKeyboard(isAdmin = false) {
  const rows = [
    [{ text: '🛋 لیست مدل‌ها' }, { text: '📖 راهنما' }],
  ];
  if (isAdmin) rows.push([{ text: '⚙️ پنل ادمین' }]);
  return {
    keyboard: rows,
    resize_keyboard: true,
    input_field_placeholder: 'پست مبل رو فوروارد کن یا اسم مدل رو بنویس...',
  };
}

const UTF8_ENC = typeof TextEncoder === 'function' ? new TextEncoder() : null;

function utf8ByteLength(str) {
  if (UTF8_ENC) return UTF8_ENC.encode(str).length;
  return unescape(encodeURIComponent(str)).length;
}

export function modelsListKeyboard(models, page = 0, pageSize = 10) {
  const totalPages = Math.max(1, Math.ceil(models.length / pageSize));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const slice = models.slice(safePage * pageSize, (safePage + 1) * pageSize);
  const keyboard = slice.map((m, idx) => {
    const rawCb = `model:${m.key}`;
    const cb = utf8ByteLength(rawCb) <= 64
      ? rawCb
      : `model_m:${m.telegramMessageId || m.firstId || (safePage * pageSize + idx)}`;
    const rawLabel = String(m.nameFa || m.title || m.name || m.key || 'مدل مبل')
      .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '')
      .trim();
    const label = rawLabel || 'مدل مبل';
    return [{ text: `🛋 ${label}`, callback_data: cb }];
  });
  if (totalPages > 1) {
    const nav = [];
    if (safePage > 0) nav.push({ text: '⬅️ قبلی', callback_data: `models_page:${safePage - 1}` });
    nav.push({ text: `صفحه ${safePage + 1}/${totalPages}`, callback_data: 'noop' });
    if (safePage < totalPages - 1) {
      nav.push({ text: 'بعدی ➡️', callback_data: `models_page:${safePage + 1}` });
    } else {
      nav.push({ text: '⏮ صفحه ۱', callback_data: 'models_page:0' });
    }
    keyboard.push(nav);
  }
  keyboard.push([{ text: '🏠 منوی اصلی', callback_data: 'm:menu' }]);
  return { inline_keyboard: keyboard };
}

export function modelCardNavKeyboard(index, total, pageSize = 10) {
  const safeTotal = Math.max(1, total);
  const safeIdx = ((index % safeTotal) + safeTotal) % safeTotal;
  const prevIdx = (safeIdx - 1 + safeTotal) % safeTotal;
  const nextIdx = (safeIdx + 1) % safeTotal;
  const listPage = Math.floor(safeIdx / pageSize);
  return {
    inline_keyboard: [
      [
        { text: '⬅️ مدل قبلی', callback_data: `model_idx:${prevIdx}` },
        { text: 'مدل بعدی ➡️', callback_data: `model_idx:${nextIdx}` },
      ],
      [{ text: '📋 بازگشت به لیست', callback_data: `models_page:${listPage}` }],
      [{ text: '🏠 منوی اصلی', callback_data: 'm:menu' }],
    ],
  };
}

export function afterRenderKeyboard(jobId, modelKey) {
  return {
    inline_keyboard: [
      [{ text: '🔄 دوباره بساز', callback_data: `again:${jobId}` }],
      [
        { text: '📞 تماس با مشاور', callback_data: `contact:${modelKey}` },
        { text: '🛋 مدل‌های دیگه', callback_data: 'm:models' },
      ],
    ],
  };
}

export function contactKeyboard() {
  return {
    inline_keyboard: [
      [{ text: `📞 تهران: ${ADVISOR_TEHRAN}`, url: `tel:${ADVISOR_TEHRAN}` }],
      [{ text: `📞 تهران: ${ADVISOR_TEHRAN_2}`, url: `tel:${ADVISOR_TEHRAN_2}` }],
      [{ text: `📞 شیراز: ${ADVISOR_SHIRAZ}`, url: `tel:${ADVISOR_SHIRAZ}` }],
      [{ text: '🏠 منوی اصلی', callback_data: 'm:menu' }],
    ],
  };
}

export function cancelOnlyKeyboard() {
  return {
    keyboard: [[{ text: '❌ انصراف' }]],
    resize_keyboard: true,
    input_field_placeholder: '...',
  };
}

export function adminKeyboard(activeProvider) {
  const activeLine = activeProvider
    ? `✅ فعال: ${activeProvider.name} (${activeProvider.model})`
    : 'فعال: —';
  return {
    inline_keyboard: [
      [{ text: '➕ افزودن ارائه‌دهنده', callback_data: 'admin:add' }],
      [{ text: '📋 لیست ارائه‌دهنده‌ها', callback_data: 'admin:list' }],
      [{ text: '🧠 حافظه و تنظیمات فروش', callback_data: 'admin:sales_cfg' }],
      [{ text: '📢 همگام‌سازی پست کانال', callback_data: 'admin:sync_post' }],
      [{ text: '➕ ساخت پست جدید کانال', callback_data: 'admin:new_post' }],
      [{ text: '📣 ارسال پست به کانال', callback_data: 'admin:post_ch' }],
      [{ text: '👥 مدیریت ادمین‌ها', callback_data: 'admin:admins' }],
      [{ text: '📊 آمار ربات', callback_data: 'admin:stats' }],
      [{ text: '⏱ سقف مصرف روزانه', callback_data: 'admin:limits' }],
      [{ text: '📢 پیام همگانی', callback_data: 'admin:broadcast' }],
      [{ text: '💵 تنظیم نرخ دلار', callback_data: 'admin:rate' }],
      [{ text: '🧾 درخواست‌های اخیر', callback_data: 'admin:log' }],
      [{ text: '🏠 منوی اصلی', callback_data: 'm:menu' }],
    ],
  };
}

export function backToMenuKeyboard() {
  return { inline_keyboard: [[{ text: '🏠 منوی اصلی', callback_data: 'm:menu' }]] };
}

export function backToAdminKeyboard() {
  return { inline_keyboard: [[{ text: '⬅️ بازگشت به پنل ادمین', callback_data: 'm:admin' }]] };
}

export function contactRequestKeyboard() {
  return {
    keyboard: [[{ text: '📱 ارسال شماره‌ی تماس من', request_contact: true }]],
    resize_keyboard: true,
    one_time_keyboard: true,
  };
}

export function channelPublishListKeyboard(models, page = 0, pageSize = 10) {
  const totalPages = Math.max(1, Math.ceil(models.length / pageSize));
  const safePage = Math.max(0, Math.min(page, totalPages - 1));
  const slice = models.slice(safePage * pageSize, (safePage + 1) * pageSize);
  const keyboard = slice.map((m, idx) => {
    const count = m._itemCount || (m.messageIds && m.messageIds.length) || 1;
    return [
      { text: `📣 ${m.nameFa} (${count} عکس)`, callback_data: `ch_pub:${safePage * pageSize + idx}` },
    ];
  });
  if (totalPages > 1) {
    const nav = [];
    if (safePage > 0) nav.push({ text: '⬅️ قبلی', callback_data: `ch_page:${safePage - 1}` });
    nav.push({ text: `صفحه ${safePage + 1}/${totalPages}`, callback_data: 'noop' });
    if (safePage < totalPages - 1) {
      nav.push({ text: 'بعدی ➡️', callback_data: `ch_page:${safePage + 1}` });
    } else {
      nav.push({ text: '⏮ صفحه ۱', callback_data: 'ch_page:0' });
    }
    keyboard.push(nav);
  }
  keyboard.push([{ text: '⬅️ بازگشت', callback_data: 'm:admin' }]);
  return { inline_keyboard: keyboard };
}
