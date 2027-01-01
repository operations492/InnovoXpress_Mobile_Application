import { File as FsFile } from 'expo-file-system';
import { Platform } from 'react-native';
import { api, ApiError } from './client';
import { env } from '@/lib/env';
import { demoApi } from '@/features/demo/demoApi';
import { DOCUMENT_SLUG } from './types';
import type { UploadFile } from '@/features/pod/capture';
import type {
  BatchOrder,
  ChatAttachmentLinks,
  ChatConversationsResponse,
  ChatMessage,
  ChatMessagesPage,
  DriverHistoryPage,
  DriverRoute,
  DriverShift,
  DriverTasksResponse,
  LocationPing,
  ManualStatus,
  Me,
  MyCustomerShifts,
  OrderChat,
  OrderDocumentKind,
  PickupBatchResult,
  PodLeg,
  Proof,
  ScanMethod,
  ShiftResponse,
  ShiftTapAnswer,
  StatusBulkResult,
  StopDocuments,
  TapFix,
  TaskDetail,
} from './types';

/**
 * Every driver-reachable route on the InnovoXpress API, and nothing else.
 *
 * The console's endpoints (`GET /consignments`, `/reference`, `/map`, `/chat`)
 * are operator+ and answer 403 to a driver token, so they are deliberately
 * absent rather than present and broken.
 *
 * This is also the single seam where demo mode diverts to fixtures. Putting it
 * here rather than in the query hooks means the screens, the cache keys and the
 * error handling are identical in both modes — so what you review in demo is
 * what runs against the real server.
 */

/** Who am I — and, for a driver, the roster row behind the login. */
export const getMe = (): Promise<Me> =>
  env.demo
    ? demoApi.getMe()
    : // The zone sits BESIDE `user` in the response, not inside it, so carry it over.
      api
        .get<{
          user: Me;
          timeZone?: string | null;
          arrivalRadiusM?: number | null;
          orderChat?: boolean;
        }>('/api/auth/me')
        .then((r) => ({
          ...r.user,
          timeZone: r.timeZone ?? r.user.timeZone ?? null,
          arrivalRadiusM: r.arrivalRadiusM ?? r.user.arrivalRadiusM ?? null,
          orderChat: r.orderChat ?? false,
        }));

/**
 * The run in front of me — everything not yet delivered.
 *
 * Deliberately NOT paged. A driver's live work is a handful of jobs, and it is
 * polled every 45 seconds; splitting something that small into pages would add
 * round trips to save nothing. It is bounded by the nature of a shift, which is
 * what makes fetching it whole safe.
 *
 * History is the opposite and lives in `getMyHistory` below.
 */
export const getMyTasks = (includeDelivered = false): Promise<DriverTasksResponse> =>
  env.demo
    ? demoApi.getMyTasks(includeDelivered)
    : api.get<DriverTasksResponse>(
        includeDelivered
          ? '/api/drivers/me/consignments?includeDelivered=true'
          : '/api/drivers/me/consignments?scope=live',
      );

/**
 * Delivered jobs, one page at a time, newest first.
 *
 * This is the slice that grows for as long as the driver works here, so it is
 * the only one that is paged — and the only one that is never polled. The
 * server orders it, because a client holding page 3 can only sort the rows in
 * its hand.
 */
export const getMyHistory = (page: number, pageSize = 20): Promise<DriverHistoryPage> =>
  env.demo
    ? demoApi.getMyHistory(page, pageSize)
    : api.get<DriverHistoryPage>(
        `/api/drivers/me/consignments?scope=delivered&page=${page}&pageSize=${pageSize}`,
      );

/**
 * One job in full — coordinates, barcodes, timeline.
 *
 * The list endpoint omits all three, so the map, the item barcodes and the
 * history strip come from here. Guarded by `allowOperatorOrAssignedDriver`,
 * which answers 403 both for "not yours" and "does not exist".
 */
export const getTask = (id: string): Promise<TaskDetail> =>
  env.demo ? demoApi.getTask(id) : api.get<TaskDetail>(`/api/consignments/${id}`);

/**
 * Move a job along one manual step.
 *
 * Only the four travelling/arrived edges are accepted — PICKED_UP and DELIVERED
 * are rejected by the request schema because they require proof.
 */
