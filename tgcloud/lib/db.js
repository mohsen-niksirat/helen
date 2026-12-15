import { db } from 'sdk';
import { eq, and, desc, sql } from 'sdk/db';
import { users, models, settings, renderJobs, requestLogs } from '../schema.js';
import { SEED_MODELS } from './seed_data.js';
import { ADMIN_ID } from './constants.js';
import { uniqueModels, claimMediaGroupWith } from './catalog.js';
import { isJobActive, ACTIVE_JOB_TTL_SEC, nowSec } from './jobs.js';
import {
  hasProviderRole,
  toggleRoleOnProvider,
  sortProviders,
  filterProvidersByRole,
  removeRoleFromProvider,
  reorderProviderUp,
} from './providers.js';

export { ADMIN_ID };

// ---------------------------------------------------------------- users

export async function getOrCreateUser(tgUser) {
  let user = await db.select().from(users).where(eq(users.tgId, tgUser.id)).get();
  if (user) {
    if (tgUser.id === ADMIN_ID && !user.isAdmin) {
      await db.update(users).set({ isAdmin: true }).where(eq(users.tgId, tgUser.id)).run();
      user.isAdmin = true;
    }
    return { user, isNew: false };
  }
  const isAdmin = tgUser.id === ADMIN_ID;
  const [created] = await db
    .insert(users)
    .values({
      tgId: tgUser.id,
      name: tgUser.first_name || '',
      username: tgUser.username || '',
      state: 'idle',
      isAdmin,
    })
    .returning()
    .run();
  return { user: created, isNew: true };
}

export async function setUserState(tgId, state) {
  await db.update(users).set({ state }).where(eq(users.tgId, tgId)).run();
}

export async function getUser(tgId) {
  return db.select().from(users).where(eq(users.tgId, tgId)).get();
}

// ---------------------------------------------------------------- settings

export async function getSetting(key) {
  const row = await db.select().from(settings).where(eq(settings.key, key)).get();
  return row ? row.value : null;
}

export async function setSetting(key, value) {
  if (value === null || value === undefined) {
    await db.delete(settings).where(eq(settings.key, key)).run();
    return;
  }
  const existing = await db.select().from(settings).where(eq(settings.key, key)).get();
  if (existing) {
    await db.update(settings).set({ value: String(value) }).where(eq(settings.key, key)).run();
  } else {
    await db.insert(settings).values({ key, value: String(value) }).run();
  }
}

