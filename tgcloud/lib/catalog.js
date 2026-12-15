// Pure catalog logic (no 'sdk' import — testable with plain node).
// Data comes from lib/seed_data.js (generated from the channel export:
// 10 albums, message IDs 1541-1615, 65 ids) and is mirrored into the
// `models` table by seedDatabaseIfNeeded() in lib/db.js.
import { SEED_MODELS, BY_MESSAGE_ID } from './seed_data.js';
import { GENERATED_CODED_ITEMS } from './coded_items_data.js';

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

const HELEN_IMG_BASE = 'https://mohsen-niksirat.github.io/helen-web/images/products';
const BTN_BY_CAT = {
  sofa: '🛋 دیدن مبلمان در محیط دلخواه',
  dining: '🍽 دیدن ناهارخوری در محیط دلخواه',
  table: '🪑 دیدن جلومبلی در محیط دلخواه',
};

function codedItem(code, parentKey, nameFa, category, priceM, telegramMessageId, imgFile) {
  return {
    code,
    parentKey,
    nameFa,
    category,
    priceM,
    telegramMessageId,
    refPhotoUrl: `${HELEN_IMG_BASE}/${imgFile}`,
    buttonText: BTN_BY_CAT[category] || BTN_BY_CAT.sofa,
  };
}

export const CODED_ITEMS = {
  mehragin_sofa: codedItem('mehragin_sofa', 'mehragin', 'مبلمان مهراگین (ست ۸ نفره)', 'sofa', 385, 1541, 'p-57-1.jpg'),
  mehragin_dining: codedItem('mehragin_dining', 'mehragin', 'ناهارخوری مهراگین (۶ نفره)', 'dining', 335, 1541, 'p-57-2.jpg'),
  mehragin_table: codedItem('mehragin_table', 'mehragin', 'جلومبلی و عسلی مهراگین', 'table', 55, 1541, 'p-57-3.jpg'),

  carlo_sofa: codedItem('carlo_sofa', 'carlo', 'مبلمان کارلو (ست ۸ نفره)', 'sofa', 385, 1604, 'tg-1604-1.jpg'),
  carlo_table: codedItem('carlo_table', 'carlo', 'جلومبلی و عسلی کارلو', 'table', 55, 1604, 'tg-1604-2.jpg'),
  carlo_dining: codedItem('carlo_dining', 'carlo', 'ناهارخوری کارلو (۶ نفره)', 'dining', 335, 1604, 'tg-1604-3.jpg'),

  dokane_sofa: codedItem('dokane_sofa', 'two-sofa-set-8', 'مبلمان دوکاناپه متفاوت (۸ نفره)', 'sofa', 345, 1590, 'tg-1590-1.jpg'),
  dokane_table: codedItem('dokane_table', 'two-sofa-set-8', 'جلومبلی و عسلی دوکاناپه', 'table', 50, 1590, 'tg-1590-2.jpg'),
  dokane_dining: codedItem('dokane_dining', 'two-sofa-set-8', 'ناهارخوری دوکاناپه (۶ نفره)', 'dining', 198, 1590, 'tg-1590-3.jpg'),

  tarkib_sofa: codedItem('tarkib_sofa', 'combo-queen-chester', 'ترکیب کاناپه بزرگ + کویین + چستر', 'sofa', 312, 1583, 'tg-1583-1.jpg'),
  tarkib_table: codedItem('tarkib_table', 'combo-queen-chester', 'جلومبلی و عسلی ترکیبی', 'table', 50, 1583, 'tg-1583-2.jpg'),
  tarkib_dining: codedItem('tarkib_dining', 'combo-queen-chester', 'ناهارخوری ترکیبی (۶ نفره)', 'dining', 187, 1583, 'tg-1583-3.jpg'),

  carlo1573_sofa: codedItem('carlo1573_sofa', 'carlo', 'مبلمان کارلو کلاسیک (۸ نفره)', 'sofa', 385, 1573, 'tg-1573-1.jpg'),
  carlo1573_table: codedItem('carlo1573_table', 'carlo', 'جلومبلی و عسلی کارلو کلاسیک', 'table', 55, 1573, 'tg-1573-2.jpg'),
  carlo1573_dining: codedItem('carlo1573_dining', 'carlo', 'ناهارخوری کارلو کلاسیک (۶ نفره)', 'dining', 335, 1573, 'tg-1573-3.jpg'),

  nadia_sofa: codedItem('nadia_sofa', 'nadia', 'مبلمان نادیا', 'sofa', 309, 1549, 'tg-1549-1.jpg'),
  nadia_table: codedItem('nadia_table', 'nadia', 'جلومبلی و عسلی نادیا', 'table', 40, 1549, 'tg-1549-2.jpg'),
  nadia_dining: codedItem('nadia_dining', 'nadia', 'ناهارخوری نادیا (۶ نفره)', 'dining', 159, 1549, 'tg-1549-3.jpg'),

  abshari_sofa: codedItem('abshari_sofa', 'tg-1535', 'مبل فرانسوی آبشاری', 'sofa', null, 1535, 'tg-1535-1.jpg'),
  marsey_sofa: codedItem('marsey_sofa', 'tg-1529', 'مبل فرانسوی مارسی', 'sofa', null, 1529, 'tg-1529-1.jpg'),
  z_sofa: codedItem('z_sofa', 'tg-1525', 'کاناپه بزرگ Z', 'sofa', null, 1525, 'tg-1525-1.jpg'),
  sania_sofa: codedItem('sania_sofa', 'tg-1520', 'مبل فرانسوی سانیا', 'sofa', null, 1520, 'tg-1520-1.jpg'),

  diba_sofa: codedItem('diba_sofa', 'tg-1503', 'مبل دیبا با شزلون', 'sofa', 241, 1503, 'tg-1503-1.jpg'),
  diba_dining: codedItem('diba_dining', 'tg-1503', 'ناهارخوری دیبا (۶ نفره)', 'dining', 145, 1503, 'tg-1503-2.jpg'),
};