export const changeStatus = (
  id: string,
  status: ManualStatus,
  note?: string,
): Promise<TaskDetail> =>
  env.demo
    ? demoApi.changeStatus(id, status, note)
    : api.patch<TaskDetail>(`/api/consignments/${id}/status`, {
        status,
        ...(note ? { note } : {}),
      });

/* ----------------------------------------------------------------- route */

/**
 * Every route dispatch SENT me: the unfinished ones first, then today's finished
 * ones, each with all of its stops.
 *
 * An empty list is the normal answer, not an error. The server never calls Google
 * for this read, so it is safe to poll. Demo mode has no routes.
 *
 * `/api/routes/me` answers one route only and stays for builds before 1.2.0.
 */
export const getMyRoutes = (): Promise<DriverRoute[]> =>
  env.demo
    ? Promise.resolve([])
    : api.get<{ data: DriverRoute[] }>('/api/routes/mine').then((r) => r.data ?? []);

/**
 * Move several of my jobs along the same manual step at once — "Start route",
 * "Arrived at pickup", "Start deliveries".
 *
 * Same four targets as `changeStatus`, and ownership is checked per order on
 * the server. Partial success is a 200: read `failed`, do not catch it.
 *
 * `tap` says when and where the driver tapped, for a step the queue sends. With it, a
 * step that is already done is answered in `alreadyDone` instead of refused.
 */
export const statusBulk = (
  consignmentIds: string[],
  status: ManualStatus,
  tap: { occurredAt?: string; fix?: TapFix } = {},
): Promise<StatusBulkResult> => {
  if (env.demo) {
    return Promise.reject(
      new Error('Route steps need the live server — not available in demo mode.'),
    );
  }
  // The body is .strict() on the server, so nothing but these four keys.
  return api.post<StatusBulkResult>('/api/consignments/status-bulk', {
    consignmentIds,
    status,
    ...(tap.occurredAt ? { occurredAt: tap.occurredAt } : {}),
    ...(tap.fix ? { fix: tap.fix } : {}),
  });
};

export const getProofs = (id: string): Promise<Proof[]> =>
  env.demo
    ? demoApi.getProofs(id)
    : api.get<{ proof: Proof[] }>(`/api/consignments/${id}/pod`).then((r) => r.proof);

/**
 * The paperwork for the stop the driver is standing at.
 *
 * `leg` is not optional here even though the server allows it: a driver must
 * never be handed the other stop's documents, and the easiest way to guarantee
 * that is to never ask without saying which stop.
 *
 * Re-fetched rather than cached for long, because every `url` inside is a signed
 * link that stops working after a few minutes.
 */
export const getStopDocuments = (id: string, leg: PodLeg): Promise<StopDocuments> =>
  env.demo
    ? demoApi.getStopDocuments(id, leg)
    : api.get<StopDocuments>(`/api/consignments/${id}/documents?leg=${leg}`);

/**
 * One document signed at one stop.
 *
 * Sent on its own rather than with the proof: the server stores it, stamps it
 * onto a copy of the document, and only then will it accept proof for a stop
 * that required it. Returns the refreshed list, so the caller can re-render from
 * the response instead of guessing what changed.
 */
export const signDocument = async (
  id: string,
  kind: OrderDocumentKind,
  leg: PodLeg,
  signature: UploadFile,
  /** Printed on the document beside the signature. Optional for queue entries written by older builds. */
  signerName?: string | null,
  /** When it was signed, for one the queue sends later: it is printed on the document. */
  occurredAt?: string,
): Promise<StopDocuments> => {
  if (env.demo) return demoApi.signDocument(id, kind, leg);

  const form = new FormData();
  form.append('signature', await toFilePart(signature));
  const name = signerName?.trim();
  if (name) form.append('signerName', name);
  if (occurredAt) form.append('occurredAt', occurredAt);

  return api.upload<StopDocuments>(
    `/api/consignments/${id}/documents/${DOCUMENT_SLUG[kind]}/sign/${leg.toLowerCase()}`,
    form,
  );
};

