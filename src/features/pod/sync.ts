import { AppState, Platform } from 'react-native';

import { ApiError } from '@/api/client';
import * as endpoints from '@/api/endpoints';
import type { BulkFailure, ConsignmentStatus, DriverShift } from '@/api/types';
import { putInCopy } from '@/features/customerShift/copy';
import { mainNumber } from '@/features/tasks/orderNumber';
import { env } from '@/lib/env';
import { formatSeconds } from '@/lib/format';
import * as outbox from './outbox';
import type {
  OutboxEntry,
  PendingBatchPickup,
  PendingShiftStep,
  PendingStep,
  PendingUpload,
  StepOrder,
} from './outbox';

/**
 * Sending whatever is waiting: steps, proof, and the start and end of customer shifts.
 *
 * Mirrors `features/location/tracking.ts`'s flush, including the re-drain loop,
 * because the same hazard applies: several things can ask for a flush at once —
 * the app coming to the foreground, a capture being queued, a sign-in — and two
 * concurrent passes would both read the same head of the queue and upload it
 * twice. (Twice is survivable here, since the idempotency key makes the second
 * a no-op, but it would still spend a driver's data on a duplicate 2 MB photo.)
 */

/** False in demo mode and on the web preview, where there is no queue: screens send directly. */
export const queueRuns = !env.demo && Platform.OS !== 'web';

let inFlight: Promise<void> | null = null;
let flushAgain = false;

/** What the queue tells the app (see the root layout). */
export interface QueueEvents {
  /**
   * The server moved these orders. Awaited BEFORE the entry leaves the queue, so the
   * screens never fall back to the old status in between.
   */
  moved: (ids: string[], status: ConsignmentStatus) => Promise<void>;
  /**
   * A customer's shift as the server has it after a Start or End, awaited like `moved`. Null when
   * the tap was refused: read it again.
   */
  shift: (shift: DriverShift | null) => Promise<void>;
  /** Something of the orders was sent or refused in the pass that just ended: read the jobs again. */
  changed: () => void;
  /** Something the driver has to know about, one message per pass, and one about a shift. */
  tell: (notice: Notice) => void;
}
export interface Notice {
  title: string;
  message: string;
}
let events: QueueEvents | null = null;

/** What the running pass will report when it ends. */
let settled = false;
let refusal: string | null = null;
let changedOrders: string[] = [];
let shiftNotice: Notice | null = null;

/** One message for the whole pass, taken once. The goods first: nothing on the phone says that later. */
function takeNotice(): Notice | null {
  const reason = refusal?.split('\n')[0];
  const numbers = changedOrders;
  refusal = null;
  changedOrders = [];

  if (numbers.length > 0) {
    return {
      title: 'Changed by dispatch',
      message:
        changedByDispatchMessage(numbers) +
        (reason ? '\n\nSomething else was not accepted. Open More to see it.' : ''),
    };
  }
  return reason
    ? {
        title: 'Not accepted',
        message: `${reason}\n\nIt is kept on this phone. Open More to try again.`,
      }
    : null;
}

/*
 * Retry on a timer for as long as anything is queued.
 *
 * Foreground alone is not enough, and assuming it was is a bug this cost us
 * once already: a driver who walks out of a basement with the app still open
 * generates no AppState change at all, so the queue would sit there until they
 * happened to switch apps and come back. The GPS buffer never had this problem
 * because a new fix arrives every fifteen seconds and flushes it as a side
 * effect; proof has no such heartbeat and needs its own.
 *
 * Backoff so a long outage is not a busy loop, capped at a minute so that
 * regaining signal is noticed promptly. The timer exists ONLY while the queue is
 * non-empty, so an idle app schedules nothing.
 */
const RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000];
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let retryStep = 0;
/** When the timer is due. Read by `flushIfDue`, for when the timer itself is suspended. */
let nextTryAt = 0;

function cancelRetry(): void {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
}

