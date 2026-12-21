// Heartbeat alarm guard.
//
// chrome.alarms.create replaces an alarm with the same name and restarts its
// period. The service worker is re-evaluated on every wake after an idle kill
// (~30 s), so creating the alarm unconditionally at module scope pushed the
// next heartbeat out by a full period on every wake: a bookmark event every
// 40–55 s starved reconcile indefinitely. Create it only when it is missing.

/**
 * An existing alarm with the wanted period is left alone. One with another
 * period (HEARTBEAT_MINUTES changed in an update) is replaced, since alarms
 * persist across extension updates.
 * @param {{ get: (name: string) => Promise<object|undefined>, create: (name: string, info: object) => unknown }} alarms
 * @param {string} name
 * @param {number} periodInMinutes
 * @returns {Promise<boolean>} true when the alarm was created by this call
 */
export async function ensureHeartbeat(alarms, name, periodInMinutes) {
  let existing;
  try {
    existing = await alarms.get(name);
  } catch {
    existing = undefined;
  }
  if (existing && existing.periodInMinutes === periodInMinutes) return false;
  await alarms.create(name, { periodInMinutes });
  return true;
}
