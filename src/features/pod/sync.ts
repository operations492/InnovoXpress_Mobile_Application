import { AppState, Platform } from 'react-native';

import { ApiError } from '@/api/client';
import * as endpoints from '@/api/endpoints';
import type { PickupBatchResult } from '@/api/types';
import { env } from '@/lib/env';
import * as outbox from './outbox';
import type { PendingBatchPickup, PendingUpload } from './outbox';

/**
 * Sending whatever proof is waiting.
 *
 * Mirrors `features/location/tracking.ts`'s flush, including the re-drain loop,
 * because the same hazard applies: several things can ask for a flush at once —
 * the app coming to the foreground, a capture being queued, a sign-in — and two
 * concurrent passes would both read the same head of the queue and upload it
 * twice. (Twice is survivable here, since the idempotency key makes the second
 * a no-op, but it would still spend a driver's data on a duplicate 2 MB photo.)
 */

let inFlight: Promise<void> | null = null;
let flushAgain = false;

/** Called after anything is successfully sent, so the screens can refresh. */
let onSent: (() => void) | null = null;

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
let stopped = false;

function cancelRetry(): void {
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
}

async function scheduleRetry(): Promise<void> {
  cancelRetry();
  if (stopped) return;

  // Nothing queued means nothing to come back for — let the timer die.
  if ((await outbox.size()) === 0) {
    retryStep = 0;
    return;
  }

  const delay = RETRY_DELAYS_MS[Math.min(retryStep, RETRY_DELAYS_MS.length - 1)]!;
  retryStep += 1;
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
 *  - **426** — keep. The app is too old for the server; the queue sends once
 *    the driver has updated.
 *  - **409** — treated as SUCCESS by the caller, not as a failure: the stop is
 *    already closed, which is the outcome we wanted.
 *  - **Any other 4xx** — permanent. The server has looked at this payload and
 *    will say the same thing forever.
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
 * Give up on an entry that has failed this many times.
 *
 * Nothing retryable is retried forever. The drain is strictly oldest-first —
 * it has to be, or the server rejects a delivery for a job it believes was never
 * picked up — which means one entry that can never succeed blocks every stop
 * behind it. An unreadable file or a shape of failure nobody anticipated would
 * otherwise cost a whole day's proof rather than one stop's.
 *
 * At the capped backoff of a minute, twenty attempts is roughly twenty minutes
 * of genuine trying before anything is abandoned.
 */
const MAX_ATTEMPTS = 20;

/**
 * Upload one queued entry through the ordinary capture endpoint.
 *
 * The same call the online path makes — there is no separate "queued" API. A
 * second code path on the server side is how the offline route ends up subtly
 * different from the one everybody tests.
 */
async function send(entry: PendingUpload): Promise<void> {
  const files = outbox.materialise(entry);

  if (!files) {
    // Not an upload failure — there is nothing left to upload. Thrown as a
    // permanent ApiError so the drain drops it rather than retrying forever.
    throw new ApiError(
      422,
      'FILES_MISSING',
      'The stored images for this proof are no longer on the device.',
    );
  }

  /*
   * A document signature goes on its own, and goes FIRST.
   *
   * It is first because the queue is strictly oldest-first and the screen queues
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
    );
    return;
  }

  await endpoints.captureProof({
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
  });
}

function describeBatch(entry: PendingBatchPickup): string {
  return `batch pickup of ${entry.orders.length} order(s) captured ${entry.queuedAt}`;
}

/**
 * Send one stored batch pickup — the screen's call and the queue's alike.
 *
 * Takes no notice of `armed` or `inFlight`: the Finish & sign screen calls this
 * with its own unarmed, in-flight stash, and the drain with an armed one. Either
 * way it is the stored copy that goes, under the stored idempotency key, so a
 * send by both would still be one batch on the server.
 *
 * Any 2xx removes the entry, even when some orders were refused: the server has
 * answered, and those orders stay at pickup where the driver can sign for them
 * again. The refusals are logged and recorded (`outbox.recordBatchFailures`)
 * rather than dropped in silence. A failure throws with the entry untouched —
 * whether it is kept is the caller's decision, by `isRetryable`.
 *
 * `timeoutMs` is for the screen, which bounds the wait at the dock the way
 * complete.tsx does; the drain leaves it at the upload default.
 */
export async function sendBatchPickupNow(
  entry: PendingBatchPickup,
  options: { timeoutMs?: number } = {},
): Promise<PickupBatchResult> {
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
    },
    entry.idempotencyKey,
    options.timeoutMs ? { timeoutMs: options.timeoutMs } : {},
  );

  /*
   * The server has it; a failed removal must not turn that into an error. Left
   * behind, the entry is adopted at the next start and replays the same key,
   * which the server answers with the same batch.
   */
  try {
    await outbox.remove(entry.id);
  } catch (e) {
    console.warn(
      `[pod] sent ${describeBatch(entry)} but could not remove it from the outbox:`,
      e instanceof Error ? e.message : String(e),
    );
  }

  if (result.failed.length > 0) {
    console.warn(
      `[pod] ${describeBatch(entry)}: ${result.counts.pickedUp} picked up, ` +
        `${result.failed.length} refused — ` +
        result.failed.map((f) => `${f.orderNo ?? f.id}: ${f.message}`).join('; '),
    );
    await outbox.recordBatchFailures(result.failed);
  } else if (__DEV__) {
    console.log(`[pod] sent ${describeBatch(entry)}`);
  }

  onSent?.();
  return result;
}