async function scheduleRetry(): Promise<void> {
  cancelRetry();

  // Nothing queued means nothing to come back for — let the timer die.
  if ((await outbox.size()) === 0) {
    retryStep = 0;
    nextTryAt = 0;
    return;
  }

  const delay = RETRY_DELAYS_MS[Math.min(retryStep, RETRY_DELAYS_MS.length - 1)]!;
  retryStep += 1;
  nextTryAt = Date.now() + delay;
  retryTimer = setTimeout(() => void flush(), delay);
}

/**
 * Is this failure worth keeping the entry for?
 *
 * The distinction matters more than anywhere else in the app, because getting it
 * wrong has two opposite and both-bad outcomes: retry a permanent rejection and
 * one entry blocks the queue forever, so every later stop stays unsent; drop a
 * temporary failure and the driver silently loses proof they believe they
 * captured.
 *
 *  - **Offline / timeout** (status 0) — keep. This is the case the queue exists
 *    for.
 *  - **5xx** — keep. The server is having a bad minute, not refusing the data.
 *  - **401** — keep. The token expired while the app sat in a pocket; the next
 *    flush runs after a refresh.
 *  - **426** — keep. This app is too old for the server; there is nothing wrong
 *    with the proof, and it goes as soon as the app is updated.
 *  - **Any other 4xx** — refused. The server has looked at this payload and will
 *    say the same thing until something changes, so it waits for the driver
 *    (`onFailure`) instead of holding up the queue.
 */
export function isRetryable(error: unknown): boolean {
  if (!(error instanceof ApiError)) return true; // unknown shape — assume transient
  if (error.status === 0) return true;
  if (error.status === 401) return true;
  /*
   * 408 and 429 are explicitly transient despite being 4xx.
   *
   * 429 is the one that would hurt most: a depot full of drivers reconnecting
   * after an area outage is exactly how a server starts rate-limiting, and
   * treating that as permanent would have every one of them delete the proof
   * they had just been told was safe.
   */
  if (error.status === 408 || error.status === 429) return true;
  /*
   * 426 — this build is too old for the server. Not the payload's fault: the
   * same proof sends fine from the updated app, and the queue survives an app
   * update. Dropping it here would lose proof the driver was told was safe.
   */
  if (error.status === 426) return true;
  return error.status >= 500;
}

/**
 * Of the failures worth retrying, the ones that count towards MAX_ATTEMPTS.
 *
 * No signal, an expired session, an app that needs updating and a server asking
 * for patience say nothing about the entry, however often they happen. A server
 * error, or a failure nobody planned for (a file that cannot be read), might.
 */
function countsAsTry(error: unknown): boolean {
  return !(error instanceof ApiError) || error.status >= 500;
}

/**
 * Would anything else get through right now?
 *
 * No signal, no session, an app to update, a server asking for patience: end the pass.
 * A photo that timed out says only that the line is slow, and a step is tiny, so the steps
 * still get their turn. A step that timed out says there is no line. A server error is
 * about this entry until a second one follows (`drain`). So is an answer that only a shift's
 * Start or End waits for (`onShiftFailure`).
 */
function endsThePass(entry: OutboxEntry, cause: unknown): boolean {
  if (!(cause instanceof ApiError)) return false;
  if (cause.code === 'TIMEOUT') return outbox.isStep(entry) || outbox.isShiftStep(entry);
  return cause.status < 500 && isRetryable(cause);
}

/**
 * Stop trying an entry that has failed this many times, and show it to the driver.
 *
 * An order's entries go strictly oldest-first, so one that can never succeed blocks
 * everything behind it on that order. At the capped backoff of a minute, twenty tries is roughly
 * twenty minutes. Only the tries of `countsAsTry` are counted.
 */
const MAX_ATTEMPTS = 20;

/**
 * Upload one queued entry through the ordinary capture endpoint.
 *
 * The same call the online path makes — there is no separate "queued" API. A
 * second code path on the server side is how the offline route ends up subtly
 * different from the one everybody tests.
 */
