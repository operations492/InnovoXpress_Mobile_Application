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
import { useQueryClient, type QueryClient } from '@tanstack/react-query';

import { ApiError } from '@/api/client';
import * as endpoints from '@/api/endpoints';
import type {
  DriverRoute,
  DriverTasksResponse,
  OrderDocument,
  PodLeg,
  TaskDetail,
} from '@/api/types';
import { ActionTile, PrimaryButton } from '@/components/Button';
import { showDialog } from '@/components/Dialog';
import { CallDispatchButton, DispatchContact } from '@/components/DispatchContact';
import { Icon } from '@/components/Icon';
import { ScreenHeader } from '@/components/ScreenHeader';
import { SignaturePad } from '@/components/SignaturePad';
import { StopPaperwork, openDocumentUrl, type DocBusy } from '@/components/StopPaperwork';
import { ErrorState, LoadingState, messageFor } from '@/components/States';
import { Body, Mono, Small, Tiny } from '@/components/Text';
import {
  discardFile,
  newIdempotencyKey,
  pickPhoto,
  signatureToFile,
  takePhoto,
  type UploadFile,
} from '@/features/pod/capture';
import { lastFix } from '@/features/location/tracking';
import * as podOutbox from '@/features/pod/outbox';
import * as proofSync from '@/features/pod/sync';
import { useStopPaperwork } from '@/features/pod/documents';
import { usePendingProof } from '@/features/pod/usePendingProof';
import { routeKeys } from '@/features/route/queries';
import { mainNumber } from '@/features/tasks/orderNumber';
import { keys, useCaptureProof, useProofs, useTask } from '@/features/tasks/queries';
import { formatBytes, formatStamp } from '@/lib/format';
import { serverTime } from '@/lib/serverClock';
import { color, font, radius } from '@/theme/tokens';

/** What this screen needs of a job, whichever copy on the phone has it. */
interface StopJob {
  id: string;
  orderNo: string;
  clientReference?: string | null;
  /** Who is at this end of the job. */
  name: string | null;
  line1: string | null;
  /** 0 when the order lists no items: there is nothing to compare the count with. */
  totalQty: number;
  /** The order has paperwork, or this copy cannot tell. */
  mayHavePapers: boolean;
}

function fromTask(task: TaskDetail, leg: PodLeg): StopJob {
  const { name, line1 } = leg === 'PICKUP' ? task.sender : task.receiver;
  return { ...task, name, line1, totalQty: task.totals.totalQty, mayHavePapers: true };
}

/**
 * The same facts from the lists the driver works from: the job itself may never have been read
 * on this phone, and at the door there may be no signal to read it. A route that came in while
 * the app was open can hold orders the jobs list does not have yet.
 */
function fromLists(qc: QueryClient, id: string | undefined, leg: PodLeg): StopJob | undefined {
  const row = qc
    .getQueryData<DriverTasksResponse>(keys.taskList(false))
    ?.data.find((t) => t.id === id);
  if (row) {
    return {
      id: row.id,
      orderNo: row.orderNo,
      clientReference: row.clientReference,
      name: leg === 'PICKUP' ? row.senderName : row.receiverName,
      line1: leg === 'PICKUP' ? row.senderLine1 : row.receiverLine1,
      totalQty: row.items.reduce((n, i) => n + i.qty, 0),
      mayHavePapers: Boolean(row.documentKinds?.length),
    };
  }

  const stop = qc
    .getQueryData<DriverRoute[]>(routeKeys.mine)
    ?.flatMap((r) => r.stops)
    .find((s) => s.consignmentId === id);
  return (
    stop && {
      id: stop.consignmentId,
      orderNo: stop.orderNo,
      clientReference: stop.clientReference,
      name: leg === 'PICKUP' ? stop.sender.name : stop.receiverName,
      line1: leg === 'PICKUP' ? stop.sender.line1 : stop.receiverLine1,
      // One label is printed for an order with no items too, so 1 says nothing about the count.
      totalQty: stop.pieces > 1 ? stop.pieces : 0,
      mayHavePapers: true,
    }
  );
}

/**
 * Proof of delivery — the Complete Task mockup.
 *
 * This screen is the only way a job ever reaches PICKED_UP or DELIVERED: the
 * status endpoint rejects both words by schema, and the server writes the proof
 * and the status change in one transaction so the two can never disagree.
 *
 * Which means the Save button is not a form submit. It is the moment the job
 * moves, and everything above it exists to make sure that moment is right.
 */
