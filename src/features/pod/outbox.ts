import AsyncStorage from '@react-native-async-storage/async-storage';
import { Directory, File, Paths } from 'expo-file-system';

import type {
  BatchOrder,
  BulkFailure,
  ManualStatus,
  OrderDocumentKind,
  PodLeg,
  ScanMethod,
  TapFix,
} from '@/api/types';
import type { UploadFile } from './capture';

/**
 * An offline queue for everything a driver does to an order: the steps (Start,
 * Arrived, Start deliveries) and the proof. And for the Start and End of a customer's
 * shift. It began as the proof's alone, which is why the storage names still say so.
 *
 * A courier captures proof in exactly the places a phone has no signal:
 * basements, lifts, metal-clad loading bays. Before this, an upload that failed
 * there left the driver standing at the door with a photo, a signature and no
 * way to close the stop — the one moment in the app with no way forward.
 *
 * Deliberately built as a near-twin of `features/location/buffer.ts`, down to
 * the `exclusive` serialisation. Two queues on one phone with different failure
 * behaviour would be two things to reason about; this way, what is true of the
 * GPS buffer is true here.
 *
 * ## Why the files are copied rather than referenced
 *
 * The picker and the signature pad both write into the CACHE directory, which
 * the OS may reclaim at any time — and is especially likely to under the storage
 * pressure that a queue of unsent photos itself creates. A queued proof whose
 * files had been evicted would fail forever. So the bytes are copied somewhere
 * the OS will not touch before the entry is recorded.
 *
 * ## Why only the file NAME is stored
 *
 * An iOS app's container path changes between installs and restores, so an
 * absolute `file:///var/mobile/Containers/Data/Application/<uuid>/...` URI
 * recorded today can be dead tomorrow while the file itself is perfectly
 * present. Names are stored and resolved against `Paths.document` at the moment
 * of use, which is stable by construction.
 */

const KEY = 'ix.pod.outbox.v1';
const DIR_NAME = 'pod-outbox';

/** What is kept on disk for one unsent proof. */
interface StoredFile {
  /** File NAME only — see the note on iOS container paths above. */
  file: string;
  name: string;
  type: string;
}

/** Why the server would not take an entry. Kept with it, for the driver to read. */
export interface Refusal {
  /** The API's code, or FILES_MISSING / GAVE_UP from this phone. */
  code: string;
  /** Shown to the driver as it came. */
  message: string;
  at: string;
}

/**
 * One tap on Start or Arrived, for one order or for a whole route's pickup.
 *
 * In the same queue as the proofs, because the server takes a job's steps in order
 * only: the proof behind an Arrived is refused until that Arrived has landed.
 */
export interface PendingStep {
  kind: 'step';
  id: string;
  status: ManualStatus;
  orders: StepOrder[];
  /** When the driver tapped, and where. Never changed by a retry. */
  occurredAt: string;
  fix?: TapFix;
  queuedAt: string;
  /** Always true: no screen sends a step itself. */
  armed: boolean;
  /** See `PendingProof.tries`. */
  tries?: number;
  /** See `PendingProof.refused`. */
  refused?: Refusal;
}

/**
 * Start or End of a shift at a customer who pays by the hour.
 *
 * Never counted, and never kept once refused: it waits until the server answers, and any
 * answer about it is final (`onShiftFailure` in sync.ts).
 */
export interface PendingShiftStep {
  kind: 'shift-step';
  id: string;
  shiftId: string;
  /** To name it in a message when the shift has left the phone. */
  customer: string;
  step: 'start' | 'end';
  /** When the driver tapped. Somebody is paid by it, so nothing ever changes it. */
  occurredAt: string;
  /** Added a moment after the tap, when the phone knows where it is. */
  fix?: TapFix;
  queuedAt: string;
  armed: boolean;
  tries?: undefined;
  refused?: undefined;
}

/** The number is kept so the queue can name an order that has left the phone's lists. */
export interface StepOrder {
  consignmentId: string;
  orderNo: string;
}

/** When and where a capture was made. Absent on entries written by builds before 1.2.0. */
interface Taken {
  occurredAt?: string;
  fix?: TapFix;
}

/**
 * A document signature captured at a stop, waiting to go.
 *
 * In the SAME queue as the proof deliberately. The server refuses proof for a
 * stop whose paperwork is unsigned, so a signature must land before the proof
 * for that stop — and an order's entries go strictly oldest-first, which is
 * exactly that guarantee. Two queues would have no ordering between them at all,
 * and the proof would arrive first often enough to matter.
 */
