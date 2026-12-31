import React, { useState, useCallback } from 'react';
import {
  View, Text, ScrollView, TouchableOpacity,
  StyleSheet, ActivityIndicator, Alert, RefreshControl, Share,
} from 'react-native';
import { Stack, useLocalSearchParams, useRouter, useFocusEffect } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { colors, spacing, typography, radius, expiryColor } from '../../src/theme';
import { ExpiryBadge } from '../../src/components/ExpiryBadge';
import { SectionCard } from '../../src/components/SectionCard';
import { CertEventRow } from '../../src/components/CertEventRow';
import { ServerTimeline } from '../../src/components/ServerTimeline';
import { ServerEventCard } from '../../src/components/ServerEventCard';
import { loadWatches, patchWatch } from '../../src/storage/watches';
import { syncWatchWithServer } from '../../src/lib/serverRegistration';
import { getEventsForWatch } from '../../src/storage/events';
import { useWatches } from '../../src/hooks/useWatches';
import { useChecker } from '../../src/hooks/useChecker';
import { scheduleCertNotification } from '../../src/notifications';
import {
  fetchCertTargetHistory,
  fetchMonitoringTimeline,
  fetchCertTargetStatus,
  type CertHistoryEntry,
  type TimelineEvent,
  type ServerMonitoringEvent,
} from '../../src/api/client';
import { haptics } from '../../src/haptics';
import { openScanHandoff, shareHandoffUrl } from '../../src/lib/webHandoff';
import type { CertWatch, CertEvent } from '../../src/types';