export default function CompleteTaskScreen() {
  const {
    id,
    leg: legParam,
    view,
    scanCode: scanCodeParam,
    scanMethod: scanMethodParam,
  } = useLocalSearchParams<{
    id: string;
    leg?: string;
    view?: string;
    scanCode?: string;
    scanMethod?: string;
  }>();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const queryClient = useQueryClient();

  const leg: PodLeg = legParam === 'DELIVERY' ? 'DELIVERY' : 'PICKUP';
  const readOnly = view === '1';

  /*
   * The parcel scanned on the route's "Scan to deliver" screen, if that is how
   * the driver got here. Delivery only, and only ever added to the proof — a
   * stop opened any other way sends exactly what it always did.
   */
  const scan = useMemo((): { scanCode: string; scanMethod: 'SCANNED' | 'KEYED' } | null => {
    if (leg !== 'DELIVERY' || typeof scanCodeParam !== 'string') return null;
    const scanCode = scanCodeParam.trim();
    if (!scanCode) return null;
    return { scanCode, scanMethod: scanMethodParam === 'KEYED' ? 'KEYED' : 'SCANNED' };
  }, [leg, scanCodeParam, scanMethodParam]);

  const { data: task, isLoading, error, refetch } = useTask(id);
  const capture = useCaptureProof();

  const listed = useMemo(() => fromLists(queryClient, id, leg), [queryClient, id, leg]);
  const job = task ? fromTask(task, leg) : listed;

  const [photo, setPhoto] = useState<UploadFile | null>(null);
  const [signature, setSignature] = useState<UploadFile | null>(null);
  /*
   * null means "the driver has not typed anything yet", which is what lets the
   * order's own contact seed the field WITHOUT an effect that writes state back
   * during render. Seeding via useEffect made this a two-pass render and, once
   * the task arrived late, could overwrite something already typed.
   */
  const [typedReceivedBy, setTypedReceivedBy] = useState<string | null>(null);
  /*
   * Held as text, not a number. A numeric state would have to represent "the
   * field is empty" as 0 or NaN, and both of those are counts the driver could
   * plausibly be part-way through typing.
   */
  const [countText, setCountText] = useState('');
  const [note, setNote] = useState('');
  const [padOpen, setPadOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  /**
   * True from the last question ("Confirm item count") to the end of the send. `busy` is read
   * from a closure, so two presses inside one tick both get past it. Not this.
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
  /** False once the driver has left. Back is not blocked, and a send can take half a minute. */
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
   * Minted once per visit, not per press. A tap that times out and is tapped
   * again replays the same key, and the server answers 200 with the stored proof
   * instead of "already captured" with a 409.
   */
  const [idempotencyKey] = useState(newIdempotencyKey);

  // Proof for THIS leg already sitting in the outbox — see the guard below.
  const queuedProof = usePendingProof(id, leg);

  // Pre-filled with whoever the order says is at this end, and replaced the
  // moment the driver types — which is the case worth recording. Derived rather
  // than stored, so the seed appears as soon as the task loads without a second
  // render, and can never clobber what has already been typed.
  const receivedBy = typedReceivedBy ?? job?.name ?? '';

  // Drop the signature PNG from the cache if the driver leaves without sending. Not while he is
  // asked or it is being saved: a tapped push takes this screen from under the open question,
  // and his Yes still needs the file. `confirmAndSend` drops it then.
  useEffect(
    () => () => {
      if (signature && !finishing.current) discardFile(signature.uri);
    },
    [signature],
  );

  /*
   * The signer's name is now part of the evidence, so it gates the save like the
   * two files do. Trimmed before testing: a space is not a name, and the server
   * trims it anyway — better to fail here than after the upload.
   */
  const signedByName = receivedBy.trim();

  /*
   * The expected total IS shown, because the count must match to proceed.
   *
   * Those two decisions belong together. Hiding the number makes the count a
   * genuine count; hiding it while also refusing any other number makes the
   * screen a locked door with the key withheld — a driver who counts 2 of 3 can
   * neither pass nor find out what would let them. Showing it costs the blind
   * count and buys a driver who is never stuck.
   *
   * `totalQty` — the sum of every line's quantity — not `itemCount`, which
   * counts lines. A driver counts parcels on a trolley, so three boxes of the
   * same SKU is three, not one. Zero means the order lists no items at all,
   * which leaves nothing to compare against.
   */
  const expected = job?.totalQty ?? 0;
  const counted = /^\d+$/.test(countText) ? Number(countText) : null;
  const mismatch = expected > 0 && counted !== null && counted !== expected;

  /**
   * The count must agree with the order before the stop can close.
   *
   * `expected > 0` guards an order with no items, where there is nothing to
   * match against and any positive count is accepted.
   */
  /**
   * The paperwork the operator attached to this stop, if any.
   *
   * Skipped entirely in read-only mode — that screen shows proof already
   * captured and has no stop to finish.
   */
  const paperwork = useStopPaperwork(job?.id, leg, !readOnly);
  // Without signal the list cannot be read. The server still checks it, after the driver has left.
  const paperworkUnknown =
    paperwork.documents.length === 0 &&
    Boolean(paperwork.error || paperwork.loading) &&
    Boolean(job?.mayHavePapers);

  const ready =
    Boolean(photo && signature && signedByName) &&
    counted !== null &&
    counted > 0 &&
    !mismatch &&
    /*
     * Every document that had to be signed here, is.
     *
     * The server checks this again and is the real gate — it refuses proof with
     * a 409 naming the document. This copy exists so the button is out of reach
     * rather than failing after the driver has photographed everything, which is
     * the difference between a rule and a trap.
     */
    paperwork.outstanding.length === 0;

  /**
   * Which document the pad is currently collecting for, or null for the ordinary
   * proof signature.
   *
   * One pad serves both: the customer signs the same way whether they are
   * signing for the delivery or on a bill of lading, and two pads would be two
   * places for the WebView gesture handling to go wrong.
   */
  const [signingDoc, setSigningDoc] = useState<OrderDocument | null>(null);

  /** Which paperwork row is mid-request, so its buttons can say so and lock. */
  const [busyDoc, setBusyDoc] = useState<DocBusy | null>(null);

  /**
   * Save one document signature.
   *
   * It joins the SAME queue the proof uses, which is what keeps the ordering the
   * server requires: an order's entries go oldest-first, the signature was queued
   * first, so it lands before the proof that depends on it.
   */
  const saveDocSignature = useCallback(
    async (doc: OrderDocument, file: UploadFile) => {
      if (!job) return;

      setBusyDoc({ kind: doc.kind, action: 'sign' });
      const occurredAt = serverTime();
      try {
        if (proofSync.queueRuns) {
          try {
            await podOutbox.enqueueDocSignature({
              consignmentId: job.id,
              orderNo: mainNumber(job),
              leg,
              document: doc.kind,
              label: doc.label,
              signature: file,
              signerName: signedByName,
              occurredAt,
            });
            const pass = proofSync.flush();
            discardFile(file.uri);
            await paperwork.refresh();
            // Once more when it had its turn: until then the server has no signature to show.
            void pass.then(paperwork.refresh);
            return;
          } catch (queueError) {
            console.warn('[pod] could not save the signature on the phone:', queueError);
          }
        }

        await endpoints.signDocument(job.id, doc.kind, leg, file, signedByName, occurredAt);
        discardFile(file.uri);
        await paperwork.refresh();
      } catch (e) {
        void showDialog({
          title: `Could not send the ${doc.label}`,
          tone: 'danger',
          message: messageFor(e),
        });
      } finally {
        setBusyDoc(null);
      }
    },
    [job, leg, paperwork, signedByName],
  );

  const onSignature = useCallback(
    (dataUrl: string) => {
      try {
        const file = signatureToFile(dataUrl);

        // A document signature is sent on its own and never becomes the proof
        // signature, so it does not touch `signature` state at all.
        if (signingDoc) {
          const doc = signingDoc;
          setSigningDoc(null);
          setPadOpen(false);
          void saveDocSignature(doc, file);
          return;
        }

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
    },
    [signingDoc, saveDocSignature],
  );

  /**
   * Back to the job, or to where the driver came from when the job itself was never read on this
   * phone. Not when he has moved on: it would take away the screen he is on now.
   */
  const jobRead = task !== undefined;
  const leave = useCallback(() => {
    if (!onScreen.current) return;
    if (jobRead) router.replace(`/task/${id}`);
    else if (router.canGoBack()) router.back();
    else router.replace('/');
  }, [jobRead, id, router]);

  const finishLabel = leg === 'PICKUP' ? 'Complete Pickup' : 'Complete Delivery';

  const send = useCallback(async () => {
    if (!ready || !job || !photo || !signature || counted === null) return;

    setBusy(true);
    const proof = {
      leg,
      photo,
      signature,
      signedByName,
      itemCount: counted,
      note: note.trim() || undefined,
      idempotencyKey,
      ...(scan ?? {}),
      occurredAt: serverTime(),
      fix: await lastFix(),
    };
    const done = () => {
      // The bytes are in the outbox, or at the server.
      discardFile(signature.uri);
      setSignature(null);
      leave();
    };

    let phoneFull = false;
    if (proofSync.queueRuns) {
      try {
        /*
         * Saved on the phone, and that is the end of it for the driver. The sender uploads it,
         * now or when there is signal, behind whatever this order still has waiting.
         */
        await podOutbox.enqueue({ consignmentId: job.id, orderNo: mainNumber(job), ...proof });
        void proofSync.flush();
        done();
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
          '[pod] could not save the proof on the phone:',
          queueError instanceof Error ? `${queueError.name}: ${queueError.message}` : queueError,
        );
      }
    }

    if (phoneFull && !(await proofSync.sendAhead([job.id], 30_000))) {
      setBusy(false);
      void showDialog({
        title: 'Could not save the proof',
        tone: 'danger',
        message: proofSync.notSavedMessage('proof', finishLabel),
      });
      return;
    }

    try {
      // Thirty seconds, not the ninety of the sender: here the driver is waiting at a door.
      const answer = await capture.mutateAsync({ id: job.id, ...proof, timeoutMs: 30_000 });
      done();
      // Said by the sender when it goes through the queue.
      if (leg === 'PICKUP' && answer.savedToHistory) {
        void showDialog({
          title: 'Changed by dispatch',
          tone: 'warn',
          message: proofSync.changedByDispatchMessage([mainNumber(job)]),
        });
      }
    } catch (e) {
      /*
       * The server did not accept the scanned code for this order. Only
       * possible when this screen was opened from a scan, and it is not a
       * closed stop — the way out is to scan the right parcel.
       */
      if (
        scan &&
        e instanceof ApiError &&
        e.isConflict &&
        ((e as unknown as { code?: unknown }).code === 'SCAN_MISMATCH' ||
          /does not belong to/i.test(e.message))
      ) {
        void showDialog({
          title: 'Barcode does not match',
          tone: 'warn',
          icon: 'maximize',
          message: messageFor(e),
          actions: [
            {
              label: 'Scan again',
              style: 'primary',
              onPress: () => router.replace(`/route/deliver?id=${job.id}`),
            },
            { label: 'Cancel', style: 'cancel' },
          ],
        });
        return;
      }

      /*
       * A 409 here is usually paperwork, not a closed stop.
       *
       * The server refuses proof while a document that had to be signed at
       * this stop is unsigned — which happens when the operator ticked the box
       * after this screen loaded its list. Re-reading tells us which it was,
       * and puts the newly-required document on screen so the driver can act
       * on it rather than reading a message about a job being "already
       * closed" that is still sitting in front of them.
       */
      if (e instanceof ApiError && e.isConflict) {
        await paperwork.refresh();
        // By the server's words: `paperwork` in this callback is still the list from before the
        // refresh, on which nothing was outstanding.
        if (/must be signed/i.test(e.message)) {
          void showDialog({
            title: 'Paperwork still to sign',
            tone: 'warn',
            icon: 'edit-3',
            message: messageFor(e),
            actions: [{ label: 'Got it', style: 'primary' }],
          });
          return;
        }
      }

      const conflict = e instanceof ApiError && e.isConflict;
      void showDialog({
        title: conflict ? 'This stop is already closed' : 'Could not save the proof',
        tone: conflict ? 'warn' : 'danger',
        message:
          phoneFull && proofSync.isRetryable(e)
            ? proofSync.notSavedMessage('proof', finishLabel, e)
            : messageFor(e),
        actions: conflict
          ? [
              {
                label: 'Back to job',
                style: 'primary',
                onPress: leave,
              },
            ]
          : undefined,
      });
    } finally {
      setBusy(false);
    }
  }, [
    paperwork,
    leave,
    ready,
    job,
    photo,
    signature,
    finishLabel,
    capture,
    leg,
    signedByName,
    counted,
    note,
    idempotencyKey,
    router,
    scan,
  ]);

  /**
   * The count is confirmed out loud even though it already matches.
   *
   * A number typed into a box is the easiest thing on this screen to get wrong —
   * it costs one keystroke and looks identical whether it is right or not, while
   * the photo and the signature are self-evidently what they are. And it is the
   * figure the consignment is reconciled against afterwards, at both ends: a
   * count taken at pickup and again at delivery is what turns "something went
   * missing" into "it went missing between these two stops".
   *
   * A mismatch never reaches here — the save button stays disabled and the field
   * shows the error instead. This dialog is the last look before a stop closes
   * for good.
   */
  const confirmAndSend = useCallback(async () => {
    if (!ready || busy || counted === null || finishing.current) return;

    const pieces = (n: number) => `${n} item${n === 1 ? '' : 's'}`;
    const verb = leg === 'PICKUP' ? 'picked up' : 'delivered';
    const finish = leg === 'PICKUP' ? 'Yes, complete pickup' : 'Yes, complete delivery';

    finishing.current = true;
    const answer = await showDialog({
      title: 'Confirm item count',
      tone: 'info',
      icon: 'package',
      message:
        `Are you sure you ${verb} ${pieces(counted)}? This matches the order, and it cannot be ` +
        'changed from the app once the proof is saved.' +
        (paperworkUnknown
          ? '\n\nThe paperwork of this order could not be loaded, so it cannot be signed in the ' +
            'app now. If a paper has to be signed here, the proof will not be accepted without ' +
            'it. Call dispatch before you leave.'
          : ''),
      actions: [
        { label: finish, style: 'primary', value: 'send' },
        { label: 'Count again', style: 'cancel' },
      ],
    });
    try {
      if (answer === 'send') await send();
    } finally {
      finishing.current = false;
      if (!mounted.current) discardFile(signature?.uri);
    }
  }, [ready, busy, counted, leg, send, signature, paperworkUnknown]);

  if (isLoading && !job) {
    return (
      <View style={[styles.screen, { paddingTop: insets.top }]}>
        <ScreenHeader title="Complete Task" />
        <LoadingState />
      </View>
    );
  }

  // Only with nothing to show: a failed refresh must not take the form away, because the photo
  // and signature on it are nowhere else yet. Nor must a 403: the server keeps a late proof.
  if (!job) {
    return (
      <View style={[styles.screen, { paddingTop: insets.top }]}>
        <ScreenHeader title="Complete Task" />
        <ErrorState error={error} onRetry={() => void refetch()} />
      </View>
    );
  }

  /*
   * This leg is already captured and waiting to upload.
   *
   * The backstop, and the reason it lives here rather than only on the screen
   * before: this is the one place a second capture can actually happen, and it
   * is reachable by more than one route — the action button, a step row, a push
   * notification, a deep link, the back stack. Guarding every entrance is a list
   * that will eventually be incomplete; guarding the destination is not.
   *
   * Refusing outright rather than warning. There is nothing useful a second
   * capture could do: the queued one already holds a photo, a signature, a name
   * and a count for this stop, and replacing it would discard evidence the
   * driver gathered while standing there in favour of evidence gathered later,
   * somewhere else.
   */
  // Not while `busy`: that is this screen, about to leave.
  if (queuedProof && !busy) {
    return (
      <View style={styles.screen}>
        <ScreenHeader title="Complete Task" tag={leg === 'PICKUP' ? 'Pickup' : 'Delivery'} />
        <View style={[styles.waiting, { paddingBottom: insets.bottom + 24 }]}>
          <Icon name="upload-cloud" size={34} color={color.warn} />
          <Body style={styles.waitingTitle}>Already captured</Body>
          <Small style={styles.waitingText}>
            {leg === 'PICKUP' ? 'Pickup' : 'Delivery'} proof for {mainNumber(job)} is saved on this
            phone and will send by itself as soon as you have signal. You do not need to do it
            again.
          </Small>
          <PrimaryButton label="Back to job" icon="arrow-left" onPress={leave} />
        </View>
      </View>
    );
  }

  if (readOnly) {
    return <CapturedProof id={id} leg={leg} insetTop={insets.top} insetBottom={insets.bottom} />;
  }

  return (
    <KeyboardAvoidingView
      style={[styles.screen, { paddingTop: insets.top }]}
      behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      keyboardVerticalOffset={insets.top}
    >
      <ScreenHeader title="Complete Task" tag={leg === 'PICKUP' ? 'Pickup' : 'Delivery'} />

      <ScrollView contentContainerStyle={styles.scroll} keyboardShouldPersistTaps="handled">
        <View style={styles.stop}>
          <Icon name={leg === 'PICKUP' ? 'home' : 'map-pin'} size={15} color={color.primary} />
          <Small style={styles.stopText} numberOfLines={2}>
            {[job.name, job.line1].filter(Boolean).join(' · ')}
          </Small>
        </View>

        {scan ? (
          <View style={styles.scanLine}>
            <Icon name="maximize" size={13} color={color.success} />
            <Tiny style={styles.scanText} numberOfLines={1}>
              {scan.scanMethod === 'KEYED' ? 'Typed in' : 'Scanned'}{' '}
              <Mono style={styles.scanCode}>{scan.scanCode}</Mono>
            </Tiny>
          </View>
        ) : null}

        <View style={styles.field}>
          <Tiny style={styles.label}>{leg === 'PICKUP' ? 'Handed over by' : 'Received by'}</Tiny>
          <TextInput
            value={receivedBy}
            onChangeText={setTypedReceivedBy}
            placeholder="Name of the person taking the goods"
            placeholderTextColor={color.faint}
            style={styles.input}
            editable={!busy}
          />
        </View>

        <View style={styles.field}>
          <View style={styles.labelRow}>
            <Tiny style={styles.label}>
              {leg === 'PICKUP' ? 'Number of items picked up' : 'Number of items delivered'}
            </Tiny>
            {/*
              The figure the count has to reach, stated up front. The save is
              blocked until they agree, so withholding it would leave a driver
              guessing at the one number that unlocks the screen.
            */}
            {expected > 0 ? (
              <Tiny style={styles.expected}>
                Order lists {expected} item{expected === 1 ? '' : 's'}
              </Tiny>
            ) : null}
          </View>
          <TextInput
            value={countText}
            // Stripped rather than merely filtered: a numeric keyboard still
            // offers a decimal point and a minus on some OEM keyboards, and
            // pasting is unrestricted on every one of them.
            onChangeText={(t) => setCountText(t.replace(/[^0-9]/g, '').slice(0, 4))}
            placeholder="Count the parcels and enter the total"
            placeholderTextColor={color.faint}
            keyboardType="number-pad"
            inputMode="numeric"
            maxLength={4}
            style={[styles.input, mismatch ? styles.inputWarn : null]}
            editable={!busy}
          />
          {mismatch ? (
            <View style={styles.mismatchBlock}>
              <View style={styles.mismatch}>
                <Icon name="alert-triangle" size={13} color={color.danger} />
                {/*
                  Says that it is wrong, never what the right answer is — the whole
                  value of the field is that the driver counts rather than copies.
                */}
                <Tiny style={styles.mismatchText}>
                  Item count does not match this order. Count again.
                </Tiny>
              </View>

              {/*
                The way out, offered at the moment the screen becomes a dead end.

                A mismatch is the one state here that a driver cannot resolve
                alone: the save is disabled, and if the count is genuinely right —
                the sender is short, or handed over extra — recounting will never
                clear it. Dispatch amending the order is the only exit, so the
                number belongs beside the thing that is blocking rather than at
                the foot of a screen they would have to scroll to find.

                This duplicates the card at the bottom, and that is the intent.
                The card stays for everything else that stalls a stop; this one
                exists because *this* failure has a known remedy and the driver is
                stuck in front of it right now.
              */}
              <CallDispatchButton compact />
            </View>
          ) : (
            <Tiny style={styles.help}>
              {leg === 'PICKUP'
                ? 'Count what you are actually taking, not what the order says.'
                : 'Count what you are actually handing over, not what the order says.'}
            </Tiny>
          )}
        </View>

        <View style={styles.field}>
          <Tiny style={styles.label}>Notes</Tiny>
          <TextInput
            value={note}
            onChangeText={setNote}
            placeholder="Anything worth recording — condition, where it was left, who signed"
            placeholderTextColor={color.faint}
            multiline
            numberOfLines={3}
            maxLength={400}
            style={[styles.input, styles.textarea]}
            editable={!busy}
          />
          <Tiny style={styles.help}>
            Saved with the proof on the order, where dispatch can read it.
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
                onClear={
                  busy
                    ? undefined
                    : () => {
                        discardFile(signature.uri);
                        setSignature(null);
                      }
                }
              />
            ) : null}
          </View>
        ) : null}

        <View style={styles.reqs}>
          <Requirement
            label="Signature from the recipient"
            done={Boolean(signature)}
            onPress={() => setPadOpen(true)}
          />
          <Requirement
            label="Photo as proof of this stop"
            done={Boolean(photo)}
            onPress={() => void takePhoto().then((f) => f && setPhoto(f))}
            last
          />
        </View>

        <Tiny style={styles.footnote}>
          Both are required — the server rejects a capture that is missing either, and checks the
          file contents rather than trusting the file name. Saving moves this job to{' '}
          {leg === 'PICKUP' ? 'Picked Up' : 'Delivered'}, and that cannot be undone from the app.
        </Tiny>

        <StopPaperwork
          documents={paperwork.documents}
          leg={leg}
          queuedKinds={paperwork.queuedKinds}
          busy={busy}
          busyDoc={busyDoc}
          onOpen={(doc) => {
            /*
             * Re-read before opening rather than using the link already on
             * screen: it is signed and short-lived, so a screen that has been
             * open a few minutes is holding a dead url.
             */
            setBusyDoc({ kind: doc.kind, action: 'open' });
            void (async () => {
              try {
                await paperwork.refresh();
                const fresh = paperwork.documents.find((d) => d.kind === doc.kind) ?? doc;
                if (await openDocumentUrl(fresh.url)) return;

                void showDialog({
                  title: `Could not open the ${doc.label}`,
                  tone: 'danger',
                  message:
                    'The link may have expired, or this phone has no app that can open it. Pull ' +
                    'down to refresh and try again.',
                });
              } finally {
                setBusyDoc(null);
              }
            })();
          }}
          onSign={(doc) => {
            // The printed name goes onto the document next to the signature, so
            // it has to be known before signing — not typed in afterwards.
            if (!signedByName) {
              void showDialog({
                title: 'Who is signing?',
                tone: 'warn',
                message: `Enter the name of the person signing in "Received by" first. It is printed on the ${doc.label} next to their signature.`,
              });
              return;
            }
            setSigningDoc(doc);
            setPadOpen(true);
          }}
        />

        {/*
          Always present, on both legs — not conditional on anything going wrong.

          A stop stalls in more ways than a bad count: goods refused, nobody
          willing to sign, an address that does not exist. Showing this only on a
          mismatch would answer one of those and leave the driver hunting for a
          number for the rest, and a help affordance that appears and disappears
          is one nobody learns to look for.
        */}
        <DispatchContact
          reason={
            leg === 'PICKUP'
              ? 'Something not right at this pickup? Dispatch can amend the order or tell you to move on.'
              : 'Something not right at this delivery? Dispatch can amend the order or tell you to move on.'
          }
        />
      </ScrollView>

      <View style={[styles.saveBar, { paddingBottom: insets.bottom + 12 }]}>
        <PrimaryButton
          label={busy ? 'Sending proof…' : finishLabel}
          icon="check"
          disabled={!ready}
          loading={busy}
          onPress={() => void confirmAndSend()}
        />
        {!ready ? (
          <Tiny style={styles.saveHint}>
            {!signedByName
              ? leg === 'PICKUP'
                ? 'Enter who handed the parcel over.'
                : 'Enter who received the parcel.'
              : counted === null
                ? leg === 'PICKUP'
                  ? 'Enter how many items you are picking up.'
                  : 'Enter how many items you are delivering.'
                : !signature && !photo
                  ? 'Capture a signature and a photo to finish this stop.'
                  : !signature
                    ? 'A signature is still needed.'
                    : !photo
                      ? 'A photo is still needed.'
                      : paperwork.outstanding.length > 0
                        ? // Named, not counted: "1 document outstanding" makes a
                          // driver hunt for which one.
                          `The ${paperwork.outstanding
                            .map((d) => d.label)
                            .join(' and ')} still needs signing.`
                        : 'The item count does not match this order.'}
          </Tiny>
        ) : null}
      </View>

      <SignaturePad
        visible={padOpen}
        signerName={signingDoc ? signingDoc.label : receivedBy || job.name || undefined}
        onCancel={() => {
          setPadOpen(false);
          setSigningDoc(null);
        }}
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

