import { useState, useCallback } from 'react';
import { loadWatches, addWatch, updateWatch, removeWatch } from '../storage/watches';
import { removeEventsForWatch } from '../storage/events';
import {
  deleteMonitoringTarget,
  fetchCertTargetStatus,
  type ServerTargetStatus,
} from '../api/client';
import { syncAllWithServer, syncWatchWithServer } from '../lib/serverRegistration';
import type { CertWatch } from '../types';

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
    syncAllWithServer()
      .then(async (changed) => {
        if (!changed) return;
        const updated = await loadWatches();
        setWatches(updated);
        loadServerStatus(updated);
      })
      .catch(() => {});
  }, [loadServerStatus]);

  const add = useCallback(async (watch: CertWatch) => {
    await addWatch(watch);
    // Register server-side cert monitoring so the backend checks and pushes events
    // even when the app is closed. Best-effort — the local checker still runs.
    await syncWatchWithServer(watch.id);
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
