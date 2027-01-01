import { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Linking,
  Pressable,
  RefreshControl,
  ScrollView,
  StyleSheet,
  View,
} from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { Avatar } from '@/components/Avatar';
import { Card } from '@/components/Card';
import { Chip } from '@/components/Chip';
import { DetailRow } from '@/components/DetailRow';
import { showDialog } from '@/components/Dialog';
import { SecondaryButton } from '@/components/Button';
import { Icon } from '@/components/Icon';
import { ShiftStatus } from '@/components/ShiftStatus';
import { messageFor } from '@/components/States';
import { openDocumentUrl } from '@/components/StopPaperwork';
import { Body, Display, SectionLabel, Small, Tiny } from '@/components/Text';
import { useMyCustomerShifts } from '@/features/customerShift/queries';
import * as buffer from '@/features/location/buffer';
import * as tracking from '@/features/location/tracking';
import * as podOutbox from '@/features/pod/outbox';
import type { RefusedEntry } from '@/features/pod/outbox';
import * as proofSync from '@/features/pod/sync';
import {
  useNeedsAttention,
  useQueuedShiftTaps,
  useWaitingCount,
} from '@/features/pod/usePendingProof';
import { pickProfilePhoto, takeProfilePhoto } from '@/features/profile/photo';
import { useMe, useRemoveAvatar, useSetAvatar } from '@/features/tasks/queries';
import { STATUS_LABELS } from '@/features/tasks/statusFlow';
import { env } from '@/lib/env';

import { callNumber, sendEmail } from '@/lib/navigate';
import { formatPhone } from '@/lib/phone';
import { useAuth } from '@/state/AuthProvider';
import { useShift } from '@/state/ShiftProvider';
import { color, font } from '@/theme/tokens';

/**
 * Profile, shift, and the honest state of the things the driver cannot see.
 *
 * The queued-fixes row exists because GPS failures are silent by nature: a
 * driver whose phone has been buffering for two hours has no other way to find
 * out, and dispatch wondering why a van vanished is the expensive version of
 * that conversation.
 */