export interface CaptureProofInput {
  id: string;
  leg: PodLeg;
  photo: { uri: string; name: string; type: string };
  signature: { uri: string; name: string; type: string };
  /** The person who signed. Its own field now, not folded into the note. */
  signedByName: string;
  /**
   * Pieces counted at this stop — both legs. Two counts against one order is
   * what turns "something went missing" into "it went missing between these two
   * stops"; a single count at pickup can only ever say the sender was short.
   *
   * Sent as the driver counted them even when that disagrees with the order:
   * the discrepancy is the point, and the screen has already made them confirm
   * it.
   */
  itemCount: number;
  note?: string;
  /**
   * The parcel code the driver scanned (or typed) before this proof — the
   * route's "Scan to deliver" step. Optional: a proof captured without a scan
   * sends neither field, exactly as before. A code that does not belong to the
   * order is refused with 409 `SCAN_MISMATCH`.
   */
  scanCode?: string;
  /** How `scanCode` was entered. Sent only together with a code. */
  scanMethod?: ScanMethod;
  /** When and where the parcel changed hands. Absent on entries of builds before 1.2.0. */
  occurredAt?: string;
  fix?: TapFix;
  /**
   * Makes a retry safe. If the response to the first attempt was lost — the
   * normal outcome on a phone with one bar — replaying the same key returns the
   * stored proof with 200 instead of "already captured" with 409.
   */
  idempotencyKey: string;
  /**
   * How long to wait before giving up, in milliseconds.
   *
   * The POD screen passes something short and the outbox does not, and the
   * difference is who is waiting. A driver standing at a door needs an answer in
   * seconds; the background retry has nobody watching it and can afford the full
   * default for a large photo on a weak uplink.
   *
   * Giving up early is only safe BECAUSE the queue exists — an abandoned attempt
   * is queued rather than lost, and the idempotency key makes the retry free
   * even if the abandoned request did reach the server after all.
   */
  timeoutMs?: number;
}

/**
 * Turn a captured file into something `fetch` will actually send.
 *
 * Expo installs a WinterCG-compliant `fetch` over React Native's, and the two
 * disagree about FormData: RN accepts its own `{uri, name, type}` part, the
 * spec-compliant one does not, and rejects it with
 *
 *   Error: Unsupported FormDataPart implementation
 *
 * — which surfaces as a bare transport failure, indistinguishable from being
 * offline. `expo/src/winter/fetch/convertFormData.ts` takes a string, a `Blob`,
 * or anything exposing `bytes()`, and reads the part's filename and
 * Content-Type off `.name` and `.type`.
 *
 * Both of those headers are load-bearing on the server, not cosmetic: busboy
 * treats a part with no filename as an ordinary text field, and multer's
 * `fileFilter` drops anything whose Content-Type is not a JPEG, PNG or WebP. Get
 * either wrong and the upload arrives with no files attached and fails
 * validation instead of failing loudly here.
 *
 * `expo-file-system`'s `File` reads the bytes, but its `type` is resolved by the
 * OS from the path and is documented as empty when the file cannot be read —
 * which would land us in the silent-drop case above. The name and type we
 * already worked out from the picker are the more reliable pair, so they are
 * pinned here and only the bytes are delegated.
 */
async function toFilePart(file: UploadFile): Promise<Blob> {
  if (Platform.OS === 'web') {
    // The signature pad hands back a data: URL on web, which has no filesystem
    // behind it — but it is fetchable, and the browser's own File carries the
    // name and type across.
    const blob = await (await fetch(file.uri)).blob();
    return new File([blob], file.name, { type: file.type });
  }

  // Read here, not while fetch is sending: there an unreadable file is reported as
  // "no signal", which the outbox waits out for as long as it takes.
  const bytes = await new FsFile(file.uri).bytes();
  return {
    name: file.name,
    type: file.type,
    bytes: async () => bytes,
  } as unknown as Blob;
}

/**
 * Capture proof and, in the same transaction on the server, advance the job to
 * PICKED_UP or DELIVERED. Both files are mandatory; the server sniffs the actual
 * bytes rather than trusting the declared content type.
 */
