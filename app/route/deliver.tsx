import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentProps,
  type ReactNode,
} from 'react';
import {
  KeyboardAvoidingView,
  Linking,
  Platform,
  ScrollView,
  StyleSheet,
  TextInput,
  Vibration,
  View,
} from 'react-native';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { CameraView, useCameraPermissions } from 'expo-camera';

import type { DriverRouteStop, ScanMethod } from '@/api/types';
import { PrimaryButton, SecondaryButton } from '@/components/Button';
import { showDialog, type DialogOptions } from '@/components/Dialog';
import { Icon } from '@/components/Icon';
import { ScreenHeader } from '@/components/ScreenHeader';
import { ErrorState, LoadingState, messageFor } from '@/components/States';
import { Body, Mono, Small, Tiny } from '@/components/Text';
import { usePendingProofIds } from '@/features/pod/usePendingProof';
import { useMyRoute } from '@/features/route/queries';
import { DELIVERABLE, receiverPin, routeOfOrder, routeTitle } from '@/features/route/routeRun';
import {
  findScanTargetsOnRoutes,
  normaliseScan,
  type RouteScanTarget,
} from '@/features/route/scanMatch';
import { checkArrival, showNotArrived, useArrivalRadius } from '@/features/tasks/arrival';
import { mainNumber, secondNumber } from '@/features/tasks/orderNumber';
import { useTakeStep } from '@/features/tasks/queries';
import { color, font, radius } from '@/theme/tokens';

/**
 * Scan to deliver — one stop of a planned route.
 *
 * The scan is the check that the parcel in the driver's hand belongs at this
 * door. A match opens the ordinary delivery proof screen, carrying the code so
 * the proof records what was scanned (or typed). Nothing here closes a stop:
 * the proof screen is still the only way a job reaches DELIVERED.
 *
 * The route is a plan, not a gate. A parcel that belongs to another stop still
 * out for delivery is offered for delivery here instead — the driver is the one
 * standing at the door and knows where they are. A parcel of another route is
 * delivered from its own stop, one tap away.
 */

/** Same code again within this window is the camera seeing it twice, not a second scan. */
const REPEAT_MS = 1500;

const OK_BUZZ = 60;
const WARN_BUZZ = [0, 90, 70, 90];
const ERROR_BUZZ = [0, 160, 90, 160];

/**
 * Module-level so the scanner is not reconfigured on every render. Typed from
 * the component's own props, so the barcode names are checked against the
 * installed expo-camera.
 */
const SCANNER: ComponentProps<typeof CameraView>['barcodeScannerSettings'] = {
  barcodeTypes: ['code128', 'qr', 'ean13', 'code39'],
};

type Feedback = { tone: 'danger' | 'info'; title: string; text: string } | null;

function isDeliverable(stop: DriverRouteStop): boolean {
  return DELIVERABLE.includes(stop.status);
}

/** Company and receiver, because the number alone can be on two parcels. */
function choiceLabel(stop: DriverRouteStop): string {
  return [mainNumber(stop), stop.clientName, stop.receiverName].filter(Boolean).join(' · ');
}

