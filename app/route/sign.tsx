import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Image,
  KeyboardAvoidingView,
  Platform,
  Pressable,
  ScrollView,
  StyleSheet,
  TextInput,
  View,
} from 'react-native';
import { useRouter } from 'expo-router';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useQueryClient } from '@tanstack/react-query';

import * as endpoints from '@/api/endpoints';
import type { BatchOrder, PickupBatchResult } from '@/api/types';
import { ActionTile, PrimaryButton, SecondaryButton } from '@/components/Button';
import { showDialog } from '@/components/Dialog';
import { Icon } from '@/components/Icon';
import { ScreenHeader } from '@/components/ScreenHeader';
import { SignaturePad } from '@/components/SignaturePad';
import { EmptyState, ErrorState, LoadingState, messageFor } from '@/components/States';
import { Body, Mono, Small, Tiny } from '@/components/Text';
import {
  discardFile,
  newIdempotencyKey,
  pickPhoto,
  signatureToFile,
  takePhoto,
  type UploadFile,
} from '@/features/pod/capture';
import * as podOutbox from '@/features/pod/outbox';
import type { BatchFailureNote, PendingBatchPickup } from '@/features/pod/outbox';
import { isRetryable } from '@/features/pod/sync';
import * as proofSync from '@/features/pod/sync';
import { routeKeys, useMyRoute } from '@/features/route/queries';
import { pickupList } from '@/features/route/routeRun';
import { isComplete, useLoadScans, type LoadEntry } from '@/features/route/scanStore';
import { env } from '@/lib/env';
import { color, font, radius } from '@/theme/tokens';

/**
 * Finish & sign — one handover for every order loaded at the route's pickup.
 *
 * The shipper signs once and the driver takes one photo; the phone sends ONE
 * request and the server gives each scanned order its own proof row with its
 * own copy of both files, moving each to PICKED_UP in its own transaction. An
 * order the server refuses comes back in `failed[]` and simply stays at
 * pickup — nothing about the others is undone.
 *
 * The capture goes to the durable outbox before a byte is sent, exactly like a
 * single proof, so a driver who loses signal (or kills the app) at the dock
 * still has the pickup on the phone, and it sends itself later under the same
 * idempotency key. The screen sends that stored copy itself
 * (`sendBatchPickupNow`) while it is unarmed and marked in flight, so the
 * background sender cannot pick it up at the same time; only a failure worth
 * retrying hands it to the queue.
 */

/**
 * How long the driver waits at the dock before the pickup is handed to the
 * queue. Longer than a single proof's thirty seconds — the server writes a
 * proof per order — but bounded: a dead zone swallows a request rather than
 * refusing it, and an abandoned attempt that did land costs nothing, because
 * the queue replays the same key and gets the same batch back.
 */
const SEND_TIMEOUT_MS = 60_000;

