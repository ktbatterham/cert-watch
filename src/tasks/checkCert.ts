import { patchWatch } from '../storage/watches';
import { addEvent } from '../storage/events';
import { fetchLiveCertInfo } from '../api/client';
import type { CertWatch, CertEvent, CertInfo } from '../types';

export const EXPIRY_WARN_DAYS = [30, 14, 7, 1];

// The tightest warning band a cert with `days` remaining has entered, or null if
// it's still outside the widest band. Used instead of exact-day matching so a
// background check that skips the precise threshold day (e.g. 8 -> 6 never lands
// on 7) still surfaces a warning.
export function warningBand(days: number): number | null {
  const crossed = EXPIRY_WARN_DAYS.filter((t) => days <= t);
  return crossed.length ? Math.min(...crossed) : null;
}

// Serials can come from two sources in different cases/separators (crt.sh is
// lowercase hex; the live endpoint is uppercase). Normalise before comparing so
// switching source doesn't look like a renewal.
export function normalizeSerial(serial: string | null): string | null {
  if (!serial) return serial;
  const hex = serial.replace(/[^0-9a-fA-F]/g, '').toUpperCase();
  return hex || serial;
}

// Large/CDN/multi-leaf hosts (e.g. github.com) legitimately serve several
// concurrently-valid leaf certificates with different serials — a serial-only
// comparison fires a false "renewed" event on every leaf flip even though the
// certificate hasn't actually been reissued (backend request #11). Mirrors the
// backend's certificateValidityMovedForward()/movedForward() guard in
// server/certMonitoring.mjs: only treat a serial change as a genuine renewal
// when the expiry has made a real forward move. The backend also checks
// validFrom, but the on-device checker never has that available — both the
// live-cert endpoint and crt.sh only surface not-after (see
// src/api/schemas.ts / fetchCertInfoFromCrtSh) — so this checks validTo only.
// Keeping the semantics aligned means on-device and server-side classification
// can't contradict each other for the same certificate.
export function certValidityMovedForward(
  prevExpiry: string | null,
  nextExpiry: string,
): boolean {
  const prevTime = prevExpiry ? new Date(prevExpiry).getTime() : NaN;
  const nextTime = new Date(nextExpiry).getTime();
  return Number.isFinite(prevTime) && Number.isFinite(nextTime) && nextTime > prevTime;
}

// Authoritative served cert via the SecURL backend, falling back to crt.sh's CT
// logs when the backend is unavailable.
export async function fetchCertInfo(domain: string): Promise<CertInfo> {
  const live = await fetchLiveCertInfo(domain);
  if (live) return live;
  return fetchCertInfoFromCrtSh(domain);
}

async function fetchCertInfoFromCrtSh(domain: string): Promise<CertInfo> {
  const url = `https://crt.sh/?identity=${encodeURIComponent(domain)}&output=json`;
  const res = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!res.ok) throw new Error(`crt.sh returned ${res.status}`);

  const data: Array<{
    serial_number: string;
    not_after: string;
    issuer_name: string;
    name_value: string;
  }> = await res.json();

  if (!Array.isArray(data) || data.length === 0) {
    throw new Error(`No certificates found for ${domain}`);
  }

  const now = new Date();
  const valid = data
    .filter((c) => {
      // crt.sh is third-party data — guard against malformed entries.
      const names = (c.name_value ?? '').split('\n');
      return names.includes(domain) || names.includes(`*.${domain.split('.').slice(1).join('.')}`);
    })
    .filter((c) => new Date(c.not_after) > now)
    .sort((a, b) => new Date(b.not_after).getTime() - new Date(a.not_after).getTime());

  const cert = valid[0] ?? data.sort((a, b) =>
    new Date(b.not_after).getTime() - new Date(a.not_after).getTime(),
  )[0];

  const expiry = new Date(cert.not_after);
  const daysUntilExpiry = Math.ceil((expiry.getTime() - now.getTime()) / 86_400_000);
  const issuer = cert.issuer_name?.match(/CN=([^,]+)/)?.[1] ?? cert.issuer_name ?? 'Unknown';

  return {
    serial: cert.serial_number,
    expiry: cert.not_after,
    issuer,
    daysUntilExpiry,
  };
}

// Certs expiring within this many days count as "critical" for the initial check.
export const INITIAL_CRITICAL_DAYS = 7;

// On first add there is no prior state, so the backend deliberately won't push
// (its events are transition-only, to avoid "you just added this" spam) and the
// on-device checker pre-seeds the warning band so it won't re-alert either. That
// means an already-expired or critically-near cert would be added in total
// silence. This surfaces that one case immediately from the state the scan
// already returned — returns an event to notify on, or null when the cert is
// healthy enough to wait for normal monitoring.
export function initialCriticalEvent(watch: CertWatch): CertEvent | null {
  const days = watch.daysUntilExpiry;
  if (days === null || days > INITIAL_CRITICAL_DAYS) return null;
  return {
    id: `${Date.now()}-${watch.id}`,
    watchId: watch.id,
    domain: watch.domain,
    detectedAt: new Date().toISOString(),
    eventType: days <= 0 ? 'expired' : 'expiring_soon',
    daysUntilExpiry: days,
    oldSerial: null,
    newSerial: watch.certSerial,
    oldIssuer: null,
    newIssuer: watch.certIssuer,
    oldExpiry: null,
    newExpiry: watch.certExpiry,
  };
}