export default function DeliverScanScreen() {
  const { id } = useLocalSearchParams<{ id: string }>();
  const router = useRouter();
  const insets = useSafeAreaInsets();

  /*
   * The link carries the order only, so its route is looked up once and then kept.
   * Dispatch can plan the order again while the driver stands here, and the screen
   * must not become a stop of another route under their hands.
   */
  const [routeId, setRouteId] = useState<string>();
  const { route, routes, isLoading, isError, error, refetch } = useMyRoute(routeId);
  const foundId = routeId ?? routeOfOrder(routes, id)?.id;
  if (foundId !== routeId) setRouteId(foundId);

  const { mutateAsync: takeStep } = useTakeStep();
  const radiusM = useArrivalRadius();
  // Delivered, with the proof still on the phone: no parcel can be for one of these any more.
  const queuedIds = usePendingProofIds();
  const [permission, requestPermission] = useCameraPermissions();

  const [typed, setTyped] = useState('');
  const [feedback, setFeedback] = useState<Feedback>(null);
  const [busy, setBusy] = useState(false);
  const [paused, setPaused] = useState(false);

  // Refs as well as state: two scans can land in the same tick, before a
  // state update has re-rendered anything.
  const busyRef = useRef(false);
  const pausedRef = useRef(false);
  /** False once the driver has left. Back is not blocked, and a position can take ten seconds. */
  const onScreen = useRef(false);
  useFocusEffect(
    useCallback(() => {
      onScreen.current = true;
      return () => {
        onScreen.current = false;
      };
    }, []),
  );
  /*
   * When each code was last read, sliding, as on the load scan: a label held in
   * front of the lens keeps refreshing its own time and so fires once, and two
   * labels in frame cannot let each other through at the camera's read rate.
   */
  const seenRef = useRef(new Map<string, number>());

  const stop = useMemo(
    () => route?.stops.find((s) => s.consignmentId === id) ?? null,
    [route, id],
  );

  // Ask once on arrival. A ref, not the permission object, decides — a denial
  // that still allows asking again would otherwise re-prompt in a loop.
  const askedCamera = useRef(false);
  useEffect(() => {
    if (askedCamera.current || !permission) return;
    if (!permission.granted && permission.canAskAgain) {
      askedCamera.current = true;
      void requestPermission();
    }
  }, [permission, requestPermission]);

  const pause = useCallback((on: boolean) => {
    pausedRef.current = on;
    setPaused(on);
  }, []);

  /**
   * Make sure the stop is AT_DELIVERY before the proof screen opens — proof of
   * delivery is only accepted from there. Returns false when it could not be
   * marked, after telling the driver why — awaited, so the screen stays busy and
   * the scanner off until the driver has dismissed it.
   */
  const markArrived = useCallback(
    async (target: DriverRouteStop): Promise<boolean> => {
      try {
        const { fix, near, away } = await checkArrival([target], receiverPin, radiusM);
        if (near.length === 0) {
          await showNotArrived(away, 'delivery address', 1);
          return false;
        }
        await takeStep({
          status: 'AT_DELIVERY',
          orders: [{ consignmentId: target.consignmentId, orderNo: mainNumber(target) }],
          fix,
        });
        return true;
      } catch (e) {
        await showDialog({
          title: 'Could not mark you as arrived',
          tone: 'danger',
          message: messageFor(e),
        });
        return false;
      }
    },
    [takeStep, radiusM],
  );

  /** The parcel belongs to `target`: arrive if needed, then open its delivery proof. */
  const openProof = useCallback(
    async (target: DriverRouteStop, code: string, method: ScanMethod) => {
      if (busyRef.current) return;
      busyRef.current = true;
      setBusy(true);
      setFeedback(null);

      try {
        if (target.status === 'EN_ROUTE_TO_DELIVERY') {
          const arrived = await markArrived(target);
          if (!arrived || !onScreen.current) return;
        }

        Vibration.vibrate(OK_BUZZ);
        router.replace(
          `/task/${target.consignmentId}/complete?leg=DELIVERY` +
            `&scanCode=${encodeURIComponent(code)}&scanMethod=${method}`,
        );
      } finally {
        // The label is most likely still in view; not read again the instant the scanner resumes.
        seenRef.current.set(normaliseScan(code), Date.now());
        busyRef.current = false;
        setBusy(false);
      }
    },
    [markArrived, router],
  );

  /** Ask with the scanner off. Null when the driver backs out. */
  const ask = useCallback(
    async (code: string, options: DialogOptions) => {
      Vibration.vibrate(WARN_BUZZ);
      pause(true);
      try {
        return await showDialog(options);
      } finally {
        pause(false);
        // Without this a "No" cannot stick while the parcel is still in view.
        seenRef.current.set(normaliseScan(code), Date.now());
      }
    },
    [pause],
  );

  const refuse = useCallback((title: string, text: string) => {
    Vibration.vibrate(ERROR_BUZZ);
    setFeedback({ tone: 'danger', title, text });
  }, []);

  const handleCode = useCallback(
    async (raw: string, method: ScanMethod) => {
      if (!route || !stop || busyRef.current || pausedRef.current) return;

      const code = raw.trim();
      if (!normaliseScan(code)) return;

      const found = findScanTargetsOnRoutes(code, routes, route.id);
      const mine = found.find((t) => t.stop.consignmentId === stop.consignmentId);
      const others = found.filter(
        (t) =>
          t !== mine &&
          t.stop.status !== 'DELIVERED' &&
          !queuedIds.has(t.stop.consignmentId) &&
          // An item Reference is on many orders. It counts on this route for a stop out for
          // delivery, and on another one for an order that is on the van.
          (t.via !== 'ITEM_REF' ||
            isDeliverable(t.stop) ||
            (t.route.id !== route.id && t.stop.status === 'PICKED_UP')),
      );

      /*
       * Two companies can use the same number, so the code alone cannot say whose
       * parcel this is. A shared item Reference is no such doubt: the driver is at
       * this door, and asking there would put a question on every delivery.
       */
      const sameNumber = others.filter((t) => t.via !== 'ITEM_REF');
      if (mine && sameNumber.length === 0) {
        await openProof(stop, code, method);
        return;
      }

      const choices = mine ? [mine, ...sameNumber] : others;
      if (choices.length === 0) {
        refuse(
          'Not on your route',
          `${code} does not belong to ${mainNumber(stop)} or any stop still out for delivery.`,
        );
        return;
      }
      if (choices.length > 1 && sameNumber.length === 0) {
        refuse(
          'Matches more than one stop',
          `${code} fits several orders. Scan the parcel's own label instead.`,
        );
        return;
      }

      let chosen: RouteScanTarget | undefined = choices[0];
      if (choices.length > 1) {
        const picked = await ask(code, {
          title: 'Which order is this?',
          icon: 'package',
          message: `${code} matches ${choices.length} orders. Pick the one on the parcel.`,
          actions: [
            ...choices.map((t) => ({ label: choiceLabel(t.stop), value: t.stop.consignmentId })),
            { label: 'Cancel', style: 'cancel' as const, value: 'cancel' },
          ],
        });
        chosen = choices.find((t) => t.stop.consignmentId === picked);
      }
      if (!chosen) return;

      if (chosen === mine) {
        await openProof(stop, code, method);
        return;
      }

      const other = chosen.stop;
      const number = mainNumber(other);

      if (chosen.route.id !== route.id) {
        const name = routeTitle(chosen.route);
        const choice = await ask(code, {
          title: `This parcel is on ${name}`,
          tone: 'warn',
          icon: 'shuffle',
          message: `${number} is stop ${other.seq} there.`,
          actions: [
            { label: 'Open that stop', style: 'primary', value: 'open' },
            { label: 'Cancel', style: 'cancel', value: 'cancel' },
          ],
        });
        if (choice === 'open') {
          router.replace({ pathname: '/route/deliver', params: { id: other.consignmentId } });
        }
        return;
      }

      if (!isDeliverable(other)) {
        refuse(
          'Not out for delivery yet',
          `${number} is stop ${other.seq}, but its delivery has not been started.`,
        );
        return;
      }

      const choice = await ask(code, {
        title: 'Parcel for another stop',
        tone: 'warn',
        icon: 'shuffle',
        message: `This parcel is stop ${other.seq} (${number}). Deliver it here instead?`,
        actions: [
          { label: 'Yes, deliver it here', style: 'primary', value: 'yes' },
          { label: 'No', style: 'cancel', value: 'no' },
        ],
      });
      if (choice === 'yes') await openProof(other, code, method);
    },
    [route, routes, stop, queuedIds, openProof, ask, refuse, router],
  );

  const onBarcodeScanned = useCallback(
    ({ data }: { data: string }) => {
      const key = normaliseScan(data ?? '');
      if (!key) return;

      const now = Date.now();
      const seen = seenRef.current;
      const prev = seen.get(key);
      seen.set(key, now);
      if (prev !== undefined && now - prev < REPEAT_MS) return;
      for (const [c, at] of seen) if (now - at >= REPEAT_MS) seen.delete(c);

      void handleCode(data, 'SCANNED');
    },
    [handleCode],
  );

  const submitTyped = useCallback(() => {
    if (!normaliseScan(typed)) return;
    void handleCode(typed, 'KEYED');
  }, [typed, handleCode]);

  /** To the route itself: what is underneath this screen can be another one. */
  const openRoute = () => {
    if (!route) return;
    const to = { pathname: '/route/[routeId]' as const, params: { routeId: route.id } };
    if (router.canDismiss()) router.dismissTo(to);
    else router.replace(to);
  };

  const shell = (children: ReactNode, tag?: string) => (
    <View style={[styles.screen, { paddingTop: insets.top }]}>
      <ScreenHeader title="Scan to deliver" tag={tag} />
      {children}
    </View>
  );

  if (isLoading) return shell(<LoadingState label="Loading your route…" />);
  // Only with nothing to show: weak signal at the door must not take the scanner away.
  if (isError && !route) return shell(<ErrorState error={error} onRetry={() => void refetch()} />);

  if (!route || !stop) {
    return shell(
      <View style={[styles.center, { paddingBottom: insets.bottom + 24 }]}>
        <Icon name="map-pin" size={32} color={color.muted} />
        <Body style={styles.centerTitle}>Not on your route</Body>
        <Small style={styles.centerText}>
          This order is no longer part of your route. Open the job to see where it stands.
        </Small>
        {id ? (
          <PrimaryButton
            label="Open the job"
            icon="arrow-right"
            onPress={() => router.replace(`/task/${id}`)}
          />
        ) : null}
      </View>,
    );
  }

  if (!isDeliverable(stop)) {
    const delivered = stop.status === 'DELIVERED';
    return shell(
      <View style={[styles.center, { paddingBottom: insets.bottom + 24 }]}>
        <Icon
          name={delivered ? 'check-circle' : 'clock'}
          size={32}
          color={delivered ? color.success : color.muted}
        />
        <Body style={styles.centerTitle}>
          {delivered ? 'Already delivered' : 'Not out for delivery yet'}
        </Body>
        <Small style={styles.centerText}>
          {delivered
            ? `${mainNumber(stop)} has already been delivered.`
            : `Start the deliveries of ${routeTitle(route)} before scanning ${mainNumber(stop)}.`}
        </Small>
        <PrimaryButton
          label={delivered ? 'Open the job' : `Open ${routeTitle(route)}`}
          icon="arrow-right"
          onPress={() => (delivered ? router.replace(`/task/${stop.consignmentId}`) : openRoute())}
        />
      </View>,
      `Stop ${stop.seq}`,
    );
  }

  const address = [stop.receiverLine1, stop.receiverCity, stop.receiverProvince]
    .filter(Boolean)
    .join(', ');
  const ourNumber = secondNumber(stop);
  const scanning = Boolean(permission?.granted) && !busy && !paused;

  return (
    <KeyboardAvoidingView
      style={[styles.screen, { paddingTop: insets.top }]}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      keyboardVerticalOffset={insets.top}
    >
      <ScreenHeader title="Scan to deliver" tag={`Stop ${stop.seq}`} />

      <ScrollView
        contentContainerStyle={[styles.scroll, { paddingBottom: insets.bottom + 24 }]}
        keyboardShouldPersistTaps="handled"
      >
        <View style={styles.stopCard}>
          <View style={styles.seq}>
            <Body style={styles.seqText}>{stop.seq}</Body>
          </View>
          <View style={styles.stopBody}>
            <Mono style={styles.orderNo}>{mainNumber(stop)}</Mono>
            {ourNumber ? <Mono style={styles.ourNumber}>{ourNumber}</Mono> : null}
            <Body style={styles.receiver} numberOfLines={1}>
              {stop.receiverName || 'Receiver'}
            </Body>
            {address ? (
              <Small style={styles.address} numberOfLines={2}>
                {address}
              </Small>
            ) : null}
            <Tiny style={styles.meta}>
              {routeTitle(route)} · {stop.pieces} piece{stop.pieces === 1 ? '' : 's'} ·{' '}
              {stop.status === 'AT_DELIVERY' ? 'Arrived' : 'On the way'}
            </Tiny>
          </View>
        </View>

        <View style={styles.cameraBox}>
          {permission?.granted ? (
            <>
              <CameraView
                style={StyleSheet.absoluteFill}
                barcodeScannerSettings={SCANNER}
                onBarcodeScanned={scanning ? onBarcodeScanned : undefined}
              />
              <View pointerEvents="none" style={styles.frame} />
            </>
          ) : (
            <View style={styles.cameraOff}>
              <Icon name="camera-off" size={28} color={color.faint} />
              <Small style={styles.cameraOffText}>
                {!permission
                  ? 'Starting the camera…'
                  : permission.canAskAgain
                    ? 'Allow the camera to scan parcel labels, or type the code below.'
                    : 'The camera is turned off for this app. Turn it on in Settings, or type the code below.'}
              </Small>
              {permission ? (
                permission.canAskAgain ? (
                  <SecondaryButton
                    label="Allow camera"
                    icon="camera"
                    onPress={() => void requestPermission()}
                  />
                ) : (
                  <SecondaryButton
                    label="Open Settings"
                    icon="settings"
                    onPress={() => void Linking.openSettings()}
                  />
                )
              ) : null}
            </View>
          )}

          {busy ? (
            <View style={styles.busy}>
              <Body style={styles.busyText}>Opening the delivery…</Body>
            </View>
          ) : null}
        </View>

        <Small style={styles.hint}>
          Scan the parcel’s label, the docket, or the customer’s reference.
        </Small>

        {feedback ? (
          <View
            style={[
              styles.feedback,
              feedback.tone === 'danger' ? styles.feedbackDanger : styles.feedbackInfo,
            ]}
          >
            <Icon
              name={feedback.tone === 'danger' ? 'x-circle' : 'info'}
              size={16}
              color={feedback.tone === 'danger' ? color.danger : color.primary}
            />
            <View style={styles.feedbackBody}>
              <Body
                style={[
                  styles.feedbackTitle,
                  feedback.tone === 'danger' ? { color: color.dangerText } : null,
                ]}
              >
                {feedback.title}
              </Body>
              <Small style={styles.feedbackText}>{feedback.text}</Small>
            </View>
          </View>
        ) : null}

        <View style={styles.field}>
          <Tiny style={styles.label}>Type code</Tiny>
          <TextInput
            value={typed}
            onChangeText={setTyped}
            placeholder="Label, docket or reference number"
            placeholderTextColor={color.faint}
            autoCapitalize="characters"
            autoCorrect={false}
            returnKeyType="go"
            onSubmitEditing={submitTyped}
            maxLength={200}
            editable={!busy}
            style={styles.input}
          />
          <SecondaryButton label="Use this code" icon="corner-down-left" onPress={submitTyped} />
          <Tiny style={styles.help}>A typed code is recorded on the proof as typed in.</Tiny>
        </View>
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: color.bgCanvas },
  scroll: { paddingTop: 12, gap: 12 },

  center: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: 12, paddingHorizontal: 28 },
  centerTitle: { fontSize: 17, fontFamily: font.bold, textAlign: 'center' },
  centerText: { textAlign: 'center', lineHeight: 19, marginBottom: 6 },

  stopCard: {
    flexDirection: 'row',
    gap: 12,
    marginHorizontal: 14,
    padding: 14,
    borderRadius: radius.md,
    backgroundColor: color.surface,
    borderWidth: 1,
    borderColor: color.line,
  },
  seq: {
    width: 34,
    height: 34,
    borderRadius: 17,
    backgroundColor: color.primary,
    alignItems: 'center',
    justifyContent: 'center',
  },
  seqText: { color: color.surface, fontFamily: font.bold, fontSize: 15 },
  stopBody: { flex: 1, gap: 3 },
  orderNo: { fontFamily: font.mono, fontSize: 12.5, color: color.primary },
  /** Our number under the customer's own one. */
  ourNumber: { fontSize: 10, color: color.muted },
  receiver: { fontFamily: font.bold, fontSize: 15.5, color: color.ink },
  address: { color: color.body, fontSize: 12.5, lineHeight: 17 },
  meta: { color: color.muted, fontSize: 11.5 },

  cameraBox: {
    height: 300,
    marginHorizontal: 14,
    borderRadius: radius.md,
    overflow: 'hidden',
    backgroundColor: color.ink,
  },
  frame: {
    position: 'absolute',
    left: '12%',
    right: '12%',
    top: '30%',
    bottom: '30%',
    borderWidth: 2,
    borderColor: color.surface,
    borderRadius: 10,
    opacity: 0.85,
  },
  cameraOff: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12,
    paddingHorizontal: 24,
    backgroundColor: color.surfaceSoft,
  },
  cameraOffText: { textAlign: 'center', color: color.muted, lineHeight: 18 },
  busy: {
    ...StyleSheet.absoluteFill,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(0,0,0,0.55)',
  },
  busyText: { color: color.surface, fontFamily: font.bold },

  hint: { paddingHorizontal: 18, color: color.muted, fontSize: 12.5 },

  feedback: {
    flexDirection: 'row',
    alignItems: 'flex-start',
    gap: 10,
    marginHorizontal: 14,
    padding: 12,
    borderRadius: radius.md,
  },
  feedbackDanger: { backgroundColor: color.dangerSoft },
  feedbackInfo: { backgroundColor: color.primarySoft },
  feedbackBody: { flex: 1, gap: 2 },
  feedbackTitle: { fontFamily: font.bold, fontSize: 14 },
  feedbackText: { color: color.body, fontSize: 12.5, lineHeight: 17 },

  field: {
    paddingHorizontal: 18,
    paddingVertical: 14,
    backgroundColor: color.surface,
    borderTopWidth: 1,
    borderBottomWidth: 1,
    borderColor: color.line2,
    gap: 8,
  },
  label: { fontFamily: font.bold, fontSize: 11.5, color: color.primary },
  input: {
    fontFamily: font.mono,
    fontSize: 15.5,
    color: color.ink,
    backgroundColor: color.surfaceSoft,
    borderWidth: 1.5,
    borderColor: 'transparent',
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 11,
  },
  help: { fontSize: 11, color: color.muted },
});