/** Record that none of a batch's orders were picked up, because the batch itself was dropped. */
function noteBatchDropped(entry: PendingBatchPickup, code: string, message: string): Promise<void> {
  return outbox.recordBatchFailures(
    entry.orders.map((o) => ({ id: o.consignmentId, orderNo: null, code, message })),
  );
}

/**
 * The drain's handling of one batch pickup: the same rules as a proof.
 *
 * Returns to move on to the next entry; throws to stop the pass. There is no
 * "already stored?" check on a 409 here: a batch reports each order's refusal
 * in its 2xx body, so a whole-request 4xx is a refusal of the request itself.
 */
async function drainBatchPickup(entry: PendingBatchPickup): Promise<void> {
  if (entry.attempts >= MAX_ATTEMPTS) {
    await outbox.remove(entry.id);
    await noteBatchDropped(
      entry,
      'GAVE_UP',
      `The pickup could not be sent after ${entry.attempts} attempts.`,
    );
    console.warn(
      `[pod] giving up on ${describeBatch(entry)} after ${entry.attempts} attempts — ` +
        'dropped so the rest of the queue can drain',
    );
    return;
  }

  try {
    await sendBatchPickupNow(entry);
    /*
     * sendBatchPickupNow tolerates a failed removal for the screen's sake; the
     * drain must not peek the same entry straight back and send it again with
     * no attempt counted and no backoff. Left behind, it is a retryable failure.
     */
    if ((await outbox.peek())?.id === entry.id) {
      throw new Error('Sent batch pickup is still in the outbox; retrying later');
    }
  } catch (e) {
    if (!isRetryable(e)) {
      // Permanent: the server will say the same thing forever. See `drain`.
      await outbox.remove(entry.id);
      const message = e instanceof Error ? e.message : String(e);
      await noteBatchDropped(entry, e instanceof ApiError ? e.code : 'REFUSED', message);
      console.warn(`[pod] ${describeBatch(entry)} was refused and has been dropped:`, message);
      return;
    }

    // Counted, then the pass stops — strictly oldest-first, as for proofs.
    await outbox.recordAttempt(entry.id);
    throw e;
  }
}