export default function MoreScreen() {
  const insets = useSafeAreaInsets();
  const { signOut } = useAuth();
  const { onShift, tracking: isTracking } = useShift();
  const { data: me, isRefetching, refetch } = useMe();

  const setAvatar = useSetAvatar();
  const removeAvatar = useRemoveAvatar();
  const [photoBusy, setPhotoBusy] = useState(false);

  const [queued, setQueued] = useState(0);
  const [flushing, setFlushing] = useState(false);

  /** Steps and proofs still to send. */
  const pendingProofs = useWaitingCount();
  const [flushingProofs, setFlushingProofs] = useState(false);
  /** What the server would not take, kept on the phone until the driver decides. */
  const refusedProofs = useNeedsAttention();
  /** Starts and ends of customer shifts among them. */
  const shiftTaps = useQueuedShiftTaps();
  const customerShift = useMyCustomerShifts().data?.current;
  /** Its customer, while one is running. It has nothing to do with `onShift`. */
  const runningAt = customerShift?.status === 'RUNNING' ? customerShift.client.name : null;

  const refreshQueue = useCallback(async () => {
    setQueued(await buffer.size());
  }, []);

  const flushProofs = useCallback(async () => {
    setFlushingProofs(true);
    try {
      await proofSync.flush();
    } finally {
      setFlushingProofs(false);
    }
  }, []);

  const openRefused = useCallback(
    async (entry: RefusedEntry) => {
      const { code, message } = entry.refused;
      const choice = await showDialog({
        title: refusedLabel(entry),
        tone: 'warn',
        message: `${message}\n\nCall dispatch if you are not sure what to do.`,
        actions: [
          // The images are gone, so there is nothing left to send.
          ...(code === 'FILES_MISSING'
            ? []
            : [{ label: 'Try again', style: 'primary' as const, value: 'retry' }]),
          { label: 'Delete from this phone', style: 'danger', value: 'delete' },
          { label: 'Close', style: 'cancel' },
        ],
      });

      if (choice === 'retry') {
        await podOutbox.retryRefused(entry.id);
        await flushProofs();
      } else if (choice === 'delete') {
        const sure = await showDialog({
          title: podOutbox.isStep(entry) ? 'Delete this update?' : 'Delete this proof?',
          tone: 'danger',
          message: 'Dispatch has not received it, and it cannot be brought back.',
          actions: [
            { label: 'Delete', style: 'danger', value: 'delete' },
            { label: 'Keep it', style: 'cancel' },
          ],
        });
        if (sure === 'delete') await podOutbox.remove(entry.id);
      }
    },
    [flushProofs],
  );

  useEffect(() => {
    /*
     * The queue depth lives in a native store, not in React, so polling is the
     * only way to observe it and there is nothing to derive during render.
     *
     * The rule below fires on the shape, not the behaviour: `refreshQueue`
     * awaits `buffer.size()` before it sets anything, so the state change lands
     * in a later tick and cannot cascade the render this effect belongs to —
     * which is the thing the rule exists to prevent.
     */
    // eslint-disable-next-line react-hooks/set-state-in-effect -- async: setState runs after an await, not during this render
    void refreshQueue();
    const timer = setInterval(() => void refreshQueue(), 10_000);
    return () => clearInterval(timer);
  }, [refreshQueue]);

  const flushNow = useCallback(async () => {
    setFlushing(true);
    try {
      await tracking.flush();
    } finally {
      setFlushing(false);
      await refreshQueue();
    }
  }, [refreshQueue]);

  const confirmSignOut = useCallback(() => {
    /*
     * Say so when proof is about to be destroyed.
     *
     * Signing out tries one last send and then clears the queue, because on a
     * shared handset proof that cannot go as this driver must never upload as
     * the next one. That is the right rule, but it means the button can
     * permanently discard a stop's evidence — and a driver who has been offline
     * all afternoon has no way to know that from "you will need your password".
     */
    const [tap] = shiftTaps;
    const shiftLine = runningAt
      ? `Your ${runningAt} shift does not end: it keeps running, and dispatch no longer sees your ` +
        'live location. If you are done, end it first. '
      : // Nor does it end one whose End is still here: if that is lost, dispatch sees it running on.
        onShift && !tap
        ? 'This ends your shift and stops sharing your position. '
        : '';

    const unsent = pendingProofs + refusedProofs.length;
    const unsentWhat = [
      ...(unsent > shiftTaps.length ? ['arrivals, photos and signatures'] : []),
      ...(tap ? [`the ${shiftTaps.map((t) => t.step).join(' and ')} of your ${tap.customer} shift`] : []),
    ].join(', and ');
    const proofLine =
      unsent > 0
        ? `${unsent} update${unsent === 1 ? '' : 's'} on this phone ${unsent === 1 ? 'has' : 'have'} not ` +
          `reached dispatch yet: ${unsentWhat}. Signing out now will try once ` +
          'more and then delete them — get back into signal first if you can. ' +
          (tap ? `If they are deleted, dispatch has the wrong hours for your ${tap.customer} shift. ` : '')
        : '';

    void showDialog({
      title: unsent > 0 ? 'Sign out and lose unsent work?' : 'Sign out?',
      tone: unsent > 0 ? 'danger' : 'warn',
      icon: 'log-out',
      message: `${proofLine}${shiftLine}You will need your email and password to get back in.`,
      actions: [
        {
          label: unsent > 0 ? 'Sign out anyway' : 'Sign out',
          style: 'danger',
          onPress: () => void signOut(),
        },
        { label: 'Cancel', style: 'cancel' },
      ],
    });
  }, [onShift, pendingProofs, refusedProofs.length, runningAt, shiftTaps, signOut]);

  /**
   * Take one, choose one, or take the current one down.
   *
   * A dialog rather than a native action sheet, so it matches every other
   * decision in this app and works identically on both platforms. "Remove" only
   * appears when there is something to remove — offering it against an empty
   * avatar is an action that cannot do anything.
   */
  const choosePhoto = useCallback(async () => {
    if (!me || photoBusy) return;

    const choice = await showDialog({
      title: 'Profile picture',
      message: 'Shown to dispatch and on your own profile.',
      icon: 'camera',
      actions: [
        { label: 'Take a photo', style: 'primary', value: 'camera' },
        { label: 'Choose from library', value: 'library' },
        ...(me.avatarUrl
          ? [
              {
                label: 'Remove photo',
                style: 'danger' as const,
                value: 'remove',
              },
            ]
          : []),
        { label: 'Cancel', style: 'cancel' as const, value: 'cancel' },
      ],
    });

    if (!choice || choice === 'cancel') return;

    setPhotoBusy(true);
    try {
      if (choice === 'remove') {
        await removeAvatar.mutateAsync();
        return;
      }

      const photo = choice === 'camera' ? await takeProfilePhoto() : await pickProfilePhoto();
      // Null means they backed out of the picker or refused the permission —
      // the permission case has already explained itself in its own dialog.
      if (!photo) return;

      await setAvatar.mutateAsync(photo);
    } catch (e) {
      void showDialog({
        title: choice === 'remove' ? 'Could not remove the photo' : 'Could not save the photo',
        tone: 'danger',
        message: messageFor(e),
      });
    } finally {
      setPhotoBusy(false);
    }
  }, [me, photoBusy, removeAvatar, setAvatar]);

  const driver = me?.driver;
  const inspectionUrl = driver?.inspectionUrl;

  return (
    <ScrollView
      style={styles.screen}
      contentContainerStyle={[
        styles.content,
        { paddingTop: insets.top + 12, paddingBottom: insets.bottom + 28 },
      ]}
      refreshControl={
        <RefreshControl
          refreshing={isRefetching}
          onRefresh={() => void refetch()}
          tintColor={color.primary}
          colors={[color.primary]}
        />
      }
    >
      <View>
        <View style={styles.profile}>
          {/*
          The photo is the control, not a button beside it. Tapping your own
          picture to change it is the gesture every phone already teaches, and it
          keeps the one affordance on the one thing it affects.

          The camera badge is what says so — without it this reads as decoration,
          and a tap target nobody knows is tappable may as well not exist.
        */}
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={
              me?.avatarUrl ? 'Change your profile picture' : 'Add a profile picture'
            }
            onPress={choosePhoto}
            disabled={!me || photoBusy}
            style={({ pressed }) => [styles.avatarTap, pressed ? styles.avatarPressed : null]}
          >
            <Avatar uri={me?.avatarUrl} name={me?.name} size={58} />

            <View style={styles.avatarBadge}>
              {photoBusy ? (
                <ActivityIndicator size="small" color={color.onPrimary} />
              ) : (
                <Icon name="camera" size={12} color={color.onPrimary} />
              )}
            </View>
          </Pressable>
          <View style={styles.profileText}>
            <Display style={styles.name} numberOfLines={1}>
              {me?.name ?? 'Loading…'}
            </Display>
            <Small numberOfLines={1} style={styles.email}>
              {me?.email ?? ''}
            </Small>
            {driver?.code || (me && !me.active) ? (
              <View style={styles.badges}>
                {driver?.code ? <Chip label={driver.code} tone="mono" /> : null}
                {me && !me.active ? <Chip label="Deactivated" tone="danger" /> : null}
              </View>
            ) : null}
          </View>
        </View>
      </View>

      <View>
        <SectionLabel style={styles.sectionLabel}>Shift</SectionLabel>
        <Card style={styles.card}>
          <View style={styles.shiftRow}>
            <View style={styles.shiftText}>
              <Body style={styles.shiftTitle}>
                {onShift ? 'You are on shift' : 'Starting your shift'}
              </Body>
              <Tiny style={styles.shiftSub}>
                {onShift
                  ? isTracking
                    ? `Dispatch can see your location and send you work. Signing out ${
                        runningAt ? `does not end your ${runningAt} shift` : 'ends your shift'
                      }.`
                    : 'Your location is not being shared. Allow location for this app in Settings.'
                  : 'Your shift starts automatically once dispatch is reachable.'}
              </Tiny>
            </View>
            <ShiftStatus />
          </View>
        </Card>

        {/* In-house drivers only: the server sends the link to nobody else. */}
        {inspectionUrl ? (
          <>
            <SectionLabel style={styles.sectionLabel}>Vehicle</SectionLabel>
            <Card style={styles.card}>
              <DetailRow
                icon="truck"
                label="Vehicle"
                value="Vehicle inspection"
                sub="Fill in when you take or return a vehicle"
                onPress={() => void openInspection(inspectionUrl)}
                accent
                last
              />
            </Card>
          </>
        ) : null}

        {/*
          Only when something is stuck. Every other day these would be noise;
          when they appear they are the one thing on the screen that matters.
        */}
        {queued > 0 ||
        pendingProofs > 0 ||
        refusedProofs.length > 0 ||
        (onShift && !isTracking) ||
        (me && !driver) ? (
          <>
            <SectionLabel style={styles.sectionLabel}>Needs attention</SectionLabel>
            <Card style={styles.card}>
              {refusedProofs.map((entry, i) => (
                <DetailRow
                  key={entry.id}
                  icon="alert-triangle"
                  label={refusedLabel(entry)}
                  value={refusedValue(entry)}
                  sub={entry.refused.message.split('\n')[0]}
                  onPress={() => void openRefused(entry)}
                  last={
                    i === refusedProofs.length - 1 &&
                    queued === 0 &&
                    pendingProofs === 0 &&
                    !(onShift && !isTracking) &&
                    !(me && !driver)
                  }
                />
              ))}
              {me && !driver ? (
                <DetailRow
                  icon="alert-triangle"
                  label="Account not linked"
                  value="No jobs can be sent to you"
                  sub="This login is not attached to a driver. Ask dispatch to link it."
                  last={queued === 0 && pendingProofs === 0 && !(onShift && !isTracking)}
                />
              ) : null}
              {onShift && !isTracking ? (
                <DetailRow
                  icon="map-pin"
                  label="Location"
                  value="Not being shared"
                  sub="Tap to open Settings and allow location for this app."
                  onPress={() => void Linking.openSettings()}
                  accent
                  last={queued === 0 && pendingProofs === 0}
                />
              ) : null}
              {pendingProofs > 0 ? (
                <DetailRow
                  icon="file-text"
                  label="Waiting to send"
                  value={`${pendingProofs} update${pendingProofs === 1 ? '' : 's'}`}
                  sub="Saved on this phone and sent automatically when you have signal. Tap to try now."
                  onPress={flushingProofs ? undefined : () => void flushProofs()}
                  accent
                  last={queued === 0}
                />
              ) : null}
              {queued > 0 ? (
                <DetailRow
                  icon="upload-cloud"
                  label="Location updates waiting"
                  value={`${queued} saved on this phone`}
                  sub="They will send when the signal comes back. Tap to try now."
                  onPress={flushing ? undefined : () => void flushNow()}
                  last
                />
              ) : null}
            </Card>
          </>
        ) : null}

        {env.dispatchPhone || env.dispatchEmail ? (
          <>
            <SectionLabel style={styles.sectionLabel}>Contact dispatch</SectionLabel>
            <Card style={styles.card}>
              {env.dispatchPhone ? (
                <DetailRow
                  icon="phone"
                  label="Call"
                  value={formatPhone(env.dispatchPhone)}
                  onPress={() => callNumber(env.dispatchPhone, 'dispatch')}
                  last={!env.dispatchEmail}
                />
              ) : null}
              {env.dispatchEmail ? (
                <DetailRow
                  icon="mail"
                  label="Email"
                  value={env.dispatchEmail}
                  onPress={() => sendEmail(env.dispatchEmail, 'InnovoXpress driver')}
                  last
                />
              ) : null}
            </Card>
          </>
        ) : null}

        <SectionLabel style={styles.sectionLabel}>App</SectionLabel>
        <Card style={styles.card}>
          <DetailRow
            icon="settings"
            label="Permissions"
            value="Location, camera & notifications"
            onPress={() => void Linking.openSettings()}
          />
          <DetailRow
            icon="globe"
            label="Website"
            value="innovoxpress.com"
            onPress={() => void Linking.openURL(WEBSITE).catch(() => undefined)}
            last
          />
        </Card>

        <View style={styles.actions}>
          <SecondaryButton label="Sign out" icon="log-out" tone="danger" onPress={confirmSignOut} />
        </View>

        <View style={styles.footer}>
          <Tiny style={styles.version}>
            InnovoXpress Driver · version {env.appVersion}
          </Tiny>
        </View>
      </View>
    </ScrollView>
  );
}