export async function captureProof({
  id,
  leg,
  photo,
  signature,
  signedByName,
  itemCount,
  note,
  scanCode,
  scanMethod,
  occurredAt,
  fix,
  idempotencyKey,
  timeoutMs,
}: CaptureProofInput): Promise<{ savedToHistory?: boolean }> {
  if (env.demo) {
    await demoApi.captureProof(id, leg, note);
    return {};
  }

  const form = new FormData();
  form.append('photo', await toFilePart(photo));
  form.append('signature', await toFilePart(signature));
  form.append('signedByName', signedByName);
  // Multipart carries strings only; the server's Zod schema coerces it back.
  form.append('itemCount', String(itemCount));
  if (note) form.append('note', note);
  // Both or neither: the server refuses a method with no code, and an empty
  // code fails its min(1) — so only a real code carries the pair.
  const code = scanCode?.trim();
  if (code) {
    form.append('scanCode', code);
    if (scanMethod) form.append('scanMethod', scanMethod);
  }
  appendTap(form, { occurredAt, fix });

  // `savedToHistory`: dispatch had changed the order, so the proof is kept on record only.
  return api.upload<{ savedToHistory?: boolean }>(
    `/api/consignments/${id}/pod/${leg.toLowerCase()}`,
    form,
    {
      headers: { 'Idempotency-Key': idempotencyKey },
      ...(timeoutMs ? { timeoutMs } : {}),
    },
  );
}

/** Every multipart field is a string, so the position travels as JSON. */
function appendTap(form: FormData, { occurredAt, fix }: { occurredAt?: string; fix?: TapFix }) {
  if (occurredAt) form.append('occurredAt', occurredAt);
  if (fix) form.append('fix', JSON.stringify(fix));
}

/**
 * Rebuild the name and type `toFilePart` needs from a bare URI.
 *
 * The batch pickup is handed URIs rather than picker results — the outbox
 * keeps durable copies, and those keep their extension for exactly this
 * reason. The type is load-bearing (see `toFilePart`): multer drops any part
 * not declared JPEG, PNG or WebP. A data: URL — the signature pad on web —
 * states its own type; otherwise the extension decides, and JPEG, the camera's
 * format, is the fallback, as in `asUploadFile`.
 */
