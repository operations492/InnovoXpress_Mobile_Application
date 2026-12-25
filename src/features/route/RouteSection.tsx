import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  FlatList,
  Pressable,
  RefreshControl,
  StyleSheet,
  View,
  type StyleProp,
  type ViewStyle,
} from 'react-native';
import { useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import type { DriverRoute, DriverRouteStop, DriverTask, ManualStatus, TapFix } from '@/api/types';
import { PrimaryButton, SecondaryButton } from '@/components/Button';
import { Chip } from '@/components/Chip';
import { showDialog } from '@/components/Dialog';
import { Icon } from '@/components/Icon';
import { messageFor } from '@/components/States';
import { Body, Mono, Small, Tiny } from '@/components/Text';
import { usePendingProofIds } from '@/features/pod/usePendingProof';
import { useMyRoute } from '@/features/route/queries';
import {
  idsInStatus,
  nextStop,
  pickupLabel,
  pickupList,
  pickupStarted,
  receiverPin,
  routesBefore,
  routeTitle,
  senderPin,
  stageOf,
  stopsLeft,
  type RunStage,
} from '@/features/route/routeRun';
import { keepScansAtPickup } from '@/features/route/scanStore';
import { checkArrival, showNotArrived, useArrivalRadius } from '@/features/tasks/arrival';
import { mainNumber, secondNumber } from '@/features/tasks/orderNumber';
import { useTakeStep } from '@/features/tasks/queries';
import { colorForStatus, STATUS_LABELS } from '@/features/tasks/statusFlow';
import { callNumber, openNavigation } from '@/lib/navigate';
import { color, font, radius } from '@/theme/tokens';

/**
 * The body of the route screen (`app/route/[routeId].tsx`): ONE of the routes
 * dispatch has sent. Which one is fixed by `routeId` and never changes while the
 * screen is open, however many other routes arrive or finish meanwhile.
 *
 * A route is a PLAN. Nothing here blocks anything — the sequence is a
 * suggestion, every stop still opens its own job screen, and the server's
 * lifecycle is exactly the one a single job walks. What this section adds is
 * the bulk steps (start, arrive, leave the pickup) for the shared pickup, and
 * the one stop the driver should be looking at next.
 *
 * Self-contained: it reads the same `['route', 'mine']` query the Routes, Tasks and
 * Map tabs read, so react-query serves all of them from one request.
 */

/** Statuses at which the goods are already in the van, or past it. */
const ON_BOARD = new Set(['PICKED_UP', 'EN_ROUTE_TO_DELIVERY', 'AT_DELIVERY', 'DELIVERED']);

/** Statuses at which a stop can be worked towards its delivery proof. */
const isDeliverable = (status: string) =>
  status === 'EN_ROUTE_TO_DELIVERY' || status === 'AT_DELIVERY';

type TaskStatus = DriverTask['status'];

const stopKey = (stop: DriverRouteStop) => stop.consignmentId;

export function RouteSection({
  routeId,
  style,
}: {
  routeId: string;
  style?: StyleProp<ViewStyle>;
}) {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { route, routes, refetch, isRefetching } = useMyRoute(routeId);
  const step = useTakeStep();
  const radiusM = useArrivalRadius();

  // Stops delivered with the proof still on the phone. They are not DELIVERED
  // until the outbox has sent it, so they are skipped when choosing the next
  // stop rather than offered again.
  const queuedIds = usePendingProofIds();

  // An order can leave the pickup without Finish & sign: from its own job screen, or by dispatch.
  useEffect(() => {
    if (route) keepScansAtPickup(route.id, route.stops);
  }, [route]);

  const next =
    route && route.stops.length > 0
      ? // With its status: a route the server closed has no next stop.
        nextStop({ ...route, stops: route.stops.filter((s) => !queuedIds.has(s.consignmentId)) })
      : null;
  const nextConsignmentId = next?.consignmentId ?? null;

  // A position being taken for an arrival (see `arriveAt`).
  const [locating, setLocating] = useState(false);
  const locatingRef = useRef(false);

  const view = useMemo(() => {
    if (!route || route.stops.length === 0) return null;

    const stops = [...route.stops].sort((a, b) => a.seq - b.seq);
    const pickups = pickupList(route);
    const byId = new Map(stops.map((s) => [s.consignmentId, s]));

    return {
      stops,
      pickups,
      byId,
      stage: stageOf(route) as RunStage,
      total: stops.length,
      pickedUp: stops.filter((s) => ON_BOARD.has(s.status)).length,
      delivered: stops.filter((s) => s.status === 'DELIVERED').length,
      elsewhere: stops.filter((s) => s.pickupMode === 'ELSEWHERE').length,
      toStart: idsInStatus(pickups, 'ASSIGNED'),
      toArrive: idsInStatus(pickups, 'EN_ROUTE_TO_PICKUP'),
      atPickup: idsInStatus(pickups, 'AT_PICKUP'),
      loaded: idsInStatus(stops, 'PICKED_UP'),
      queued: stops.filter((s) => s.status !== 'DELIVERED' && queuedIds.has(s.consignmentId))
        .length,
    };
  }, [route, queuedIds]);

  const open = useCallback((id: string) => router.push(`/task/${id}`), [router]);

  if (!route || !view) return null;

  const started = pickupStarted(route);

  /** One step for many orders. True once it is saved on the phone, which is all there is to wait for. */
  const take = async (ids: string[], status: ManualStatus, fix?: TapFix): Promise<boolean> => {
    const orders = ids.flatMap((id) => {
      const stop = view.byId.get(id);
      return stop ? [{ consignmentId: id, orderNo: mainNumber(stop) }] : [];
    });
    if (orders.length === 0 || step.isPending) return false;
    try {
      await step.mutateAsync({ status, orders, fix });
      return true;
    } catch (e) {
      void showDialog({
        title: 'Could not update the route',
        tone: 'danger',
        message: messageFor(e),
      });
      return false;
    }
  };

  /** Arrived, for the orders whose own pin is where the driver stands. The rest stay as they are. */
  const arriveAt = async (stops: DriverRouteStop[], status: 'AT_PICKUP' | 'AT_DELIVERY') => {
    if (stops.length === 0 || locatingRef.current) return;
    locatingRef.current = true;
    setLocating(true);
    try {
      const pickup = status === 'AT_PICKUP';
      const { fix, near, away } = await checkArrival(
        stops,
        pickup ? senderPin : receiverPin,
        radiusM,
      );
      await take(near.map(stopKey), status, fix);

      void showNotArrived(away, pickup ? 'pickup' : 'delivery address', stops.length);
    } finally {
      locatingRef.current = false;
      setLocating(false);
    }
  };

  const navigateToStart = () => void openNavigation(startDestination(route, view.pickups));

  const offerNavigation = async () => {
    const choice = await showDialog({
      // Going back for orders dispatch added is not a new start.
      title: started ? 'Going to the pickup' : 'Route started',
      tone: 'info',
      icon: 'navigation',
      message: 'Open directions to the pickup?',
      actions: [
        { label: 'Navigate to pickup', style: 'primary', value: 'nav' },
        { label: 'Not now', style: 'cancel', value: 'cancel' },
      ],
    });
    if (choice === 'nav') navigateToStart();
  };

  /**
   * Any route can be started at any time. When another one is still open the driver
   * is asked first, because a tap on the wrong card tells dispatch he is driving to
   * the other pickup. It asks, it never blocks.
   */
  const startRoute = async () => {
    const unfinished = routesBefore(route, routes)
      .map((r) => ({ title: routeTitle(r), left: stopsLeft(r, queuedIds) }))
      .filter((r) => r.left > 0);

    if (unfinished.length > 0) {
      const go = `${started ? 'Continue' : 'Start'} ${routeTitle(route)}`;
      const choice = await showDialog({
        title: `${go}?`,
        tone: 'warn',
        message: unfinished
          .map((r) => `${r.title} has ${r.left} stop${r.left === 1 ? '' : 's'} left.`)
          .join('\n'),
        actions: [
          { label: go, style: 'primary', value: 'start' },
          { label: 'Not now', style: 'cancel', value: 'cancel' },
        ],
      });
      if (choice !== 'start') return;
    }

    // Some orders already at the pickup means the driver is standing there.
    const here = view.atPickup.length > 0;
    if ((await take(view.toStart, 'EN_ROUTE_TO_PICKUP')) && !here) void offerNavigation();
  };

  const deliver = (stop: DriverRouteStop) =>
    router.push({ pathname: '/route/deliver', params: { id: stop.consignmentId } });

  const navigateToStop = (stop: DriverRouteStop) =>
    void openNavigation({
      lat: stop.lat,
      lng: stop.lng,
      address: receiverAddress(stop),
      label: stop.receiverName ?? mainNumber(stop),
    });

  // The next-stop card also shows outside the delivering stage when a stop is
  // already deliverable, so a driver who left one parcel behind is not stuck.
  const showNext = Boolean(
    next && (view.stage === 'DELIVERING' || isDeliverable(next.status)),
  );

  return (
    <View style={[styles.section, style]}>
      <View style={styles.head}>
        <View style={styles.headTitle}>
          <Icon name="truck" size={15} color={color.primary} />
          <Body style={styles.title}>
            {view.total} stop{view.total === 1 ? '' : 's'}
          </Body>
        </View>
        <Tiny style={styles.progress}>
          Picked up {view.pickedUp}/{view.total} · Delivered {view.delivered}/{view.total}
        </Tiny>
      </View>

      {/* A list, not a scroll view: a route has no stop limit, and only the rows near the screen are drawn. */}
      <FlatList
        style={styles.scroll}
        contentContainerStyle={[styles.content, { paddingBottom: insets.bottom + 24 }]}
        data={view.stops}
        keyExtractor={stopKey}
        renderItem={({ item, index }) => (
          <StopRow
            stop={item}
            next={item.consignmentId === nextConsignmentId}
            queued={item.status !== 'DELIVERED' && queuedIds.has(item.consignmentId)}
            first={index === 0}
            last={index === view.total - 1}
            onOpen={open}
          />
        )}
        refreshControl={
          <RefreshControl
            refreshing={isRefetching}
            onRefresh={() => void refetch()}
            tintColor={color.primary}
            colors={[color.primary]}
          />
        }
        ListHeaderComponent={
          <View style={styles.top}>
            <StageBanner
              stage={view.stage}
              busy={step.isPending || locating}
              started={started}
              toStart={view.toStart.length}
              toArrive={view.toArrive.length}
              atPickup={view.atPickup.length}
              loaded={view.loaded.length}
              notDelivered={view.total - view.delivered}
              elsewhere={view.elsewhere}
              onStart={() => void startRoute()}
              onNavigateToStart={navigateToStart}
              onArrive={() =>
                void arriveAt(
                  view.pickups.filter((s) => s.status === 'EN_ROUTE_TO_PICKUP'),
                  'AT_PICKUP',
                )
              }
              onScan={() =>
                router.push({ pathname: '/route/scan', params: { routeId: route.id } })
              }
              onStartDeliveries={() => void take(view.loaded, 'EN_ROUTE_TO_DELIVERY')}
            />

            {view.stage === 'DELIVERING' && !next && view.queued > 0 ? (
              <Banner
                icon="upload-cloud"
                title="Proofs waiting to send"
                hint={`${view.queued} proof${view.queued === 1 ? ' is' : 's are'} saved on this phone and will send as soon as you have signal. Nothing else to do here.`}
              />
            ) : null}

            {showNext && next ? (
              <NextStopCard
                stop={next}
                total={view.total}
                arriving={step.isPending || locating}
                onNavigate={() => navigateToStop(next)}
                onArrived={() => void arriveAt([next], 'AT_DELIVERY')}
                onDeliver={() => deliver(next)}
                onOpen={() => open(next.consignmentId)}
              />
            ) : null}

            <Tiny style={styles.listLabel}>Stops in order</Tiny>
          </View>
        }
      />
    </View>
  );
}

/**
 * The one thing to do next, as one primary button.
 *
 * The stage comes from `stageOf`; the secondary buttons are escape hatches for
 * the cases a plan does not survive contact with (a parcel left behind). Dispatch can
 * add orders to a route that is already running, so there may be parcels on board, or
 * orders half scanned, in every stage before the last: their buttons stay in reach.
 */
function StageBanner({
  stage,
  busy,
  started,
  toStart,
  toArrive,
  atPickup,
  loaded,
  notDelivered,
  elsewhere,
  onStart,
  onNavigateToStart,
  onArrive,
  onScan,
  onStartDeliveries,
}: {
  stage: RunStage;
  busy: boolean;
  /** The route is already running, so orders still to start were added to it. */
  started: boolean;
  toStart: number;
  toArrive: number;
  atPickup: number;
  loaded: number;
  notDelivered: number;
  elsewhere: number;
  onStart: () => void;
  onNavigateToStart: () => void;
  onArrive: () => void;
  onScan: () => void;
  onStartDeliveries: () => void;
}) {
  const elsewhereNote =
    elsewhere > 0
      ? ` ${elsewhere} order${elsewhere === 1 ? ' is' : 's are'} collected elsewhere — open ${elsewhere === 1 ? 'it' : 'them'} from the list.`
      : '';

  const startDeliveries =
    loaded > 0 ? (
      <SecondaryButton
        label={`Start deliveries (${loaded} loaded)`}
        icon="arrow-right"
        onPress={onStartDeliveries}
      />
    ) : null;

  if (stage === 'NOT_STARTED') {
    return (
      <Banner
        icon="truck"
        title={started ? 'More to collect' : 'Ready to start'}
        hint={`${toStart} order${toStart === 1 ? '' : 's'} to collect at the pickup.${elsewhereNote}`}
      >
        <PrimaryButton
          label={started ? 'Go to the pickup' : 'Start route'}
          icon="truck"
          loading={busy}
          onPress={onStart}
        />
        {atPickup > 0 ? (
          <SecondaryButton label="Scan & load" icon="maximize" onPress={onScan} />
        ) : null}
        {startDeliveries}
      </Banner>
    );
  }

  if (stage === 'TO_PICKUP') {
    return (
      <Banner
        icon="navigation"
        title="On the way to the pickup"
        hint={`Tap Arrived when you reach it — waiting time starts then for all ${toArrive} order${toArrive === 1 ? '' : 's'}.`}
      >
        <PrimaryButton label="Arrived at pickup" icon="map-pin" loading={busy} onPress={onArrive} />
        <SecondaryButton label="Navigate to pickup" icon="navigation" onPress={onNavigateToStart} />
        {startDeliveries}
      </Banner>
    );
  }

  if (stage === 'AT_PICKUP') {
    return (
      <Banner
        icon="package"
        title="At the pickup"
        hint="Scan each parcel as it goes into the van, then sign once for all of them."
      >
        <PrimaryButton label="Scan & load" icon="maximize" onPress={onScan} />
        {startDeliveries}
        {/* Arrival is judged per order, each on its own pin; this is for the ones left out. */}
        {toArrive > 0 ? (
          <SecondaryButton
            label={`Arrived at pickup (${toArrive} left)`}
            icon="map-pin"
            loading={busy}
            onPress={onArrive}
          />
        ) : null}
      </Banner>
    );
  }

  if (stage === 'LOADED') {
    return (
      <Banner
        icon="package"
        title="Loaded"
        hint={`${loaded} order${loaded === 1 ? '' : 's'} on board. Start deliveries as you leave.`}
      >
        <PrimaryButton
          label="Start deliveries"
          icon="arrow-right"
          loading={busy}
          onPress={onStartDeliveries}
        />
      </Banner>
    );
  }

  if (stage === 'DONE') {
    return (
      <Banner
        icon="check-circle"
        title="Route complete"
        hint={
          // Only an order dispatch restarted after the route closed can still be open.
          notDelivered > 0
            ? 'This route is closed. Orders still open are on the Tasks tab or on another route.'
            : 'Every stop on this route is delivered.'
        }
        done
      />
    );
  }

  // DELIVERING: the next-stop card below carries the actions.
  return null;
}

function Banner({
  icon,
  title,
  hint,
  done,
  children,
}: {
  icon: 'truck' | 'navigation' | 'package' | 'check-circle' | 'upload-cloud';
  title: string;
  hint: string;
  done?: boolean;
  children?: ReactNode;
}) {
  return (
    <View style={[styles.banner, done ? styles.bannerDone : null]}>
      <View style={styles.bannerHead}>
        <Icon name={icon} size={16} color={done ? color.success : color.primary} />
        <Body style={[styles.bannerTitle, done ? styles.bannerTitleDone : null]}>{title}</Body>
      </View>
      <Small style={styles.bannerHint}>{hint}</Small>
      {children ? <View style={styles.bannerActions}>{children}</View> : null}
    </View>
  );
}

function NextStopCard({
  stop,
  total,
  arriving,
  onNavigate,
  onArrived,
  onDeliver,
  onOpen,
}: {
  stop: DriverRouteStop;
  total: number;
  arriving: boolean;
  onNavigate: () => void;
  onArrived: () => void;
  onDeliver: () => void;
  onOpen: () => void;
}) {
  const address = receiverAddress(stop);
  const phone = stop.receiverPhone;
  const ourNumber = secondNumber(stop);

  return (
    <View style={styles.next}>
      <View style={styles.nextHead}>
        <SeqBadge seq={stop.seq} active />
        <View style={styles.nextHeadText}>
          <Tiny style={styles.nextLabel}>
            Next stop · {stop.seq} of {total}
          </Tiny>
          <Mono style={styles.nextOrder} numberOfLines={1}>
            {mainNumber(stop)}
          </Mono>
          {ourNumber ? (
            <Mono style={styles.ourNumber} numberOfLines={1}>
              {ourNumber}
            </Mono>
          ) : null}
        </View>
        <Chip
          label={statusLabel(stop.status)}
          accent={colorForStatus(stop.status as TaskStatus)}
          dot
        />
      </View>

      <Body style={styles.nextName} numberOfLines={1}>
        {stop.receiverName ?? 'Receiver'}
      </Body>
      {address ? (
        <Small style={styles.nextAddress} numberOfLines={2}>
          {address}
        </Small>
      ) : null}

      {phone ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`Call ${stop.receiverName ?? 'the receiver'}`}
          onPress={() => void callNumber(phone, 'the receiver')}
          hitSlop={6}
          style={({ pressed }) => [styles.call, pressed ? styles.pressed : null]}
        >
          <Icon name="phone" size={14} color={color.primary} />
          <Small style={styles.callText}>{phone}</Small>
        </Pressable>
      ) : null}

      <View style={styles.nextActions}>
        <View style={styles.half}>
          <SecondaryButton label="Navigate" icon="navigation" onPress={onNavigate} />
        </View>
        <View style={styles.half}>
          {stop.status === 'EN_ROUTE_TO_DELIVERY' ? (
            <PrimaryButton label="Arrived" icon="map-pin" loading={arriving} onPress={onArrived} />
          ) : stop.status === 'AT_DELIVERY' ? (
            <PrimaryButton label="Scan to deliver" icon="maximize" onPress={onDeliver} />
          ) : (
            <SecondaryButton label="Open job" icon="chevron-right" onPress={onOpen} />
          )}
        </View>
      </View>
    </View>
  );
}