async function send(entry: PendingUpload): Promise<{ movedTo?: ConsignmentStatus }> {
  const files = outbox.materialise(entry);

  if (!files) {
    // Not an upload failure — there is nothing left to upload. Thrown as a
    // refusal, so the driver is told to capture the stop again.
    throw new ApiError(
      422,
      'FILES_MISSING',
      'The stored images for this proof are no longer on the device.',
    );
  }

  /*
   * A document signature goes on its own, and goes FIRST.
   *
   * It is first because an order's entries go strictly oldest-first and the screen queues
   * the signature before the proof — which is the ordering the server demands,
   * since it refuses proof for a stop whose paperwork is unsigned. Nothing here
   * enforces that beyond the order the entries were written in; that is the
   * whole reason both kinds share one queue.
   */
  if (!outbox.isProof(entry)) {
    await endpoints.signDocument(
      entry.consignmentId,
      entry.document,
      entry.leg,
      files.signature,
      entry.signerName,
      entry.occurredAt,
    );
    return {};
  }

  const answer = await endpoints.captureProof({
    id: entry.consignmentId,
    leg: entry.leg,
    photo: files.photo!,
    signature: files.signature,
    signedByName: entry.signedByName,
    itemCount: entry.itemCount,
    note: entry.note,
    idempotencyKey: entry.idempotencyKey,
    // Undefined on every entry captured without a scan, which sends neither.
    scanCode: entry.scanCode,
    scanMethod: entry.scanCode ? entry.scanMethod : undefined,
    occurredAt: entry.occurredAt,
    fix: entry.fix,
  });

  // Kept as history: dispatch had changed the order, and its status is dispatch's.
  if (answer.savedToHistory) {
    if (entry.leg === 'PICKUP') changedOrders.push(entry.orderNo);
    return {};
  }
  return { movedTo: entry.leg === 'PICKUP' ? 'PICKED_UP' : 'DELIVERED' };
}

/**
 * Send one step for the orders of it that may go now.
 *
 * Always through `status-bulk`, for one order as for a hundred: it answers per order,
 * so an order dispatch changed meanwhile never fails the others, and it can answer
 * "already done" for one the driver no longer has. Safe to repeat.
 */
async function sendStep(entry: PendingStep): Promise<void> {
  const ids = entry.orders.map((o) => o.consignmentId);
  const result = await endpoints.statusBulk(ids, entry.status, {
    occurredAt: entry.occurredAt,
    fix: entry.fix,
  });

  // One that was there already counts too: its first answer was lost, or dispatch was faster.
  const there = [...result.updated, ...(result.alreadyDone ?? [])];
  await events?.moved(there.map((o) => o.id), entry.status);

  const reason = result.failed[0] && {
    code: result.failed[0].code,
    message: listFailures(result.failed, entry.orders),
  };
  await outbox.settleStep(entry.id, new Set(ids), new Set(result.failed.map((f) => f.id)), reason);
  if (reason) refusal ??= reason.message;
}

/**
 * Send one Start or End. Every 2xx settles it, also when the tap no longer fitted: the server
 * keeps the time of the tap and tells dispatch.
 */
async function sendShiftStep(entry: PendingShiftStep): Promise<void> {
  const { data, outcome } = await endpoints.tapCustomerShift(entry.shiftId, entry.step, entry);
  // The copy too: with no app open there is no screen to tell, and it is what the next start shows.
  await putInCopy(data);
  await events?.shift(data);
  await outbox.remove(entry.id);

  if (outcome === 'keptAsHistory') {
    shiftNotice ??= {
      title: `Check your ${entry.customer} shift`,
      message:
        `You pressed ${entry.step === 'start' ? 'Start' : 'End'} at ${formatSeconds(entry.occurredAt)}, ` +
        'but the shift had been changed or had run out before that reached dispatch. Your time is ' +
        'kept and dispatch was told. If the times of the shift are wrong, open it and report a problem.',
    };
  }
}

/** One line per order the server refused, named as on the driver's screens when the entry knows. */
function listFailures(failed: readonly BulkFailure[], names: readonly StepOrder[] = []): string {
  const nameOf = new Map(names.map((o) => [o.consignmentId, o.orderNo] as const));
  return failed
    .map((f) => `${nameOf.get(f.id) ?? numberOf(f)}: ${f.message}`)
    .join('\n');
}

