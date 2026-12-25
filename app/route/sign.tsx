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
import { useFocusEffect, useLocalSearchParams, useRouter } from 'expo-router';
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
import { lastFix } from '@/features/location/tracking';
import {
  discardFile,
  newIdempotencyKey,
  pickPhoto,
  signatureToFile,
  takePhoto,
  type UploadFile,
} from '@/features/pod/capture';
import * as podOutbox from '@/features/pod/outbox';
import type { BatchFailureNote } from '@/features/pod/outbox';
import * as proofSync from '@/features/pod/sync';
import { useMyRoute } from '@/features/route/queries';
import { pickupList, routeTitle } from '@/features/route/routeRun';
import { isComplete, useLoadScans, type LoadEntry } from '@/features/route/scanStore';
import { mainNumber, secondNumber } from '@/features/tasks/orderNumber';
import { refetchRun, useMyTasks } from '@/features/tasks/queries';
import { env } from '@/lib/env';
import { serverTime } from '@/lib/serverClock';
import { color, font, radius } from '@/theme/tokens';

/**
 * Finish & sign — one handover for every order loaded at the route's pickup.
 *
 * The shipper signs once and the driver takes one photo; the phone sends ONE
 * request and the server makes both files the pickup proof of each scanned
 * order, moving it to PICKED_UP. An order the server refuses comes back in
 * `failed[]` and simply stays at pickup — nothing about the others is undone.
 * One that dispatch changed meanwhile comes back in `savedToHistory`: its proof
 * is kept, and its status is what dispatch made it.
 *
 * The route comes with the link and stays the same for the whole visit, so a
 * signature can never end up on the orders of another route.
 *
 * The capture goes to the outbox, exactly like a single proof, and the driver goes
 * on. The outbox sends it, now or when there is signal, behind the "Arrived" of the
 * same orders. The screen sends its own files only when the phone could not store them.
 */

/**
 * How long the driver waits at the dock when the screen has to send the pickup
 * itself. Longer than a single proof's thirty seconds, because a route can hold
 * hundreds of orders, but bounded: a dead zone swallows a request rather than
 * refusing it.
 */
const SEND_TIMEOUT_MS = 60_000;

/** Same rule as the load scan: complete, and holding a code the server can check. */
function isReady(entry: LoadEntry | undefined, pieces: number): entry is LoadEntry {
  return entry !== undefined && entry.codes.length > 0 && isComplete(entry, pieces);
}

