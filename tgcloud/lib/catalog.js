// Pure catalog logic (no 'sdk' import — testable with plain node).
// Data comes from lib/seed_data.js (generated from the channel export:
// 10 albums, message IDs 1541-1615, 65 ids) and is mirrored into the
// `models` table by seedDatabaseIfNeeded() in lib/db.js.
import { SEED_MODELS, BY_MESSAGE_ID } from './seed_data.js';

const AR_TO_FA = { 'ي': 'ی', 'ك': 'ک', 'ة': 'ه', 'ؤ': 'و', 'إ': 'ا', 'أ': 'ا', 'آ': 'ا' };

export const PRICE_LABELS = {
  set: 'ست مبلمان',
  set_8: 'ست ۸ نفره',
  set_7: 'ست ۷ نفره',
  set_8_rattan: 'ست ۸ نفره حصیری',
  combo: 'ترکیب',
  combo_with_loveseat: 'ترکیب با لاوست',
  coffee_table_2_side: 'جلومبلی و دو عسلی',
  coffee_table_rattan: 'جلومبلی حصیر',
  coffee_table_french: 'جلومبلی فرانسوی',
  dining_4: 'غذاخوری ۴ نفره',
  dining_6: 'غذاخوری ۶ نفره',
  dining_8: 'غذاخوری ۸ نفره',
  console: 'کنسول',
  tv_table: 'میز تلویزیون',
};

const MAIN_PRICE_KEYS = ['set', 'set_8', 'set_7', 'set_8_rattan', 'combo'];

export function normalizeText(text) {
  return String(text || '')
    .trim()
    .replace(/[يكئةؤإأآ]/g, (ch) => AR_TO_FA[ch] || ch)
    .toLowerCase()
    .replace(/[\s\-_]+/g, '');
}

export function faNumber(n) {
  return Number(n).toLocaleString('en-US').replace(/,/g, '٬');
}

// De-duplicate albums: mehragin and carlo were posted twice.
export function uniqueModels(seedModels = SEED_MODELS) {
  const map = new Map();
  for (const m of seedModels) {
    if (map.has(m.key)) {
      const prev = map.get(m.key);
      prev.messageIds = [...new Set([...prev.messageIds, ...m.messageIds])].sort((a, b) => a - b);
      continue;
    }
    map.set(m.key, { ...m, messageIds: [...m.messageIds] });
  }
  return [...map.values()].sort(
    (a, b) => (b.telegramMessageId || b.firstId || 0) - (a.telegramMessageId || a.firstId || 0),
  );
}

export function findByMessageId(messageId, byMessageId = BY_MESSAGE_ID, models = null) {
  const key = byMessageId[String(messageId)];
  if (!key) return null;
  const list = models || uniqueModels();
  return list.find((m) => m.key === key) || null;
}

export function findByText(text, models = null) {
  const needle = normalizeText(text);
  if (!needle) return null;
  const list = models || uniqueModels();
  for (const m of list) {
    if (needle === normalizeText(m.key) || needle === normalizeText(m.nameFa)) return m;
  }
  for (const m of list) {
    if (needle.length >= 2 && normalizeText(m.nameFa).includes(needle)) return m;
  }
  return null;
}

export function mainPriceMillion(model) {
  if (!model || !model.prices) return null;
  for (const k of MAIN_PRICE_KEYS) if (model.prices[k] != null) return model.prices[k];
  const vals = Object.values(model.prices);
  return vals.length ? vals[0] : null;
}

export function installmentMillion(model, months = 12) {
  const p = mainPriceMillion(model);
  return p == null ? null : p / months;
}

export function priceLines(model) {
  if (!model || !model.prices) return '';
  return Object.entries(model.prices)
    .map(([k, v]) => `• ${PRICE_LABELS[k] || k}: ${faNumber(v)} میلیون تومان`)
    .join('\n');
}