function describeBatch(entry: PendingBatchPickup): string {
  return `batch pickup of ${entry.orders.length} order(s) captured ${entry.queuedAt}`;
}

/** The number the driver knows it by. The server leaves it out for an order that is not theirs any more. */
function numberOf(f: Pick<BulkFailure, 'orderNo' | 'clientReference'>): string {
  return f.orderNo
    ? mainNumber({ orderNo: f.orderNo, clientReference: f.clientReference })
    : 'One order';
}

/**
 * For pickups in `savedToHistory`: the goods may be in the driver's hands while the server does not
 * count them as picked up. Or it does, by an earlier proof: the answer does not say, the job does.
 */
export function changedByDispatchMessage(numbers: string[]): string {
  const [order, it] = numbers.length === 1 ? ['this order', 'it'] : ['these orders', 'them'];
  return (
    `Dispatch changed ${order} meanwhile. The signature and photo are kept. Take ${it} only if ` +
    `the app now shows ${it} as Picked Up. If not, ask dispatch first:\n` +
    numbers.map((n) => `• ${n}`).join('\n')
  );
}

/**
 * Send one stored batch pickup, under its stored idempotency key.
 *
 * Any 2xx settles it: the orders the server refused stay on the phone with the photo and
 * the signature, and the rest is done. A failure throws with the entry untouched.
 */
async function sendBatchPickup(entry: PendingBatchPickup): Promise<void> {
  const files = outbox.materialise(entry);
  if (!files?.photo) {
    throw new ApiError(
      422,
      'FILES_MISSING',
      'The stored photo and signature for this pickup are no longer on the device.',
    );
  }

  const result = await endpoints.pickupBatch(
    {
      photoUri: files.photo.uri,
      signatureUri: files.signature.uri,
      signedByName: entry.signedByName,
      note: entry.note,
      orders: entry.orders,
      occurredAt: entry.occurredAt,
      fix: entry.fix,
    },
    entry.idempotencyKey,
  );

  await events?.moved(result.pickedUp.map((p) => p.id), 'PICKED_UP');
  changedOrders.push(...(result.savedToHistory ?? []).map(numberOf));

  // ALREADY_PICKED_UP is a refusal like any other: the order has another proof, not this one.
  const [first] = result.failed;
  if (!first) {
    await outbox.remove(entry.id);
    return;
  }

  const message = listFailures(result.failed);
  await outbox.markRefused(
    entry.id,
    { code: first.code, message },
    new Set(result.failed.map((f) => f.id)),
  );
  refusal ??= message;
  console.warn(
    `[pod] ${describeBatch(entry)}: ${result.counts.pickedUp} picked up, ` +
      `${result.failed.length} refused — ` +
      result.failed.map((f) => `${f.orderNo ?? f.id}: ${f.message}`).join('; '),
  );
  await outbox.recordBatchFailures(result.failed);
}

/** Record that none of a batch's orders were picked up, for the Finish & sign screen to show. */
function noteBatchRefused(entry: PendingBatchPickup, code: string, message: string): Promise<void> {
  return outbox.recordBatchFailures(
    entry.orders.map((o) => ({ id: o.consignmentId, orderNo: null, code, message })),
  );
}

/**
 * On a 409: is what this entry carries on the server already?
 *
 * Only for a document signature, after a lost response: it has no idempotency key, so its
 * second send is answered "already signed". A proof has one and its second send is a 200, so
 * "already captured" is about another proof and this one never got there. A batch and a step
 * answer per order in their 2xx body.
 */
async function alreadyStored(entry: OutboxEntry): Promise<boolean> {
  if (!outbox.isDocSignature(entry)) return false;

  const { documents } = await endpoints.getStopDocuments(entry.consignmentId, entry.leg);
  return documents.some(
    (d) => d.kind === entry.document && d.signatures.some((s) => s.leg === entry.leg),
  );
}