function Requirement({
  label,
  done,
  onPress,
  last = false,
}: {
  label: string;
  done: boolean;
  onPress: () => void;
  last?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ checked: done }}
      onPress={onPress}
      style={({ pressed }) => [
        styles.req,
        last ? styles.reqLast : null,
        pressed ? { backgroundColor: color.surfaceSoft } : null,
      ]}
    >
      <View style={[styles.reqIcon, done ? styles.reqIconDone : null]}>
        <Icon
          name={done ? 'check' : 'alert-circle'}
          size={15}
          color={done ? color.success : color.danger}
        />
      </View>
      <Body style={[styles.reqLabel, done ? styles.reqLabelDone : null]}>{label}</Body>
      <Icon name="chevron-right" size={18} color={color.faint} />
    </Pressable>
  );
}

/**
 * Read-only view of proof already captured.
 *
 * The URLs are signed and short-lived (POD_SIGNED_URL_TTL, 300s by default)
 * because the `pod` bucket is private and object paths are guessable — so this
 * refetches rather than caching what it was given last time.
 */
function CapturedProof({
  id,
  leg,
  insetTop,
  insetBottom,
}: {
  id: string;
  leg: PodLeg;
  insetTop: number;
  insetBottom: number;
}) {
  const { data, isLoading, isError, error, refetch } = useProofs(id);
  const proof = useMemo(() => data?.find((p) => p.leg === leg), [data, leg]);

  return (
    <View style={[styles.screen, { paddingTop: insetTop }]}>
      <ScreenHeader title="Captured proof" tag={leg === 'PICKUP' ? 'Pickup' : 'Delivery'} />

      {isLoading ? (
        <LoadingState label="Fetching proof…" />
      ) : isError ? (
        <ErrorState error={error} onRetry={() => void refetch()} />
      ) : !proof ? (
        <ErrorState
          error={new Error('No proof has been captured for this stop yet.')}
          onRetry={() => void refetch()}
        />
      ) : (
        <ScrollView contentContainerStyle={[styles.scroll, { paddingBottom: insetBottom + 24 }]}>
          <View style={styles.stop}>
            <Icon name="check-circle" size={15} color={color.success} />
            <Small style={styles.stopText}>
              Captured {formatStamp(proof.capturedAt)}
              {proof.capturedByDriver?.name ? ` by ${proof.capturedByDriver.name}` : ''}
            </Small>
          </View>

          {proof.signedByName || proof.itemCount !== null ? (
            <View style={styles.proofFacts}>
              {proof.signedByName ? (
                <Small style={styles.proofFact}>
                  {leg === 'PICKUP' ? 'Handed over by' : 'Received by'}{' '}
                  <Small style={styles.proofFactValue}>{proof.signedByName}</Small>
                </Small>
              ) : null}
              {proof.itemCount !== null ? (
                <Small style={styles.proofFact}>
                  Items counted <Small style={styles.proofFactValue}>{proof.itemCount}</Small>
                </Small>
              ) : null}
            </View>
          ) : null}

          {proof.photo.url ? (
            <View style={styles.proofBlock}>
              <Tiny style={styles.label}>Photo</Tiny>
              <Image
                source={{ uri: proof.photo.url }}
                style={styles.proofImage}
                resizeMode="cover"
              />
              <Mono style={styles.proofMeta}>
                {proof.photo.mime} · {formatBytes(proof.photo.bytes)}
              </Mono>
            </View>
          ) : null}

          {proof.signature.url ? (
            <View style={styles.proofBlock}>
              <Tiny style={styles.label}>Signature</Tiny>
              <Image
                source={{ uri: proof.signature.url }}
                style={[styles.proofImage, styles.proofSignature]}
                resizeMode="contain"
              />
              <Mono style={styles.proofMeta}>
                {proof.signature.mime} · {formatBytes(proof.signature.bytes)}
              </Mono>
            </View>
          ) : null}

          <Tiny style={styles.footnote}>
            These links are signed and expire after about {Math.round(proof.expiresInSeconds / 60)}{' '}
            minutes. Pull back into this screen to load them again. Replacing a proof is an
            admin-only action in the console — the record here stays as it was captured.
          </Tiny>
        </ScrollView>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  waiting: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    gap: 12,
    paddingHorizontal: 28,
  },
  waitingTitle: { fontSize: 17, fontFamily: font.bold, textAlign: 'center' },
  waitingText: { textAlign: 'center', lineHeight: 19, marginBottom: 6 },
  screen: { flex: 1, backgroundColor: color.bgCanvas },
  scroll: { paddingBottom: 28 },

  stop: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 9,
    paddingHorizontal: 18,
    paddingVertical: 12,
    backgroundColor: color.primarySoft,
  },
  stopText: { flex: 1, color: color.body, fontSize: 12.5, lineHeight: 17 },

  scanLine: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 7,
    paddingHorizontal: 18,
    paddingVertical: 8,
    backgroundColor: color.successSoft,
  },
  scanText: { flex: 1, fontSize: 11.5, color: color.body },
  scanCode: { fontFamily: font.mono, fontSize: 11.5, color: color.ink },

  field: {
    paddingHorizontal: 18,
    paddingVertical: 14,
    backgroundColor: color.surface,
    borderBottomWidth: 1,
    borderBottomColor: color.line2,
    gap: 7,
  },
  label: { fontFamily: font.bold, fontSize: 11.5, color: color.primary },
  expected: { fontFamily: font.medium, fontSize: 11.5, color: color.muted },
  labelRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8 },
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

  // Danger, not warning: this one blocks the save rather than cautioning about it.
  inputWarn: { borderColor: color.danger, backgroundColor: color.dangerSoft },
  // Column, so the call button sits under the warning rather than beside it —
  // the text wraps to two lines on a narrow phone and would squeeze it out.
  mismatchBlock: { gap: 10 },
  mismatch: { flexDirection: 'row', alignItems: 'flex-start', gap: 6 },
  mismatchText: { flex: 1, fontSize: 11, color: color.dangerText, lineHeight: 15 },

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

  reqs: {
    marginTop: 16,
    backgroundColor: color.surface,
    borderTopWidth: 1,
    borderBottomWidth: 1,
    borderColor: color.line2,
  },
  req: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 13,
    paddingHorizontal: 18,
    paddingVertical: 15,
    borderBottomWidth: 1,
    borderBottomColor: color.line2,
  },
  reqLast: { borderBottomWidth: 0 },
  reqIcon: {
    width: 26,
    height: 26,
    borderRadius: 13,
    backgroundColor: color.dangerSoft,
    alignItems: 'center',
    justifyContent: 'center',
  },
  reqIconDone: { backgroundColor: color.successSoft },
  reqLabel: { flex: 1, fontSize: 15, color: color.ink, fontFamily: font.medium },
  reqLabelDone: { color: color.muted },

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

  proofFacts: { paddingHorizontal: 18, paddingTop: 16, gap: 5 },
  proofFact: { color: color.muted, fontSize: 13 },
  proofFactValue: { color: color.ink, fontFamily: font.medium, fontSize: 13 },

  proofBlock: { paddingHorizontal: 18, paddingTop: 18, gap: 8 },
  proofImage: {
    width: '100%',
    height: 240,
    borderRadius: radius.md,
    backgroundColor: color.surfaceSoft,
  },
  proofSignature: { height: 160, backgroundColor: color.surface },
  proofMeta: { fontFamily: font.mono, fontSize: 11.5, color: color.muted },
});