// Full price block for the result caption. When an exchange rate is set,
// the USD equivalent is shown too (rate = Toman per 1 USD).
export function priceBlock(model, rateTomanPerUsd = 0) {
  const lines = [priceLines(model)];
  const main = mainPriceMillion(model);
  if (main != null) {
    const inst = installmentMillion(model);
    lines.push(`• قسط ماهانه (۱۲ ماهه): حدود ${faNumber(Math.round(inst))} میلیون تومان`);
    if (rateTomanPerUsd > 0) {
      const usd = (main * 1_000_000) / rateTomanPerUsd;
      lines.push(`• معادل دلاری: حدود $${Math.round(usd).toLocaleString('en-US')} (نرخ ${faNumber(Math.round(rateTomanPerUsd))} تومان)`);
    }
  }
  return lines.filter(Boolean).join('\n');
}

export function mergeSofaFileIds(existing, incoming, max = 3) {
  const merged = [...(existing || [])];
  for (const fid of incoming || []) {
    if (fid && !merged.includes(fid) && merged.length < max) merged.push(fid);
  }
  return merged;
}

// Pure decision helper for a forwarded post/album item from the shop channel.
// Returns { action: 'confirm' | 'append' | 'unknown' | 'ignore', session }.
export function planForwardedChannelPost(session, { mediaGroupId, hasPhoto, fileId, model }) {
  const prev = session || {};
  const mgid = mediaGroupId ? String(mediaGroupId) : null;

  if (mgid && prev.lastMediaGroupId === mgid) {
    if (!hasPhoto || !fileId) return { action: 'ignore', session: prev };
    const merged = mergeSofaFileIds(prev.sofaFileIds, [fileId]);
    if (merged.length === (prev.sofaFileIds || []).length) {
      return { action: 'ignore', session: prev };
    }
    return { action: 'append', session: { ...prev, sofaFileIds: merged } };
  }

  if (!hasPhoto) return { action: 'ignore', session: prev };

  if (!model) {
    const nextSession = mgid ? { ...prev, lastMediaGroupId: mgid } : prev;
    return { action: 'unknown', session: nextSession };
  }

  const baseIds = prev.modelKey === model.key ? prev.sofaFileIds : [];
  const merged = mergeSofaFileIds(baseIds, fileId ? [fileId] : []);
  return {
    action: 'confirm',
    session: { modelKey: model.key, sofaFileIds: merged, roomFileId: null, lastMediaGroupId: mgid },
  };
}

// Atomic media-group claim using INSERT OR IGNORE on `settings(key, value)`.
// `exec` is `(sql, params) => db.run(sql, params)`.
// `readFn` is `(key) => getSetting(key)` used when the driver omits `.changes`.
// Returns true only for the winner.
export async function claimMediaGroupWith(exec, tgId, mediaGroupId, readFn = null) {
  if (!mediaGroupId) return true;
  const key = `mg:${tgId}:${mediaGroupId}`;
  const token = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const res = await exec(
    'INSERT OR IGNORE INTO settings (key, value) VALUES (:k, :v)',
    { ':k': key, ':v': token },
  );
  const changes =
    typeof res?.changes === 'number'
      ? res.changes
      : typeof res?.rowsAffected === 'number'
        ? res.rowsAffected
        : typeof res?.meta?.changes === 'number'
          ? res.meta.changes
          : undefined;
  if (changes === 1) return true;
  if (changes === 0) return false;
  if (typeof readFn === 'function') {
    const val = await readFn(key);
    return val === token;
  }
  return true;
}

const FA_NUM = { '۰': '0', '۱': '1', '۲': '2', '۳': '3', '۴': '4', '۵': '5', '۶': '6', '۷': '7', '۸': '8', '۹': '9' };

export function parseSyncedChannelPost({ fwdMid, caption = '', fileId = null }) {
  const mid = Number(fwdMid);
  if (!mid) return null;
  const raw = String(caption || '').trim();
  const lines = raw.split('\n').map((l) => l.trim()).filter(Boolean);
  let nameFa = (lines[0] || `مدل ${mid}`)
    .replace(/[()🟢🟣✅️🛋️✨🔥]/gu, '')
    .trim()
    .replace(/^مدل\s+/u, '')
    .trim();
  if (nameFa.length > 42) nameFa = nameFa.slice(0, 42).trim();
  if (!nameFa) nameFa = `مدل ${mid}`;

  const latin = raw.replace(/[۰-۹]/g, (d) => FA_NUM[d]);
  const priceMatch = latin.match(/(\d{2,4})\s*(?:میلیون|م(?:\s|$|تومان))/);
  const priceMillion = priceMatch ? Number(priceMatch[1]) : null;
  const priceToman = priceMillion ? priceMillion * 1_000_000 : null;

  return {
    key: `tg-${mid}`,
    nameFa,
    messageIds: [mid],
    prices: priceMillion ? { set: priceMillion } : {},
    priceToman,
    caption: lines.slice(0, 3).join(' — ').slice(0, 220),
    link: `https://t.me/moble_helen/${mid}`,
    firstId: mid,
    telegramMessageId: mid,
    sofaFileIds: fileId ? [fileId] : [],
  };
}

