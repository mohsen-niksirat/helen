// HTML formatting helpers (pure).
import { priceBlock, mainPriceMillion, installmentMillion, faNumber } from './catalog.js';
import { ADVISOR_TEHRAN, ADVISOR_TEHRAN_2, ADVISOR_SHIRAZ } from './constants.js';

export function escapeHtml(s) {
  return String(s ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

export function formatWelcome(firstName) {
  return (
    `سلام ${escapeHtml(firstName || 'دوست عزیز')}! 👋\n\n` +
    `من ربات <b>مبل هلن</b> هستم؛ مبل رو توی خونه‌ی خودت نشونت می‌دم.\n\n` +
    `🛋️ یه پست مبل رو از کانال @moble_helen فوروارد کن،\n` +
    `یا اسم مدل رو بنویس، یا از لیست مدل‌ها انتخاب کن.\n` +
    `📸 بعد عکس اتاقت رو بفرست تا مبل رو توش ببینی.`
  );
}

export function cleanModelCaption(raw) {
  return String(raw || '')
    .replace(/🔻\s*قیمت درج شده\s*🔻/gu, '')
    .replace(/برای مشاهده قیمت\s*[،,]?\s*لینک زیر را لمس کنید[👇\s]*/gu, '')
    .replace(/^[🟢🔻✅️🟣\s]+/gmu, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

export function formatModelCard(model, rate = 0) {
  const main = mainPriceMillion(model);
  const cleanCap = cleanModelCaption(model.caption || '');
  let text = `🛋️ <b>${escapeHtml(model.nameFa)}</b>` + (cleanCap ? `\n\n${escapeHtml(cleanCap)}` : '');
  if (main != null) {
    text += `\n\n💰 قیمت ست: <b>${faNumber(main)} میلیون تومان</b>`;
    const inst = installmentMillion(model);
    if (inst != null) text += `\n📆 قسط ماهانه (۱۲ ماهه): حدود ${faNumber(Math.round(inst))} میلیون تومان`;
    if (rate > 0) {
      text += `\n💵 معادل دلاری: حدود $${Math.round((main * 1_000_000) / rate).toLocaleString('en-US')}`;
    }
  }
  if (model.link) text += `\n\n🔗 <a href="${model.link}">مشاهده در کانال</a>`;
  return text;
}

export function formatRenderCaption(model, rate = 0) {
  return (
    `مدل «<b>${escapeHtml(model.nameFa)}</b>» توی اتاق شما ✨\n\n` +
    `${escapeHtml(priceBlock(model, rate))}\n\n` +
    `اگه دوست داشتی دوباره بسازم یا با مشاور حرف بزنی، دکمه‌ها پایین هستن 👇`
  );
}

export function formatContact(modelName) {
  return (
    `📞 <b>تماس با مشاور مبل هلن</b>\n\n` +
    `شعبه تهران: ${ADVISOR_TEHRAN}\n` +
    `شعبه تهران: ${ADVISOR_TEHRAN_2}\n` +
    `شعبه شیراز: ${ADVISOR_SHIRAZ}\n\n` +
    `مدل انتخابی شما: ${escapeHtml(modelName || '—')}`
  );
}