export const ALL_CODED_ITEMS = {
  ...GENERATED_CODED_ITEMS,
  ...CODED_ITEMS,
};

export function findCodedItem(code, extraItems = []) {
  const c = String(code || '').trim();
  const custom = (extraItems || []).find((it) => it && it.code === c);
  if (custom) return custom;
  return ALL_CODED_ITEMS[c] || null;
}

export function itemsForModel(modelKey, extraItems = []) {
  const k = String(modelKey || '').trim();
  const custom = (extraItems || []).filter((it) => it && it.parentKey === k);
  if (custom.length > 0) return custom;
  const explicit = Object.values(CODED_ITEMS).filter((it) => it.parentKey === k);
  if (explicit.length > 0) return explicit;
  return Object.values(ALL_CODED_ITEMS).filter((it) => it.parentKey === k);
}

export function parseNewPostItem({ fileId, caption = '' }) {
  const raw = String(caption || '').trim();
  let category = 'sofa';
  if (/ناهارخوری|غذاخوری/u.test(raw)) category = 'dining';
  else if (/جلومبلی|عسلی/u.test(raw)) category = 'table';
  else if (/کنسول/u.test(raw)) category = 'console';
  const latin = raw.replace(/[۰-۹]/g, (d) => FA_NUM[d]);
  const priceMatch = latin.match(/(\d{2,4})\s*(?:میلیون|م(?:\s|$|تومان))/);
  const priceM = priceMatch ? Number(priceMatch[1]) : null;
  return {
    fileId,
    category,
    caption: raw,
    priceM,
    buttonText: BTN_BY_CAT[category] || BTN_BY_CAT.sofa,
  };
}

export function resolveProductPhotoUrl(modelOrItem) {
  if (modelOrItem && modelOrItem.fileId) return modelOrItem.fileId;
  if (modelOrItem && modelOrItem.refPhotoUrl) return modelOrItem.refPhotoUrl;
  const mid = modelOrItem && (modelOrItem.telegramMessageId || modelOrItem.firstId);
  if (mid) return `https://mohsen-niksirat.github.io/helen-web/images/products/tg-${mid}-1.jpg`;
  return 'https://mohsen-niksirat.github.io/helen-web/images/products/p-57-1.jpg';
}