/** Memoised: a poll or a tap redraws the section, and only the rows that changed need it. */
const StopRow = memo(function StopRow({
  stop,
  next,
  queued,
  first,
  last,
  onOpen,
}: {
  stop: DriverRouteStop;
  next: boolean;
  /** A proof for this stop is captured but still on the phone. */
  queued: boolean;
  first: boolean;
  last: boolean;
  onOpen: (consignmentId: string) => void;
}) {
  const address = receiverAddress(stop);
  const number = mainNumber(stop);
  const ourNumber = secondNumber(stop);
  const done = stop.status === 'DELIVERED';
  const elsewhere =
    stop.pickupMode === 'ELSEWHERE'
      ? stop.sender.line1 ?? stop.sender.name ?? stop.sender.city ?? 'see the job'
      : null;

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`Stop ${stop.seq}, ${number}, ${queued ? 'Sending' : statusLabel(stop.status)}`}
      onPress={() => onOpen(stop.consignmentId)}
      style={({ pressed }) => [
        styles.row,
        first ? styles.rowFirst : null,
        last ? styles.rowLast : null,
        next ? styles.rowNext : null,
        pressed ? styles.rowPressed : null,
      ]}
    >
      <SeqBadge seq={stop.seq} active={next} done={done} />
      <View style={styles.rowText}>
        <Body style={[styles.rowName, done ? styles.rowNameDone : null]} numberOfLines={1}>
          {stop.receiverName ?? number}
        </Body>
        {address ? (
          <Tiny style={styles.rowAddress} numberOfLines={1}>
            {address}
          </Tiny>
        ) : null}
        {elsewhere ? (
          <Tiny style={styles.rowElsewhere} numberOfLines={1}>
            Pickup elsewhere: {elsewhere}
          </Tiny>
        ) : null}
        <View style={styles.rowMeta}>
          <Mono style={styles.rowOrder} numberOfLines={1}>
            {number}
          </Mono>
          {/* In place of the status, as on the job card: the stop is done, the server does not know yet. */}
          {queued ? (
            <>
              <Icon name="upload-cloud" size={12} color={color.warn} />
              <Tiny style={styles.rowSending} numberOfLines={1}>
                Sending
              </Tiny>
            </>
          ) : (
            <>
              <View
                style={[styles.dot, { backgroundColor: colorForStatus(stop.status as TaskStatus) }]}
              />
              <Tiny style={styles.rowStatus} numberOfLines={1}>
                {statusLabel(stop.status)}
              </Tiny>
            </>
          )}
        </View>
        {ourNumber ? (
          <Mono style={styles.ourNumber} numberOfLines={1}>
            {ourNumber}
          </Mono>
        ) : null}
      </View>
      <Icon name="chevron-right" size={16} color={color.faint} />
    </Pressable>
  );
});