const WEBSITE = 'https://www.innovoxpress.com';

async function openInspection(url: string): Promise<void> {
  if (await openDocumentUrl(url)) return;
  void showDialog({
    title: 'Could not open the vehicle inspection',
    tone: 'danger',
    message: 'This phone has no app that can open it. Try again, or call dispatch.',
  });
}

function refusedLabel(entry: RefusedEntry): string {
  if (podOutbox.isStep(entry)) return `"${STATUS_LABELS[entry.status]}" not accepted`;
  if (podOutbox.isBatchPickup(entry)) return 'Pickup not accepted';
  if (!podOutbox.isProof(entry)) return `Signed ${entry.label} not accepted`;
  return `${entry.leg === 'PICKUP' ? 'Pickup' : 'Delivery'} proof not accepted`;
}

/** Which order, or how many: a batch keeps only the orders that were refused, often one. */
function refusedValue(entry: RefusedEntry): string {
  if (!podOutbox.isBatchPickup(entry) && !podOutbox.isStep(entry)) return entry.orderNo;
  const n = entry.orders.length;
  // A step knows the number of each order; a batch pickup does not.
  if (podOutbox.isStep(entry) && n === 1) return entry.orders[0]!.orderNo;
  return `${n} order${n === 1 ? '' : 's'}`;
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: color.bgCanvas },
  content: { paddingHorizontal: 14 },

  profile: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 14,
    paddingHorizontal: 4,
    paddingBottom: 8,
  },
  email: { color: color.muted },

  footer: { alignItems: 'center', marginTop: 22 },
  // `overflow: 'visible'` is the default, and load-bearing — the badge hangs off
  // the bottom-right corner and would be clipped without it.
  avatarTap: { position: 'relative' },
  avatarPressed: { opacity: 0.75 },

  avatarBadge: {
    position: 'absolute',
    right: -3,
    bottom: -3,
    width: 23,
    height: 23,
    borderRadius: 12,
    backgroundColor: color.ink,
    alignItems: 'center',
    justifyContent: 'center',
    // A ring in the page colour, so the badge reads as sitting ON the photo
    // rather than as part of it — the trick every OS uses for the same control.
    borderWidth: 2,
    borderColor: color.bgCanvas,
  },
  profileText: { flex: 1, gap: 3 },
  name: { fontSize: 20 },
  badges: { flexDirection: 'row', gap: 7, marginTop: 5, flexWrap: 'wrap' },

  sectionLabel: { marginTop: 20, marginBottom: 8, marginHorizontal: 4 },
  card: { marginHorizontal: 0 },

  shiftRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    padding: 15,
  },
  shiftText: { flex: 1, gap: 3 },
  shiftTitle: { fontFamily: font.semibold, fontSize: 15, color: color.ink },
  shiftSub: { lineHeight: 16, color: color.muted },

  actions: { marginTop: 22, gap: 10 },
  version: { color: color.faint, fontSize: 11 },
});