function uploadFileFromUri(uri: string, base: string): UploadFile {
  const known = (t: string | undefined) =>
    t === 'image/png' || t === 'image/webp' || t === 'image/jpeg' ? t : undefined;

  let type = known(/^data:([^;,]+)/i.exec(uri)?.[1]?.toLowerCase());
  if (!type && !uri.startsWith('data:')) {
    const path = uri.split(/[?#]/)[0] ?? uri;
    const last = path.slice(path.lastIndexOf('/') + 1);
    const dot = last.lastIndexOf('.');
    const ext = dot >= 0 ? last.slice(dot + 1).toLowerCase() : '';
    type = ext === 'png' ? 'image/png' : ext === 'webp' ? 'image/webp' : undefined;
  }
  if (!type) type = 'image/jpeg';

  const ext = type === 'image/png' ? 'png' : type === 'image/webp' ? 'webp' : 'jpg';
  return { uri, name: `${base}.${ext}`, type };
}

export interface PickupBatchInput {
  /** The one photo of the whole handover. */
  photoUri: string;
  /** The shipper's one signature, PNG. */
  signatureUri: string;
  /** Who handed the parcels over. */
  signedByName: string;
  note?: string;
  /** Every order in the handover, each with the code that was scanned for it. */
  orders: BatchOrder[];
  /** When and where the shipper signed: one moment for the whole handover. */
  occurredAt?: string;
  fix?: TapFix;
}

/**
 * Pick up a whole load at the route's start with ONE signature and ONE photo.
 *
 * The server writes an ordinary pickup proof — and the move to PICKED_UP — for
 * every order it accepts, all sharing these two files. Partial success is a
 * 200: an order refused (not mine, wrong status, a code that does not match)
 * comes back in `failed` and stays at the pickup.
 *
 * `idempotencyKey` is required and belongs to the handover, not the request:
 * replaying the same key after a lost response returns the same batch, with
 * `replayed: true` on orders already done, instead of "already picked up".
 */
export async function pickupBatch(
  input: PickupBatchInput,
  idempotencyKey: string,
  options: { timeoutMs?: number } = {},
): Promise<PickupBatchResult> {
  if (env.demo) {
    throw new Error('Route pickups need the live server — not available in demo mode.');
  }

  const form = new FormData();
  form.append('photo', await toFilePart(uploadFileFromUri(input.photoUri, 'photo')));
  form.append('signature', await toFilePart(uploadFileFromUri(input.signatureUri, 'signature')));
  form.append('signedByName', input.signedByName);
  const note = input.note?.trim();
  if (note) form.append('note', note);
  // Multipart carries strings only, so the list travels as JSON. Each order is
  // rebuilt key by key because the server's schema is strict: a stray property
  // on a caller's object would fail the whole batch.
  form.append(
    'orders',
    JSON.stringify(
      input.orders.map((o) => ({
        consignmentId: o.consignmentId,
        itemCount: o.itemCount,
        scanCode: o.scanCode,
        scanMethod: o.scanMethod,
        ...(o.note?.trim() ? { note: o.note.trim() } : {}),
      })),
    ),
  );
  appendTap(form, input);

  return api.upload<PickupBatchResult>('/api/consignments/pickup-batch', form, {
    headers: { 'Idempotency-Key': idempotencyKey },
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
  });
}

/** Clock on or off. Off-shift drivers cannot be given work — a 409 on the console side. */
export const setShift = (onShift: boolean): Promise<ShiftResponse> =>
  env.demo
    ? demoApi.setShift(onShift)
    : api.post<ShiftResponse>('/api/drivers/me/shift', { onShift });

/* -------------------------------------------------------- customer shifts */

const SHIFTS = '/api/customer-shifts/mine';

/**
 * My shifts at customers who pay by the hour. Null where there are none: in demo mode, and on a
 * server from before customer shifts, which answers 404.
 */
export const getMyCustomerShifts = (): Promise<MyCustomerShifts | null> =>
  env.demo
    ? Promise.resolve(null)
    : api.get<{ data: MyCustomerShifts }>(SHIFTS).then(
        (r) => r.data,
        (e: unknown) => {
          if (e instanceof ApiError && e.status === 404) return null;
          throw e;
        },
      );

type ShiftAnswer = Promise<{ data: DriverShift }>;

// The bodies are .strict() on the server, and only Accept goes without one.
export const askForCustomerShift = (clientId: string, note: string): ShiftAnswer =>
  api.post(SHIFTS, { clientId, ...(note ? { note } : {}) });
export const acceptCustomerShift = (id: string): ShiftAnswer => api.post(`${SHIFTS}/${id}/accept`);
export const declineCustomerShift = (id: string, reason: string): ShiftAnswer =>
  api.post(`${SHIFTS}/${id}/decline`, reason ? { reason } : {});
export const withdrawCustomerShift = (id: string): ShiftAnswer =>
  api.post(`${SHIFTS}/${id}/withdraw`, {});
export const reportCustomerShift = (id: string, text: string): ShiftAnswer =>
  api.post(`${SHIFTS}/${id}/report`, { text });

/** Start or End, with the moment it was tapped. Safe to send again. */
export const tapCustomerShift = (
  id: string,
  step: 'start' | 'end',
  tap: { occurredAt: string; fix?: TapFix },
): Promise<ShiftTapAnswer> =>
  api.post(`${SHIFTS}/${id}/${step}`, {
    occurredAt: tap.occurredAt,
    ...(tap.fix ? { fix: tap.fix } : {}),
  });

/**
 * A batch of GPS fixes, up to 200. Batched because a courier's phone loses
 * signal constantly and one request per point would drop most of the trail.
 *
 * The 401 refresh-and-retry is left ON deliberately: this runs from a background
 * task where Supabase's own refresh timer is suspended, so a flush after a long
 * idle stretch is exactly the case that needs it.
 */
export const recordLocations = (pings: LocationPing[]): Promise<unknown> =>
  env.demo ? demoApi.recordLocations() : api.post<unknown>('/api/drivers/me/locations', { pings });

/* ------------------------------------------------------------------ chat */

/**
 * A driver reaches exactly the threads they were put in.
 *
 * The router-level gate is `driver`, but every `/:id` route is additionally
 * guarded by `requireConversationMember`, which tests membership rather than
 * role. There is deliberately no "new conversation" call here: `/directory`
 * returns `[]` for a driver and creating a space is operator-only, so threads
 * appear only because dispatch opened one.
 */
export const listConversations = (): Promise<ChatConversationsResponse> =>
  api.get<ChatConversationsResponse>('/api/chat/conversations');

/**
 * The chat of one of my orders. The server makes it on first use and answers the
 * same thread every time. 403 once the order is not mine or not open to me.
 */
export const openOrderChat = (consignmentId: string): Promise<OrderChat> =>
  api.post<OrderChat>(`/api/consignments/${consignmentId}/chat`);

/**
 * History, newest first. `before` pages backwards; `after` fetches everything
 * newer, which is how a client reconciles after a dropped socket — broadcast is
 * best-effort by design.
 */
export function listMessages(
  conversationId: string,
  params: { before?: string; after?: string; limit?: number } = {},
): Promise<ChatMessagesPage> {
  const qs = new URLSearchParams();
  for (const [k, v] of Object.entries(params)) {
    if (v !== undefined && v !== '') qs.set(k, String(v));
  }
  const q = qs.toString();
  return api.get<ChatMessagesPage>(
    `/api/chat/conversations/${conversationId}/messages${q ? `?${q}` : ''}`,
  );
}

/**
 * `clientMessageId` is REQUIRED and must be a UUID the caller keeps.
 *
 * There is a unique index on (conversationId, clientMessageId): resending with
 * the same id returns the original message instead of duplicating it. On a phone
 * with one bar that is the difference between a retry and a double-post, so the
 * id belongs to the attempt, never to the request.
 */
export const sendMessage = (
  conversationId: string,
  input: { body: string; clientMessageId: string },
): Promise<ChatMessage> =>
  api.post<ChatMessage>(`/api/chat/conversations/${conversationId}/messages`, input);

/**
 * One file per message, 5 MB, any type — the server sniffs the bytes to decide
 * whether it is really an image rather than trusting the declared mime.
 *
 * The caption is optional because a file on its own is a valid message; a CHECK
 * constraint requires text, a file, or both.
 */
export const sendAttachment = (conversationId: string, form: FormData): Promise<ChatMessage> =>
  api.upload<ChatMessage>(`/api/chat/conversations/${conversationId}/attachments`, form);

/** Minted fresh per call and short-lived, so it cannot be cached. */
export const getAttachmentLinks = (
  conversationId: string,
  messageId: string,
): Promise<ChatAttachmentLinks> =>
  api.get<ChatAttachmentLinks>(
    `/api/chat/conversations/${conversationId}/messages/${messageId}/attachment`,
  );

/** Takes the last message actually RENDERED — never an implicit "now". */
export const markRead = (
  conversationId: string,
  lastMessageId: string,
): Promise<{ lastReadAt: string }> =>
  api.post<{ lastReadAt: string }>(`/api/chat/conversations/${conversationId}/read`, {
    lastMessageId,
  });

/**
 * Set this person's profile picture.
 *
 * Keyed off the bearer token like the push token below — there is no user id in
 * the request, so a caller cannot replace somebody else's photo.
 *
 * Returns the signed URL of what was just stored, so the caller can show it
 * immediately rather than waiting for `me` to be refetched. The server still
 * owns the truth; this is only the same link `me` would hand back.
 */
export const uploadAvatar = async (photo: UploadFile): Promise<{ avatarUrl: string | null }> => {
  if (env.demo) return demoApi.setAvatar(photo.uri);

  const form = new FormData();
  // `toFilePart`, not the raw {uri,name,type}: Expo's spec-compliant fetch
  // rejects React Native's FormData part shape. See the note on that function.
  form.append('photo', await toFilePart(photo));

  return api.upload<{ avatarUrl: string | null }>('/api/auth/avatar', form);
};

/** Take the profile picture down again. */
export const removeAvatar = (): Promise<void> =>
  env.demo ? demoApi.removeAvatar() : api.delete<void>('/api/auth/avatar');

/**
 * Register (or clear) where to push notifications for this session.
 *
 * Keyed off the bearer token on the server, never a user id in the body — a
 * caller must not be able to redirect somebody else's notifications to their own
 * phone. `null` clears, which is what sign-out sends.
 */
export const setPushToken = (pushToken: string | null): Promise<void> =>
  env.demo ? Promise.resolve() : api.post<void>('/api/auth/push-token', { pushToken });