function SeqBadge({ seq, active, done }: { seq: number; active?: boolean; done?: boolean }) {
  return (
    <View
      style={[
        styles.seq,
        active ? styles.seqActive : null,
        done ? styles.seqDone : null,
      ]}
    >
      {done ? (
        <Icon name="check" size={13} color={color.successText} />
      ) : (
        <Mono style={[styles.seqText, active ? styles.seqTextActive : null]}>{seq}</Mono>
      )}
    </View>
  );
}

/** The app's own wording for a status, falling back to the raw value for one it does not know. */
function statusLabel(status: string): string {
  return STATUS_LABELS[status as TaskStatus] ?? status;
}

function joinParts(...parts: (string | null | undefined)[]): string {
  return parts.filter((p): p is string => Boolean(p && p.trim())).join(', ');
}

function receiverAddress(stop: DriverRouteStop): string {
  return joinParts(stop.receiverLine1, stop.receiverCity, stop.receiverProvince);
}

/**
 * Where "Navigate to pickup" goes: the route's start pin, described by the
 * sender address of the first order collected there.
 */
function startDestination(route: DriverRoute, pickups: DriverRouteStop[]) {
  const at = pickups.find((s) => s.pickupMode === 'START') ?? pickups[0];
  const label = pickupLabel(route);
  return {
    lat: route.start.lat,
    lng: route.start.lng,
    address: joinParts(at?.sender.line1, at?.sender.city) || label,
    label,
  };
}