export const CODED_ITEMS = {
  mehragin_sofa: {
    code: 'mehragin_sofa',
    parentKey: 'mehragin',
    nameFa: 'مبلمان مهراگین (ست ۸ نفره)',
    category: 'sofa',
    priceM: 385,
    telegramMessageId: 1541,
    refPhotoUrl: 'https://mohsen-niksirat.github.io/helen-web/images/products/p-57-1.jpg',
    buttonText: '🛋 دیدن مبلمان در محیط دلخواه',
  },
  mehragin_dining: {
    code: 'mehragin_dining',
    parentKey: 'mehragin',
    nameFa: 'ناهارخوری مهراگین (۶ نفره)',
    category: 'dining',
    priceM: 335,
    telegramMessageId: 1541,
    refPhotoUrl: 'https://mohsen-niksirat.github.io/helen-web/images/products/p-57-2.jpg',
    buttonText: '🍽 دیدن ناهارخوری در محیط دلخواه',
  },
  mehragin_table: {
    code: 'mehragin_table',
    parentKey: 'mehragin',
    nameFa: 'جلومبلی و عسلی مهراگین',
    category: 'table',
    priceM: 55,
    telegramMessageId: 1541,
    refPhotoUrl: 'https://mohsen-niksirat.github.io/helen-web/images/products/p-57-3.jpg',
    buttonText: '🪑 دیدن جلومبلی در محیط دلخواه',
  },
  carlo_sofa: {
    code: 'carlo_sofa',
    parentKey: 'carlo',
    nameFa: 'مبلمان کارلو (ست ۸ نفره)',
    category: 'sofa',
    priceM: 385,
    telegramMessageId: 1604,
    refPhotoUrl: 'https://mohsen-niksirat.github.io/helen-web/images/products/tg-1604-1.jpg',
    buttonText: '🛋 دیدن مبلمان در محیط دلخواه',
  },
  carlo_dining: {
    code: 'carlo_dining',
    parentKey: 'carlo',
    nameFa: 'ناهارخوری کارلو (۶ نفره)',
    category: 'dining',
    priceM: 335,
    telegramMessageId: 1604,
    refPhotoUrl: 'https://mohsen-niksirat.github.io/helen-web/images/products/tg-1604-2.jpg',
    buttonText: '🍽 دیدن ناهارخوری در محیط دلخواه',
  },
  carlo_table: {
    code: 'carlo_table',
    parentKey: 'carlo',
    nameFa: 'جلومبلی و عسلی کارلو',
    category: 'table',
    priceM: 55,
    telegramMessageId: 1604,
    refPhotoUrl: 'https://mohsen-niksirat.github.io/helen-web/images/products/tg-1604-3.jpg',
    buttonText: '🪑 دیدن جلومبلی در محیط دلخواه',
  },
};

export function findCodedItem(code) {
  return CODED_ITEMS[String(code || '').trim()] || null;
}

export function itemsForModel(modelKey) {
  const k = String(modelKey || '').trim();
  return Object.values(CODED_ITEMS).filter((it) => it.parentKey === k);
}

export function resolveProductPhotoUrl(modelOrItem) {
  if (modelOrItem && modelOrItem.refPhotoUrl) return modelOrItem.refPhotoUrl;
  const mid = modelOrItem && (modelOrItem.telegramMessageId || modelOrItem.firstId);
  if (mid) return `https://mohsen-niksirat.github.io/helen-web/images/products/tg-${mid}-1.jpg`;
  return 'https://mohsen-niksirat.github.io/helen-web/images/products/p-57-1.jpg';
}
