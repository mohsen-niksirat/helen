// Pure constants (no 'sdk' import, so tests can import this module).
export const ADMIN_ID = 65807806; // Mohsen — the only admin of this bot

export const CHANNEL_USERNAME = 'moble_helen';
export const CHANNEL_URL = 'https://t.me/moble_helen';

// Shop advisor numbers (public, from the channel captions).
export const ADVISOR_TEHRAN = '+989124203422';
export const ADVISOR_TEHRAN_2 = '+989120216149';
export const ADVISOR_SHIRAZ = '+989178246085';

export function isAdminId(tgId) {
  return tgId === ADMIN_ID;
}
