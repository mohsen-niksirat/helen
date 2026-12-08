// markManusKey — runs ON tgcloud (management API, no schedule), called by
// the render workers when Manus reports an account's daily image quota
// (10/10) is gone. Marks the key unusable until the next 00:00 UTC reset
// (= 03:30 Tehran) and notifies the admin ONCE per exhaustion window.
// See lib/rotation.js for the drain policy.
import { api } from 'sdk';
import { getProvider, getManusKeyExhausted, setManusKeyExhausted } from '../db.js';
import { ADMIN_ID } from '../constants.js';
import { maskKey } from '../providers.js';
import { formatTehranClock, nextQuotaResetSec } from '../rotation.js';

export default async function (args, tick) {
  const providerId = String((args && args.providerId) || '');
  const resetAt = Number.isFinite(Number(args && args.resetAt)) && Number(args.resetAt) > 0
    ? Math.floor(Number(args.resetAt))
    : null;
  if (!providerId) return { ok: false, error: 'providerId required' };

  const provider = await getProvider(providerId);
  if (!provider) return { ok: false, error: `provider ${providerId} not found` };

  const until = resetAt || nextQuotaResetSec();
  const prev = await getManusKeyExhausted(providerId);
  await setManusKeyExhausted(providerId, until);

  // One notification per exhaustion window (same reset window → silent).
  if (prev && prev >= until - 60) {
    return { ok: true, alreadyNotified: true, until };
  }

  try {
    await api.sendMessage({
      chat_id: ADMIN_ID,
      text:
        `🔑 کلید Manus «${provider.name}» (${maskKey(provider.apiKey)}) به سهمیه‌ی روزانه رسید (۱۰/۱۰).\n` +
        `⏳ تا ساعت ${formatTehranClock(until)} به وقت ایران غیرفعال است؛ رندرها خودکار با کلید بعدی ادامه پیدا می‌کند.`,
    });
  } catch (err) {
    return { ok: true, notified: false, error: err && err.message, until };
  }
  return { ok: true, notified: true, until };
}
