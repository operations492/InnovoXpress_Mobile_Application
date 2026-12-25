import { useCallback, useEffect, useMemo, useRef, useState, type ComponentProps, type ReactNode } from 'react';
import {
  FlatList,
  KeyboardAvoidingView,
  Linking,
  Modal,
  Platform,
  Pressable,
  StyleSheet,
  TextInput,
  Vibration,
  View,
} from 'react-native';
import { CameraView, useCameraPermissions } from 'expo-camera';
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import type { DriverRouteStop, ScanMethod } from '@/api/types';
import { PrimaryButton, SecondaryButton } from '@/components/Button';
import { showDialog } from '@/components/Dialog';
import { Icon } from '@/components/Icon';
import { ScreenHeader } from '@/components/ScreenHeader';
import { EmptyState, ErrorState, LoadingState } from '@/components/States';
import { Body, Mono, Small, Tiny } from '@/components/Text';
import { useMyRoute } from '@/features/route/queries';
import { pickupList, routeTitle } from '@/features/route/routeRun';
import {
  findScanTargetsOnRoutes,
  normaliseScan,
  type RouteScanTarget,
} from '@/features/route/scanMatch';
import { isComplete, useLoadScans, type LoadEntry } from '@/features/route/scanStore';
import { mainNumber, secondNumber } from '@/features/tasks/orderNumber';
import { color, font, radius } from '@/theme/tokens';

/**
 * Load scan — one route's shared pickup, one parcel at a time.
 *
 * The route comes with the link and stays the same for the whole visit. Two routes
 * can load at one dock, and each is scanned and signed for on its own.
 *
 * Every order on the pickup list that is AT_PICKUP is listed; each parcel the
 * driver scans is matched to its order on the phone (the same rules the server
 * applies again when the batch is signed for) and recorded in the load store,
 * which survives the app being killed. Nothing is sent from here: the one
 * request happens on the sign screen, after the shipper has signed.
 *
 * The route is a plan, so nothing on this screen blocks anything else — an
 * order that is not scanned simply stays at pickup and can be collected the
 * ordinary way.
 */

// Typed from the component itself so this keeps compiling whatever expo-camera
// names its exported setting types in a given SDK.
type ScannerSettings = NonNullable<ComponentProps<typeof CameraView>['barcodeScannerSettings']>;
type ScanEvent = Parameters<NonNullable<ComponentProps<typeof CameraView>['onBarcodeScanned']>>[0];

/** Module-level so the native scanner is not reconfigured on every render. */
const SCANNER: ScannerSettings = { barcodeTypes: ['code128', 'qr', 'ean13', 'code39'] };

/**
 * The same code again inside this window is the same parcel still in front of
 * the lens, not a second scan. Sliding: every repeat read pushes it out again,
 * so a label held still never fires twice.
 */
const REPEAT_MS = 1_500;

/**
 * A short pause after an accepted scan, so the next one is read against the
 * store after it has re-rendered. The camera reads several frames a second, so
 * a code dropped here is simply read again a moment later.
 */
const SETTLE_MS = 350;

/** Statuses that mean the goods are already on the van. */
const LOADED = new Set(['PICKED_UP', 'EN_ROUTE_TO_DELIVERY', 'AT_DELIVERY', 'DELIVERED']);

type Tone = 'ok' | 'warn' | 'bad';

const BUZZ: Record<Tone, number | number[]> = {
  ok: 60,
  warn: [0, 70, 90, 70],
  bad: [0, 220, 110, 220],
};

const VIA_LABEL: Record<string, string> = {
  PIECE: 'piece label',
  ORDER: 'docket',
  CLIENT_REF: 'client reference',
  ITEM_REF: 'item reference',
};

/**
 * Ready to be signed for: complete by the store's rule AND holding at least one
 * code, because the server refuses a batch order without a scan to check.
 */
function isReady(entry: LoadEntry | undefined, pieces: number): boolean {
  return entry !== undefined && entry.codes.length > 0 && isComplete(entry, pieces);
}