const styles = StyleSheet.create({
  section: {
    backgroundColor: color.bgCanvas,
    borderTopWidth: 1,
    borderTopColor: color.line,
  },
  head: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: 10,
    paddingHorizontal: 16,
    paddingVertical: 10,
    backgroundColor: color.surface,
    borderBottomWidth: 1,
    borderBottomColor: color.line,
  },
  headTitle: { flexDirection: 'row', alignItems: 'center', gap: 7 },
  title: { fontFamily: font.bold, color: color.ink },
  progress: {
    fontFamily: font.monoMedium,
    fontSize: 11,
    color: color.muted,
    // Three-digit counts do not fit one line on a narrow phone.
    flexShrink: 1,
    textAlign: 'right',
  },

  scroll: { flex: 1 },
  content: { padding: 14 },
  /** Everything above the stops, in the list's header. */
  top: { gap: 12, marginBottom: 12 },

  banner: {
    padding: 14,
    gap: 6,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: color.primaryBorder,
    backgroundColor: color.primarySoft,
  },
  bannerDone: { borderColor: color.successBorder, backgroundColor: color.successSoft },
  bannerHead: { flexDirection: 'row', alignItems: 'center', gap: 8 },
  bannerTitle: { fontFamily: font.bold, color: color.primary },
  bannerTitleDone: { color: color.successText },
  bannerHint: { color: color.body, lineHeight: 18 },
  bannerActions: { gap: 8, marginTop: 6 },

  next: {
    padding: 14,
    gap: 6,
    borderRadius: radius.md,
    borderWidth: 1,
    borderColor: color.line,
    backgroundColor: color.surface,
  },
  nextHead: { flexDirection: 'row', alignItems: 'center', gap: 10 },
  nextHeadText: { flex: 1 },
  nextLabel: { fontFamily: font.semibold, color: color.muted },
  nextOrder: { fontSize: 12, color: color.body },
  nextName: { fontFamily: font.semibold, color: color.ink, marginTop: 4 },
  nextAddress: { color: color.body },
  call: { flexDirection: 'row', alignItems: 'center', gap: 6, alignSelf: 'flex-start', paddingVertical: 2 },
  callText: { color: color.primary, fontFamily: font.semibold },
  nextActions: { flexDirection: 'row', gap: 8, marginTop: 6 },
  half: { flex: 1 },
  pressed: { opacity: 0.7 },

  listLabel: { fontFamily: font.semibold, color: color.muted, marginTop: 2 },
  /** Each row draws its part of the card's edge, because a list has no box around its rows. */
  row: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 12,
    paddingVertical: 10,
    borderLeftWidth: 1,
    borderRightWidth: 1,
    borderBottomWidth: 1,
    borderColor: color.line,
    backgroundColor: color.surface,
  },
  rowFirst: {
    borderTopWidth: 1,
    borderTopLeftRadius: radius.md,
    borderTopRightRadius: radius.md,
  },
  rowLast: { borderBottomLeftRadius: radius.md, borderBottomRightRadius: radius.md },
  rowNext: { backgroundColor: color.primarySoft },
  rowPressed: { backgroundColor: color.surfaceSoft },
  rowText: { flex: 1, gap: 2 },
  rowName: { fontFamily: font.semibold, color: color.ink },
  rowNameDone: { color: color.muted },
  rowAddress: { color: color.body },
  rowElsewhere: { color: color.warn, fontFamily: font.medium },
  rowMeta: { flexDirection: 'row', alignItems: 'center', gap: 6, marginTop: 1 },
  // Shrinks: a customer's own number can be far longer than ours.
  rowOrder: { fontSize: 11, color: color.muted, flexShrink: 1 },
  rowStatus: { fontSize: 11, color: color.muted, flexShrink: 1 },
  rowSending: { fontSize: 11, color: color.warn, fontFamily: font.medium, flexShrink: 1 },
  /** Our number under the customer's own one. */
  ourNumber: { fontSize: 10, color: color.muted },
  dot: { width: 7, height: 7, borderRadius: 4 },

  seq: {
    width: 28,
    height: 28,
    borderRadius: radius.pill,
    alignItems: 'center',
    justifyContent: 'center',
    borderWidth: 1,
    borderColor: color.line,
    backgroundColor: color.surfaceSoft,
  },
  seqActive: { backgroundColor: color.primary, borderColor: color.primary },
  seqDone: { backgroundColor: color.successSoft, borderColor: color.successBorder },
  seqText: { fontFamily: font.monoBold, fontSize: 12, color: color.body },
  seqTextActive: { color: color.onPrimary },
});