/** One pass: send everything queued, oldest first, stopping at the first thing that cannot go. */
async function drain(): Promise<void> {
  for (;;) {
    // Sign-out tore the sender down mid-pass: stop before sending the departing
    // driver's proof under whatever session comes next.
    if (stopped) return;

    const entry = await outbox.peek();
    if (!entry) return;

    /*
     * A route's batch pickup holds its place in the order like anything else —
     * a delivery captured after it must not overtake it — but goes through its
     * own endpoint. Same attempt cap, same retryable rule.
     */
    if (outbox.isBatchPickup(entry)) {
      await drainBatchPickup(entry);
      continue;
    }

    if (entry.attempts >= MAX_ATTEMPTS) {
      await outbox.remove(entry.id);
      console.warn(
        `[pod] giving up on ${entry.orderNo} (${entry.leg}) after ${entry.attempts} attempts — ` +
          'dropped so the rest of the queue can drain',
      );
      continue;
    }

    try {
      await send(entry);
      await outbox.remove(entry.id);
      if (__DEV__) console.log(`[pod] sent queued proof for ${entry.orderNo} (${entry.leg})`);
      onSent?.();
    } catch (e) {
      /*
       * A 409 means this stop is already closed — captured on another device, or
       * by an earlier attempt whose response was lost in a way the idempotency
       * key could not cover. The queue's job is done either way.
       */
      /*
       * A 409 means one of two opposite things, and the API gives them the same
       * code — so ask what actually happened rather than guess.
       *
       * "Already captured" means the work is done and the entry should go.
       * "Paperwork at this stop is unsigned" means the proof was REFUSED and is
       * still the only copy in existence; dropping it would destroy a capture
       * the driver believes is safe. Before documents existed only the first was
       * possible, which is why this used to be an unconditional drop.
       *
       * The question is settled by looking: if proof for this leg is stored, it
       * was the first. One extra read, only on a 409, which is rare.
       */
      if (e instanceof ApiError && e.isConflict) {
        const alreadyStored = await endpoints
          .getProofs(entry.consignmentId)
          .then((proofs) => proofs.some((p) => p.leg === entry.leg))
          .catch(() => false);

        if (alreadyStored) {
          await outbox.remove(entry.id);
          if (__DEV__) {
            console.log(`[pod] ${entry.orderNo} was already closed — dropping from queue`);
          }
          onSent?.();
          continue;
        }

        /*
         * Only an entry captured from a scan can get this: the server says the
         * code is not this order's parcel, and it will say so on every retry.
         * Kept, it would hold the whole queue hostage until MAX_ATTEMPTS.
         */
        if (e.code === 'SCAN_MISMATCH') {
          await outbox.remove(entry.id);
          console.warn(
            `[pod] ${entry.orderNo} (${entry.leg}) was refused — scanned code does not ` +
              `match — and has been dropped: ${e.message}`,
          );
          continue;
        }

        console.warn(
          `[pod] ${entry.orderNo} (${entry.leg}) was refused and is NOT stored — keeping it ` +
            `queued: ${e.message}`,
        );
        await outbox.recordAttempt(entry.id);
        throw e;
      }

      if (!isRetryable(e)) {
        /*
         * Dropped rather than retried forever. A poison entry at the head would
         * block every proof behind it, which turns one lost stop into a lost
         * day — strictly worse than losing the one the server has already
         * refused.
         */
        await outbox.remove(entry.id);
        console.warn(
          `[pod] ${entry.orderNo} (${entry.leg}) was refused and has been dropped:`,
          e instanceof Error ? e.message : String(e),
        );
        continue;
      }

      /*
       * Stop the whole pass, do not skip to the next entry.
       *
       * Order is load-bearing: the server will not accept a delivery proof for a
       * job it still believes was never picked up, so sending out of order would
       * manufacture 409s for perfectly good entries. The queue drains strictly
       * oldest-first or not at all.
       *
       * Counted first, so an entry that keeps failing eventually hits
       * MAX_ATTEMPTS and stops holding everything else hostage.
       */
      await outbox.recordAttempt(entry.id);
      throw e;
    }
  }
}

export function flush(): Promise<void> {
  if (env.demo || Platform.OS === 'web') return Promise.resolve();
  // Torn down — a retry timer whose callback was already dispatched must not
  // start a fresh pass after sign-out.
  if (stopped) return Promise.resolve();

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
        `[pod] flush failed, ${await outbox.size()} proof(s) still queued —`,
        e instanceof Error ? e.message : String(e),
      );
    } finally {
      inFlight = null;
      // Whatever happened, come back for anything still queued.
      await scheduleRetry();
    }
  })();

  return inFlight;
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
export function startProofSync(onFlushed?: () => void): () => void {
  if (env.demo || Platform.OS === 'web') return () => undefined;

  onSent = onFlushed ?? null;
  stopped = false;

  /*
   * Adopt orphans before the first drain.
   *
   * An unarmed entry means a screen was uploading it. Nothing can be mid-upload
   * at startup, so every unarmed survivor is a capture whose app died before the
   * request finished — precisely the loss this queue was built to prevent.
   */
  void (async () => {
    const adopted = await outbox.armOrphans();

    /*
     * After arming, so a live entry's images are never mistaken for litter.
     *
     * Sweeps files no entry refers to — what a lost or truncated index leaves
     * behind. Nothing else would ever remove them.
     */
    const swept = await outbox.sweepOrphanFiles();
    if (swept > 0) console.warn(`[pod] removed ${swept} unreferenced file(s) from the outbox`);

    if (stopped) return;

    if (__DEV__) {
      // Counted AFTER arming, or it would report the queue as empty while
      // holding a capture rescued from a killed process.
      const queued = await outbox.size();
      const rescued = adopted > 0 ? ` (${adopted} rescued from a previous run)` : '';
      console.log(`[pod] sync started — ${queued} proof(s) queued${rescued}`);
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

  return () => {
    stopped = true;
    cancelRetry();
    retryStep = 0;
    /*
     * Cleared so a later `startProofSync` is not handed the previous session's
     * promise instead of draining. `inFlight` is module state and outlives this
     * teardown; the pass it refers to stops at its next `stopped` check.
     */
    inFlight = null;
    subscription.remove();
    onSent = null;
  };
}