export default function WatchDetailScreen() {
  const { id, eventId } = useLocalSearchParams<{ id: string; eventId?: string }>();
  const router = useRouter();
  const { remove, clearAlert } = useWatches();
  const { check } = useChecker();

  const [watch, setWatch] = useState<CertWatch | null>(null);
  const [events, setEvents] = useState<CertEvent[]>([]);
  const [serverHistory, setServerHistory] = useState<CertHistoryEntry[]>([]);
  const [serverTimeline, setServerTimeline] = useState<TimelineEvent[] | null>(null);
  const [serverEvents, setServerEvents] = useState<ServerMonitoringEvent[]>([]);
  const [checking, setChecking] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const load = useCallback(async () => {
    if (!id) return;
    const watches = await loadWatches();
    const w = watches.find((x) => x.id === id);
    if (!w) return;
    setWatch(w);
    const evts = await getEventsForWatch(id);
    setEvents(evts.sort((a, b) =>
      new Date(b.detectedAt).getTime() - new Date(a.detectedAt).getTime(),
    ));
    // Pull the backend's authoritative monitoring timeline (best-effort) and,
    // gated on mobile-monitoring-explanations-v1, the fuller server-authored
    // explanation for the most recent check.
    if (w.serverTargetId) {
      // Prefer the purpose-built monitoring-timeline-v1 feed; fall back to the
      // raw /history feed when the capability is absent or the request fails.
      const timeline = await fetchMonitoringTimeline(w.serverTargetId);
      setServerTimeline(timeline);
      if (timeline === null) {
        setServerHistory(await fetchCertTargetHistory(w.serverTargetId));
      } else {
        setServerHistory([]);
      }
      const statusMap = await fetchCertTargetStatus();
      setServerEvents(statusMap?.get(w.serverTargetId)?.events ?? []);
    }
    if (w.hasAlert) await clearAlert(id);
  }, [id, clearAlert]);

  useFocusEffect(useCallback(() => { load(); }, [load]));

  const handleRefresh = async () => {
    setRefreshing(true);
    await load();
    setRefreshing(false);
  };

  const handleCheckNow = async () => {
    if (!watch) return;
    haptics.light();
    setChecking(true);
    try {
      const { event } = await check(watch);
      if (event) {
        haptics.warning();
        await scheduleCertNotification(event);
      }
      await load();
    } catch (e: any) {
      haptics.error();
      Alert.alert('Check failed', e.message ?? 'Could not retrieve certificate data.');
    } finally {
      setChecking(false);
    }
  };

  const handleDelete = () => {
    if (!watch) return;
    haptics.medium();
    Alert.alert(
      'Remove watch',
      `Stop watching ${watch.domain}?`,
      [
        { text: 'Cancel', style: 'cancel' },
        {
          text: 'Remove',
          style: 'destructive',
          onPress: async () => {
            await remove(watch.id);
            router.back();
          },
        },
      ],
    );
  };

  if (!watch) {
    return (
      <View style={styles.centered}>
        <ActivityIndicator color={colors.accentLight} />
      </View>
    );
  }

  const expiryMs = watch.certExpiry ? new Date(watch.certExpiry).getTime() - Date.now() : null;
  const daysLeft = expiryMs !== null ? Math.ceil(expiryMs / 86_400_000) : null;

  // Separate from the self-scan handoff above: opens the native share sheet so
  // the user can send this watch's status to someone else, rather than opening
  // their own browser. Logs (dev-only console, no domain to Sentry) whether the
  // share actually completed vs. was dismissed, so this isn't a black box.
  const handleShare = async () => {
    haptics.light();
    const url = shareHandoffUrl(watch.domain);
    const message = daysLeft !== null
      ? `${watch.domain}'s TLS cert expires in ${daysLeft} day${daysLeft === 1 ? '' : 's'} — I'm watching it with Cert Watch. Full security posture: ${url}`
      : `I'm watching ${watch.domain}'s TLS cert with Cert Watch. Full security posture: ${url}`;
    try {
      const result = await Share.share({ message });
      if (__DEV__) {
        const outcome = result.action === Share.dismissedAction ? 'dismissed' : 'completed';
        // eslint-disable-next-line no-console
        console.log(`[share] watch status share ${outcome}${result.activityType ? ` via ${result.activityType}` : ''}`);
      }
    } catch (e) {
      if (__DEV__) {
        // eslint-disable-next-line no-console
        console.warn('[share] watch status share failed', e);
      }
    }
  };

  return (
    <>
    <Stack.Screen
      options={{
        headerRight: () => (
          <TouchableOpacity
            onPress={handleShare}
            activeOpacity={0.7}
            style={styles.headerShareBtn}
            accessibilityLabel={`Share ${watch.domain}'s certificate status`}
            accessibilityRole="button"
          >
            <Ionicons name="share-outline" size={22} color={colors.accentLight} />
          </TouchableOpacity>
        ),
      }}
    />
    <ScrollView
      style={styles.screen}
      contentContainerStyle={styles.content}
      refreshControl={
        <RefreshControl
          refreshing={refreshing}
          onRefresh={handleRefresh}
          tintColor={colors.accentLight}
        />
      }
    >

      {/* Hero */}
      <SectionCard style={styles.hero}>
        <View style={styles.heroTop}>
          <ExpiryBadge days={daysLeft} size="lg" />
          <View style={styles.heroMeta}>
            <Text style={styles.heroDomain}>{watch.domain}</Text>
            {watch.certIssuer && (
              <Text style={styles.heroIssuer} numberOfLines={2}>{watch.certIssuer}</Text>
            )}
            {watch.certExpiry && (
              <Text style={[styles.heroExpiry, { color: expiryColor(daysLeft) }]}>
                {daysLeft !== null && daysLeft <= 0
                  ? 'Expired'
                  : `Expires ${new Date(watch.certExpiry).toLocaleDateString()}`}
              </Text>
            )}
            {watch.lastCheckedAt && (
              <Text style={styles.heroTime}>
                Checked {formatRelative(watch.lastCheckedAt)}
              </Text>
            )}
          </View>
        </View>

        <TouchableOpacity
          style={[styles.actionBtn, styles.primaryBtn]}
          onPress={handleCheckNow}
          disabled={checking}
          activeOpacity={0.8}
          accessibilityLabel={checking ? 'Checking certificate now' : `Check ${watch.domain}'s certificate now`}
          accessibilityRole="button"
        >
          {checking ? (
            <ActivityIndicator size="small" color={colors.textPrimary} />
          ) : (
            <Ionicons name="refresh-outline" size={16} color={colors.textPrimary} />
          )}
          <Text style={styles.actionBtnText}>
            {checking ? 'Checking…' : 'Check now'}
          </Text>
        </TouchableOpacity>
      </SectionCard>

      {/* Mobile → web handoff: Cert Watch covers the certificate; the web app runs
          a full posture scan of the whole site (contract MOBILE-WEB-GROWTH).
          Copy matches the contract's per-context wording exactly: the default
          "Check full site posture" for a healthy cert, and the more direct
          "Open full SecURL scan" once the cert is expiring or already expired
          — the highest-intent moment to push someone to the full scan. The
          30-day threshold matches this app's own expiryColor() warning band
          and the push-notification EXPIRY_WARN_DAYS bands, not a new number. */}
      <TouchableOpacity
        style={styles.webHandoffBtn}
        onPress={() => { haptics.light(); openScanHandoff(watch.domain); }}
        activeOpacity={0.8}
        accessibilityLabel={
          daysLeft !== null && daysLeft <= 30
            ? 'Open a full SecURL scan on the web'
            : 'Check the full site posture on the web'
        }
      >
        <Ionicons name="open-outline" size={16} color={colors.accentLight} />
        <Text style={styles.webHandoffText}>
          {daysLeft !== null && daysLeft <= 30 ? 'Open full SecURL scan' : 'Check full site posture'}
        </Text>
      </TouchableOpacity>

      {/* Certificate details */}
      {watch.certSerial && (
        <View>
          <Text style={styles.sectionLabel}>Certificate details</Text>
          <SectionCard>
            <DetailRow label="Serial" value={watch.certSerial.slice(0, 20) + '…'} mono />
            {watch.certExpiry && (
              <DetailRow label="Expires" value={new Date(watch.certExpiry).toUTCString()} />
            )}
            {watch.certIssuer && (
              <DetailRow label="Issuer" value={watch.certIssuer} />
            )}
          </SectionCard>
        </View>
      )}

      {/* Server-authored explanation for the most recent monitored check —
          mobile-monitoring-explanations-v1. Renders backend title/message/
          changedEvidence/severity/nextAction directly; no locally-composed
          copy. Sits above the checked-eventType timeline below, which stays
          as the full historical fallback when this capability is absent. */}
      {serverEvents.length > 0 && (
        <View>
          <Text style={styles.sectionLabel}>What changed (server-monitored)</Text>
          <SectionCard style={{ padding: 0 }}>
            {serverEvents.map((event) => (
              <ServerEventCard
                key={event.eventId}
                event={event}
                highlighted={event.eventId === eventId}
              />
            ))}
          </SectionCard>
        </View>
      )}

      {/* Server monitoring timeline */}
      {watch.serverTargetId && (
        <View>
          <Text style={styles.sectionLabel}>Monitoring timeline</Text>
          <ServerTimeline entries={serverHistory} events={serverTimeline} />
        </View>
      )}

      {/* On-device events */}
      {events.length > 0 && (
        <View>
          <Text style={styles.sectionLabel}>
            On-device events ({events.length})
          </Text>
          <SectionCard style={{ padding: 0 }}>
            {events.map((event) => (
              <CertEventRow key={event.id} event={event} />
            ))}
          </SectionCard>
        </View>
      )}

      {/* Check interval */}
      <View>
        <Text style={styles.sectionLabel}>Check interval</Text>
        <SectionCard>
          <View style={styles.intervalRow}>
            {([1, 6, 24] as const).map((hrs) => (
              <TouchableOpacity
                key={hrs}
                style={[
                  styles.intervalBtn,
                  watch.checkIntervalHours === hrs && styles.intervalBtnActive,
                ]}
                onPress={async () => {
                  setWatch({ ...watch, checkIntervalHours: hrs });
                  await patchWatch(watch.id, { checkIntervalHours: hrs });
                  // If this fails, the list retries it the next time it loads.
                  await syncWatchWithServer(watch.id, true);
                }}
                activeOpacity={0.8}
              >
                <Text style={[
                  styles.intervalBtnText,
                  watch.checkIntervalHours === hrs && styles.intervalBtnTextActive,
                ]}>
                  {hrs === 1 ? '1h' : hrs === 6 ? '6h' : '24h'}
                </Text>
              </TouchableOpacity>
            ))}
          </View>
          <Text style={styles.intervalNote}>
            The server checks at this interval and alerts you even when the app is closed. This
            phone also checks in the background when the system allows it.
          </Text>
        </SectionCard>
      </View>

      {/* Delete */}
      <TouchableOpacity
        style={styles.deleteBtn}
        onPress={handleDelete}
        activeOpacity={0.8}
        accessibilityLabel={`Remove ${watch.domain} from your watch list`}
        accessibilityRole="button"
      >
        <Ionicons name="trash-outline" size={16} color={colors.critical} />
        <Text style={styles.deleteBtnText}>Remove watch</Text>
      </TouchableOpacity>

    </ScrollView>
    </>
  );
}

