import { useState, useCallback } from 'react';
import { loadWatches, addWatch, updateWatch, removeWatch, setWatchServerId } from '../storage/watches';
import { removeEventsForWatch } from '../storage/events';
import {
  createCertMonitoringTarget,
  deleteMonitoringTarget,
  fetchCertTargetStatus,
  type ServerTargetStatus,
} from '../api/client';
import { claimRegistrationAttempt } from '../lib/serverRegistration';
import type { CertWatch } from '../types';

// Register any watch that has no server target yet, including ones whose earlier
// attempt failed. Returns true if any stored watch changed.
async function registerMissing(data: CertWatch[]): Promise<boolean> {
  let changed = false;
  for (const w of data) {
    if (!claimRegistrationAttempt(w)) continue;
    // Send the policy: the backend clears a stored one when it is left out.
    const serverTargetId = await createCertMonitoringTarget(w.domain, w.policy);
    if (!serverTargetId && w.serverTargetId === null) continue; // still failing
    if (serverTargetId && !(await loadWatches()).some((x) => x.id === w.id)) {
      await deleteMonitoringTarget(serverTargetId); // removed while registering
      continue;
    }
    await setWatchServerId(w.id, serverTargetId ?? null);
    changed = true;
  }
  return changed;
}

export function useWatches() {
  const [watches, setWatches] = useState<CertWatch[]>([]);
  // Server-authored per-watch status keyed by LOCAL watch id (mapped via
  // serverTargetId). Empty/absent = fall back to local fields.
  const [serverStatus, setServerStatus] = useState<Map<string, ServerTargetStatus>>(new Map());

  const loadServerStatus = useCallback(async (data: CertWatch[]) => {
    const byServerId = await fetchCertTargetStatus();
    if (!byServerId) return;
    const byLocalId = new Map<string, ServerTargetStatus>();
    for (const w of data) {
      if (w.serverTargetId && byServerId.has(w.serverTargetId)) {
        byLocalId.set(w.id, byServerId.get(w.serverTargetId)!);
      }
    }
    setServerStatus(byLocalId);
  }, []);

  const load = useCallback(async () => {
    const data = await loadWatches();
    setWatches(data);
    loadServerStatus(data);
    // Not awaited: with no connection this must not hold up the list or saving a watch.
    registerMissing(data)
      .then(async (changed) => {
        if (!changed) return;
        const updated = await loadWatches();
        setWatches(updated);
        loadServerStatus(updated);
      })
      .catch(() => {});
  }, [loadServerStatus]);

  const add = useCallback(async (watch: CertWatch) => {
    claimRegistrationAttempt(watch); // registered below; keep load() off it
    await addWatch(watch);
    // Register server-side cert monitoring so the backend checks daily + pushes
    // events even when the app is closed. Best-effort — the local checker still runs.
    const serverTargetId = await createCertMonitoringTarget(watch.domain, watch.policy);
    await setWatchServerId(watch.id, serverTargetId ?? null);
    await load();
  }, [load]);

  const update = useCallback(async (watch: CertWatch) => {
    await updateWatch(watch);
    await load();
  }, [load]);

  const remove = useCallback(async (id: string) => {
    const existing = (await loadWatches()).find((w) => w.id === id);
    if (existing?.serverTargetId) await deleteMonitoringTarget(existing.serverTargetId);
    await removeWatch(id);
    await removeEventsForWatch(id);
    await load();
  }, [load]);

  const clearAlert = useCallback(async (id: string) => {
    const watches = await loadWatches();
    const watch = watches.find((w) => w.id === id);
    if (watch?.hasAlert) {
      await updateWatch({ ...watch, hasAlert: false });
    }
  }, []);

  return { watches, serverStatus, load, add, update, remove, clearAlert };
}
