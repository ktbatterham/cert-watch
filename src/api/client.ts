/**
 * SecURL backend client for Cert Watch.
 *
 * Cert Watch is otherwise independent (crt.sh), but the SecURL backend exposes a
 * live-cert endpoint that does a real TLS handshake and returns the *served*
 * certificate — more accurate than crt.sh, which lists certs that were *issued*
 * (a host can serve an old/misconfigured cert that's perfectly valid in CT logs).
 * We use this as the primary source and fall back to crt.sh when it's
 * unavailable, so the app keeps working if the backend is down.
 */
import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Application from 'expo-application';
import * as SecureStore from 'expo-secure-store';
import * as Crypto from 'expo-crypto';
import { AppState, Platform } from 'react-native';
import type { CertInfo, CertPolicy, CertWatch } from '../types';
import {
  parseLiveCertResponse,
  parseMonitoringHealth,
  parseMonitoringAttention,
  type ParsedMonitoringHealth,
  type ParsedAttention,
} from './schemas';

const BASE_URL = 'https://securl-app-production.up.railway.app';
const OWNER_TOKEN_KEY = 'cw_scan_owner_token';        // SecureStore key (no ':')
const LEGACY_OWNER_TOKEN_KEY = 'cw:scan-owner-token'; // old AsyncStorage key — migrated once
const APP_ID = 'com.ktbatterham.certwatch'; // becomes the apns-topic server-side

// Product-telemetry headers sent on every SecURL-backend call so the engine can
// attribute usage by app/release (never by device or install). Additive: the
// backend ignores them if absent or malformed. Not sent to crt.sh (third party).
// version+build comes from the installed binary. Reused by the push module.
export const CLIENT_HEADERS: Record<string, string> = {
  'X-SecURL-Client': 'cert-watch-ios',
  'X-SecURL-Client-Version': `${Application.nativeApplicationVersion ?? '0'}+${Application.nativeBuildVersion ?? '0'}`,
  // Release channel for telemetry splits. __DEV__ covers dev/simulator builds;
  // everything else is a store install. (TestFlight is not reliably
  // distinguishable from the App Store on-device, so it reports as app-store.)
  'X-SecURL-Client-Channel': __DEV__ ? 'development' : 'app-store',
};

// Stable anonymous identifier the backend uses to scope requests (>= 24 chars,
// decent entropy). Not a secret. Shared with the push module via the same key.
let cachedOwner: string | null = null;