export interface PendingDocSignature extends Taken {
  kind: 'doc-signature';
  id: string;
  consignmentId: string;
  orderNo: string;
  leg: PodLeg;
  /** Which document — the server takes a slug built from this. */
  document: OrderDocumentKind;
  /** Server-supplied wording, kept so the queue can name it without a fetch. */
  label: string;
  signature: StoredFile;
  /** Printed beside the signature. Absent on entries queued by older builds. */
  signerName?: string | null;
  queuedAt: string;
  armed: boolean;
  /** See `PendingProof.tries`. */
  tries?: number;
  /** See `PendingProof.refused`. */
  refused?: Refusal;
}

export interface PendingProof extends Taken {
  /**
   * Discriminates the two things this queue carries. Absent on entries written
   * before document signing existed, which are all proofs — hence optional.
   */
  kind?: 'proof';
  id: string;
  consignmentId: string;
  /**
   * The order's main number (see `features/tasks/orderNumber`). Carried for display:
   * the queue is shown before the task list can be fetched.
   */
  orderNo: string;
  leg: PodLeg;
  photo: StoredFile;
  signature: StoredFile;
  signedByName: string;
  itemCount: number;
  note?: string;
  /**
   * The parcel barcode the driver scanned (or typed) to open this stop, and how.
   *
   * Present only when the capture screen was opened from a scan — every other
   * entry, including all written before scanning existed, has neither and is
   * sent exactly as before. `scanMethod` is only ever stored beside a code: the
   * server refuses a method on its own.
   */
  scanCode?: string;
  scanMethod?: ScanMethod;
  /**
   * Minted when the driver opened the screen, and persisted WITH the entry.
   *
   * This is what makes the whole queue safe to retry. A replay of the same key
   * returns the stored proof with 200 rather than "already captured" with 409,
   * so an upload whose response was lost — the normal outcome on one bar — does
   * not become a stuck entry.
   */
  idempotencyKey: string;
  queuedAt: string;
  /**
   * False only on an entry written by a build before 1.2.0 whose screen was still
   * uploading it when the app died. `armOrphans` adopts those at startup. Since then
   * every entry is the queue's from the moment it is written.
   */
  armed: boolean;
  /**
   * Failed sends that count (see `countsAsTry`), absent until the first. Bounds how long one bad
   * entry can block the queue. Not `attempts`: older builds left entries under that name whose
   * count includes every try without signal.
   */
  tries?: number;
  /**
   * Set when the server refused this entry. It is then nobody's to send: the queue
   * goes on without it, and it stays on the phone, files and all, until the driver
   * tries it again or deletes it. Absent on everything still on its way.
   */
  refused?: Refusal;
}

/**
 * One signature and one photo covering every order loaded at a route's pickup.
 *
 * Sent as ONE request (`endpoints.pickupBatch`); the server gives each order its
 * own proof row. In the same queue as single proofs for the same reason document
 * signatures are: an order's entries go oldest-first, so a delivery captured later
 * can never overtake the pickup it depends on.
 *
 * Not part of `PendingUpload`: it has no `consignmentId` and no `leg` of its own.
 * Ask `orderIdsOf` which orders it is about.
 *
 * The files are stored by NAME, like every other entry — see the note on iOS
 * container paths at the top of this file — and resolved by `materialise`.
 */
export interface PendingBatchPickup extends Taken {
  kind: 'batch-pickup';
  id: string;
  /** Minted when the driver opened Finish & sign; the server derives the batch id from it. */
  idempotencyKey: string;
  photo: StoredFile;
  signature: StoredFile;
  signedByName: string;
  note?: string;
  orders: BatchOrder[];
  queuedAt: string;
  /** See `PendingProof.armed`. */
  armed: boolean;
  /** See `PendingProof.tries`. */
  tries?: number;
  /** See `PendingProof.refused`. After a partial refusal `orders` holds only the refused ones. */
  refused?: Refusal;
}

/** What the per-stop readers see: proofs and document signatures. */
export type PendingUpload = PendingProof | PendingDocSignature;

/** Anything the outbox carries. Drained oldest-first per order, whatever the kind. */
export type OutboxEntry = PendingUpload | PendingBatchPickup | PendingStep | PendingShiftStep;

