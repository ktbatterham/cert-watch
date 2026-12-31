// Foreground catch-up for overdue checks. iOS decides if and when the background
// task runs, so a site set to hourly checks could otherwise stay unchecked for
// days, even while the user has the app open.
import { loadWatches } from '../storage/watches';
import { checkCert, isDue } from './checkCert';

// A failed check stays due. Without this, every return to the list would retry it.
const RETRY_AFTER_MS = 5 * 60 * 1000;
const lastAttemptAt = new Map<string, number>(); // watch id -> ms, this session
let running = false;

/**
 * Checks every overdue watch, one at a time. Returns true if any stored result
 * changed. Sends no notification: the user is already looking at the list, which
 * shows the alert. A failed check is not recorded, because here it may only mean
 * the phone is offline.
 */
export async function checkDueWatches(): Promise<boolean> {
  if (running) return false;
  running = true;
  let changed = false;
  try {
    for (const { id } of (await loadWatches()).filter(isDue)) {
      // Re-read: it may have been removed, edited or checked since the pass began.
      const watch = (await loadWatches()).find((w) => w.id === id);
      if (!watch || !isDue(watch)) continue;
      const last = lastAttemptAt.get(id);
      if (last !== undefined && Date.now() - last < RETRY_AFTER_MS) continue;
      lastAttemptAt.set(id, Date.now());
      try {
        await checkCert(watch, { recordFailure: false });
        changed = true;
      } catch {
        // Leave the last good result in place and carry on with the next site.
      }
    }
  } finally {
    running = false;
  }
  return changed;
}
