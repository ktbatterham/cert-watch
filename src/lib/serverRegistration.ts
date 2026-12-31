// Keeps each watch registered with the server, at the interval the user chose.
//
// A watch needs a sync when it has no server target (never registered, or an
// earlier attempt failed) or when the server last accepted a different interval.
// The backend upserts per owner, URL, kind and app, so repeating this is safe.
import { createCertMonitoringTarget, deleteMonitoringTarget } from '../api/client';
import { createLock } from '../storage/lock';
import { loadWatches, patchWatch } from '../storage/watches';
import type { CertWatch } from '../types';

const RETRY_AFTER_MS = 5 * 60 * 1000;
const lastFailureAt = new Map<string, number>(); // local watch id -> ms, this session
// One request at a time, so a quick second change cannot be overtaken by the first.
const withLock = createLock();

export function needsServerSync(watch: CertWatch): boolean {
  // Targets registered before the interval was sent are all daily.
  return !watch.serverTargetId || (watch.serverIntervalHours ?? 24) !== watch.checkIntervalHours;
}

/**
 * Syncs one watch. Returns true if its stored registration changed. `userAction`
 * skips the wait after a recent failure.
 */
export function syncWatchWithServer(id: string, userAction = false): Promise<boolean> {
  return withLock(async () => {
    // Read inside the lock: an earlier sync may have changed or finished the job.
    const watch = (await loadWatches()).find((w) => w.id === id);
    if (!watch || !needsServerSync(watch)) return false;
    const failedAt = lastFailureAt.get(id);
    if (!userAction && failedAt !== undefined && Date.now() - failedAt < RETRY_AFTER_MS) return false;

    const intervalHours = watch.checkIntervalHours;
    // Send the policy: the backend clears a stored one when it is left out.
    const serverTargetId = await createCertMonitoringTarget(watch.domain, watch.policy, intervalHours);
    if (!serverTargetId) {
      lastFailureAt.set(id, Date.now());
      if (watch.serverTargetId !== undefined) return false;
      await patchWatch(id, { serverTargetId: null });
      return true;
    }
    lastFailureAt.delete(id);
    if (!(await loadWatches()).some((w) => w.id === id)) {
      await deleteMonitoringTarget(serverTargetId); // removed while registering
      return false;
    }
    await patchWatch(id, { serverTargetId, serverIntervalHours: intervalHours });
    return true;
  });
}

/** Syncs every watch that needs it. Returns true if any stored watch changed. */
export async function syncAllWithServer(): Promise<boolean> {
  let changed = false;
  for (const w of (await loadWatches()).filter(needsServerSync)) {
    if (await syncWatchWithServer(w.id)) changed = true;
  }
  return changed;
}