/** Keep an entry the server will not take, with the reason, and let the queue go on. */
async function refuse(
  entry: Exclude<OutboxEntry, PendingShiftStep>,
  code: string,
  message: string,
): Promise<void> {
  if (outbox.isStep(entry)) {
    // Only the orders that were sent: the ones held back have not been asked about yet.
    const sent = new Set(outbox.orderIdsOf(entry));
    await outbox.settleStep(entry.id, sent, sent, { code, message });
  } else {
    await outbox.markRefused(entry.id, { code, message });
  }
  if (outbox.isBatchPickup(entry)) await noteBatchRefused(entry, code, message);
  refusal ??= message;

  const what = outbox.isBatchPickup(entry)
    ? describeBatch(entry)
    : outbox.isStep(entry)
      ? `${entry.status} for ${entry.orders.length} order(s)`
      : `${entry.orderNo} (${entry.leg})`;
  console.warn(`[pod] ${what} was not accepted and is kept on the phone: ${message}`);
}

/**
 * A Start or End that did not get through. It is somebody's hours, and it holds back nothing but
 * its own shift, so it is sent until there is an answer, however many tries that takes. A refusal
 * is final: the entry goes, and the driver reads why.
 *
 * Two answers say nothing about the tap. 404 means a server that does not know these shifts (an
 * older one was put back): one that does answers 403. SHIFT_BUSY asks to try again.
 */
async function onShiftFailure(entry: PendingShiftStep, error: unknown): Promise<void> {
  const refused =
    error instanceof ApiError &&
    !isRetryable(error) &&
    error.status !== 404 &&
    error.code !== 'SHIFT_BUSY';
  if (!refused) throw error;

  await outbox.remove(entry.id);
  await events?.shift(null);
  shiftNotice ??= {
    title: `${entry.customer} shift not ${entry.step === 'start' ? 'started' : 'ended'}`,
    message: error.message,
  };
}

/**
 * What a failed send means for the queue.
 *
 * Returns when the entry is settled: it is on the server already, or it was refused
 * and now waits for the driver. Throws when it may still go, and then nothing of the
 * same order may overtake it: the server will not accept a delivery for a job it still
 * believes was never picked up.
 */
async function onFailure(entry: OutboxEntry, error: unknown): Promise<void> {
  if (outbox.isShiftStep(entry)) return onShiftFailure(entry, error);
  let cause = error;

  if (error instanceof ApiError && error.isConflict) {
    try {
      if (await alreadyStored(entry)) {
        await outbox.remove(entry.id);
        return;
      }
    } catch (readError) {
      // Could not ask. That is not a refusal, so it is asked again on the next pass.
      if (isRetryable(readError)) cause = readError;
    }
  }

  const message = cause instanceof Error ? cause.message : String(cause);

  if (!isRetryable(cause)) {
    await refuse(entry, cause instanceof ApiError ? cause.code : 'REFUSED', message);
    return;
  }

  if (countsAsTry(cause) && (await outbox.recordAttempt(entry.id)) >= MAX_ATTEMPTS) {
    await refuse(entry, 'GAVE_UP', `Not sent after ${MAX_ATTEMPTS} tries: ${message}`);
    return;
  }

  throw cause;
}

/**
 * Entries whose photo did not get through in time, the longest ago first.
 *
 * They wait until every other proof has had its turn, or one photo that never gets through
 * would use up every pass before the proofs of the orders behind it. In memory only: after a
 * restart each of them may be the first again.
 */
const slow = new Set<string>();

/**
 * The oldest entry that may go now, or null.
 *
 * `held` are the orders with an entry that failed in this pass. Everything later of such
 * an order waits, and an entry that waits holds back every order in it: a delivery must
 * not overtake the route's pickup just because the pickup is stuck on another order.
 *
 * A step carries no photo or signature, so the free part of it goes and the rest waits.
 * A shift's Start or End is as light, and goes in the same passes.
 * A `slow` entry goes when nothing else can.
 */