/** An entry the server would not take. */
export type RefusedEntry = OutboxEntry & { refused: Refusal };

/** Narrowing helper: entries written before document signing have no `kind`. */
export function isProof(entry: OutboxEntry): entry is PendingProof {
  return entry.kind === undefined || entry.kind === 'proof';
}

export function isBatchPickup(entry: OutboxEntry): entry is PendingBatchPickup {
  return entry.kind === 'batch-pickup';
}

export function isDocSignature(entry: OutboxEntry): entry is PendingDocSignature {
  return entry.kind === 'doc-signature';
}

export function isStep(entry: OutboxEntry): entry is PendingStep {
  return entry.kind === 'step';
}

export function isShiftStep(entry: OutboxEntry): entry is PendingShiftStep {
  return entry.kind === 'shift-step';
}

/** On its way: handed to the queue, and not refused by the server. */
export function isWaiting(entry: OutboxEntry): boolean {
  return entry.armed && !entry.refused;
}

/* ------------------------------------------------------------------ storage */

function outboxDir(): Directory {
  return new Directory(Paths.document, DIR_NAME);
}

/**
 * The camera and the signature pad write to the cache, and the phone had already cleared it.
 * Not a lack of space, and only taking it again helps.
 */
export class FileGoneError extends Error {
  readonly file: 'photo' | 'signature';

  constructor(file: 'photo' | 'signature') {
    super(`The ${file} is not on this phone any more.`);
    this.name = 'FileGoneError';
    this.file = file;
  }
}

/** Copy one capture out of the cache. */
async function keep(uri: string, destination: File, what: 'photo' | 'signature'): Promise<void> {
  if (destination.exists) destination.delete();
  const source = new File(uri);
  try {
    await source.copy(destination);
  } catch (e) {
    if (!source.exists) throw new FileGoneError(what);
    throw e;
  }
}

/** Resolve a stored name back to a real file, against today's container path. */
function resolve(stored: StoredFile): File {
  return new File(outboxDir(), stored.file);
}

async function readAll(): Promise<OutboxEntry[]> {
  try {
    const raw = await AsyncStorage.getItem(KEY);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? (parsed as OutboxEntry[]) : [];
  } catch (e) {
    /*
     * A truncated write (process killed mid-save) costs the queue rather than
     * every subsequent flush. Returning [] is the only option — the index is the
     * only record of what those files were for, so unparseable means
     * unrecoverable.
     *
     * Logged at warn, NOT behind __DEV__. The next write persists this empty
     * array, so this is the moment a driver's unsent proof is destroyed, and it
     * must not be the one event in the feature that happens in silence.
     * `sweepOrphanFiles` then clears the images it stranded.
     */
    console.warn(
      '[pod] outbox index unreadable — queued proof has been lost:',
      e instanceof Error ? e.message : String(e),
    );
    return [];
  }
}

async function writeAll(entries: OutboxEntry[]): Promise<void> {
  if (entries.length === 0) await AsyncStorage.removeItem(KEY);
  else await AsyncStorage.setItem(KEY, JSON.stringify(entries));
  publish(entries);
}

/* ----------------------------------------------------- what the screens see */

/**
 * The queue as last written, held in memory so a tap shows on the screen at once.
 *
 * Empty until the first read, which `startProofSync` makes when the app opens.
 */
let current: readonly OutboxEntry[] = [];
const listeners = new Set<() => void>();

function publish(entries: readonly OutboxEntry[]): void {
  current = entries;
  for (const listener of [...listeners]) listener();
}

/** For `useSyncExternalStore`: the same array until the queue changes. */
export function snapshot(): readonly OutboxEntry[] {
  return current;
}

export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/**
 * Every access runs one at a time — see the long note in
 * `features/location/buffer.ts` for what this prevents. The same read-modify-
 * write hazard applies: a flush that commits while a capture is enqueueing
 * would write back an array that never contained the new entry.
 */
let tail: Promise<unknown> = Promise.resolve();

function exclusive<T>(operation: () => Promise<T>): Promise<T> {
  const result = tail.then(operation, operation);
  tail = result.catch(() => undefined);
  return result;
}

/** The stored files an entry owns: two for a proof or a batch pickup, one for a signature, none for a step. */
function filesOf(entry: OutboxEntry): StoredFile[] {
  if (isStep(entry) || isShiftStep(entry)) return [];
  return isProof(entry) || isBatchPickup(entry)
    ? [entry.photo, entry.signature]
    : [entry.signature];
}