export function isDue(watch: CertWatch): boolean {
  if (!watch.lastCheckedAt) return true;
  const elapsed = Date.now() - new Date(watch.lastCheckedAt).getTime();
  return elapsed >= watch.checkIntervalHours * 3_600_000;
}

/**
 * Checks one watch and saves the result. With `recordFailure: false` a failed
 * fetch throws and leaves the watch as it was, instead of saving an "unreachable"
 * alert against the site.
 */
export async function checkCert(
  watch: CertWatch,
  { recordFailure = true }: { recordFailure?: boolean } = {},
): Promise<CertEvent | null> {
  let certInfo: CertInfo;

  try {
    certInfo = await fetchCertInfo(watch.domain);
  } catch (error) {
    if (!recordFailure) throw error;
    const event: CertEvent = {
      id: `${Date.now()}-${watch.id}`,
      watchId: watch.id,
      domain: watch.domain,
      detectedAt: new Date().toISOString(),
      eventType: 'unreachable',
      daysUntilExpiry: null,
      oldSerial: watch.certSerial,
      newSerial: null,
      oldIssuer: watch.certIssuer,
      newIssuer: null,
      oldExpiry: watch.certExpiry,
      newExpiry: null,
    };
    await patchWatch(watch.id, { lastCheckedAt: new Date().toISOString(), hasAlert: true });
    await addEvent(event);
    return event;
  }

  const prevWarned = watch.lastWarnedThreshold ?? null;
  const updated: Partial<CertWatch> = {
    lastCheckedAt: new Date().toISOString(),
    certSerial: certInfo.serial,
    certExpiry: certInfo.expiry,
    certIssuer: certInfo.issuer,
    daysUntilExpiry: certInfo.daysUntilExpiry,
    hasAlert: false,
    lastWarnedThreshold: prevWarned,
  };

  let event: CertEvent | null = null;

  // Certificate renewed or replaced — serial change alone isn't enough (see
  // certValidityMovedForward above); require a genuine forward move in expiry
  // too, or a multi-leaf host's routine serial flip reads as a false renewal.
  if (
    watch.certSerial &&
    normalizeSerial(watch.certSerial) !== normalizeSerial(certInfo.serial) &&
    certValidityMovedForward(watch.certExpiry, certInfo.expiry)
  ) {
    const eventType = certInfo.daysUntilExpiry <= 0 ? 'expired' : 'renewed';
    event = {
      id: `${Date.now()}-${watch.id}`,
      watchId: watch.id,
      domain: watch.domain,
      detectedAt: new Date().toISOString(),
      eventType,
      daysUntilExpiry: certInfo.daysUntilExpiry,
      oldSerial: watch.certSerial,
      newSerial: certInfo.serial,
      oldIssuer: watch.certIssuer,
      newIssuer: certInfo.issuer,
      oldExpiry: watch.certExpiry,
      newExpiry: certInfo.expiry,
    };
    updated.hasAlert = eventType !== 'renewed';
    // New cert in place — clear the warning band so it re-arms for this cert.
    if (eventType === 'renewed') updated.lastWarnedThreshold = null;
  } else if (certInfo.daysUntilExpiry <= 0) {
    event = {
      id: `${Date.now()}-${watch.id}`,
      watchId: watch.id,
      domain: watch.domain,
      detectedAt: new Date().toISOString(),
      eventType: 'expired',
      daysUntilExpiry: certInfo.daysUntilExpiry,
      oldSerial: watch.certSerial,
      newSerial: certInfo.serial,
      oldIssuer: watch.certIssuer,
      newIssuer: certInfo.issuer,
      oldExpiry: watch.certExpiry,
      newExpiry: certInfo.expiry,
    };
    updated.hasAlert = true;
  } else {
    // Expiring soon: alert when the cert has entered a tighter warning band than
    // we've already alerted on for this cert. Crossing-based (not exact-day) so a
    // skipped background check can't slip past a threshold silently.
    const band = warningBand(certInfo.daysUntilExpiry);
    if (band !== null && (prevWarned === null || band < prevWarned)) {
      event = {
        id: `${Date.now()}-${watch.id}`,
        watchId: watch.id,
        domain: watch.domain,
        detectedAt: new Date().toISOString(),
        eventType: 'expiring_soon',
        daysUntilExpiry: certInfo.daysUntilExpiry,
        oldSerial: watch.certSerial,
        newSerial: certInfo.serial,
        oldIssuer: watch.certIssuer,
        newIssuer: certInfo.issuer,
        oldExpiry: watch.certExpiry,
        newExpiry: certInfo.expiry,
      };
      updated.hasAlert = true;
      updated.lastWarnedThreshold = band;
    }
  }

  await patchWatch(watch.id, updated);
  if (event) await addEvent(event);
  return event;
}