function plural(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

/** The first few by number, and how many more there are. */
function namesOf(picked: readonly { stop: Parameters<typeof mainNumber>[0] }[]): string {
  const names = picked.slice(0, 6).map(({ stop }) => mainNumber(stop));
  const more = picked.length - names.length;
  return more > 0 ? `${names.join(', ')} and ${more} more` : names.join(', ');
}

export default function RouteSignScreen() {
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const queryClient = useQueryClient();

  const { routeId } = useLocalSearchParams<{ routeId: string }>();
  const { route, isLoading, isError, error, refetch } = useMyRoute(routeId);
  // By the id in the link, not `route?.id`: the scans must survive the route being re-read.
  const loads = useLoadScans(routeId);

  const [photo, setPhoto] = useState<UploadFile | null>(null);
  const [signature, setSignature] = useState<UploadFile | null>(null);
  /* null = "not typed yet", so the shipper's name can seed the field without an effect. */
  const [typedName, setTypedName] = useState<string | null>(null);
  const [note, setNote] = useState('');
  const [padOpen, setPadOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  /*
   * True from the last question ("Confirm pickup") to the end of the send.
   * `busy` is read from a closure, so two presses inside one tick both get
   * past it. This does not lag: a second press while a send is running is
   * ignored instead of stashing (and sending) a second copy of the pickup.
   */
  const finishing = useRef(false);
  /** False once this screen is gone for good. */
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  /** False once the driver has left. Back is not blocked, and a send can take a minute. */
  const onScreen = useRef(false);
  useFocusEffect(
    useCallback(() => {
      onScreen.current = true;
      return () => {
        onScreen.current = false;
      };
    }, []),
  );

  /**
   * Refusals recorded when an earlier pickup landed in the background, after
   * the driver had already been told it would send by itself. Shown for the
   * orders still at pickup so the reason is not lost with the queue entry.
   */
  const [refusals, setRefusals] = useState<BatchFailureNote[]>([]);
  useEffect(() => {
    if (env.demo) return;
    let active = true;
    void podOutbox
      .batchFailures()
      .catch(() => [])
      .then((notes) => {
        if (active) setRefusals(notes);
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

  // Drop the signature PNG from the cache if the driver leaves without sending. Not while he is
  // asked or it is being saved: a tapped push takes this screen from under the open question,
  // and his Yes still needs the file. `confirmAndSend` drops it then.
  useEffect(
    () => () => {
      if (signature && !finishing.current) discardFile(signature.uri);
    },
    [signature],
  );

  // Signed for already and still on the phone counts as picked up, so it is not offered again.
  const loadStops = useMemo(
    () =>
      route
        ? pickupList(route)
            .filter((s) => s.status === 'AT_PICKUP')
            .sort((a, b) => a.seq - b.seq)
        : [],
    [route],
  );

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

  /**
   * The orders of this pickup that have paperwork. One signature covers the goods, not the
   * papers: those are signed on the job, and the server refuses the pickup without them. Which
   * stop a paper belongs to only the job says, so this can name one too many.
   */
  const { data: jobs } = useMyTasks(false, false);
  const withPapers = useMemo(() => {
    const has = new Set(jobs?.filter((t) => t.documentKinds?.length).map((t) => t.id));
    return new Set(picked.map((p) => p.stop.consignmentId).filter((id) => has.has(id)));
  }, [jobs, picked]);
  /** Opening a job takes this screen away, and with it what was captured here. */
  const canOpenJob = !photo && !signature;

  /** The newest recorded refusal for each order still waiting at this pickup. */
  const refusedHere = useMemo(() => {
    const latest = new Map(refusals.map((note) => [note.id, note.message] as const));
    return loadStops.flatMap((stop) => {
      const message = latest.get(stop.consignmentId);
      return message ? [{ number: mainNumber(stop), message }] : [];
    });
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

  /**
   * The load is done with, its scans cleared, and back to this route.
   * Not when the driver has moved on: `dismissTo` finds the route screen by name, so it
   * would turn another route he has open into this one.
   */
  const leave = useCallback(
    (clearScans: boolean) => {
      if (clearScans) void loads.clear();
      if (!onScreen.current) return;
      // `dismissTo` also drops the load scan underneath, where `replace` would leave it for back to find.
      const to = { pathname: '/route/[routeId]' as const, params: { routeId } };
      if (router.canDismiss()) router.dismissTo(to);
      else router.replace(to);
    },
    [loads, router, routeId],
  );

  const settled = useCallback(
    async (result: PickupBatchResult) => {
      discardSignature();
      void refetchRun(queryClient);
      const n = result.counts.pickedUp;
      const { failed } = result;
      const kept = result.savedToHistory ?? [];

      // Named as on this screen: the server leaves the number out when an order is not ours any more.
      const numbers = new Map(picked.map(({ stop }) => [stop.consignmentId, mainNumber(stop)]));
      const numberOf = (o: { id: string; orderNo: string | null }) =>
        numbers.get(o.id) ?? o.orderNo ?? 'One order';

      const problems: string[] = [];
      if (failed.length > 0) {
        const lines = failed.map((f) => `• ${numberOf(f)}: ${f.message}`).join('\n');
        problems.push(
          n + kept.length > 0
            ? `These were not picked up and are still at the pickup:\n${lines}`
            : `Every order was refused:\n${lines}`,
        );
      }
      if (kept.length > 0) {
        problems.push(proofSync.changedByDispatchMessage(kept.map(numberOf)));
      }

      await showDialog({
        title:
          n > 0
            ? `Picked up ${plural(n, 'order')}`
            : kept.length > 0
              ? 'Changed by dispatch'
              : 'Nothing was picked up',
        tone: problems.length > 0 ? 'warn' : 'info',
        icon: problems.length > 0 ? 'alert-triangle' : 'check-circle',
        message:
          problems.length > 0
            ? problems.join('\n\n')
            : 'Each order has its own pickup proof with this signature and photo. Start deliveries ' +
              'from the route when you are loaded.',
        actions: [{ label: 'Continue', style: 'primary' }],
      });

      // Only orders that are settled lose their scans: a refused one stays at
      // pickup and can be signed for again without being scanned again. So does
      // a partly scanned one left behind.
      if (failed.length === 0 && leftBehind === 0) {
        leave(true);
      } else {
        for (const p of [...result.pickedUp, ...kept]) loads.remove(p.id);
        leave(false);
      }
    },
    [discardSignature, queryClient, leave, loads, picked, leftBehind],
  );

  const finishLabel = `Confirm pickup of ${plural(orders.length, 'order')}`;

  const send = useCallback(async () => {
    if (!ready || !photo || !signature) return;

    if (env.demo) {
      void showDialog({
        title: 'Not available in demo mode',
        tone: 'warn',
        message: 'Route pickups need the live server.',
      });
      return;
    }

    setBusy(true);
    const pickup = {
      photoUri: photo.uri,
      signatureUri: signature.uri,
      signedByName,
      note: note.trim() || undefined,
      orders,
      occurredAt: serverTime(),
      fix: await lastFix(),
    };

    let phoneFull = false;
    if (proofSync.queueRuns) {
      try {
        await podOutbox.enqueueBatchPickup({ idempotencyKey, ...pickup });
        void proofSync.flush();
        discardSignature();
        // The entry holds the scans it needs. Left here, an order dispatch restarts would
        // count as loaded without being scanned.
        if (leftBehind > 0) for (const o of orders) loads.remove(o.consignmentId);
        leave(leftBehind === 0);
        return;
      } catch (queueError) {
        if (queueError instanceof podOutbox.FileGoneError) {
          const again = queueError.file;
          (again === 'photo' ? setPhoto : setSignature)(null);
          setBusy(false);
          void showDialog({
            title: `The ${again} is gone`,
            tone: 'warn',
            message: `This phone cleared the ${again} before it was saved. Take it again, then press "${finishLabel}".`,
          });
          return;
        }
        // No space, no filesystem. An upload that works is still better than stopping here.
        phoneFull = true;
        console.warn(
          '[route] could not save the pickup on the phone:',
          queueError instanceof Error ? `${queueError.name}: ${queueError.message}` : queueError,
        );
      }
    }

    const ids = orders.map((o) => o.consignmentId);
    if (phoneFull && !(await proofSync.sendAhead(ids, SEND_TIMEOUT_MS))) {
      setBusy(false);
      void showDialog({
        title: 'Could not save the pickup',
        tone: 'danger',
        message: proofSync.notSavedMessage('pickup', finishLabel),
      });
      return;
    }

    let result: PickupBatchResult;
    try {
      result = await endpoints.pickupBatch(pickup, idempotencyKey, { timeoutMs: SEND_TIMEOUT_MS });
    } catch (e) {
      // Anything the server answered is shown, and the photo and signature stay on screen.
      void showDialog({
        title: 'Could not save the pickup',
        tone: 'danger',
        message:
          phoneFull && proofSync.isRetryable(e)
            ? proofSync.notSavedMessage('pickup', finishLabel, e)
            : messageFor(e),
      });
      return;
    } finally {
      setBusy(false);
    }

    await settled(result);
  }, [
    ready,
    photo,
    signature,
    finishLabel,
    signedByName,
    note,
    orders,
    idempotencyKey,
    discardSignature,
    leftBehind,
    loads,
    leave,
    settled,
  ]);

  const confirmAndSend = useCallback(async () => {
    if (!ready || busy || finishing.current) return;
    finishing.current = true;
    const answer = await showDialog({
      title: 'Confirm pickup',
      tone: 'info',
      icon: 'package',
      message:
        `${signedByName} is handing over ${plural(orders.length, 'order')} ` +
        `(${plural(pieceTotal, 'piece')}). This signature and photo become the pickup proof of ` +
        'each of them, and that cannot be changed from the app.' +
        (withPapers.size > 0
          ? `\n\n${namesOf(picked.filter(({ stop }) => withPapers.has(stop.consignmentId)))} ` +
            `${withPapers.size === 1 ? 'has' : 'have'} paperwork. If it has to be signed at the ` +
            'pickup and is not signed yet, the order stays here.'
          : ''),
      actions: [
        {
          label: `Yes, pick up ${plural(orders.length, 'order')}`,
          style: 'primary',
          value: 'send',
        },
        { label: 'Check again', style: 'cancel' },
      ],
    });
    try {
      if (answer === 'send') await send();
    } finally {
      finishing.current = false;
      if (!mounted.current) discardFile(signature?.uri);
    }
  }, [ready, busy, signedByName, orders.length, pieceTotal, send, signature, picked, withPapers]);

  // Drawn again only when the list changes, not on every letter typed below it: a route has no
  // stop limit.
  const orderRows = useMemo(
    () =>
      picked.map(({ stop, entry }) => {
        const ourNumber = secondNumber(stop);
        const papers = withPapers.has(stop.consignmentId);
        const opens = papers && canOpenJob;
        return (
          <Pressable
            key={stop.consignmentId}
            style={styles.orderRow}
            disabled={!opens}
            accessibilityRole={opens ? 'button' : undefined}
            accessibilityLabel={papers ? `Paperwork of ${mainNumber(stop)}` : undefined}
            onPress={() => router.push(`/task/${stop.consignmentId}/complete?leg=PICKUP`)}
          >
            {papers ? <Icon name="paperclip" size={13} color={color.warn} /> : null}
            <View style={styles.orderNumbers}>
              <Mono style={styles.orderNo} numberOfLines={1}>
                {mainNumber(stop)}
              </Mono>
              {ourNumber ? (
                <Mono style={styles.ourNumber} numberOfLines={1}>
                  {ourNumber}
                </Mono>
              ) : null}
            </View>
            <Small style={styles.orderText} numberOfLines={1}>
              {stop.receiverName ?? 'Receiver not named'}
            </Small>
            <Tiny style={[styles.orderCount, entry.short ? { color: color.warn } : null]}>
              {entry.short
                ? `Short ${entry.short.count}/${stop.pieces}`
                : plural(stop.pieces, 'piece')}
              {entry.method === 'KEYED' ? ' · typed' : ''}
            </Tiny>
          </Pressable>
        );
      }),
    [picked, withPapers, canOpenJob, router],
  );

  const tag = route ? routeTitle(route) : 'Route';

  if (isLoading || (route && !loads.ready)) {
    return (
      <View style={[styles.screen, { paddingTop: insets.top }]}>
        <ScreenHeader title="Finish & sign" tag={tag} />
        <LoadingState />
      </View>
    );
  }

  // Only with nothing to show: signing works with no signal, so a failed refresh must not hide it.
  if (isError && !route) {
    return (
      <View style={[styles.screen, { paddingTop: insets.top }]}>
        <ScreenHeader title="Finish & sign" tag={tag} />
        <ErrorState error={error} onRetry={() => void refetch()} />
      </View>
    );
  }

  // Not while `busy`: that is this screen, about to leave.
  if (!route || (orders.length === 0 && !busy)) {
    return (
      <View style={[styles.screen, { paddingTop: insets.top }]}>
        <ScreenHeader title="Finish & sign" tag={tag} />
        <EmptyState
          icon="package"
          title={route ? 'Nothing scanned to sign for' : 'This route is no longer on your phone'}
          message={
            route
              ? 'Scan the parcels at the pickup first. Only fully scanned orders (or ones ' +
                'marked short) are signed for here.'
              : 'Dispatch cancelled or changed it, or it was finished on an earlier day.'
          }
        />
        <View style={[styles.emptyAction, { paddingBottom: insets.bottom + 16 }]}>
          <SecondaryButton
            label={route ? 'Back to load scan' : 'Back to routes'}
            icon="arrow-left"
            onPress={() => {
              const to = route
                ? { pathname: '/route/scan' as const, params: { routeId } }
                : ('/routes' as const);
              if (router.canDismiss()) router.dismissTo(to);
              else router.replace(to);
            }}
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
      <ScreenHeader title="Finish & sign" tag={tag} />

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

          {orderRows}

          {withPapers.size > 0 ? (
            <View style={styles.leftBehind}>
              <Icon name="paperclip" size={13} color={color.warn} />
              <Tiny style={styles.leftBehindText}>
                {plural(withPapers.size, 'order')} with paperwork.{' '}
                {canOpenJob ? 'Tap one to see it. ' : ''}If it has to be signed at the pickup, do
                that first: the order cannot be picked up without it.
              </Tiny>
            </View>
          ) : null}

          {leftBehind > 0 ? (
            <View style={styles.leftBehind}>
              <Icon name="alert-triangle" size={13} color={color.warn} />
              <Tiny style={styles.leftBehindText}>
                {plural(leftBehind, 'order')} not fully scanned will stay at the pickup.
              </Tiny>
            </View>
          ) : null}

          {refusedHere.length > 0 ? (
            <View style={styles.leftBehind}>
              <Icon name="alert-triangle" size={13} color={color.warn} />
              <Tiny style={styles.leftBehindText}>
                {`Not picked up last time:\n${refusedHere
                  .map((r) => `• ${r.number}: ${r.message}`)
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
          One signature and one photo of the load are required. Both become the pickup proof of
          every order here. Each one moves to Picked Up, which cannot be undone from the app.
        </Tiny>
      </ScrollView>

      <View style={[styles.saveBar, { paddingBottom: insets.bottom + 12 }]}>
        <PrimaryButton
          label={busy ? 'Sending pickup…' : finishLabel}
          icon="check"
          disabled={!ready}
          loading={busy}
          onPress={() => void confirmAndSend()}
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
  orderNumbers: { flexShrink: 1, maxWidth: '60%' },
  orderNo: { fontFamily: font.mono, fontSize: 12.5, color: color.ink },
  /** Our number under the customer's own one. */
  ourNumber: { fontSize: 10, color: color.muted },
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