// Crypto-secure owner token: 24 CSPRNG bytes → 48 hex chars (within the backend's
// 24–256 char / >=8-distinct requirement). expo-crypto, not Math.random.
async function cryptoToken(): Promise<string> {
  const bytes = await Crypto.getRandomBytesAsync(24);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

// Readable from the first unlock after a restart, not only while unlocked: background
// checks run on a locked phone and need the same identity the user registered with.
// (keychainAccessible is iOS-only; Android ignores it.)
const OWNER_TOKEN_OPTIONS: SecureStore.SecureStoreOptions = {
  keychainAccessible: SecureStore.AFTER_FIRST_UNLOCK,
};

let ownerTokenInFlight: Promise<string> | null = null;

// Concurrent first calls share one lookup. Without this, a fresh install could mint
// two tokens and register push under the one that was then overwritten.
export function getOwnerToken(): Promise<string> {
  if (cachedOwner) return Promise.resolve(cachedOwner);
  ownerTokenInFlight ??= loadOwnerToken().finally(() => {
    ownerTokenInFlight = null;
  });
  return ownerTokenInFlight;
}

async function loadOwnerToken(): Promise<string> {
  // 1 — secure storage (iOS Keychain / Android Keystore)
  let secure: string | null = null;
  try {
    secure = await SecureStore.getItemAsync(OWNER_TOKEN_KEY);
  } catch {
    // A failed read is NOT a missing token. On a locked iPhone the item exists but
    // cannot be read, and minting here would split this install into two owners.
    // Fail this call instead; nothing is cached, so the next one retries. In the
    // foreground the Keychain is readable, so a failure there is permanent and we
    // fall through rather than leave the app unusable.
    if (Platform.OS === 'ios' && AppState.currentState !== 'active') {
      throw new Error('Owner token is not readable while the device is locked.');
    }
  }
  if (secure) {
    cachedOwner = secure;
    // Move tokens saved by older versions to the setting above. Best-effort.
    if (Platform.OS === 'ios') {
      SecureStore.setItemAsync(OWNER_TOKEN_KEY, secure, OWNER_TOKEN_OPTIONS).catch(() => {});
    }
    return secure;
  }
  // 2 — migrate a pre-existing AsyncStorage token so existing installs keep their
  //     server-side registration (scans / notification device / monitoring targets).
  try {
    const legacy = await AsyncStorage.getItem(LEGACY_OWNER_TOKEN_KEY);
    if (legacy) {
      cachedOwner = legacy;
      await SecureStore.setItemAsync(OWNER_TOKEN_KEY, legacy, OWNER_TOKEN_OPTIONS).catch(() => {});
      await AsyncStorage.removeItem(LEGACY_OWNER_TOKEN_KEY).catch(() => {});
      return legacy;
    }
  } catch {
    // Fall through and mint a fresh token.
  }
  // 3 — fresh install: mint a crypto-random token. If saving fails it still works
  //     for this session, it just won't persist.
  const token = await cryptoToken();
  cachedOwner = token;
  await SecureStore.setItemAsync(OWNER_TOKEN_KEY, token, OWNER_TOKEN_OPTIONS).catch(() => {});
  return token;
}

// Node's TLS layer (the backend's source) formats validTo like
// "Aug 24 01:37:14 2026 GMT". Hermes only reliably parses ISO 8601, so on-device
// `new Date(validTo)` returns NaN and the UI rendered "Invalid Date" (shipped bug,
// found by a real user on 1.0.4). Normalise to ISO here: try the engine first,
// then parse the openssl format explicitly, then derive from daysRemaining —
// which always yields a parseable ISO string.
const MONTHS: Record<string, number> = {
  jan: 0, feb: 1, mar: 2, apr: 3, may: 4, jun: 5,
  jul: 6, aug: 7, sep: 8, oct: 9, nov: 10, dec: 11,
};

export function toIsoExpiry(validTo: string, daysRemaining: number): string {
  const direct = new Date(validTo);
  if (!Number.isNaN(direct.getTime())) return direct.toISOString();
  const m = validTo.match(/^(\w{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})\s+GMT$/i);
  if (m) {
    const month = MONTHS[m[1].toLowerCase()];
    if (month !== undefined) {
      const utc = Date.UTC(Number(m[6]), month, Number(m[2]), Number(m[3]), Number(m[4]), Number(m[5]));
      if (!Number.isNaN(utc)) return new Date(utc).toISOString();
    }
  }
  // Last resort: approximate from the (always-numeric) day count.
  return new Date(Date.now() + daysRemaining * 86_400_000).toISOString();
}

/**
 * Fetch the authoritative *served* certificate via GET /api/certificates/live.
 * Returns null on any failure (network, non-200, no cert) so the caller can fall
 * back to crt.sh. The expiry is normalised to ISO for consistency with the crt.sh
 * path, which the UI parses with `new Date(...)`.
 */
export async function fetchLiveCertInfo(domain: string): Promise<CertInfo | null> {
  try {
    const owner = await getOwnerToken();
    const url = `${BASE_URL}/api/certificates/live?url=${encodeURIComponent(`https://${domain}`)}`;
    const res = await fetch(url, {
      headers: { ...CLIENT_HEADERS, 'X-Scan-Owner': owner },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return null;

    const c = parseLiveCertResponse(await res.json());
    if (!c) return null;

    return {
      serial: c.serialNumber,
      expiry: toIsoExpiry(c.validTo, c.daysRemaining),
      issuer: c.issuer ?? 'Unknown',
      daysUntilExpiry: c.daysRemaining,
    };
  } catch {
    return null;
  }
}

/**
 * Register a domain as a backend cert-monitoring target so the server checks the
 * served certificate at the user's interval and pushes expiry/renewal/issuer
 * events via APNs — reliable even when the app is closed (unlike the throttled
 * on-device fetch). Best-effort: returns the target id, or null on any failure
 * (the local checker still runs). Idempotent on the backend per (owner, host,
 * kind), so calling it again for a registered domain updates its interval.
 */
export async function createCertMonitoringTarget(
  domain: string,
  policy: CertPolicy | null | undefined,
  intervalHours: CertWatch['checkIntervalHours'],
): Promise<string | null> {
  try {
    const owner = await getOwnerToken();
    const body: Record<string, unknown> = {
      url: `https://${domain}`,
      kind: 'cert',
      cadence: intervalHours === 1 ? 'hourly' : intervalHours === 6 ? '6h' : 'daily',
      appId: APP_ID,
    };
    // Only attach a policy when it's a valid named profile — the backend rejects
    // the whole request on an unknown value, so never send null/garbage.
    if (policy === 'production' || policy === 'strict' || policy === 'renewal-watch') {
      body.policy = policy;
    }
    const res = await fetch(`${BASE_URL}/api/monitoring-targets`, {
      method: 'POST',
      headers: { ...CLIENT_HEADERS, 'Content-Type': 'application/json', 'X-Scan-Owner': owner },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { target?: { id?: string } };
    return data.target?.id ?? null;
  } catch {
    return null;
  }
}

export interface CertHistoryEntry {
  checkedAt: string;
  eventType: string | null; // null = routine check, no change
  daysRemaining: number | null;
  serialNumber: string | null;
  issuer: string | null;
  validTo: string | null;
  reachable: boolean;
}

interface TargetHistoryResponse {
  target?: { cert?: { history?: CertHistoryEntry[] } };
}

/**
 * Fetch the backend's authoritative monitoring timeline for a cert target —
 * every check it has run, with the event (if any) it detected. This is the
 * server's record across all the days the app was closed, unlike the on-device
 * event log. Newest first. Returns [] on any failure.
 */
export async function fetchCertTargetHistory(targetId: string): Promise<CertHistoryEntry[]> {
  try {
    const owner = await getOwnerToken();
    const res = await fetch(
      `${BASE_URL}/api/monitoring-targets/${encodeURIComponent(targetId)}/history`,
      { headers: { ...CLIENT_HEADERS, 'X-Scan-Owner': owner }, signal: AbortSignal.timeout(15000) },
    );
    if (!res.ok) return [];
    const data = (await res.json()) as TargetHistoryResponse;
    const history = data.target?.cert?.history ?? [];
    return [...history].sort(
      (a, b) => new Date(b.checkedAt).getTime() - new Date(a.checkedAt).getTime(),
    );
  } catch {
    return [];
  }
}

// A normalised view of one backend monitoring-timeline event. Sourced from the
// purpose-built GET /api/monitoring-targets/:id/timeline (capability
// `monitoring-timeline-v1`), which supersedes the raw /history feed: every entry
// is already a detected transition with a server-authored explanation.
export interface TimelineEvent {
  eventId: string;
  type: string;
  severity: string | null; // 'critical' | 'warning' | 'info' | null
  occurredAt: string;
  headline: string;
  detail: string | null;
  action: string | null;
  verdict: string | null; // policy.verdict, e.g. 'drift' | 'pass'
}

/**
 * Fetch the backend's server-authored monitoring timeline for a cert target,
 * behind the `monitoring-timeline-v1` capability. Returns a normalised event
 * list (newest first), [] when the target has no transitions, or **null** when
 * the capability is absent or the request fails — callers treat null as "fall
 * back to fetchCertTargetHistory". Never throws.
 */
export async function fetchMonitoringTimeline(targetId: string): Promise<TimelineEvent[] | null> {
  try {
    const features = await getMonitoringFeatures();
    if (!features?.includes('monitoring-timeline-v1')) return null;
    const owner = await getOwnerToken();
    const res = await fetch(
      `${BASE_URL}/api/monitoring-targets/${encodeURIComponent(targetId)}/timeline?limit=30&scanLimit=20`,
      { headers: { ...CLIENT_HEADERS, 'X-Scan-Owner': owner }, signal: AbortSignal.timeout(15000) },
    );
    if (!res.ok) return null;
    const data = (await res.json()) as { timeline?: unknown };
    const rows = Array.isArray(data.timeline) ? data.timeline : [];
    const events: TimelineEvent[] = [];
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const r = row as Record<string, unknown>;
      const eventId = typeof r.eventId === 'string' ? r.eventId : null;
      const occurredAt = typeof r.occurredAt === 'string' ? r.occurredAt : null;
      const type = typeof r.type === 'string' ? r.type : null;
      if (!eventId || !occurredAt || !type) continue; // skip malformed rows, don't fail the batch
      const explanation = (r.explanation && typeof r.explanation === 'object'
        ? (r.explanation as Record<string, unknown>)
        : {}) as Record<string, unknown>;
      const policy = (r.policy && typeof r.policy === 'object'
        ? (r.policy as Record<string, unknown>)
        : {}) as Record<string, unknown>;
      const str = (v: unknown): string | null => (typeof v === 'string' && v.length > 0 ? v : null);
      events.push({
        eventId,
        type,
        severity: str(r.severity),
        occurredAt,
        headline: str(explanation.headline) ?? str(r.title) ?? type,
        detail: str(explanation.detail) ?? str(r.body),
        action: str(explanation.action),
        verdict: str(policy.verdict),
      });
    }
    return events.sort((a, b) => new Date(b.occurredAt).getTime() - new Date(a.occurredAt).getTime());
  } catch {
    return null;
  }
}

// ── Capabilities + owner-scoped cert summary ─────────────────────────────────
// The backend advertises additive features via GET /api/capabilities so clients
// can discover endpoints instead of assuming them (CONSUMER-API-MAP guidance).
// Cached for the app session; a failed fetch just disables gated features.

let cachedMonitoringFeatures: string[] | null | undefined;

export async function getMonitoringFeatures(): Promise<string[] | null> {
  if (cachedMonitoringFeatures !== undefined) return cachedMonitoringFeatures;
  try {
    const res = await fetch(`${BASE_URL}/api/capabilities`, {
      headers: CLIENT_HEADERS,
      signal: AbortSignal.timeout(10000),
    });
    // Only cache a SUCCESSFUL read. A transient failure/malformed response must
    // NOT be cached, or a single network blip at launch would disable the gated
    // enrichment for the whole session; leaving it uncached lets it retry.
    if (!res.ok) return null;
    const data = (await res.json()) as { monitoring?: { features?: unknown } };
    const features = data.monitoring?.features;
    if (!Array.isArray(features)) return null;
    cachedMonitoringFeatures = features.filter((f): f is string => typeof f === 'string');
    return cachedMonitoringFeatures;
  } catch {
    return null;
  }
}

// Same pattern as getMonitoringFeatures, but for the `notifications` block of
// GET /api/capabilities. Gates Android FCM push registration on
// `android-fcm-push-v1` (backend PRs #379/#380 — the flag only appears once
// FCM credentials are configured server-side). Same caching rule: only a
// successful read is cached, so a launch-time blip retries next call.
let cachedNotificationFeatures: string[] | null | undefined;

export async function getNotificationFeatures(): Promise<string[] | null> {
  if (cachedNotificationFeatures !== undefined) return cachedNotificationFeatures;
  try {
    const res = await fetch(`${BASE_URL}/api/capabilities`, {
      headers: CLIENT_HEADERS,
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { notifications?: { features?: unknown } };
    const features = data.notifications?.features;
    if (!Array.isArray(features)) return null;
    cachedNotificationFeatures = features.filter((f): f is string => typeof f === 'string');
    return cachedNotificationFeatures;
  } catch {
    return null;
  }
}

// Android client attribution v1 (backend BACKEND_READY 2026-09-15; capability
// `android-client-attribution-v1` at service.clientTelemetry.features).
//
// The module-load identity is `cert-watch-ios` on channel `app-store` on BOTH
// platforms, because an older backend only recognises those values. On Android this
// upgrades it once the backend says it understands the Android ids. Mutating
// CLIENT_HEADERS in place is deliberate: every call site spreads it per request.
// Requests racing this at launch just send the old, still-valid identity.
//
// Telemetry only: this must never gate a feature, change auth, or alter a body.
export async function applyAndroidClientIdentity(): Promise<void> {
  if (Platform.OS !== 'android') return;
  try {
    const res = await fetch(`${BASE_URL}/api/capabilities`, {
      headers: CLIENT_HEADERS,
      signal: AbortSignal.timeout(10000),
    });
    if (!res.ok) return;
    const data = (await res.json()) as { service?: { clientTelemetry?: { features?: unknown } } };
    const features = data.service?.clientTelemetry?.features;
    if (!Array.isArray(features) || !features.includes('android-client-attribution-v1')) return;
    CLIENT_HEADERS['X-SecURL-Client'] = 'cert-watch-android';
    // Production Android builds are the APK served from securl.online, never a store.
    CLIENT_HEADERS['X-SecURL-Client-Channel'] = __DEV__ ? 'development' : 'sideload';
  } catch {
    // Best-effort: a failed capability read leaves the existing identity.
  }
}

// Server-authored, per-event explanation copy from /api/monitoring-cert-summary
// `targets[].events[]` (backend capability `mobile-monitoring-explanations-v1`,
// engine PR #374, 2026-07-11 — same monitoring-events builder as the posture
// summary). Render this text directly instead of composing local drift copy —
// the backend already knows what changed and why it matters. `targetId`/
// `eventId`/`deepLink` let a push tap or an in-app selection route straight to
// (and highlight) the event that triggered it.
export interface ServerChangedEvidence {
  label: string;
  previous: unknown;
  current: unknown;
}

export interface ServerDeepLink {
  route: string;
  targetId: string;
  eventId: string;
}

export interface ServerMonitoringEvent {
  eventId: string;
  targetId: string;
  title: string | null;
  message: string | null;
  severity: string | null;
  nextAction: string | null;
  changedEvidence: ServerChangedEvidence[];
  deepLink: ServerDeepLink | null;
}

function coerceDeepLink(raw: unknown): ServerDeepLink | null {
  if (!raw || typeof raw !== 'object') return null;
  const dl = raw as Record<string, unknown>;
  if (
    typeof dl.route === 'string' &&
    typeof dl.targetId === 'string' &&
    typeof dl.eventId === 'string'
  ) {
    return { route: dl.route, targetId: dl.targetId, eventId: dl.eventId };
  }
  return null;
}

function coerceChangedEvidence(raw: unknown): ServerChangedEvidence[] {
  if (!Array.isArray(raw)) return [];
  const out: ServerChangedEvidence[] = [];
  for (const item of raw) {
    if (item && typeof item === 'object') {
      const e = item as Record<string, unknown>;
      if (typeof e.label === 'string') {
        out.push({ label: e.label, previous: e.previous ?? null, current: e.current ?? null });
      }
    }
  }
  return out;
}

function coerceServerEvent(raw: unknown): ServerMonitoringEvent | null {
  if (!raw || typeof raw !== 'object') return null;
  const e = raw as Record<string, unknown>;
  // targetId/eventId are the identity contract — without both, this event can't
  // be routed to or highlighted, so treat it as absent rather than partial.
  if (typeof e.targetId !== 'string' || typeof e.eventId !== 'string') return null;
  return {
    eventId: e.eventId,
    targetId: e.targetId,
    title: typeof e.title === 'string' ? e.title : null,
    message: typeof e.message === 'string' ? e.message : null,
    severity: typeof e.severity === 'string' ? e.severity : null,
    nextAction: typeof e.nextAction === 'string' ? e.nextAction : null,
    changedEvidence: coerceChangedEvidence(e.changedEvidence),
    deepLink: coerceDeepLink(e.deepLink),
  };
}

// Server-authored per-target watch-list state from /api/monitoring-cert-summary
// `targets[]`. Consume only the compact status + change copy plus (gated) the
// full explanation events, keyed by server target id. Defensively coerced.
export interface ServerTargetStatus {
  state: string | null;
  severity: string | null;
  changeTitle: string | null;
  nextCheckAt: string | null;
  // Full server-authored explanation(s) for the most recent check, gated on
  // `mobile-monitoring-explanations-v1`. Empty when the capability is absent or
  // the target has no recent events — callers fall back to local/history copy.
  events: ServerMonitoringEvent[];
}

function coerceTargetStatus(t: Record<string, unknown>, includeEvents: boolean): ServerTargetStatus {
  const status = (t.status ?? {}) as Record<string, unknown>;
  const change = (t.change ?? {}) as Record<string, unknown>;
  const nextCheck = (t.nextCheck ?? {}) as Record<string, unknown>;
  const events =
    includeEvents && Array.isArray(t.events)
      ? t.events.map(coerceServerEvent).filter((e): e is ServerMonitoringEvent => e !== null)
      : [];
  return {
    state: typeof status.state === 'string' ? status.state : null,
    severity: typeof status.severity === 'string' ? status.severity : null,
    changeTitle:
      change.changed === true && typeof change.title === 'string' ? change.title : null,
    nextCheckAt: typeof nextCheck.scheduledAt === 'string' ? nextCheck.scheduledAt : null,
    events,
  };
}

// Returns a map of serverTargetId → status, or null when unavailable / ungated.
// Separate call from fetchCertServerSummary (below) so the aggregate home-screen
// summary stays untouched; this is the per-target read the watch detail and (if
// adopted) the watch list row use.
export async function fetchCertTargetStatus(): Promise<Map<string, ServerTargetStatus> | null> {
  try {
    const features = await getMonitoringFeatures();
    if (!features?.includes('cert-watchlist-summary-v1')) return null;
    // Additive: only read the new explanation fields once the backend advertises
    // the capability. Older servers still populate state/severity/changeTitle.
    const includeEvents = features.includes('mobile-monitoring-explanations-v1');
    const owner = await getOwnerToken();
    const res = await fetch(`${BASE_URL}/api/monitoring-cert-summary`, {
      headers: { ...CLIENT_HEADERS, 'X-Scan-Owner': owner },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { targets?: unknown };
    if (!Array.isArray(data.targets)) return null;
    const map = new Map<string, ServerTargetStatus>();
    for (const raw of data.targets) {
      if (raw && typeof raw === 'object') {
        const t = raw as Record<string, unknown>;
        if (typeof t.id === 'string') map.set(t.id, coerceTargetStatus(t, includeEvents));
      }
    }
    return map;
  } catch {
    return null;
  }
}

// The owner-scoped Cert Watch home-screen summary (backend 1.15.x,
// GET /api/monitoring-cert-summary). We deliberately consume only the compact
// `summary` counts and `push` health — the fields the home screen renders —
// to keep the shape surface minimal. Everything is defensively coerced.
export interface CertServerSummary {
  totalCerts: number;
  needsAttention: number;
  expiringCerts: number;
  expiredCerts: number;
  unreachableCerts: number;
  nextCheckAt: string | null;
  pushConfigured: boolean;
  pushReady: boolean;
}

function asCount(v: unknown): number {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : 0;
}

export async function fetchCertServerSummary(): Promise<CertServerSummary | null> {
  try {
    const features = await getMonitoringFeatures();
    if (!features?.includes('cert-watchlist-summary-v1')) return null;
    const owner = await getOwnerToken();
    const res = await fetch(`${BASE_URL}/api/monitoring-cert-summary`, {
      headers: { ...CLIENT_HEADERS, 'X-Scan-Owner': owner },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as {
      summary?: Record<string, unknown>;
      push?: { configured?: unknown; readyDevices?: unknown };
    };
    const s = data.summary;
    if (!s || typeof s !== 'object') return null;
    return {
      totalCerts: asCount(s.totalCerts),
      needsAttention: asCount(s.needsAttention),
      expiringCerts: asCount(s.expiringCerts),
      expiredCerts: asCount(s.expiredCerts),
      unreachableCerts: asCount(s.unreachableCerts),
      nextCheckAt: typeof s.nextCheckAt === 'string' ? s.nextCheckAt : null,
      pushConfigured: data.push?.configured === true,
      pushReady: asCount(data.push?.readyDevices) > 0,
    };
  } catch {
    return null;
  }
}

/**
 * Fetch the operational health of the server-side monitoring pipeline
 * (GET /api/monitoring-health) for the home screen's monitoring-confidence
 * caption. Purely additive UI: returns null on any failure (network, non-200,
 * shape drift) and the caller renders nothing.
 */
export async function fetchMonitoringHealth(): Promise<ParsedMonitoringHealth | null> {
  try {
    const owner = await getOwnerToken();
    const res = await fetch(`${BASE_URL}/api/monitoring-health`, {
      headers: { ...CLIENT_HEADERS, 'X-Scan-Owner': owner },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return null;
    return parseMonitoringHealth(await res.json());
  } catch {
    return null;
  }
}

/**
 * Fetch the backend's owner-scoped attention-first rollup
 * (GET /api/monitoring-attention) — the ordered "needs attention" list plus
 * summary counts/state the home screen previously derived on-device. Gated on
 * the `monitoring-attention-v1` monitoring feature: when the flag is absent the
 * app never calls and the caller falls back to the local derivation
 * (src/lib/attention.ts). Returns null on any failure (ungated, offline,
 * non-200, shape drift) so absence is byte-identical to the pre-adoption path.
 */
export async function fetchMonitoringAttention(limit = 100): Promise<ParsedAttention | null> {
  try {
    const features = await getMonitoringFeatures();
    if (!features?.includes('monitoring-attention-v1')) return null;
    const owner = await getOwnerToken();
    const url = `${BASE_URL}/api/monitoring-attention?appId=${encodeURIComponent(APP_ID)}&limit=${limit}`;
    const res = await fetch(url, {
      headers: { ...CLIENT_HEADERS, 'X-Scan-Owner': owner },
      signal: AbortSignal.timeout(15000),
    });
    if (!res.ok) return null;
    return parseMonitoringAttention(await res.json());
  } catch {
    return null;
  }
}

/** Stop server-side monitoring for a target. Best-effort. */
export async function deleteMonitoringTarget(id: string): Promise<void> {
  try {
    const owner = await getOwnerToken();
    await fetch(`${BASE_URL}/api/monitoring-targets/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: { ...CLIENT_HEADERS, 'X-Scan-Owner': owner },
      signal: AbortSignal.timeout(15000),
    });
  } catch {
    // Best-effort.
  }
}

export interface TestNotificationResult {
  ok: boolean;
  message: string;
}

interface DeviceListResponse {
  devices?: Array<{ id?: string; appId?: string }>;
}

/**
 * Ask the backend to send a test push to this device, so the user can confirm the
 * whole push pipeline (APNs registration → delivery) on demand rather than waiting
 * for a real cert event. Per BACKEND-API.md the test endpoint is keyed by the
 * registration id (POST /api/notification-devices/:id/test, owner-scoped), so we
 * first look up this app's registration via the list (the raw token is never
 * echoed; we match on appId, falling back to the owner's only device).
 */
export async function sendTestNotification(): Promise<TestNotificationResult> {
  try {
    const owner = await getOwnerToken();
    const headers = { ...CLIENT_HEADERS, 'X-Scan-Owner': owner };

    const listRes = await fetch(`${BASE_URL}/api/notification-devices`, {
      headers,
      signal: AbortSignal.timeout(15000),
    });
    if (!listRes.ok) {
      return { ok: false, message: 'Could not check your device registration. Try again shortly.' };
    }
    const { devices = [] } = (await listRes.json()) as DeviceListResponse;
    const device = devices.find((d) => d.appId === APP_ID) ?? devices[0];
    if (!device?.id) {
      return { ok: false, message: "This device isn't registered for notifications yet. Allow notifications, reopen the app, then try again." };
    }

    const res = await fetch(`${BASE_URL}/api/notification-devices/${encodeURIComponent(device.id)}/test`, {
      method: 'POST',
      headers,
      signal: AbortSignal.timeout(15000),
    });
    if (res.ok) {
      return { ok: true, message: 'Test notification sent. It should arrive on your device shortly.' };
    }
    if (res.status === 503) {
      return { ok: false, message: "The server couldn't deliver the test push right now. Try again shortly." };
    }
    if (res.status === 404) {
      return { ok: false, message: 'Your registration was not found. Reopen the app to re-register, then try again.' };
    }
    return { ok: false, message: `Couldn't send a test notification (server ${res.status}).` };
  } catch {
    return { ok: false, message: 'Could not reach the server. Check your connection.' };
  }
}
