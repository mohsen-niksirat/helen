// Pure Manus key-pool rotation (no 'sdk' import — testable with plain node).
//
// Manus free tier: ~10 image generations/edits per day per ACCOUNT. The
// admin (and only the admin — /admin wizard is behind the isAdmin checks)
// adds several Manus API keys; each key is saved as its own Manus provider
// via /admin → ➕ افزودن ارائه‌دهنده → Manus. Every NEW Manus chat/task
// opens with the NEXT key round-robin, so the daily quota spreads evenly
// across accounts. Regenerating inside the same chat ("🔄 دوباره بساز"
// with manusTaskId) reuses the account that created that task instead of
// rotating — the API key must match the task's owner.

// All usable Manus providers: kind=manus, enabled, non-empty key,
// oldest first (rotation order = the order keys were added in /admin).
export function manusKeyPool(providers) {
  return (providers || [])
    .filter((p) => p && p.kind === 'manus' && p.enabled !== false && String(p.apiKey || '').trim())
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
}

// Rotation needs at least 2 usable keys.
export function rotationActive(pool) {
  return Array.isArray(pool) && pool.length >= 2;
}

// Next pool index after prevIndex: -1 (unset) → 0, then wraps.
// The modulo also survives keys being added/removed later.
export function rotateIndex(poolLength, prevIndex = -1) {
  if (!Number.isInteger(poolLength) || poolLength <= 0) return -1;
  const prev = Number.isFinite(prevIndex) ? Math.floor(prevIndex) : -1;
  return (prev + 1) % poolLength;
}

// Config at a pool index; negative and oversized indices wrap.
export function poolAt(pool, index) {
  if (!Array.isArray(pool) || pool.length === 0) return null;
  const i = ((Number.isFinite(index) ? Math.floor(index) : 0) % pool.length + pool.length) % pool.length;
  return pool[i];
}