/**
 * The orders an entry is about: several for a batch pickup or a route's step, one for anything else.
 * A customer's shift stands in for an order, so that its End never overtakes its Start.
 */
export function orderIdsOf(entry: OutboxEntry): string[] {
  if (isShiftStep(entry)) return [`shift:${entry.shiftId}`];
  return isBatchPickup(entry) || isStep(entry)
    ? entry.orders.map((o) => o.consignmentId)
    : [entry.consignmentId];
}

/** Whether both are the proof of one and the same stop, for at least one order. */
function provesSameStop(a: OutboxEntry, b: OutboxEntry): boolean {
  const legOf = (e: OutboxEntry) => (isBatchPickup(e) ? 'PICKUP' : isProof(e) ? e.leg : null);
  if (legOf(a) === null || legOf(a) !== legOf(b)) return false;
  const orders = new Set(orderIdsOf(a));
  return orderIdsOf(b).some((id) => orders.has(id));
}

/** Best-effort removal of an entry's files. A leftover image is harmless. */
function discard(entry: OutboxEntry): void {
  for (const stored of filesOf(entry)) {
    try {
      const file = resolve(stored);
      if (file.exists) file.delete();
    } catch {
      // The directory may already be gone, or the file already removed. Neither
      // is worth failing a commit over.
    }
  }
}

/* ------------------------------------------------------------------- queue */

/**
 * Save a step. Resolves once it is on the phone's storage, which is what makes it
 * safe to move the screen on; rejects when the phone could not store it.
 */
export function enqueueStep(
  input: Pick<PendingStep, 'status' | 'orders' | 'occurredAt' | 'fix'>,
): Promise<void> {
  // An entry about no order could never be sent, so it would wait for ever.
  if (input.orders.length === 0) return Promise.resolve();
  return exclusive(async () => {
    const entry: PendingStep = {
      kind: 'step',
      id: `step-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      status: input.status,
      orders: input.orders.map(({ consignmentId, orderNo }) => ({ consignmentId, orderNo })),
      occurredAt: input.occurredAt,
      ...(input.fix ? { fix: input.fix } : {}),
      queuedAt: new Date().toISOString(),
      armed: true,
    };
    await writeAll([...(await readAll()), entry]);
  });
}

/** Save Start or End. Resolves with its id once it is on the phone's storage, like `enqueueStep`. */
export function enqueueShiftStep(
  input: Pick<PendingShiftStep, 'shiftId' | 'customer' | 'step' | 'occurredAt'>,
): Promise<string> {
  return exclusive(async () => {
    const entry: PendingShiftStep = {
      kind: 'shift-step',
      id: `shift-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      shiftId: input.shiftId,
      customer: input.customer,
      step: input.step,
      occurredAt: input.occurredAt,
      queuedAt: new Date().toISOString(),
      armed: true,
    };
    await writeAll([...(await readAll()), entry]);
    return entry.id;
  });
}

/** Say where a Start or End was tapped. It may be on its way already: then this changes nothing. */
export function addFix(id: string, fix: TapFix): Promise<void> {
  return exclusive(async () => {
    await writeAll(
      (await readAll()).map((e) => (e.id === id && isShiftStep(e) ? { ...e, fix } : e)),
    );
  });
}

export interface QueueProofInput extends Taken {
  occurredAt: string;
  consignmentId: string;
  orderNo: string;
  leg: PodLeg;
  photo: UploadFile;
  signature: UploadFile;
  signedByName: string;
  itemCount: number;
  note?: string;
  idempotencyKey: string;
  /** Only when the screen was opened from a scan; see `PendingProof.scanCode`. */
  scanCode?: string;
  scanMethod?: ScanMethod;
}