/** Same rule as the load scan: complete, and holding a code the server can check. */
function isReady(entry: LoadEntry | undefined, pieces: number): entry is LoadEntry {
  return entry !== undefined && entry.codes.length > 0 && isComplete(entry, pieces);
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

export default function RouteSignScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const queryClient = useQueryClient();

  const { data: route, isLoading, isError, error, refetch } = useMyRoute();
  const loads = useLoadScans(route?.id);

  const [photo, setPhoto] = useState<UploadFile | null>(null);
  const [signature, setSignature] = useState<UploadFile | null>(null);
  /* null = "not typed yet", so the shipper's name can seed the field without an effect. */
  const [typedName, setTypedName] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [padOpen, setPadOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  /*
   * `busy` is read from a closure, so two presses inside one tick both get
   * past it. This does not lag: a second press while a send is running is
   * ignored instead of stashing (and sending) a second copy of the pickup.
   */
  const sending = useRef(false);

  /**
   * Refusals recorded when an earlier pickup landed in the background, after
   * the driver had already been told it would send by itself. Shown for the
   * orders still at pickup so the reason is not lost with the queue entry.
   */
  const [refusals, setRefusals] = useState<BatchFailureNote[]>([]);
  /** Orders already inside a pickup the outbox holds — not offered again. */
  const [waitingIds, setWaitingIds] = useState<ReadonlySet<string>>(() => new Set<string>());
  const [outboxRead, setOutboxRead] = useState(env.demo);
  useEffect(() => {
    if (env.demo) return;
    let active = true;
    void Promise.all([
      podOutbox.batchFailures().catch(() => []),
      podOutbox.batchPickupOrderIds().catch(() => new Set<string>()),
    ]).then(([notes, ids]) => {
      if (!active) return;
      setRefusals(notes);
      setWaitingIds(ids);
      setOutboxRead(true);
    });
    return () => {
      active = false;
    };
  }, []);

  /**
   * Minted once per visit, not per press: a retry replays it, and the server
   * derives the batch id from it, so a timed-out attempt that did land comes
   * back as the same batch instead of "already picked up".
   */
  const [idempotencyKey] = useState(newIdempotencyKey);

  // Drop the signature PNG from the cache if the driver leaves without sending.
  useEffect(
    () => () => {
      if (signature) discardFile(signature.uri);
    },
    [signature],
  );

  const atPickup = useMemo(
    () =>
      route
        ? pickupList(route)
            .filter((s) => s.status === 'AT_PICKUP')
            .sort((a, b) => a.seq - b.seq)
        : [],
    [route],
  );

  const loadStops = useMemo(
    () => atPickup.filter((s) => !waitingIds.has(s.consignmentId)),
    [atPickup, waitingIds],
  );

  /** Signed for already, stored on the phone, not yet landed. */
  const waitingCount = atPickup.length - loadStops.length;

  const picked = useMemo(
    () =>
      loadStops.flatMap((stop) => {
        const entry = loads.entries[stop.consignmentId];
        // `codes[0]` is what `method` describes — see scanStore — and isReady
        // has already required it to exist.
        const code = entry?.codes[0];
        return isReady(entry, stop.pieces) && code ? [{ stop, entry, code }] : [];
      }),
    [loadStops, loads.entries],
  );

  const orders = useMemo<BatchOrder[]>(
    () =>
      picked.map(({ stop, entry, code }) => ({
        consignmentId: stop.consignmentId,
        itemCount: entry.short ? entry.short.count : stop.pieces,
        scanCode: code,
        scanMethod: entry.method,
        ...(entry.short ? { note: `Short: ${entry.short.reason}` } : {}),
      })),
    [picked],
  );

  /** The newest recorded refusal for each order still waiting at this pickup. */
  const refusedHere = useMemo(() => {
    const listed = new Map(loadStops.map((s) => [s.consignmentId, s.orderNo] as const));
    const latest = new Map<string, BatchFailureNote>();
    for (const note of refusals) if (listed.has(note.id)) latest.set(note.id, note);
    return [...latest.values()].map((note) => ({
      ...note,
      orderNo: note.orderNo ?? listed.get(note.id) ?? null,
    }));
  }, [refusals, loadStops]);

  const pieceTotal = orders.reduce((n, o) => n + o.itemCount, 0);
  const leftBehind = loadStops.length - picked.length;

  const pickupStop = picked[0]?.stop ?? loadStops[0];
  const shipperName = typedName ?? pickupStop?.sender.name ?? '';
  const signedByName = shipperName.trim();

  const ready = orders.length > 0 && Boolean(photo && signature && signedByName);

  const onSignature = useCallback((dataUrl: string) => {
    try {
      const file = signatureToFile(dataUrl);
      setSignature((previous) => {
        if (previous) discardFile(previous.uri);
        return file;
      });
      setPadOpen(false);
    } catch (e) {
      void showDialog({
        title: 'Signature not saved',
        tone: 'danger',
        message: e instanceof Error ? e.message : 'Please try again.',
      });
    }
  }, []);

  const discardSignature = useCallback(() => {
    if (signature) discardFile(signature.uri);
    setSignature(null);
  }, [signature]);

  /** The load is done with — scans cleared, lists re-read — and back to Tasks. */
  const leave = useCallback(
    (clearScans: boolean) => {
      if (clearScans) void loads.clear();
      void queryClient.invalidateQueries({ queryKey: routeKeys.all });
      void queryClient.invalidateQueries({ queryKey: ['tasks'] });
      router.replace('/routes');
    },
    [loads, queryClient, router],
  );

  /**
   * Put the whole capture on durable storage BEFORE anything is sent.
   *
   * Null means even the local write failed; the upload then goes straight to
   * the server, as a single proof does, rather than refusing outright.
   */
  const stash = useCallback(async (): Promise<PendingBatchPickup | null> => {
    if (!photo || !signature || env.demo) return null;
    try {
      return await podOutbox.enqueueBatchPickup({
        idempotencyKey,
        photoUri: photo.uri,
        signatureUri: signature.uri,
        signedByName,
        note: note.trim() || undefined,
        orders,
      });
    } catch (queueError) {
      console.warn(
        '[route] could not stash batch pickup:',
        queueError instanceof Error ? `${queueError.name}: ${queueError.message}` : queueError,
      );
      return null;
    }
  }, [photo, signature, idempotencyKey, signedByName, note, orders]);

  const dropStash = useCallback(async (id: string) => {
    try {
      await podOutbox.remove(id);
    } catch (e) {
      console.warn('[route] could not remove batch pickup stash:', id, e);
    }
  }, []);

  const settled = useCallback(
    async (result: PickupBatchResult) => {
      discardSignature();
      const n = result.counts.pickedUp;
      const failedLines = result.failed
        .map((f) => `• ${f.orderNo ?? 'One order'}: ${f.message}`)
        .join('\n');

      await showDialog({
        title: n > 0 ? `Picked up ${plural(n, 'order')}` : 'Nothing was picked up',
        tone: result.failed.length > 0 ? 'warn' : 'info',
        icon: result.failed.length > 0 ? 'alert-triangle' : 'check-circle',
        message:
          result.failed.length > 0
            ? `${n > 0 ? 'These were not picked up and are still at the pickup' : 'Every order was refused'}:\n${failedLines}`
            : 'Each order has its own pickup proof with this signature and photo. Start deliveries ' +
              'from the route when you are loaded.',
        actions: [{ label: 'Continue', style: 'primary' }],
      });

      // Only orders that went through lose their scans: a refused one stays at
      // pickup and can be signed for again without being scanned again. So does
      // a partly scanned one left behind, and one inside an earlier pickup still
      // waiting to send — the route's scans are cleared only when none is left.
      const allDone = result.failed.length === 0 && leftBehind === 0 && waitingCount === 0;
      if (allDone) {
        leave(true);
      } else {
        for (const p of result.pickedUp) loads.remove(p.id);
        leave(false);
      }
    },
    [discardSignature, leave, loads, leftBehind, waitingCount],
  );

  const queued = useCallback(async () => {
    discardSignature();
    await showDialog({
      title: 'Saved — will send when you have signal',
      tone: 'warn',
      icon: 'wifi-off',
      message:
        `The pickup of ${plural(orders.length, 'order')} is stored on your phone and will upload ` +
        'by itself once you are back online. The orders show as picked up once it lands; any the ' +
        'office refuses stay at the pickup with their scans kept.',
      actions: [{ label: 'Continue', style: 'primary' }],
    });
    /*
     * Scans kept: the batch has not landed, and an order the server refuses
     * when it does comes back in `failed[]` still at pickup. Kept scans let
     * the driver sign for it again without rescanning. Scans of orders that
     * did go through are ignored, because only AT_PICKUP orders are listed.
     */
    leave(false);
  }, [discardSignature, orders.length, leave]);

  const send = useCallback(async () => {
    if (!ready || !photo || !signature || busy || sending.current) return;

    if (env.demo) {
      void showDialog({
        title: 'Not available in demo mode',
        tone: 'warn',
        message: 'Route pickups need the live server.',
      });
      return;
    }

    sending.current = true;
    setBusy(true);
    const stashed = await stash();
    /*
     * Unarmed AND marked in flight, exactly as complete.tsx does for a single
     * proof: the background drain only ever takes armed entries, and
     * `armOrphans` (a sync restart while this request is running) skips
     * in-flight ones — so nothing but this screen can send it right now.
     */
    if (stashed) podOutbox.markInFlight(stashed.id);

    let result: PickupBatchResult;
    try {
      /*
       * The stored copy goes, under the key minted for this visit, and the
       * sender takes the entry back out of the outbox on any 2xx. Only when even
       * the local write failed does the screen send its own files directly.
       */
      result = stashed
        ? await proofSync.sendBatchPickupNow(stashed, { timeoutMs: SEND_TIMEOUT_MS })
        : await endpoints.pickupBatch(
            {
              photoUri: photo.uri,
              signatureUri: signature.uri,
              signedByName,
              note: note.trim() || undefined,
              orders,
            },
            idempotencyKey,
            { timeoutMs: SEND_TIMEOUT_MS },
          );
    } catch (e) {
      /*
       * Only a failure worth retrying stays queued — the same rule the sender
       * uses. Anything the server actually answered is shown, and the photo and
       * signature stay on screen to send again.
       */
      if (stashed && isRetryable(e)) {
        if (await podOutbox.arm(stashed.id)) {
          // Released before the flush, so the sender may take it straight away.
          podOutbox.clearInFlight(stashed.id);
          void proofSync.flush();
          await queued();
          return;
        }
        console.warn('[route] batch pickup stash vanished before it could be queued:', stashed.id);
      }

      if (stashed) await dropStash(stashed.id);
      void showDialog({
        title: 'Could not save the pickup',
        tone: 'danger',
        message: messageFor(e),
      });
      return;
    } finally {
      if (stashed) podOutbox.clearInFlight(stashed.id);
      sending.current = false;
      setBusy(false);
    }

    await settled(result);
  }, [
    ready,
    photo,
    signature,
    busy,
    stash,
    signedByName,
    note,
    orders,
    idempotencyKey,
    dropStash,
    settled,
    queued,
  ]);

  const confirmAndSend = useCallback(() => {
    if (!ready || busy) return;
    void showDialog({
      title: 'Confirm pickup',
      tone: 'info',
      icon: 'package',
      message:
        `${signedByName} is handing over ${plural(orders.length, 'order')} ` +
        `(${plural(pieceTotal, 'piece')}). This signature and photo become the pickup proof of ` +
        'each of them, and that cannot be changed from the app.',
      actions: [
        {
          label: `Yes, pick up ${plural(orders.length, 'order')}`,
          style: 'primary',
          onPress: () => void send(),
        },
        { label: 'Check again', style: 'cancel' },
      ],
    });
  }, [ready, busy, signedByName, orders.length, pieceTotal, send]);

  if (isLoading || (route && (!loads.ready || !outboxRead))) {
    return (
      <View style={[styles.screen, { paddingTop: insets.top }]}>
        <ScreenHeader title="Finish & sign" tag="Route" />
        <LoadingState />
      </View>
    );
  }

  if (isError) {
    return (
      <View style={[styles.screen, { paddingTop: insets.top }]}>
        <ScreenHeader title="Finish & sign" tag="Route" />
        <ErrorState error={error} onRetry={() => void refetch()} />
      </View>
    );
  }

  if (!route || orders.length === 0) {
    return (
      <View style={[styles.screen, { paddingTop: insets.top }]}>
        <ScreenHeader title="Finish & sign" tag="Route" />
        <EmptyState
          icon={route && waitingCount > 0 && loadStops.length === 0 ? 'wifi-off' : 'package'}
          title={
            !route
              ? 'No route'
              : waitingCount > 0 && loadStops.length === 0
                ? 'Pickup waiting to send'
                : 'Nothing scanned to sign for'
          }
          message={
            !route
              ? 'Dispatch has not sent you a route.'
              : waitingCount > 0 && loadStops.length === 0
                ? `The pickup of ${plural(waitingCount, 'order')} is stored on your phone and ` +
                  'will upload by itself once you are back online.'
                : 'Scan the parcels at the pickup first. Only fully scanned orders (or ones ' +
                  'marked short) are signed for here.'
          }
        />
        <View style={[styles.emptyAction, { paddingBottom: insets.bottom + 16 }]}>
          <SecondaryButton
            label={route ? 'Back to load scan' : 'Back to route'}
            icon="arrow-left"
            onPress={() =>
              router.canGoBack() ? router.back() : router.replace(route ? '/route/scan' : '/routes')
            }
          />
        </View>
      </View>
    );
  }

  return (
    <KeyboardAvoidingView
      style={[styles.screen, { paddingTop: insets.top }]}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      keyboardVerticalOffset={insets.top}
    >
      <ScreenHeader title="Finish & sign" tag="Route" />

      <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
        {pickupStop ? (
          <View style={styles.stop}>
            <Icon name="home" size={15} color={color.primary} />
            <Small style={styles.stopText} numberOfLines={2}>
              {[pickupStop.sender.name, pickupStop.sender.line1].filter(Boolean).join(' · ') ||
                'Route pickup'}
            </Small>
          </View>
        ) : null}

        <View style={styles.summary}>
          <View style={styles.summaryHead}>
            <Body style={styles.summaryTitle}>
              {plural(orders.length, 'order')} · {plural(pieceTotal, 'piece')}
            </Body>
            <Tiny style={styles.summaryHint}>One signature covers them all</Tiny>
          </View>

          {picked.map(({ stop, entry }) => (
            <View key={stop.consignmentId} style={styles.orderRow}>
              <Mono style={styles.orderNo}>{stop.orderNo}</Mono>
              <Small style={styles.orderText} numberOfLines={1}>
                {stop.receiverName ?? 'Receiver not named'}
              </Small>
              <Tiny style={[styles.orderCount, entry.short ? { color: color.warn } : null]}>
                {entry.short
                  ? `Short ${entry.short.count}/${stop.pieces}`
                  : plural(stop.pieces, 'piece')}
                {entry.method === 'KEYED' ? ' · typed' : ''}
              </Tiny>
            </View>
          ))}

          {leftBehind > 0 ? (
            <View style={styles.leftBehind}>
              <Icon name="alert-triangle" size={13} color={color.warn} />
              <Tiny style={styles.leftBehindText}>
                {plural(leftBehind, 'order')} not fully scanned will stay at the pickup.
              </Tiny>
            </View>
          ) : null}

          {waitingCount > 0 ? (
            <View style={styles.leftBehind}>
              <Icon name="wifi-off" size={13} color={color.warn} />
              <Tiny style={styles.leftBehindText}>
                {`${plural(waitingCount, 'order')} from an earlier pickup ` +
                  `${waitingCount === 1 ? 'is' : 'are'} stored on your phone, waiting to send, ` +
                  'and not listed here.'}
              </Tiny>
            </View>
          ) : null}

          {refusedHere.length > 0 ? (
            <View style={styles.leftBehind}>
              <Icon name="alert-triangle" size={13} color={color.warn} />
              <Tiny style={styles.leftBehindText}>
                {`Not picked up last time:\n${refusedHere
                  .map((r) => `• ${r.orderNo ?? 'One order'}: ${r.message}`)
                  .join('\n')}`}
              </Tiny>
            </View>
          ) : null}
        </View>

        <View style={styles.field}>
          <Tiny style={styles.label}>Handed over by</Tiny>
          <TextInput
            value={shipperName}
            onChangeText={setTypedName}
            placeholder="Name of the person handing the goods over"
            placeholderTextColor={color.faint}
            maxLength={120}
            style={styles.input}
            editable={!busy}
          />
        </View>

        <View style={styles.field}>
          <Tiny style={styles.label}>Notes</Tiny>
          <TextInput
            value={note}
            onChangeText={setNote}
            placeholder="Anything worth recording about this pickup"
            placeholderTextColor={color.faint}
            multiline
            numberOfLines={3}
            maxLength={500}
            style={[styles.input, styles.textarea]}
            editable={!busy}
          />
          <Tiny style={styles.help}>
            Saved on every order’s proof. An order marked short keeps its own reason instead.
          </Tiny>
        </View>

        <View style={styles.captureRow}>
          <ActionTile
            label="Signature"
            icon="edit-2"
            done={Boolean(signature)}
            onPress={() => setPadOpen(true)}
          />
          <ActionTile
            label="Photo"
            icon="camera"
            done={Boolean(photo)}
            onPress={() => void takePhoto().then((f) => f && setPhoto(f))}
          />
          <ActionTile
            label="Upload"
            icon="image"
            onPress={() => void pickPhoto().then((f) => f && setPhoto(f))}
          />
        </View>

        {photo || signature ? (
          <View style={styles.previews}>
            {photo ? (
              <Preview
                title="Photo"
                uri={photo.uri}
                onClear={busy ? undefined : () => setPhoto(null)}
              />
            ) : null}
            {signature ? (
              <Preview
                title="Signature"
                uri={signature.uri}
                contain
                onClear={busy ? undefined : discardSignature}
              />
            ) : null}
          </View>
        ) : null}

        <Tiny style={styles.footnote}>
          One signature and one photo of the load are required. Each order gets its own copy of
          both as its pickup proof and moves to Picked Up, which cannot be undone from the app.
        </Tiny>
      </ScrollView>

      <View style={[styles.saveBar, { paddingBottom: insets.bottom + 12 }]}>
        <PrimaryButton
          label={busy ? 'Sending pickup…' : `Confirm pickup of ${plural(orders.length, 'order')}`}
          icon="check"
          disabled={!ready}
          loading={busy}
          onPress={confirmAndSend}
        />
        {!ready ? (
          <Tiny style={styles.saveHint}>
            {!signedByName
              ? 'Enter who handed the parcels over.'
              : !signature && !photo
                ? 'Capture a signature and a photo to finish the pickup.'
                : !signature
                  ? 'A signature is still needed.'
                  : 'A photo is still needed.'}
          </Tiny>
        ) : null}
      </View>

      <SignaturePad
        visible={padOpen}
        signerName={shipperName || pickupStop?.sender.name || undefined}
        onCancel={() => setPadOpen(false)}
        onCapture={onSignature}
      />
    </KeyboardAvoidingView>
  );
}

function Preview({
  title,
  uri,
  contain = false,
  onClear,
}: {
  title: string;
  uri: string;
  contain?: boolean;
  onClear?: () => void;
}) {
  return (
    <View style={styles.preview}>
      <Image
        source={{ uri }}
        style={styles.previewImage}
        resizeMode={contain ? 'contain' : 'cover'}
        accessibilityLabel={`${title} preview`}
      />
      <View style={styles.previewBar}>
        <Tiny style={styles.previewTitle}>{title}</Tiny>
        {onClear ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={`Remove ${title}`}
            onPress={onClear}
            hitSlop={8}
          >
            <Icon name="x" size={14} color={color.muted} />
          </Pressable>
        ) : null}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1, backgroundColor: color.bgCanvas },
  scroll: { paddingBottom: 28 },
  emptyAction: { paddingHorizontal: 18 },

  stop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
    paddingHorizontal: 18,
    paddingVertical: 12,
    backgroundColor: color.primarySoft,
  },
  stopText: { flex: 1, color: color.body, fontSize: 12.5, lineHeight: 17 },

  summary: {
    backgroundColor: color.surface,
    borderBottomWidth: 1,
    borderBottomColor: color.line2,
    paddingBottom: 6,
  },
  summaryHead: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'space-between',
    gap: 8,
    paddingHorizontal: 18,
    paddingTop: 14,
    paddingBottom: 6,
  },
  summaryTitle: { fontFamily: font.bold, fontSize: 15, color: color.ink },
  summaryHint: { color: color.muted },
  orderRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 10,
    paddingHorizontal: 18,
    paddingVertical: 7,
  },
  orderNo: { fontFamily: font.mono, fontSize: 12.5, color: color.ink },
  orderText: { flex: 1, color: color.body, fontSize: 12.5 },
  orderCount: { color: color.muted },
  leftBehind: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 6,
    marginHorizontal: 18,
    marginTop: 6,
    marginBottom: 6,
    paddingHorizontal: 10,
    paddingVertical: 8,
    borderRadius: radius.md,
    backgroundColor: color.warnSoft,
  },
  leftBehindText: { flex: 1, color: color.body, lineHeight: 15 },

  field: {
    paddingHorizontal: 18,
    paddingVertical: 14,
    backgroundColor: color.surface,
    borderBottomWidth: 1,
    borderBottomColor: color.line2,
    gap: 7,
  },
  label: { fontFamily: font.bold, fontSize: 11.5, color: color.primary },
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
  textarea: { minHeight: 76, textAlignVertical: 'top' },
  help: { fontSize: 11, color: color.muted },

  captureRow: { flexDirection: 'row', gap: 8, paddingHorizontal: 14, paddingTop: 16 },

  previews: { flexDirection: 'row', gap: 10, paddingHorizontal: 14, paddingTop: 12 },
  preview: {
    flex: 1,
    borderRadius: radius.md,
    overflow: 'hidden',
    backgroundColor: color.surface,
    borderWidth: 1,
    borderColor: color.line,
  },
  previewImage: { width: '100%', height: 110, backgroundColor: color.surfaceSoft },
  previewBar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingHorizontal: 10,
    paddingVertical: 7,
  },
  previewTitle: { fontFamily: font.bold, fontSize: 11, color: color.body },

  footnote: {
    paddingHorizontal: 20,
    paddingTop: 16,
    lineHeight: 17,
    color: color.muted,
  },

  saveBar: {
    backgroundColor: color.surface,
    borderTopWidth: 1,
    borderTopColor: color.line,
    paddingHorizontal: 14,
    paddingTop: 12,
    gap: 8,
  },
  saveHint: { textAlign: 'center', color: color.muted },
});