function DetailRow({ label, value, mono = false }: { label: string; value: string; mono?: boolean }) {
  return (
    <View style={detailStyles.row}>
      <Text style={detailStyles.label}>{label}</Text>
      <Text style={[detailStyles.value, mono && detailStyles.mono]} numberOfLines={2}>{value}</Text>
    </View>
  );
}

const detailStyles = StyleSheet.create({
  row: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'flex-start',
    paddingVertical: spacing.xs + 2,
    borderBottomWidth: 1,
    borderBottomColor: colors.borderSubtle,
  },
  label: { color: colors.textMuted, fontSize: typography.xs, fontWeight: '600', flex: 1 },
  value: { color: colors.textSecondary, fontSize: typography.xs, flex: 2, textAlign: 'right' },
  mono: { fontFamily: 'monospace', fontSize: 10 },
});

function formatRelative(iso: string): string {
  const diff = Date.now() - new Date(iso).getTime();
  const mins = Math.floor(diff / 60_000);
  if (mins < 1) return 'just now';
  if (mins < 60) return `${mins}m ago`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 24) return `${hrs}h ago`;
  return new Date(iso).toLocaleDateString();
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: colors.bg },
  content: { padding: spacing.md, gap: spacing.md, paddingBottom: spacing.xl * 2 },
  centered: { flex: 1, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.bg },
  hero: { gap: spacing.md },
  heroTop: { flexDirection: 'row', gap: spacing.md, alignItems: 'flex-start' },
  heroMeta: { flex: 1, gap: 3 },
  heroDomain: { color: colors.textPrimary, fontSize: typography.md, fontWeight: '700' },
  heroIssuer: { color: colors.textMuted, fontSize: typography.xs, lineHeight: 16 },
  heroExpiry: { fontSize: typography.xs, fontWeight: '600' },
  heroTime: { color: colors.textMuted, fontSize: typography.xs },
  actionBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
    paddingVertical: spacing.sm + 2,
    borderRadius: radius.full,
  },
  primaryBtn: { backgroundColor: colors.accent },
  actionBtnText: { color: colors.textPrimary, fontSize: typography.sm, fontWeight: '600' },
  sectionLabel: {
    color: colors.textMuted,
    fontSize: typography.xs,
    fontWeight: '600',
    textTransform: 'uppercase',
    letterSpacing: 0.8,
    marginBottom: spacing.sm,
    marginTop: spacing.xs,
  },
  intervalRow: { flexDirection: 'row', gap: spacing.sm, marginBottom: spacing.sm },
  intervalBtn: {
    flex: 1,
    paddingVertical: spacing.sm + 2,
    borderRadius: radius.md,
    alignItems: 'center',
    borderWidth: 1,
    borderColor: colors.border,
  },
  intervalBtnActive: { backgroundColor: colors.accentBg, borderColor: colors.accent },
  intervalBtnText: { color: colors.textSecondary, fontSize: typography.sm, fontWeight: '600' },
  intervalBtnTextActive: { color: colors.accentLight },
  intervalNote: { color: colors.textMuted, fontSize: typography.xs, lineHeight: 17 },
  deleteBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.sm,
    paddingVertical: spacing.md,
    borderRadius: radius.full,
    borderWidth: 1,
    borderColor: colors.criticalBg,
    marginTop: spacing.lg,
  },
  deleteBtnText: { color: colors.critical, fontSize: typography.base, fontWeight: '600' },
  webHandoffBtn: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'center',
    gap: spacing.xs,
    paddingVertical: spacing.sm + 2,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: colors.border,
  },
  webHandoffText: { color: colors.accentLight, fontSize: typography.sm, fontWeight: '600' },
  headerShareBtn: { paddingHorizontal: spacing.sm, paddingVertical: spacing.xs },
});