/** Queue a document signature, to go out ahead of the proof for the same stop. */
export function enqueueDocSignature(input: {
  consignmentId: string;
  orderNo: string;
  leg: PodLeg;
  document: OrderDocumentKind;
  label: string;
  signature: UploadFile;
  signerName?: string | null;
  occurredAt: string;
}): Promise<string> {
  return exclusive(async () => {
    const dir = outboxDir();
    if (!dir.exists) dir.create({ intermediates: true });

    const stamp =
      `${input.consignmentId}-${input.leg}-${input.document}-${Date.now()}-` +
      Math.random().toString(36).slice(2, 8);

    const ext = input.signature.name.split('.').pop()?.toLowerCase() ?? 'png';
    const filename = `${stamp}-docsig.${ext}`;
    await keep(input.signature.uri, new File(dir, filename), 'signature');

    const entry: PendingDocSignature = {
      kind: 'doc-signature',
      id: `${stamp}-${Math.random().toString(36).slice(2, 8)}`,
      consignmentId: input.consignmentId,
      orderNo: input.orderNo,
      leg: input.leg,
      document: input.document,
      label: input.label,
      signature: { file: filename, name: input.signature.name, type: input.signature.type },
      signerName: input.signerName ?? null,
      occurredAt: input.occurredAt,
      queuedAt: new Date().toISOString(),
      armed: true,
    };

    await writeAll([...(await readAll()), entry]);
    if (__DEV__) console.log(`[pod] queued ${entry.label} signature for ${entry.orderNo}`);
    return entry.id;
  });
}

/**
 * Take a capture off the cache and into the queue.
 *
 * The copy happens BEFORE the entry is recorded, so a failure here leaves
 * nothing queued rather than an entry pointing at files that were never
 * written. The caller is then free to discard the originals.
 */
export function enqueue(input: QueueProofInput): Promise<string> {
  return exclusive(async () => {
    const dir = outboxDir();
    if (!dir.exists) dir.create({ intermediates: true });

    /*
     * The random tail is load-bearing, not decoration.
     *
     * Without it two captures of the same consignment and leg in the same
     * millisecond produce the same two filenames, so the second overwrites the
     * first's bytes and removing either entry deletes the other's files. The
     * screen's double-tap guard reads `busy` from a state closure, so two taps
     * inside one tick both get through — this is the backstop for that.
     */
    const stamp =
      `${input.consignmentId}-${input.leg}-${Date.now()}-` + Math.random().toString(36).slice(2, 8);

    const store = async (
      source: UploadFile,
      kind: 'photo' | 'signature',
    ): Promise<StoredFile> => {
      // The extension matters: the server reads the filename's type as well as
      // sniffing the bytes, and a name without one is treated as a plain field.
      const ext = source.name.split('.').pop()?.toLowerCase() ?? 'jpg';
      const filename = `${stamp}-${kind}.${ext}`;
      await keep(source.uri, new File(dir, filename), kind);

      return { file: filename, name: source.name, type: source.type };
    };

    /*
     * Both files or neither.
     *
     * The photo copies first; if the signature then fails — no space, a source
     * file already reclaimed — the photo is already sitting in the documents
     * directory with no index entry to reference it, and nothing in this module
     * ever revisits files it has no entry for. Unwinding keeps a failed capture
     * from leaving megabytes behind on every attempt.
     */
    let photo: StoredFile;
    let signature: StoredFile;
    try {
      photo = await store(input.photo, 'photo');
      signature = await store(input.signature, 'signature');
    } catch (copyError) {
      for (const name of [`${stamp}-photo`, `${stamp}-signature`]) {
        for (const candidate of dir.list()) {
          if (candidate instanceof File && candidate.name.startsWith(name)) {
            try {
              candidate.delete();
            } catch {
              // Nothing further to try; the sweep at startup will find it.
            }
          }
        }
      }
      throw copyError;
    }

    const entry: PendingUpload = {
      id: `${stamp}-${Math.random().toString(36).slice(2, 8)}`,
      consignmentId: input.consignmentId,
      orderNo: input.orderNo,
      leg: input.leg,
      photo,
      signature,
      signedByName: input.signedByName,
      itemCount: input.itemCount,
      note: input.note,
      idempotencyKey: input.idempotencyKey,
      // Written only when there is a code, so an entry captured without a scan
      // is stored exactly as it always was.
      ...(input.scanCode
        ? {
            scanCode: input.scanCode,
            ...(input.scanMethod ? { scanMethod: input.scanMethod } : {}),
          }
        : {}),
      occurredAt: input.occurredAt,
      fix: input.fix,
      queuedAt: new Date().toISOString(),
      armed: true,
    };

    /*
     * Nothing is ever dropped to make room. A full disk fails the copy above, and
     * the screen says so while the driver is still at the door.
     */
    const kept = await readAll();
    await writeAll([...kept, entry]);

    if (__DEV__) {
      console.log(
        `[pod] saved ${entry.orderNo} (${entry.leg}) — ${kept.length + 1} in the outbox`,
      );
    }

    return entry.id;
  });
}