function nextToSend(
  entries: readonly OutboxEntry[],
  held: ReadonlySet<string>,
  stepsOnly: boolean,
): OutboxEntry | null {
  const blocked = new Set(held);
  const late = new Map<string, OutboxEntry>();
  for (const entry of entries) {
    const ids = outbox.orderIdsOf(entry);
    if (outbox.isStep(entry)) {
      const free = entry.orders.filter((o) => !blocked.has(o.consignmentId));
      if (free.length > 0) return { ...entry, orders: free };
    } else if (
      (!stepsOnly || outbox.isShiftStep(entry)) &&
      !ids.some((id) => blocked.has(id))
    ) {
      if (!slow.has(entry.id)) return entry;
      late.set(entry.id, entry);
    }
    for (const id of ids) blocked.add(id);
  }
  for (const id of slow) {
    const entry = late.get(id);
    if (entry) return entry;
  }
  return null;
}

async function sendEntry(entry: OutboxEntry): Promise<void> {
  if (outbox.isStep(entry)) return sendStep(entry);
  if (outbox.isShiftStep(entry)) return sendShiftStep(entry);
  if (outbox.isBatchPickup(entry)) return sendBatchPickup(entry);

  const { movedTo } = await send(entry);
  if (movedTo) await events?.moved([entry.consignmentId], movedTo);
  await outbox.remove(entry.id);
  if (__DEV__) console.log(`[pod] sent queued proof for ${entry.orderNo} (${entry.leg})`);
}

/**
 * One pass: send everything queued, oldest first, order by order.
 *
 * Throws when something is left that may still go, so the timer comes back for it.
 */
async function drain(): Promise<void> {
  const held = new Set<string>();
  let stepsOnly = false;
  let serverErrors = 0;
  let stuck: unknown = null;

  for (;;) {
    // Read again each time: the driver may have added something meanwhile.
    const entry = nextToSend(await outbox.waiting(), held, stepsOnly);
    if (!entry) break;

    try {
      try {
        await sendEntry(entry);
      } catch (e) {
        await onFailure(entry, e);
      }
      settled ||= !outbox.isShiftStep(entry);
      serverErrors = 0;
      slow.delete(entry.id);
    } catch (cause) {
      if (endsThePass(entry, cause)) throw cause;
      stuck = cause;
      for (const id of outbox.orderIdsOf(entry)) held.add(id);
      if (cause instanceof ApiError && cause.code === 'TIMEOUT') {
        stepsOnly = true;
        slow.delete(entry.id);
        slow.add(entry.id);
      }
      // Two in a row, whatever they were for: it is the server, not the entries.
      if (cause instanceof ApiError && cause.status >= 500 && ++serverErrors >= 2) throw cause;
    }
  }

  if (stuck) throw stuck;
}

/**
 * For the background location task: phones suspend the timer while another app is in
 * front, and a driver spends most of the day in the navigation app. No sooner than the
 * timer would have, so a fix every few seconds does not use up an entry's tries.
 */
export function flushIfDue(): Promise<void> {
  const wait = nextTryAt - Date.now();
  // Longer than any delay means the phone's clock was set back meanwhile.
  return wait <= 0 || wait > RETRY_DELAYS_MS.at(-1)! ? flush() : Promise.resolve();
}

export function flush(): Promise<void> {
  if (!queueRuns) return Promise.resolve();

  if (inFlight) {
    flushAgain = true;
    return inFlight;
  }

  inFlight = (async () => {
    try {
      do {
        flushAgain = false;
        await drain();
      } while (flushAgain);

      // Drained to empty: stop retrying and start the backoff fresh, so the next
      // outage does not inherit a long delay from the last one.
      cancelRetry();
      retryStep = 0;
    } catch (e) {
      /*
       * Left queued for the next attempt. Failing underground is the normal
       * case and must never reach the driver as an error.
       *
       * Logged at warn in PRODUCTION too, not just development. A queue that
       * silently stops draining is the failure mode with no symptom — the driver
       * sees "Sending" and assumes the app is working — so the one place it can
       * be noticed is the log a crash reporter collects.
       */
      console.warn(
        `[pod] flush ended, ${await outbox.size()} still queued —`,
        e instanceof Error ? e.message : String(e),
      );
    } finally {
      inFlight = null;
      if (settled) events?.changed();
      settled = false;
      // Woken by a position with no app open, there is nobody to tell yet. It is said when there is.
      const notice = events && takeNotice();
      if (notice) events?.tell(notice);
      if (events && shiftNotice) {
        events.tell(shiftNotice);
        shiftNotice = null;
      }
      // Whatever happened, come back for anything still queued.
      await scheduleRetry();
    }
  })();

  return inFlight;
}