export function parseState(raw, fallback = null) {
  if (raw == null) return fallback;
  if (typeof raw === 'object') return raw;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export async function getJsonSetting(key, fallback = null) {
  const raw = await getSetting(key);
  return parseState(raw, fallback);
}

export async function setJsonSetting(key, value) {
  await setSetting(key, value == null ? null : JSON.stringify(value));
}

// Per-user session: { modelKey, sofaFileIds[], roomFileId }
export async function getSession(tgId) {
  return (await getJsonSetting(`session:${tgId}`, {})) || {};
}

export async function setSession(tgId, session) {
  await setJsonSetting(`session:${tgId}`, session);
}

export async function clearSession(tgId) {
  await setSetting(`session:${tgId}`, null);
}

// Atomic media_group_id lock so concurrent album updates only reply once.
export async function claimMediaGroup(tgId, mediaGroupId) {
  return claimMediaGroupWith(
    (sqlStr, params) => db.run(sqlStr, params),
    tgId,
    mediaGroupId,
    (key) => getSetting(key),
  );
}

// Admin's in-progress provider form.
export async function getProviderDraft(tgId) {
  return (await getJsonSetting(`provider_draft:${tgId}`, null)) || null;
}

export async function setProviderDraft(tgId, draft) {
  await setJsonSetting(`provider_draft:${tgId}`, draft);
}

export async function clearProviderDraft(tgId) {
  await setSetting(`provider_draft:${tgId}`, null);
}

// ---------------------------------------------------------------- providers
// Stored as settings rows: provider:<id> -> JSON, active_provider -> id.
// The API key lives in the same JSON; it is never logged or echoed
// (display uses maskKey from lib/providers.js).

export async function listProviders() {
  const rows = await db.select().from(settings).all();
  const parsed = rows
    .filter((r) => r.key.startsWith('provider:'))
    .map((r) => {
      try {
        return JSON.parse(r.value);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
  return sortProviders(parsed);
}

export async function listProvidersByRole(role) {
  return filterProvidersByRole(await listProviders(), role);
}

export async function getProvider(id) {
  return (await getJsonSetting(`provider:${id}`, null)) || null;
}

export async function saveProvider(cfg) {
  await setJsonSetting(`provider:${cfg.id}`, cfg);
}

export async function removeProvider(id) {
  await setSetting(`provider:${id}`, null);
  const active = await getSetting('active_provider');
  if (active === id) await setSetting('active_provider', null);
  const activeChat = await getSetting('active_chat_provider_id');
  if (activeChat === id) await setSetting('active_chat_provider_id', null);
}

export async function removeProviderFromRole(id, role) {
  const cfg = await getProvider(id);
  if (!cfg) return false;
  const res = removeRoleFromProvider(cfg, role);
  if (res.deleted) {
    await setSetting(`provider:${id}`, null);
  } else {
    await saveProvider(res.provider);
  }
  if (role === 'image') {
    const active = await getSetting('active_provider');
    if (active === id) await setSetting('active_provider', null);
  }
  if (role === 'chat') {
    const activeChat = await getSetting('active_chat_provider_id');
    if (activeChat === id) await setSetting('active_chat_provider_id', null);
  }
  return true;
}

export async function moveProviderUp(id, role) {
  const updated = reorderProviderUp(await listProviders(), id, role);
  if (!updated) return false;
  for (const p of updated) {
    await saveProvider(p);
  }
  return true;
}

export async function toggleProviderRole(id, role) {
  const cfg = await getProvider(id);
  if (!cfg) return null;
  const updated = toggleRoleOnProvider(cfg, role);
  await saveProvider(updated);
  if (role === 'image' && !updated.roles.includes('image')) {
    const active = await getSetting('active_provider');
    if (active === id) await setSetting('active_provider', null);
  }
  if (role === 'chat' && !updated.roles.includes('chat')) {
    const activeChat = await getSetting('active_chat_provider_id');
    if (activeChat === id) await setSetting('active_chat_provider_id', null);
  }
  return updated;
}

export async function getActiveProvider() {
  const id = await getSetting('active_provider');
  if (id) {
    const cfg = await getProvider(id);
    if (cfg && hasProviderRole(cfg, 'image')) return cfg;
  }
  const imgList = await listProvidersByRole('image');
  return imgList[0] || null;
}

export async function setActiveProvider(id) {
  const cfg = await getProvider(id);
  if (!cfg) return false;
  await setSetting('active_provider', id);
  return true;
}

export async function getActiveChatProvider() {
  const id = await getSetting('active_chat_provider_id');
  if (id) {
    const cfg = await getProvider(id);
    if (cfg && hasProviderRole(cfg, 'chat')) return cfg;
  }
  const fallback = await getActiveProvider();
  if (fallback && hasProviderRole(fallback, 'chat')) return fallback;
  const chatList = await listProvidersByRole('chat');
  return chatList[0] || null;
}

export async function setActiveChatProvider(id) {
  const cfg = await getProvider(id);
  if (!cfg) return false;
  await setSetting('active_chat_provider_id', id);
  return true;
}

export async function getFallbackProviders(activeId) {
  const all = await listProviders();
  return all.filter((p) => p && p.id !== activeId && p.enabled !== false && p.apiKey);
}

// ---------------------------------------------------------------- manus key marks

// A Manus key that hit its daily quota (10/10) is marked unusable until
// the next 00:00 UTC reset (see lib/rotation.js). Marks auto-expire.
export async function getManusKeyExhausted(providerId) {
  const raw = await getSetting(`manus_key_exhausted:${providerId}`);
  const n = raw ? parseInt(raw, 10) : 0;
  return Number.isFinite(n) && n > 0 ? n : 0;
}

export async function setManusKeyExhausted(providerId, resetAtSec) {
  await setSetting(`manus_key_exhausted:${providerId}`, String(Math.max(0, Math.floor(Number(resetAtSec) || 0))));
}

// Which account created the Manus chat for a job (so regenerating inside
// the same chat reuses the same key instead of rotating to another one).
export async function getManusTaskProvider(jobId) {
  return getJsonSetting(`manus_task_provider:${jobId}`, null);
}

export async function setManusTaskProvider(jobId, providerId) {
  await setJsonSetting(`manus_task_provider:${jobId}`, providerId || null);
}

// ---------------------------------------------------------------- exchange rate

export async function getExchangeRate() {
  const raw = await getSetting('exchange_rate');
  const n = raw ? parseFloat(String(raw).replace(/[٬,]/g, '')) : 0;
  return Number.isFinite(n) ? n : 0;
}

export async function setExchangeRate(rate) {
  await setSetting('exchange_rate', String(rate));
}

// ---------------------------------------------------------------- render worker

export async function getWorkerConfig() {
  const url = await getSetting('worker_url');
  const secret = await getSetting('worker_secret');
  if (!url || !secret) return null;
  return { url, secret };
}

export async function setWorkerConfig(url, secret) {
  await setSetting('worker_url', String(url || '').trim());
  await setSetting('worker_secret', String(secret || '').trim());
}

// ---------------------------------------------------------------- sales config

export async function getSalesConfig() {
  const cfg = await getJsonSetting('sales_config', null);
  return {
    maxDiscountPercent: Number(cfg?.maxDiscountPercent) || 0,
    salesNotes: String(cfg?.salesNotes || ''),
  };
}

export async function setSalesConfig(patch) {
  const prev = await getSalesConfig();
  const next = {
    maxDiscountPercent: patch.maxDiscountPercent !== undefined
      ? Math.max(0, Math.min(50, Number(patch.maxDiscountPercent) || 0))
      : prev.maxDiscountPercent,
    salesNotes: patch.salesNotes !== undefined ? String(patch.salesNotes || '').trim() : prev.salesNotes,
  };
  await setJsonSetting('sales_config', next);
  return next;
}

// ---------------------------------------------------------------- custom models & github

export async function getCustomModels() {
  const list = await getJsonSetting('custom_models', []);
  return Array.isArray(list) ? list : [];
}

export async function addCustomModel(model) {
  if (!model || !model.key) return null;
  const list = await getCustomModels();
  const filtered = list.filter((m) => m && m.key !== model.key);
  const next = [model, ...filtered].slice(0, 100);
  await setJsonSetting('custom_models', next);
  return model;
}

export async function getAllModels() {
  const custom = await getCustomModels();
  return uniqueModels([...custom, ...SEED_MODELS]);
}

export async function getCustomCodedItems() {
  const list = await getJsonSetting('custom_coded_items', []);
  return Array.isArray(list) ? list : [];
}

export async function addCustomCodedItems(items) {
  if (!Array.isArray(items) || items.length === 0) return [];
  const existing = await getCustomCodedItems();
  const newCodes = new Set(items.map((it) => it.code));
  const filtered = existing.filter((it) => it && !newCodes.has(it.code));
  const next = [...items, ...filtered].slice(0, 300);
  await setJsonSetting('custom_coded_items', next);
  return items;
}

export async function getGithubToken() {
  return (await getSetting('github_token')) || null;
}

export async function setGithubToken(token) {
  await setSetting('github_token', token ? String(token).trim() : null);
}

// ---------------------------------------------------------------- extra admins

export async function getExtraAdmins() {
  const list = await getJsonSetting('extra_admins', []);
  return Array.isArray(list) ? list.map(Number).filter((n) => Number.isSafeInteger(n) && n > 0) : [];
}

export async function addExtraAdmin(tgId) {
  const id = Number(tgId);
  if (!Number.isSafeInteger(id) || id <= 0) return false;
  if (id === ADMIN_ID) return true;
  const list = await getExtraAdmins();
  if (!list.includes(id)) {
    list.push(id);
    await setJsonSetting('extra_admins', list);
  }
  return true;
}

export async function removeExtraAdmin(tgId) {
  const id = Number(tgId);
  if (!Number.isSafeInteger(id) || id <= 0 || id === ADMIN_ID) return false;
  const list = await getExtraAdmins();
  const next = list.filter((x) => x !== id);
  await setJsonSetting('extra_admins', next);
  return next.length !== list.length;
}

export async function isAdminUser(tgId) {
  const id = Number(tgId);
  if (id === ADMIN_ID) return true;
  const list = await getExtraAdmins();
  return list.includes(id);
}

// ---------------------------------------------------------------- key policy

export async function getKeyPolicy(role) {
  const key = role === 'chat' ? 'chat_key_policy' : 'image_key_policy';
  const val = await getSetting(key);
  return val === 'rotate' ? 'rotate' : 'drain';
}

export async function setKeyPolicy(role, policy) {
  const key = role === 'chat' ? 'chat_key_policy' : 'image_key_policy';
  const next = policy === 'rotate' ? 'rotate' : 'drain';
  await setSetting(key, next);
  return next;
}

// ---------------------------------------------------------------- bot stats

export async function getBotStats() {
  const allUsers = await db.select({ id: users.id }).from(users).all();
  const allJobs = await db.select({ status: renderJobs.status }).from(renderJobs).all();
  const allLogs = await db.select({ id: requestLogs.id }).from(requestLogs).all();
  const imgProviders = await listProvidersByRole('image');
  const chatProviders = await listProvidersByRole('chat');
  const activeImg = await getActiveProvider();
  const activeChat = await getActiveChatProvider();

  let doneCount = 0;
  let activeCount = 0;
  let failedCount = 0;
  for (const j of allJobs) {
    if (j.status === 'done' || j.status === 'dispatched') doneCount++;
    else if (j.status === 'pending' || j.status === 'processing') activeCount++;
    else if (j.status === 'failed') failedCount++;
  }

  return {
    usersCount: allUsers.length,
    jobsTotal: allJobs.length,
    jobsDone: doneCount,
    jobsActive: activeCount,
    jobsFailed: failedCount,
    logsCount: allLogs.length,
    imgProvidersCount: imgProviders.length,
    chatProvidersCount: chatProviders.length,
    activeImg,
    activeChat,
  };
}

// ---------------------------------------------------------------- quota, phone, broadcast, queue

export async function getDailyRenderLimit() {
  const raw = await getSetting('daily_render_limit');
  if (raw == null) return 3;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : 3;
}

export async function setDailyRenderLimit(n) {
  const v = Math.max(0, parseInt(n, 10) || 0);
  await setSetting('daily_render_limit', String(v));
  return v;
}

export async function getUserDailyLimitOverride(tgId) {
  const map = await getJsonSetting('user_daily_limits', {});
  const val = map && map[String(tgId)];
  return typeof val === 'number' && Number.isFinite(val) && val >= 0 ? val : null;
}

export async function setUserDailyLimitOverride(tgId, n) {
  const map = (await getJsonSetting('user_daily_limits', {})) || {};
  const v = Math.max(0, parseInt(n, 10) || 0);
  map[String(tgId)] = v;
  await setJsonSetting('user_daily_limits', map);
  return v;
}

export async function getUserTodayRenderCount(tgId) {
  const d = new Date();
  d.setUTCHours(0, 0, 0, 0);
  const startOfDaySec = Math.floor(d.getTime() / 1000);
  const rows = await db
    .select({ id: renderJobs.id, status: renderJobs.status, createdAt: renderJobs.createdAt })
    .from(renderJobs)
    .where(and(eq(renderJobs.userTgId, tgId), sql`created_at >= ${startOfDaySec}`))
    .all();
  return rows.filter((r) => r.status !== 'failed').length;
}

export async function getUserPhone(tgId) {
  const map = await getJsonSetting('user_phones', {});
  return (map && map[String(tgId)]) || null;
}

export async function setUserPhone(tgId, phone) {
  const map = (await getJsonSetting('user_phones', {})) || {};
  map[String(tgId)] = String(phone || '').trim();
  await setJsonSetting('user_phones', map);
}

export async function listAllUserIds() {
  const rows = await db.select({ tgId: users.tgId }).from(users).all();
  return rows.map((r) => r.tgId).filter(Boolean);
}

export async function getMaxConcurrentRenders() {
  const raw = await getSetting('max_concurrent_renders');
  if (raw == null) return 3;
  const n = parseInt(raw, 10);
  return Number.isFinite(n) && n >= 1 ? n : 3;
}

export async function setMaxConcurrentRenders(n) {
  const v = Math.max(1, parseInt(n, 10) || 3);
  await setSetting('max_concurrent_renders', String(v));
  return v;
}

export async function countActiveDispatchedJobs() {
  const cutoff = nowSec() - 120;
  const rows = await db
    .select({ id: renderJobs.id })
    .from(renderJobs)
    .where(sql`status IN ('dispatched','processing') AND updated_at >= ${cutoff}`)
    .all();
  return rows.length;
}

export async function getQueuePosition(jobId) {
  const rows = await db
    .select({ id: renderJobs.id })
    .from(renderJobs)
    .where(eq(renderJobs.status, 'pending'))
    .all();
  const sorted = rows.map((r) => r.id).sort((a, b) => a - b);
  const idx = sorted.indexOf(jobId);
  return idx >= 0 ? idx + 1 : sorted.length + 1;
}

// ---------------------------------------------------------------- models seed

let isDbSeeded = false;

export async function seedDatabaseIfNeeded(forceRefresh = false) {
  if (isDbSeeded && !forceRefresh) return { seeded: false };
  const uniq = uniqueModels(SEED_MODELS);
  const existing = new Set(
    (await db.select({ key: models.key }).from(models).all()).map((r) => r.key),
  );
  const fresh = uniq.filter((m) => !existing.has(m.key)).map((m) => ({
    key: m.key,
    nameFa: m.nameFa,
    messageIds: JSON.stringify(m.messageIds),
    prices: JSON.stringify(m.prices),
    caption: m.caption || '',
    link: m.link || '',
    firstId: m.firstId || 0,
  }));
  for (let i = 0; i < fresh.length; i += 50) {
    await db.insert(models).values(fresh.slice(i, i + 50)).run();
  }
  isDbSeeded = true;
  return { seeded: fresh.length > 0, added: fresh.length, total: existing.size + fresh.length };
}

// ---------------------------------------------------------------- render jobs

export async function createRenderJob(data) {
  const [row] = await db
    .insert(renderJobs)
    .values({
      userTgId: data.userTgId,
      chatId: data.chatId,
      modelKey: data.modelKey,
      modelName: data.modelName || '',
      sofaFileIds: JSON.stringify(data.sofaFileIds || []),
      roomFileId: data.roomFileId,
      statusMessageId: data.statusMessageId || null,
      status: 'pending',
      attempts: 0,
      error: null,
    })
    .returning()
    .run();
  return row;
}

export async function getUserActiveJob(tgId) {
  const rows = await db
    .select()
    .from(renderJobs)
    .where(and(eq(renderJobs.userTgId, tgId), sql`status IN ('pending','processing')`))
    .all();
  const now = nowSec();
  const active = [];
  for (const row of rows) {
    if (isJobActive(row, now, ACTIVE_JOB_TTL_SEC)) {
      active.push(row);
    } else {
      await updateJob(row.id, { status: 'failed', error: 'expired: stale active job' });
    }
  }
  return active[0] || null;
}

export async function getJobById(id) {
  const row = await db.select().from(renderJobs).where(eq(renderJobs.id, id)).get();
  if (!row) return null;
  return { ...row, sofaFileIds: safeJson(row.sofaFileIds, []) };
}

export async function listJobsByStatus(status, limit = 20) {
  const rows = await db
    .select()
    .from(renderJobs)
    .where(eq(renderJobs.status, status))
    .orderBy(desc(renderJobs.createdAt))
    .limit(limit)
    .all();
  return rows.map((r) => ({ ...r, sofaFileIds: safeJson(r.sofaFileIds, []) }));
}

export async function updateJob(id, patch) {
  const clean = { ...patch, updatedAt: Math.floor(Date.now() / 1000) };
  if (clean.sofaFileIds && Array.isArray(clean.sofaFileIds)) {
    clean.sofaFileIds = JSON.stringify(clean.sofaFileIds);
  }
  await db.update(renderJobs).set(clean).where(eq(renderJobs.id, id)).run();
}

export async function logRequest(jobId, userTgId, modelKey, ok) {
  await db.insert(requestLogs).values({ jobId, userTgId, modelKey, ok: !!ok }).run();
}

export async function listRecentLogs(limit = 10) {
  return db
    .select()
    .from(requestLogs)
    .orderBy(desc(requestLogs.createdAt))
    .limit(limit)
    .all();
}

function safeJson(raw, fallback) {
  return parseState(raw || null, fallback) ?? fallback;
}