export interface QueueBatchPickupInput extends Taken {
  occurredAt: string;
  idempotencyKey: string;
  photoUri: string;
  signatureUri: string;
  signedByName: string;
  note?: string;
  orders: BatchOrder[];
}

/** The extension of a file URI, if it has a plausible one. */
function extensionOf(uri: string): string | null {
  const last = uri.split(/[?#]/)[0]?.split('/').pop() ?? '';
  const match = /\.([a-z0-9]{2,5})$/i.exec(last);
  return match?.[1] ? match[1].toLowerCase() : null;
}

function mimeFor(ext: string): string {
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg';
  return `image/${ext}`;
}

/**
 * Take a route's batch pickup off the cache and into the queue.
 *
 * The same rules as `enqueue`: the bytes are copied into the durable outbox
 * folder BEFORE the entry is recorded, both files or neither.
 */
export function enqueueBatchPickup(input: QueueBatchPickupInput): Promise<string> {
  return exclusive(async () => {
    const dir = outboxDir();
    if (!dir.exists) dir.create({ intermediates: true });

    // The random tail does the same job as in `enqueue`: two captures in one
    // millisecond must not share filenames.
    const stamp = `batch-${Date.now()}-` + Math.random().toString(36).slice(2, 8);

    const store = async (
      uri: string,
      kind: 'photo' | 'signature',
      fallbackExt: string,
    ): Promise<StoredFile> => {
      // The extension matters: the server reads the filename's type as well as
      // sniffing the bytes, and the sender passes this copy's URI on as-is.
      const ext = extensionOf(uri) ?? fallbackExt;
      const filename = `${stamp}-${kind}.${ext}`;
      await keep(uri, new File(dir, filename), kind);

      return { file: filename, name: `${kind}.${ext}`, type: mimeFor(ext) };
    };

    let photo: StoredFile;
    let signature: StoredFile;
    try {
      photo = await store(input.photoUri, 'photo', 'jpg');
      signature = await store(input.signatureUri, 'signature', 'png');
    } catch (copyError) {
      // Both files or neither — see `enqueue`.
      for (const candidate of dir.list()) {
        if (candidate instanceof File && candidate.name.startsWith(`${stamp}-`)) {
          try {
            candidate.delete();
          } catch {
            // Nothing further to try; the sweep at startup will find it.
          }
        }
      }
      throw copyError;
    }

    const entry: PendingBatchPickup = {
      kind: 'batch-pickup',
      id: `${stamp}-${Math.random().toString(36).slice(2, 8)}`,
      idempotencyKey: input.idempotencyKey,
      photo,
      signature,
      signedByName: input.signedByName,
      ...(input.note ? { note: input.note } : {}),
      orders: input.orders,
      occurredAt: input.occurredAt,
      fix: input.fix,
      queuedAt: new Date().toISOString(),
      armed: true,
    };

    await writeAll([...(await readAll()), entry]);

    if (__DEV__) {
      console.log(`[pod] saved batch pickup of ${entry.orders.length} order(s)`);
    }

    return entry.id;
  });
}

/**
 * Turn a queued entry back into something uploadable.
 *
 * Path resolution lives here rather than in the sender, so that the iOS
 * container-path rule has exactly one place it can be got wrong. Returns null
 * when either file has gone — which is not a transient condition and must not be
 * retried: the bytes are not coming back, and an entry that can never be sent
 * would sit at the head of the queue blocking every stop behind it.
 */
export function materialise(
  entry: PendingUpload | PendingBatchPickup,
): { photo?: UploadFile; signature: UploadFile } | null {
  const asUpload = (stored: StoredFile): UploadFile | null => {
    const file = resolve(stored);
    return file.exists ? { uri: file.uri, name: stored.name, type: stored.type } : null;
  };

  const signature = asUpload(entry.signature);
  if (!signature) return null;

  // A document signature travels alone; a proof or a batch pickup carries a photo too.
  if (!isProof(entry) && !isBatchPickup(entry)) return { signature };

  const photo = asUpload(entry.photo);
  return photo ? { photo, signature } : null;
}

/**
 * Adopt what a build before 1.2.0 left unarmed when it died mid-upload.
 *
 * Also the first read after the app opens, so it publishes what is waiting.
 */
export function armOrphans(): Promise<number> {
  return exclusive(async () => {
    const all = await readAll();
    const orphans = all.filter((e) => !e.armed).length;
    if (orphans > 0) await writeAll(all.map((e) => ({ ...e, armed: true })));
    else publish(all);
    return orphans;
  });
}

/**
 * Delete images in the outbox directory that no entry refers to.
 *
 * They arise when the index is lost or truncated — the files survive, the record
 * of what they were does not — and nothing else would ever remove them. Run at
 * startup, after orphans are adopted so a live entry's files are never swept.
 */
export function sweepOrphanFiles(): Promise<number> {
  return exclusive(async () => {
    const dir = outboxDir();
    if (!dir.exists) return 0;

    const referenced = new Set((await readAll()).flatMap((e) => filesOf(e).map((f) => f.file)));

    let removed = 0;
    for (const item of dir.list()) {
      if (!(item instanceof File) || referenced.has(item.name)) continue;
      try {
        item.delete();
        removed += 1;
      } catch {
        // Locked or already gone; the next startup tries again.
      }
    }
    return removed;
  });
}

/** Count a failed send against an entry. Resolves to how many it has now. */
export function recordAttempt(id: string): Promise<number> {
  return exclusive(async () => {
    let tries = 0;
    const next = (await readAll()).map((e) => {
      if (e.id !== id || isShiftStep(e)) return e;
      tries = (e.tries ?? 0) + 1;
      return { ...e, tries };
    });
    await writeAll(next);
    return tries;
  });
}

/**
 * Keep an entry the server refused, with the reason, instead of sending it again.
 *
 * `onlyOrders` is for a batch pickup the server took in part: the entry keeps the
 * orders it refused, and one signature and photo still cover them. An id that is
 * gone (a sign-out cleared the queue meanwhile) is left alone.
 */
export function markRefused(
  id: string,
  reason: Omit<Refusal, 'at'>,
  onlyOrders?: ReadonlySet<string>,
): Promise<void> {
  return exclusive(async () => {
    const refused: Refusal = { ...reason, at: new Date().toISOString() };
    await writeAll(
      (await readAll()).map((e) => {
        if (e.id !== id || isShiftStep(e)) return e;
        if (onlyOrders && isBatchPickup(e)) {
          return { ...e, orders: e.orders.filter((o) => onlyOrders.has(o.consignmentId)), refused };
        }
        return { ...e, refused };
      }),
    );
  });
}

/**
 * Take the orders one send was about out of a step, and drop it when none is left.
 *
 * What the server refused stays, as an entry of its own: the orders still held back
 * (see `nextToSend`) keep the first one waiting, with a clean count.
 */
export function settleStep(
  id: string,
  sent: ReadonlySet<string>,
  refusedOrders: ReadonlySet<string>,
  reason?: Omit<Refusal, 'at'>,
): Promise<void> {
  return exclusive(async () => {
    await writeAll(
      (await readAll()).flatMap((e) => {
        if (e.id !== id || !isStep(e)) return [e];
        const held = e.orders.filter((o) => !sent.has(o.consignmentId));
        const refused = e.orders.filter((o) => refusedOrders.has(o.consignmentId));
        return [
          ...(reason && refused.length > 0
            ? [
                {
                  ...e,
                  id: `${e.id}-refused-${Date.now()}`,
                  orders: refused,
                  refused: { ...reason, at: new Date().toISOString() },
                },
              ]
            : []),
          ...(held.length > 0 ? [{ ...e, orders: held, tries: undefined }] : []),
        ];
      }),
    );
  });
}

/**
 * What the driver has to look at, oldest first: the "Needs attention" rows on the More tab.
 *
 * A step refused behind something of the same order that was refused before it is left
 * out. It fails for that reason, and Try again on the first releases both.
 */
export function needsAttention(entries: readonly OutboxEntry[]): RefusedEntry[] {
  const seen = new Set<string>();
  return entries.filter((e): e is RefusedEntry => {
    if (!e.refused) return false;
    const ids = orderIdsOf(e);
    const follows = isStep(e) && ids.every((id) => seen.has(id));
    for (const id of ids) seen.add(id);
    return !follows;
  });
}

/**
 * Put a refused entry back in the queue, in its old place and with a clean count.
 *
 * Together with anything else refused for the same order: a proof is refused while
 * the signature on its paperwork is missing, and that signature may be the entry
 * beside it. In their old places, the signature goes first.
 *
 * But not a proof while a newer one of the same stop is on its way. The server counts the
 * first it gets, and that has to be the one from the present visit.
 */
export function retryRefused(id: string): Promise<void> {
  return exclusive(async () => {
    const all = await readAll();
    const chosen = all.find((e) => e.id === id);
    if (!chosen) return;

    const orders = new Set(orderIdsOf(chosen));
    const newerGoes = (old: OutboxEntry, at: number) =>
      all.slice(at + 1).some((e) => (e === chosen || isWaiting(e)) && provesSameStop(old, e));

    await writeAll(
      all.map((e, at) => {
        if (!e.refused || !orderIdsOf(e).some((o) => orders.has(o))) return e;
        if (!newerGoes(e, at)) return { ...e, refused: undefined, tries: 0 };
        const message = 'A newer proof of this stop is waiting to be sent, and it goes first.';
        return e === chosen ? { ...e, refused: { ...e.refused, message } } : e;
      }),
    );
  });
}

/** Everything still to send, oldest first. Nothing is removed until its send succeeds. */
export function waiting(): Promise<OutboxEntry[]> {
  return exclusive(async () => (await readAll()).filter(isWaiting));
}

/** Drop one entry and its files — only once the server has it, or the driver chose to delete it. */
export function remove(id: string): Promise<void> {
  return exclusive(async () => {
    const all = await readAll();
    const entry = all.find((e) => e.id === id);
    // The files last. An entry left behind by a write that failed is sent once more and settles
    // under its key; without its files it would be reported to the driver as lost.
    await writeAll(all.filter((e) => e.id !== id));
    if (entry) discard(entry);
  });
}

/** How many entries are waiting, whatever the kind: the retry timer runs for as long as there are any. */
export function size(): Promise<number> {
  return exclusive(async () => (await readAll()).filter(isWaiting).length);
}

/* ------------------------------------------------- batch pickup refusals */

/**
 * Orders a batch pickup did NOT pick up, kept where they can be found again.
 *
 * A batch is removed from the queue on any 2xx, even when some of its orders
 * were refused — the server has answered, and resending would only be refused
 * again. Those orders stay at the pickup on the server; this is the record of
 * why, so a refusal that happened in the background is not silently lost.
 * Also written when the sender drops a whole batch it can never send.
 *
 * Its own key, so nothing about the queue's index changes. Bounded, newest kept.
 */
const FAILURES_KEY = 'ix.pod.batchFailures.v1';
const MAX_FAILURE_NOTES = 50;

export interface BatchFailureNote extends BulkFailure {
  /** When the refusal was recorded on this phone. */
  at: string;
}

async function readFailureNotes(): Promise<BatchFailureNote[]> {
  try {
    const raw = await AsyncStorage.getItem(FAILURES_KEY);
    const parsed: unknown = raw ? JSON.parse(raw) : [];
    return Array.isArray(parsed) ? (parsed as BatchFailureNote[]) : [];
  } catch {
    return [];
  }
}

/** Never rejects: a note that cannot be written must not turn a send into a failure. */
export function recordBatchFailures(failures: BulkFailure[]): Promise<void> {
  if (failures.length === 0) return Promise.resolve();
  return exclusive(async () => {
    try {
      const at = new Date().toISOString();
      const next = [...(await readFailureNotes()), ...failures.map((f) => ({ ...f, at }))].slice(
        -MAX_FAILURE_NOTES,
      );
      await AsyncStorage.setItem(FAILURES_KEY, JSON.stringify(next));
    } catch (e) {
      console.warn(
        '[pod] could not record batch pickup refusals:',
        e instanceof Error ? e.message : String(e),
      );
    }
  });
}

/** Every recorded refusal, oldest first. */
export function batchFailures(): Promise<BatchFailureNote[]> {
  return exclusive(readFailureNotes);
}

/** Wipe the queue. Called on sign-out: the next driver must not send this one's proof. */
export function clear(): Promise<void> {
  return exclusive(async () => {
    for (const entry of await readAll()) discard(entry);
    await writeAll([]);
    // The departing driver's refusals are not the next one's business either.
    await AsyncStorage.removeItem(FAILURES_KEY);
  });
}