function scannedPieces(entry: LoadEntry | undefined): number {
  return entry ? new Set(entry.pieces).size : 0;
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function progressText(stop: DriverRouteStop, entry: LoadEntry | undefined): string {
  if (entry?.short) {
    return `Short — taking ${entry.short.count} of ${stop.pieces} · ${entry.short.reason}`;
  }
  if (isReady(entry, stop.pieces) && scannedPieces(entry) < stop.pieces) {
    return `Whole order scanned (${plural(stop.pieces, 'piece')})`;
  }
  return `${scannedPieces(entry)} of ${plural(stop.pieces, 'piece')} scanned`;
}

/**
 * The orders this parcel could be, this pickup's (`here`) first.
 *
 * Two companies can use the same number, so a number counts on any order not
 * delivered yet, on any route. An item Reference is on many orders on purpose: it
 * counts elsewhere only when it fits an order here too, and never for a parcel that
 * is already on the van.
 */
function ordersItCouldBe(found: RouteScanTarget[], here: ReadonlySet<string>): RouteScanTarget[] {
  const isHere = (t: RouteScanTarget) => here.has(t.stop.consignmentId);
  const mine = found.filter(isHere);
  const others = found.filter((t) => {
    if (isHere(t)) return false;
    if (t.via === 'ITEM_REF') return mine.length > 0 && !LOADED.has(t.stop.status);
    return t.stop.status !== 'DELIVERED';
  });
  return [...mine, ...others];
}

/** Company and receiver, because the number alone can be on two parcels. */
function choiceLabel(stop: DriverRouteStop): string {
  return [mainNumber(stop), stop.clientName, stop.receiverName].filter(Boolean).join(' · ');
}

function listOrders(stops: DriverRouteStop[]): string {
  const shown = stops.slice(0, 4).map(mainNumber);
  const more = stops.length - shown.length;
  return more > 0 ? `${shown.join(', ')} and ${more} more` : shown.join(', ');
}

export default function RouteLoadScanScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();

  const { routeId } = useLocalSearchParams<{ routeId: string }>();
  const { route, routes, isLoading, isError, error, refetch } = useMyRoute(routeId);
  // By the id in the link, not `route?.id`: a scan must not be lost while the route is re-read.
  const loads = useLoadScans(routeId);
  const [permission, requestPermission] = useCameraPermissions();

  /*
   * The camera lives only while this screen is the one in front. Finish & sign
   * PUSHES the sign screen, so this one stays mounted underneath — and a
   * scanner left running there would keep reading labels while the shipper
   * signs, changing the list being signed for. Expo also allows one camera
   * preview at a time, so it is unmounted rather than merely muted.
   */
  const [focused, setFocused] = useState(true);
  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      return () => setFocused(false);
    }, []),
  );

  /** What this screen loads: the shared pickup's orders the driver has arrived for. */
  const stops = useMemo(
    () =>
      route
        ? pickupList(route)
            .filter((s) => s.status === 'AT_PICKUP')
            .sort((a, b) => a.seq - b.seq)
        : [],
    [route],
  );

  const [flash, setFlash] = useState<{ tone: Tone; text: string } | null>(null);
  const [typing, setTyping] = useState(false);
  const [typed, setTyped] = useState('');
  const [shortFor, setShortFor] = useState<DriverRouteStop | null>(null);

  /** A dialog or sheet is open: camera reads are ignored until it closes. */
  const holdRef = useRef(false);
  /*
   * When each code was last read, per code — not one slot. With two barcodes
   * in frame (our label beside the client's) a single slot let A, B, A through
   * and buzzed "Already scanned" at the camera's read rate.
   */
  const seenRef = useRef(new Map<string, number>());
  const acceptedAtRef = useRef(0);

  /*
   * Ask once, on arrival, while the system can still show its own prompt. After
   * a refusal the screen explains itself and offers the button again (or the
   * settings page, once the system stops asking).
   */
  const askedRef = useRef(false);
  useEffect(() => {
    if (!permission || permission.granted || !permission.canAskAgain || askedRef.current) return;
    askedRef.current = true;
    void requestPermission();
  }, [permission, requestPermission]);

  const say = useCallback((tone: Tone, text: string) => {
    Vibration.vibrate(BUZZ[tone]);
    setFlash({ tone, text });
  }, []);

  /**
   * Say WHY a parcel is not on this list when a route knows it, because "not on
   * your list" for a parcel that is on one sends a driver to dispatch for nothing.
   */
  const explain = useCallback(
    (target: RouteScanTarget | undefined) => {
      if (!target) {
        say('bad', 'Not on your pickup list');
        return;
      }
      const { stop } = target;
      const number = mainNumber(stop);
      const loaded = LOADED.has(stop.status);
      if (target.route.id !== routeId) {
        say(
          'bad',
          `This parcel is on ${routeTitle(target.route)} (${number})` +
            (loaded ? ' and is already picked up' : ''),
        );
      } else if (loaded) {
        say('warn', `${number} is already picked up`);
      } else if (stop.pickupMode === 'ELSEWHERE') {
        say(
          'bad',
          `Not on your pickup list. Collect ${number} at ` +
            `${stop.sender.line1 ?? 'its own pickup address'}`,
        );
      } else {
        say('bad', `${number} is not at the pickup yet — mark the route arrived first`);
      }
    },
    [routeId, say],
  );

  const handleCode = useCallback(
    async (raw: string, method: ScanMethod) => {
      if (!route || !loads.ready) return;
      const code = normaliseScan(raw);
      if (!code) return;

      const here = new Set(stops.map((s) => s.consignmentId));
      const found = findScanTargetsOnRoutes(code, routes, route.id);
      const hits = ordersItCouldBe(found, here);

      if (hits.length === 0) {
        explain(found.find((t) => !LOADED.has(t.stop.status)) ?? found[0]);
        return;
      }

      let hit: RouteScanTarget | undefined = hits[0];
      if (hits.length > 1) {
        holdRef.current = true;
        try {
          const choice = await showDialog({
            title: 'Which order is this?',
            icon: 'package',
            message: `${code} matches ${hits.length} orders. Pick the one on the parcel.`,
            actions: [
              ...hits.map((h) => ({ label: choiceLabel(h.stop), value: h.stop.consignmentId })),
              { label: 'Cancel', style: 'cancel' as const, value: 'cancel' },
            ],
          });
          hit = hits.find((h) => h.stop.consignmentId === choice);
        } finally {
          holdRef.current = false;
          // The label is almost certainly still in front of the lens; without
          // this it is read again the instant the dialog closes.
          seenRef.current.set(raw, Date.now());
        }
      }
      if (!hit) return;
      if (!here.has(hit.stop.consignmentId)) {
        explain(hit);
        return;
      }

      const { stop, piece, via } = hit;
      const number = mainNumber(stop);
      const entry = loads.entries[stop.consignmentId];
      const repeat =
        piece !== null
          ? Boolean(entry?.pieces.includes(piece))
          : Boolean(entry && (entry.codes.includes(code) || isReady(entry, stop.pieces)));

      if (repeat) {
        say('warn', `Already scanned — ${number}${piece !== null ? ` piece ${piece}` : ''}`);
        return;
      }

      loads.addScan(stop.consignmentId, code, piece, method);
      acceptedAtRef.current = Date.now();
      say(
        'ok',
        piece !== null
          ? `${number} — piece ${piece} of ${stop.pieces}`
          : stop.pieces > 1
            ? // The code names the order, not a box: only the driver can see that every box is here.
              `${number} — Whole order, ${stop.pieces} pieces: check all are here`
            : `${number} — whole order (${VIA_LABEL[via] ?? 'code'})`,
      );
    },
    [route, routes, loads, stops, say, explain],
  );

  const onScanned = useCallback(
    ({ data }: ScanEvent) => {
      if (!data || holdRef.current) return;
      const now = Date.now();
      const seen = seenRef.current;
      const prev = seen.get(data);
      if (prev !== undefined && now - prev < REPEAT_MS) {
        seen.set(data, now);
        return;
      }
      // Not recorded when dropped here, so the label is simply read again.
      if (now - acceptedAtRef.current < SETTLE_MS) return;
      for (const [c, at] of seen) if (now - at >= REPEAT_MS) seen.delete(c);
      seen.set(data, now);
      void handleCode(data, 'SCANNED');
    },
    [handleCode],
  );

  /** A code typed by hand — a torn label, a reference read off a waybill. Recorded as KEYED. */
  const submitTyped = useCallback(() => {
    const value = typed;
    if (!normaliseScan(value)) return;
    setTyped('');
    void handleCode(value, 'KEYED');
  }, [typed, handleCode]);

  const openRow = useCallback(
    async (stop: DriverRouteStop) => {
      const entry = loads.entries[stop.consignmentId];
      holdRef.current = true;
      let keepHold = false;
      try {
        const choice = await showDialog({
          title: mainNumber(stop),
          icon: 'package',
          message: entry ? progressText(stop, entry) : 'Nothing scanned for this order yet.',
          actions: [
            { label: 'Mark short', style: 'primary' as const, value: 'short' },
            ...(entry ? [{ label: 'Remove its scans', style: 'danger' as const, value: 'remove' }] : []),
            { label: 'Cancel', style: 'cancel' as const, value: 'cancel' },
          ],
        });

        if (choice === 'remove') {
          loads.remove(stop.consignmentId);
          setFlash({ tone: 'warn', text: `${mainNumber(stop)} — scans removed` });
          return;
        }
        if (choice !== 'short') return;

        if (!entry || entry.codes.length === 0) {
          void showDialog({
            title: 'Scan it first',
            tone: 'warn',
            icon: 'alert-triangle',
            message:
              'Scan or type one of this order’s codes first, so the proof records which parcel you ' +
              'have. Then mark it short.',
          });
          return;
        }
        if (stop.pieces < 2) {
          void showDialog({
            title: 'Nothing to mark short',
            tone: 'warn',
            icon: 'alert-triangle',
            message:
              'This order is a single piece. If it is missing, leave the order at the pickup and ' +
              'tell dispatch.',
          });
          return;
        }

        keepHold = true;
        setShortFor(stop);
      } finally {
        if (!keepHold) holdRef.current = false;
      }
    },
    [loads],
  );

  const closeShort = useCallback(() => {
    setShortFor(null);
    holdRef.current = false;
  }, []);

  const saveShort = useCallback(
    (count: number, reason: string) => {
      if (!shortFor) return;
      loads.markShort(shortFor.consignmentId, count, reason);
      setFlash({
        tone: 'warn',
        text: `${mainNumber(shortFor)} marked short — taking ${count} of ${shortFor.pieces}`,
      });
      closeShort();
    },
    [shortFor, loads, closeShort],
  );

  const readyCount = useMemo(
    () => stops.filter((s) => isReady(loads.entries[s.consignmentId], s.pieces)).length,
    [stops, loads.entries],
  );

  const finish = useCallback(async () => {
    if (readyCount === 0) return;
    const waiting = stops.filter((s) => !isReady(loads.entries[s.consignmentId], s.pieces));

    if (waiting.length > 0) {
      holdRef.current = true;
      try {
        const choice = await showDialog({
          title: `${plural(waiting.length, 'order')} not fully scanned`,
          tone: 'warn',
          icon: 'alert-triangle',
          message:
            `${listOrders(waiting)} will stay at the pickup and will not be signed for. Mark an ` +
            'order short if some of its parcels are missing.',
          actions: [
            { label: `Sign for ${plural(readyCount, 'order')}`, style: 'primary' as const, value: 'go' },
            { label: 'Keep scanning', style: 'cancel' as const, value: 'cancel' },
          ],
        });
        if (choice !== 'go') return;
      } finally {
        holdRef.current = false;
      }
    }

    router.push({ pathname: '/route/sign', params: { routeId } });
  }, [readyCount, stops, loads.entries, router, routeId]);

  /** Named rather than `back()`, which could land on another route or on the Tasks tab. */
  const leave = () => {
    const to = route
      ? { pathname: '/route/[routeId]' as const, params: { routeId: route.id } }
      : ('/routes' as const);
    if (router.canDismiss()) router.dismissTo(to);
    else router.replace(to);
  };

  const tag = route ? routeTitle(route) : 'Route';

  if (isLoading) {
    return (
      <View style={[styles.screen, { paddingTop: insets.top }]}>
        <ScreenHeader title="Load scan" tag={tag} />
        <LoadingState />
      </View>
    );
  }

  // A failed refresh is not a reason to take the scanner away: only with nothing to show.
  if (isError && !route) {
    return (
      <View style={[styles.screen, { paddingTop: insets.top }]}>
        <ScreenHeader title="Load scan" tag={tag} />
        <ErrorState error={error} onRetry={() => void refetch()} />
      </View>
    );
  }

  if (!route || stops.length === 0) {
    return (
      <View style={[styles.screen, { paddingTop: insets.top }]}>
        <ScreenHeader title="Load scan" tag={tag} />
        <EmptyState
          icon="package"
          title={route ? 'Nothing to load here' : 'This route is no longer on your phone'}
          message={
            route
              ? 'Orders appear here once the route is marked arrived at the pickup. Orders already ' +
                'picked up are not listed.'
              : 'Dispatch cancelled or changed it, or it was finished on an earlier day.'
          }
        />
        <View style={[styles.emptyAction, { paddingBottom: insets.bottom + 16 }]}>
          <SecondaryButton
            label={route ? 'Back to route' : 'Back to routes'}
            icon="arrow-left"
            onPress={leave}
          />
        </View>
      </View>
    );
  }

  let camera: ReactNode;
  if (!permission) {
    camera = (
      <View style={styles.cameraMsg}>
        <LoadingState label="Starting camera…" />
      </View>
    );
  } else if (!permission.granted) {
    camera = (
      <View style={styles.cameraMsg}>
        <Icon name="camera-off" size={26} color={color.muted} />
        <Body style={styles.cameraTitle}>Camera access is needed to scan</Body>
        <Small style={styles.cameraText}>
          {permission.canAskAgain
            ? 'Allow the camera so parcel labels can be scanned. You can also type each code in below.'
            : 'Camera access is turned off for this app. Turn it on in Settings, or type each code in below.'}
        </Small>
        <SecondaryButton
          label={permission.canAskAgain ? 'Allow camera' : 'Open settings'}
          icon={permission.canAskAgain ? 'camera' : 'settings'}
          onPress={() => {
            if (permission.canAskAgain) void requestPermission();
            else void Linking.openSettings();
          }}
        />
      </View>
    );
  } else {
    // Not mounted while another screen (the sign screen) is on top — see `focused`.
    camera = focused ? (
      <>
        <CameraView
          style={StyleSheet.absoluteFill}
          facing="back"
          barcodeScannerSettings={SCANNER}
          // Off until the saved scans have loaded, and while a sheet covers the
          // screen — a read then would land against the wrong state.
          onBarcodeScanned={loads.ready && !shortFor ? onScanned : undefined}
        />
        <View pointerEvents="none" style={styles.reticle} />
      </>
    ) : null;
  }

  const flashTone = flash?.tone ?? null;

  return (
    <KeyboardAvoidingView
      style={[styles.screen, { paddingTop: insets.top }]}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      keyboardVerticalOffset={insets.top}
    >
      <ScreenHeader title="Load scan" tag={tag} />

      <View style={styles.cameraBox}>{camera}</View>

      <View
        style={[
          styles.flash,
          flashTone === 'ok'
            ? styles.flashOk
            : flashTone === 'warn'
              ? styles.flashWarn
              : flashTone === 'bad'
                ? styles.flashBad
                : null,
        ]}
        accessibilityLiveRegion="polite"
      >
        <Icon
          name={
            flashTone === 'ok'
              ? 'check-circle'
              : flashTone === 'warn'
                ? 'alert-triangle'
                : flashTone === 'bad'
                  ? 'x-circle'
                  : 'maximize'
          }
          size={15}
          color={
            flashTone === 'ok'
              ? color.success
              : flashTone === 'warn'
                ? color.warn
                : flashTone === 'bad'
                  ? color.danger
                  : color.muted
          }
        />
        <Small
          numberOfLines={3}
          style={[
            styles.flashText,
            flashTone === 'ok'
              ? { color: color.successText }
              : flashTone === 'bad'
                ? { color: color.dangerText }
                : null,
          ]}
        >
          {flash?.text ??
            (loads.ready
              ? 'Scan each parcel — the 4x6 piece label, the docket, or the client’s own barcode.'
              : 'Loading your saved scans…')}
        </Small>
      </View>

      <View style={styles.typeRow}>
        {typing ? (
          <>
            <TextInput
              value={typed}
              onChangeText={setTyped}
              placeholder="Order no., piece label or reference"
              placeholderTextColor={color.faint}
              autoFocus
              autoCapitalize="characters"
              autoCorrect={false}
              returnKeyType="done"
              submitBehavior="submit"
              maxLength={200}
              onSubmitEditing={submitTyped}
              style={styles.typeInput}
            />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Add typed code"
              onPress={submitTyped}
              style={({ pressed }) => [styles.typeBtn, pressed ? { opacity: 0.7 } : null]}
            >
              <Icon name="plus" size={18} color={color.primary} />
            </Pressable>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Close typing"
              onPress={() => {
                setTyping(false);
                setTyped('');
              }}
              style={({ pressed }) => [styles.typeBtn, pressed ? { opacity: 0.7 } : null]}
            >
              <Icon name="x" size={18} color={color.muted} />
            </Pressable>
          </>
        ) : (
          <View style={styles.typeOpen}>
            <SecondaryButton label="Type code" icon="edit-3" onPress={() => setTyping(true)} />
          </View>
        )}
      </View>

      <View style={styles.countRow}>
        <Body style={styles.count}>
          {readyCount} of {stops.length} ready
        </Body>
        <Tiny style={styles.countHint}>Long-press an order for more</Tiny>
      </View>

      {/* A list, not a scroll view: a route has no stop limit, and every scan draws the rows again. */}
      <FlatList
        style={styles.list}
        keyboardShouldPersistTaps="handled"
        data={stops}
        extraData={loads.entries}
        keyExtractor={(stop) => stop.consignmentId}
        renderItem={({ item: stop }) => (
          <LoadRow
            stop={stop}
            entry={loads.entries[stop.consignmentId]}
            onLongPress={() => void openRow(stop)}
          />
        )}
      />

      <View style={[styles.saveBar, { paddingBottom: insets.bottom + 12 }]}>
        <PrimaryButton
          label={readyCount > 0 ? `Finish & sign (${readyCount})` : 'Finish & sign'}
          icon="edit-2"
          disabled={readyCount === 0}
          onPress={() => void finish()}
        />
        {readyCount === 0 ? (
          <Tiny style={styles.saveHint}>Scan at least one order to sign for it.</Tiny>
        ) : null}
      </View>

      <ShortSheet
        key={shortFor?.consignmentId ?? 'none'}
        stop={shortFor}
        entry={shortFor ? loads.entries[shortFor.consignmentId] : undefined}
        onCancel={closeShort}
        onSave={saveShort}
      />
    </KeyboardAvoidingView>
  );
}