/**
 * Send what these orders still have on the phone, for a screen that has to upload a proof itself
 * because the phone could not store it. The server takes a job's steps in order only: a proof
 * that overtakes its own "Arrived" is refused.
 *
 * False when something of theirs that was waiting is still here, refused by now or not. Then the
 * proof must not go. What was refused before holds nothing back, here as in the queue.
 */
export async function sendAhead(ids: readonly string[], timeoutMs: number): Promise<boolean> {
  const wanted = new Set(ids);
  const refused = new Set(outbox.snapshot().flatMap((e) => (e.refused ? [e.id] : [])));
  const left = () =>
    outbox
      .snapshot()
      .some((e) => !refused.has(e.id) && outbox.orderIdsOf(e).some((id) => wanted.has(id)));
  if (!left()) return true;

  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    flush(),
    new Promise<void>((resolve) => {
      timer = setTimeout(resolve, timeoutMs);
    }),
  ]);
  clearTimeout(timer);
  return !left();
}

/**
 * For a proof that is nowhere but on the screen: the phone could not store it and it did not get
 * to the server. Never `messageFor` alone, which says that the work is saved.
 */
export function notSavedMessage(what: 'proof' | 'pickup', button: string, error?: unknown): string {
  const why = !error
    ? 'An earlier step has not reached the server yet, so this cannot go either.'
    : error instanceof ApiError && error.isOffline
      ? 'There is no signal.'
      : error instanceof Error
        ? error.message
        : 'Something went wrong.';
  return (
    `${why} This phone has no space to store the ${what}, so nothing is saved yet.\n\n` +
    `Free some space and press "${button}" again. Do not leave this screen.`
  );
}

/**
 * Flush whenever the app comes back to the foreground, and once on startup.
 *
 * Foreground is the only reliable moment on iOS — background execution is
 * granted at the OS's discretion and cannot be depended on for a multi-megabyte
 * upload. It is also the right moment in practice: a driver who has come out of
 * a basement is usually looking at the phone.
 *
 * Mounted once at the root, the same way `startQueryFocusTracking` is.
 */
export function startProofSync(listener: QueueEvents): () => void {
  if (!queueRuns) return () => undefined;

  events = listener;

  void (async () => {
    // Before the first drain: this also tells the screens what is waiting.
    const adopted = await outbox.armOrphans();

    /*
     * After arming, so a live entry's images are never mistaken for litter.
     *
     * Sweeps files no entry refers to — what a lost or truncated index leaves
     * behind. Nothing else would ever remove them.
     */
    const swept = await outbox.sweepOrphanFiles();
    if (swept > 0) console.warn(`[pod] removed ${swept} unreferenced file(s) from the outbox`);

    if (__DEV__) {
      // Counted AFTER arming, or it would report the queue as empty while
      // holding a capture rescued from a killed process.
      const queued = await outbox.size();
      const rescued = adopted > 0 ? ` (${adopted} rescued from a previous run)` : '';
      console.log(`[pod] sync started — ${queued} queued${rescued}`);
    }

    await flush();
  })();

  const subscription = AppState.addEventListener('change', (state) => {
    if (state !== 'active') return;
    // Coming back to the foreground is a good moment to try regardless of where
    // the backoff had got to — the driver has probably just moved.
    retryStep = 0;
    void flush();
  });

  /*
   * Only the screens let go. Android takes them away when the driver swipes the app off the
   * list, while the location service keeps this process going, and what is waiting must still
   * be sent then. Signing out empties the queue, so nothing is left to send for the next driver.
   */
  return () => {
    subscription.remove();
    // Two roots may overlap for a moment: the new one's listener stays.
    if (events === listener) events = null;
  };
}