function LoadRow({
  stop,
  entry,
  onLongPress,
}: {
  stop: DriverRouteStop;
  entry: LoadEntry | undefined;
  onLongPress: () => void;
}) {
  const ready = isReady(entry, stop.pieces);
  const scanned = scannedPieces(entry);
  const started = !ready && (scanned > 0 || (entry?.codes.length ?? 0) > 0);
  const shown = entry?.short ? entry.short.count : ready ? stop.pieces : scanned;
  const receiver = [stop.receiverName, stop.receiverCity].filter(Boolean).join(' · ');
  const ourNumber = secondNumber(stop);

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityHint="Long-press to mark it short or remove its scans"
      onLongPress={onLongPress}
      delayLongPress={350}
      style={({ pressed }) => [styles.row, pressed ? { backgroundColor: color.surfaceSoft } : null]}
    >
      <View style={[styles.rowIcon, ready ? styles.rowIconDone : started ? styles.rowIconPart : null]}>
        <Icon
          name={ready ? 'check' : 'package'}
          size={15}
          color={ready ? color.success : started ? color.warn : color.muted}
        />
      </View>
      <View style={styles.rowBody}>
        <View style={styles.rowTop}>
          <Mono style={styles.orderNo} numberOfLines={1}>
            {mainNumber(stop)}
          </Mono>
          <Tiny style={styles.seq}>Stop {stop.seq}</Tiny>
        </View>
        {ourNumber ? (
          <Mono style={styles.ourNumber} numberOfLines={1}>
            {ourNumber}
          </Mono>
        ) : null}
        <Small numberOfLines={1} style={styles.rowText}>
          {receiver || 'Receiver not named'}
        </Small>
        <Tiny
          numberOfLines={2}
          style={[
            styles.rowProgress,
            entry?.short ? { color: color.warn } : ready ? { color: color.successText } : null,
          ]}
        >
          {progressText(stop, entry)}
        </Tiny>
      </View>
      <Body style={[styles.rowCount, ready ? { color: color.successText } : null]}>
        {shown}/{stop.pieces}
      </Body>
    </Pressable>
  );
}

/**
 * Mark an order short: fewer pieces handed over than the order lists.
 *
 * Mounted with a key per order, so its fields start fresh for each one.
 */
function ShortSheet({
  stop,
  entry,
  onCancel,
  onSave,
}: {
  stop: DriverRouteStop | null;
  entry: LoadEntry | undefined;
  onCancel: () => void;
  onSave: (count: number, reason: string) => void;
}) {
  const scanned = scannedPieces(entry);
  const [countText, setCountText] = useState(
    stop && scanned > 0 && scanned < stop.pieces ? String(scanned) : '',
  );
  const [reason, setReason] = useState(entry?.short?.reason ?? '');

  if (!stop) return null;

  const count = /^\d+$/.test(countText) ? Number(countText) : null;
  const countOk = count !== null && count >= 1 && count < stop.pieces;
  const reasonOk = reason.trim().length >= 3;

  return (
    <Modal visible transparent animationType="fade" onRequestClose={onCancel}>
      <KeyboardAvoidingView
        style={styles.sheetBackdrop}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <View style={styles.sheet}>
          <Body style={styles.sheetTitle}>Mark {mainNumber(stop)} short</Body>
          <Small style={styles.sheetText}>
            The order lists {plural(stop.pieces, 'piece')}. Enter how many you are actually taking,
            and why the rest are not here. Dispatch sees both on the proof.
          </Small>

          <Tiny style={styles.label}>Pieces you are taking</Tiny>
          <TextInput
            value={countText}
            onChangeText={(t) => setCountText(t.replace(/[^0-9]/g, '').slice(0, 3))}
            placeholder={`1 to ${stop.pieces - 1}`}
            placeholderTextColor={color.faint}
            keyboardType="number-pad"
            inputMode="numeric"
            maxLength={3}
            style={[styles.input, countText && !countOk ? styles.inputWarn : null]}
          />
          {countText && !countOk ? (
            <Tiny style={styles.error}>Enter a number from 1 to {stop.pieces - 1}.</Tiny>
          ) : null}

          <Tiny style={styles.label}>Reason</Tiny>
          <TextInput
            value={reason}
            onChangeText={setReason}
            placeholder="e.g. Sender still packing one box"
            placeholderTextColor={color.faint}
            maxLength={200}
            style={styles.input}
          />

          <View style={styles.sheetButtons}>
            <View style={styles.sheetButton}>
              <SecondaryButton label="Cancel" icon="x" onPress={onCancel} />
            </View>
            <View style={styles.sheetButton}>
              <PrimaryButton
                label="Mark short"
                icon="check"
                disabled={!countOk || !reasonOk}
                onPress={() => {
                  if (count !== null && countOk && reasonOk) onSave(count, reason.trim());
                }}
              />
            </View>
          </View>
        </View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: color.bgCanvas },
  emptyAction: { paddingHorizontal: 18 },

  cameraBox: {
    height: 230,
    marginHorizontal: 14,
    marginTop: 12,
    borderRadius: radius.md,
    overflow: 'hidden',
    backgroundColor: color.ink,
  },
  reticle: {
    position: 'absolute',
    left: '12%',
    right: '12%',
    top: '30%',
    bottom: '30%',
    borderWidth: 2,
    borderColor: 'rgba(255,255,255,0.85)',
    borderRadius: 10,
  },
  cameraMsg: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 8,
    paddingHorizontal: 20,
    backgroundColor: color.surface,
  },
  cameraTitle: { fontFamily: font.bold, fontSize: 15, textAlign: 'center' },
  cameraText: { textAlign: 'center', color: color.muted, lineHeight: 18, marginBottom: 4 },

  flash: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    marginHorizontal: 14,
    marginTop: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderRadius: radius.md,
    backgroundColor: color.surface,
    borderWidth: 1,
    borderColor: color.line,
  },
  flashOk: { backgroundColor: color.successSoft, borderColor: color.successSoft },
  flashWarn: { backgroundColor: color.warnSoft, borderColor: color.warnSoft },
  flashBad: { backgroundColor: color.dangerSoft, borderColor: color.dangerSoft },
  flashText: { flex: 1, color: color.body, fontSize: 13, lineHeight: 17 },

  typeRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 8,
    paddingHorizontal: 14,
    paddingTop: 10,
  },
  typeOpen: { flex: 1 },
  typeInput: {
    flex: 1,
    fontFamily: font.mono,
    fontSize: 15,
    color: color.ink,
    backgroundColor: color.surface,
    borderWidth: 1.5,
    borderColor: color.line,
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 10,
  },
  typeBtn: {
    width: 42,
    height: 42,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: color.surface,
    borderWidth: 1,
    borderColor: color.line,
  },

  countRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    paddingHorizontal: 18,
    paddingTop: 14,
    paddingBottom: 8,
  },
  count: { fontFamily: font.bold, fontSize: 15, color: color.ink },
  countHint: { color: color.muted },

  list: {
    flex: 1,
    backgroundColor: color.surface,
    borderTopWidth: 1,
    borderTopColor: color.line2,
  },
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
    paddingHorizontal: 18,
    paddingVertical: 12,
    borderBottomWidth: 1,
    borderBottomColor: color.line2,
  },
  rowIcon: {
    width: 28,
    height: 28,
    borderRadius: 14,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: color.surfaceSoft,
  },
  rowIconDone: { backgroundColor: color.successSoft },
  rowIconPart: { backgroundColor: color.warnSoft },
  rowBody: { flex: 1, gap: 2 },
  rowTop: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
  orderNo: { flexShrink: 1, fontFamily: font.mono, fontSize: 13.5, color: color.ink },
  /** Our number under the customer's own one. */
  ourNumber: { fontSize: 10, color: color.muted },
  seq: { color: color.muted },
  rowText: { color: color.body, fontSize: 12.5 },
  rowProgress: { color: color.muted },
  rowCount: { fontFamily: font.bold, fontSize: 14, color: color.ink, minWidth: 44, textAlign: 'right' },

  saveBar: {
    backgroundColor: color.surface,
    borderTopWidth: 1,
    borderTopColor: color.line,
    paddingHorizontal: 14,
    paddingTop: 12,
    gap: 8,
  },
  saveHint: { textAlign: 'center', color: color.muted },

  sheetBackdrop: {
    flex: 1,
    justifyContent: 'center',
    paddingHorizontal: 20,
    backgroundColor: 'rgba(0,0,0,0.45)',
  },
  sheet: {
    backgroundColor: color.surface,
    borderRadius: radius.md,
    padding: 18,
    gap: 8,
  },
  sheetTitle: { fontFamily: font.bold, fontSize: 16, color: color.ink },
  sheetText: { color: color.muted, lineHeight: 18, marginBottom: 4 },
  label: { fontFamily: font.bold, fontSize: 11.5, color: color.primary, marginTop: 4 },
  input: {
    fontFamily: font.regular,
    fontSize: 15.5,
    color: color.ink,
    backgroundColor: color.surfaceSoft,
    borderWidth: 1.5,
    borderColor: 'transparent',
    borderRadius: 12,
    paddingHorizontal: 12,
    paddingVertical: 11,
  },
  inputWarn: { borderColor: color.danger, backgroundColor: color.dangerSoft },
  error: { fontSize: 11, color: color.dangerText },
  sheetButtons: { flexDirection: 'row', gap: 10, marginTop: 10 },
  sheetButton: { flex: 1 },
});
