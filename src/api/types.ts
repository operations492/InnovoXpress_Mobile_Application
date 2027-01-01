/**
 * Wire types, transcribed from the backend's own DTOs.
 *
 * Deliberately hand-written rather than inferred: the app is a separate
 * deployable and the API is the contract between them, so a change on the server
 * should surface here as a compile error rather than as `any` flowing through.
 */

export type ConsignmentStatus =
  | 'UNASSIGNED'
  | 'ASSIGNED'
  | 'EN_ROUTE_TO_PICKUP'
  | 'AT_PICKUP'
  | 'PICKED_UP'
  | 'EN_ROUTE_TO_DELIVERY'
  | 'AT_DELIVERY'
  | 'DELIVERED';

/**
 * `PICKUP_AND_DELIVERY` is what a consignment in this system actually is — a
 * collection followed by a drop. The other two predate it and are kept because
 * an enum value cannot be removed without rewriting every row that used it, so
 * all three still arrive from the API.
 */
export type TaskType = 'DELIVERY' | 'PICKUP' | 'PICKUP_AND_DELIVERY';
export type Priority = 'NORMAL' | 'HIGH' | 'LOW';
export type PackageType = 'BOX' | 'BOTTLE' | 'ENVELOPE' | 'PALLET' | 'OTHER';
export type PodLeg = 'PICKUP' | 'DELIVERY';
export type UserRole = 'driver' | 'operator' | 'admin';

/** `driverWork.service.ts` — the server's own view of the single next step. */
export type NextAction =
  | 'NONE'
  | 'START_PICKUP'
  | 'ARRIVE_AT_PICKUP'
  | 'CAPTURE_PICKUP_PROOF'
  | 'START_DELIVERY'
  | 'ARRIVE_AT_DELIVERY'
  | 'CAPTURE_DELIVERY_PROOF';

/** Only the four MANUAL edges are settable through PATCH /status. */
export type ManualStatus =
  | 'EN_ROUTE_TO_PICKUP'
  | 'AT_PICKUP'
  | 'EN_ROUTE_TO_DELIVERY'
  | 'AT_DELIVERY';

/**
 * Prisma serialises `Decimal` as a JSON string, and the driver list returns the
 * raw column while the detail endpoint maps it through `Number()`. Rather than
 * pick one and be wrong half the time, both are accepted and normalised by
 * `toNumber()` in `src/lib/format.ts`.
 */
export type Decimalish = number | string | null;

// --------------------------------------------------------------- GET /auth/me

export interface Me {
  id: string;
  email: string;
  name: string;
  role: UserRole;
  active: boolean;
  /**
   * The IANA zone times are shown in, e.g. "America/Toronto" — the server's
   * BUSINESS_TIME_ZONE. Every time the API sends is UTC; this only says how to
   * DISPLAY them. The server sends it beside `user` (`{ user, timeZone }`);
   * `getMe` copies it in here. Optional: an older server omits it and the app
   * falls back to America/Toronto.
   */
  timeZone?: string | null;
  /**
   * How close, in metres, a driver must be to a stop to mark arrival — the
   * server's ARRIVAL_RADIUS_M, sent beside `user` like `timeZone`. Optional: an
   * older server omits it and the app uses 100.
   */
  arrivalRadiusM?: number | null;
  /**
   * Whether chat inside an order is switched on, sent beside `user` like
   * `timeZone`. Until then the job keeps its Text button.
   */
  orderChat?: boolean;
  /**
   * A link to the profile photo, already signed and good for about an hour,
   * or null when there is none — which is the normal case.
   *
   * Treat it as disposable rather than an identifier: the bucket is private,
   * so the server mints a fresh link on every read and this one expires. Never
   * persist it, and fall back to initials if it fails to load.
   */
  avatarUrl: string | null;
  driver: {
    id: string;
    name: string;
    code: string | null;
    active: boolean;
    onShift: boolean;
    /**
     * The vehicle inspection form, sent only to in-house drivers. Null hides it.
     * Optional: an older server omits it.
     */
    inspectionUrl?: string | null;
  } | null;
}

// ------------------------------------------- GET /drivers/me/consignments

export interface TaskItemSummary {
  id: string;
  description: string;
  qty: number;
  weightKg: Decimalish;
  packageType: PackageType | null;
}

/** One row of the driver's work list. Note: no coordinates — see `TaskDetail`. */
export interface DriverTask {
  id: string;
  orderNo: string;
  /**
   * The customer's own number (External ID). Show it through `mainNumber`, never
   * directly. Optional because older servers do not send it.
   */
  clientReference?: string | null;
  status: ConsignmentStatus;
  priority: Priority;
  taskType: TaskType;
  client: { name: string } | null;

  senderName: string;
  senderPhone: string | null;
  senderLine1: string;
  senderArea: string | null;
  senderCity: string;
  senderInstructions: string | null;

  receiverName: string;
  receiverPhone: string | null;
  receiverLine1: string;
  receiverArea: string | null;
  receiverCity: string;
  receiverNotes: string | null;

  /** The two pins, null when the order has none. Absent on servers that do not send them here. */
  senderLat?: number | null;
  senderLng?: number | null;
  receiverLat?: number | null;
  receiverLng?: number | null;

  /*
   * The two ends of the job, and only those two — the list endpoint selects
   * `pickupAfter` and `deliverBefore` and leaves the inner bounds of each window
   * to the detail endpoint. Together they are the span the whole job has to fit
   * inside, which is what a card needs to show.
   *
   * Never null: all four columns are NOT NULL on the server.
   */
  pickupAfter: string;
  deliverBefore: string;
  generalNote: string | null;
  /** Last write of any kind — assignment, a status step, a proof. Drives list order. */
  updatedAt: string;

  items: TaskItemSummary[];
  proofs: { leg: PodLeg; capturedAt: string }[];
  nextAction: NextAction;
  /** Messages from dispatch in this order's chat that I have not read. Absent while chat is off. */
  chatUnread?: number;
  /**
   * Which paperwork is attached to this order, if any.
   *
   * Only the kinds travel, never a storage path — the files come from
   * `/api/consignments/:id/documents`, which mints short-lived links and filters
   * to the stop the driver is standing at. Enough for a card to say "has
   * paperwork" without a second request.
   *
   * Optional because a server from before this existed does not send it.
   */
  documentKinds?: OrderDocumentKind[];
}

export interface DriverTasksResponse {
  data: DriverTask[];
}

/** What the server reports about a page it just handed over. */
export interface PageMeta {
  /**
   * How many rows exist in the whole slice, not in this page.
   *
   * This is what lets the Completed tab show a count while holding twenty rows —
   * the entire reason the history endpoint is paged rather than lazy.
   */
  total: number;
  page: number;
  pageSize: number;
  totalPages: number;
}

export interface DriverHistoryPage {
  data: DriverTask[];
  meta: PageMeta;
}

// ------------------------------------------------- GET /consignments/:id

export interface Party {
  name: string;
  phone: string | null;
  email: string | null;
  line1: string;
  area: string | null;
  city: string;
  postcode: string | null;
  lat: number | null;
  lng: number | null;
}

export interface Sender extends Party {
  instructions: string | null;
}

export interface Receiver extends Party {
  notes: string | null;
}

export interface TaskItem {
  id: string;
  description: string;
  qty: number;
  weightKg: Decimalish;
  packageType: PackageType | null;
  barcode: string | null;
}

export interface TimelineEvent {
  id: string;
  fromStatus: ConsignmentStatus | null;
  toStatus: ConsignmentStatus;
  fromStatusLabel: string | null;
  toStatusLabel: string;
  driver: { id: string; name: string } | null;
  actorEmail: string | null;
  note: string | null;
  recordedAt: string;
}

export interface TaskDetail {
  id: string;
  orderNo: string;
  clientReference: string | null;
  client: { id: string; name: string; code: string } | null;
  driver: { id: string; name: string; code: string | null; mobile: string | null } | null;
  status: ConsignmentStatus;
  statusLabel: string;
  priority: Priority;
  taskType: TaskType;
  sender: Sender;
  receiver: Receiver;
  /*
   * Two real windows, which is the whole point of the four columns: "collect
   * between 9 and 11, deliver between 13 and 17". The list endpoint sends only
   * the outer pair; this one sends all of it.
   */
  pickupAfter: string;
  pickupBefore: string;
  deliverAfter: string;
  deliverBefore: string;
  assignedAt: string | null;
  pickedUpAt: string | null;
  deliveredAt: string | null;
  generalNote: string | null;
  items: TaskItem[];
  totals: { itemCount: number; totalQty: number; totalWeightKg: number };
  proofs: {
    leg: PodLeg;
    capturedAt: string;
    photoBytes: number | null;
    signatureBytes: number | null;
  }[];
  timeline: TimelineEvent[];
  createdAt: string;
  updatedAt: string;
  /** See `DriverTask.chatUnread`. */
  chatUnread?: number;
}

// ------------------------------------------- GET /consignments/:id/pod

export interface ProofFile {
  mime: string | null;
  bytes: number | null;
  /** Short-lived signed URL — the `pod` bucket is private. */
  url: string | null;
}

export interface Proof {
  leg: PodLeg;
  capturedAt: string;
  /** Who signed: handed over on PICKUP, took delivery on DELIVERY. */
  signedByName: string | null;
  /** Pieces the driver counted at this stop — not necessarily the order's total. */
  itemCount: number | null;
  capturedByDriver: { id: string; name: string } | null;
  photo: ProofFile;
  signature: ProofFile;
  replacedAt: string | null;
  expiresInSeconds: number;
}

// --------------------------------------------- POST /drivers/me/locations

export interface LocationPing {
  lat: number;
  lng: number;
  accuracyM?: number;
  speedMps?: number;
  headingDeg?: number;
  consignmentId?: string;
  /** ISO 8601. The device's own clock, so a buffered ping keeps its real time. */
  recordedAt?: string;
}

/**
 * Where the phone was when the driver tapped or the customer signed, for a step or a
 * proof that is sent later. The server's body is strict: these keys and no others.
 */
export interface TapFix {
  lat: number;
  lng: number;
  accuracyM?: number;
  recordedAt: string;
}

export interface ShiftResponse {
  id: string;
  name: string;
  onShift: boolean;
  shiftStartedAt: string | null;
  shiftEndedAt: string | null;
}

// --------------------------------------------- /customer-shifts/mine

export type CustomerShiftStatus =
  | 'ASKED'
  | 'WAITING'
  | 'READY'
  | 'RUNNING'
  | 'ENDED'
  | 'DECLINED'
  | 'REFUSED'
  | 'CANCELLED'
  | 'EXPIRED';

/**
 * A shift worked at a customer who pays by the hour. Not the on/off shift of `ShiftResponse`,
 * which only says that the driver is signed in.
 */
export interface DriverShift {
  id: string;
  status: CustomerShiftStatus;
  /** Who began it: dispatch asked, the driver asked, or dispatch added it by hand. */
  origin: 'DISPATCH' | 'DRIVER' | 'MANUAL';
  client: { id: string; name: string };
  plannedStartAt: string | null;
  /** Until when it may be answered, approved or started. */
  expiresAt: string | null;
  note: string | null;
  requestedAt: string;
  requestedBy: string;
  approvedBy: string | null;
  startedAt: string | null;
  endedAt: string | null;
  breakSeconds: number;
  /** Null until it has ended. */
  paidSeconds: number | null;
  correction: { by: string | null; reason: string | null } | null;
  closedAt: string | null;
  closedBy: string | null;
  /** The driver gave it up: no news to them. */
  withdrawn: boolean;
  closeReason: string | null;
  /** `text` is null when the server itself found something to check. */
  issue: { text: string | null; resolved: boolean; answer: string | null } | null;
}

export interface MyCustomerShifts {
  /** The customers a shift can be asked for. */
  customers: { id: string; name: string }[];
  /** The one that is open: asked, waiting, ready or running. */
  current: DriverShift | null;
  /** The closed ones of the last two weeks, newest first. */
  recent: DriverShift[];
}

export interface ShiftTapAnswer {
  data: DriverShift;
  /** `keptAsHistory`: the tap no longer fitted. The times stay, and dispatch was told. */
  outcome: 'done' | 'alreadyDone' | 'keptAsHistory';
}

/* ------------------------------------------------------------------ chat */

/** A person in a thread. Drivers only ever see themselves and dispatch staff. */
export interface ChatParticipant {
  id: string;
  name: string;
  email: string;
  role: 'driver' | 'operator' | 'admin';
}

/**
 * Metadata only — never a URL.
 *
 * The server is explicit about this: a signed link expires, and this shape has
 * to stay byte-identical to the Realtime broadcast payload so one parser serves
 * both. Ask for the link separately, when the file is actually opened.
 */
export interface ChatAttachment {
  name: string;
  mime: string;
  bytes: number;
  /** Verified by sniffing the bytes server-side, not by trusting the mime. */
  isImage: boolean;
}

export interface ChatMessage {
  id: string;
  conversationId: string;
  senderId: string;
  type: 'TEXT' | 'SYSTEM';
  body: string | null;
  clientMessageId: string | null;
  createdAt: string;
  attachment: ChatAttachment | null;
}

/** GET /chat/conversations — slim rows, no members and no messages. */
export interface ChatConversationSummary {
  id: string;
  type: 'DIRECT' | 'SPACE';
  /** Already labelled for the viewer; a DIRECT thread has no stored name. */
  name: string;
  description: string | null;
  counterpart: ChatParticipant | null;
  memberCount: number;
  unreadCount: number;
  lastReadAt: string | null;
  lastMessageAt: string | null;
  lastMessage: {
    id: string;
    senderId: string;
    body: string | null;
    createdAt: string;
  } | null;
}

export interface ChatConversationsResponse {
  data: ChatConversationSummary[];
  /** Summed server-side so the tab badge needs no second request. */
  meta: { totalUnread: number };
}

/** POST /consignments/:id/chat — the order's own thread, made on first open. */
export interface OrderChat {
  /** The conversation id: messages, files and reading use the ordinary chat calls. */
  id: string;
  /** The order's main number. */
  name: string;
}

/** Newest first. Cursors are opaque; `nextCursor` pages backwards. */
export interface ChatMessagesPage {
  data: ChatMessage[];
  meta: { hasMore: boolean; nextCursor: string | null };
}

/** GET .../attachment — short-lived links, minted per request. */
export interface ChatAttachmentLinks {
  messageId: string;
  name: string;
  mime: string;
  bytes: number;
  isImage: boolean;
  downloadUrl: string;
  /** Only ever set for verified images; everything else is download-only. */
  previewUrl: string | null;
  expiresInSeconds: number;
}

// ------------------------------------- GET /consignments/:id/documents?leg=

export type OrderDocumentKind = 'RELEASE_LETTER' | 'BILL_OF_LADING';

/** URL slug for the kind — what the sign endpoint takes in its path. */
export const DOCUMENT_SLUG: Record<OrderDocumentKind, string> = {
  RELEASE_LETTER: 'release-letter',
  BILL_OF_LADING: 'bill-of-lading',
};

export interface DocumentSignature {
  leg: PodLeg;
  capturedAt: string;
  signatureUrl: string | null;
  /** The document with the signature appended. Null if the original could not be parsed. */
  signedUrl: string | null;
}

export interface OrderDocument {
  kind: OrderDocumentKind;
  /** Server-supplied wording — "release letter", "bill of lading". */
  label: string;
  mime: string;
  bytes: number;
  /**
   * A link to the document itself. Short-lived, so it is re-fetched every time
   * rather than held: an hour-old list would hand the driver a dead link at the
   * one moment they need to show the customer something.
   */
  url: string | null;
  showAtPickup: boolean;
  showAtDelivery: boolean;
  signAtPickup: boolean;
  signAtDelivery: boolean;
  createdAt: string;
  /** What has already been signed, per leg. */
  signatures: DocumentSignature[];
}

export interface StopDocuments {
  consignmentId: string;
  leg: PodLeg | null;
  /** Already filtered to the stop asked for — paperwork for the other leg is absent. */
  documents: OrderDocument[];
}

// ---------------------------------------------------------- GET /routes/mine

/**
 * Where an order on a planned route is collected:
 * - `START` — at the route's start, part of the one shared pickup;
 * - `ELSEWHERE` — at some other address, collected on its own;
 * - `UNKNOWN` — the sender has no usable pin, so nobody can say.
 */
export type PickupMode = 'START' | 'ELSEWHERE' | 'UNKNOWN';

/** How a parcel code reached the app: read by the camera, or typed in by the driver. */
export type ScanMethod = 'SCANNED' | 'KEYED';

/**
 * One stop of the route as it was last SENT to this driver, already renumbered
 * by the server to drop orders that are no longer theirs.
 *
 * `status` is the order's live status, kept as a plain string so a status the
 * app has never heard of still renders rather than failing to parse.
 */
export interface DriverRouteStop {
  seq: number;
  consignmentId: string;
  orderNo: string;
  /** The company the order is for: tells two orders with the same number apart. */
  clientName: string;
  status: string;
  receiverName: string | null;
  receiverLine1: string | null;
  receiverCity: string | null;
  receiverProvince: string | null;
  receiverPhone: string | null;
  /** Where the plan put this stop when it was sent. */
  lat: number | null;
  lng: number | null;
  /**
   * The receiver's pin as it is now, which the server judges "Arrived" on. Null when the
   * order has none. Absent on older servers.
   */
  pin?: { lat: number; lng: number } | null;
  pickupAfter: string | null;
  pickupBefore: string | null;
  deliverAfter: string | null;
  deliverBefore: string | null;
  pickupMode: PickupMode;
  sender: {
    name: string | null;
    line1: string | null;
    city: string | null;
    lat: number | null;
    lng: number | null;
  };
  /** Labels printed for the order — piece codes run `{orderNo}-001` … this many. */
  pieces: number;
  clientReference: string | null;
  /** The order's non-empty item references, each a code a parcel can be scanned by. */
  itemCodes: string[];
}

/**
 * One of the driver's planned runs — only ever the last version dispatch SENT,
 * never a draft. A driver can have several, each with its own pickup and stops.
 *
 * A plan gates nothing: every order on it still moves through the same
 * lifecycle as any other job.
 */
export interface DriverRoute {
  id: string;
  /** Route 1, 2, 3 … of this driver that day. Never changes, never reused. */
  routeNo: number;
  /**
   * The business day the number belongs to, `YYYY-MM-DD`. A calendar date, not a
   * moment: `new Date()` on it lands on the day before in Toronto.
   */
  routeDate: string;
  /** COMPLETED routes stay in the list until the end of the day. */
  status: 'ACTIVE' | 'COMPLETED';
  version: number;
  sentAt: string | null;
  start: { lat: number; lng: number; label: string | null };
  end: { lat: number; lng: number; label: string | null } | null;
  progress: { delivered: number; total: number; pickedUp: number };
  nextSeq: number | null;
  /** The saved road line as `[lat, lng]` pairs, or null when there is none. */
  line: [number, number][] | null;
  stops: DriverRouteStop[];
}

// ------------------------------------- POST /consignments/status-bulk

/** One order a bulk call could not move, with the server's reason. */
export interface BulkFailure {
  id: string;
  orderNo: string | null;
  clientReference?: string | null;
  code: string;
  message: string;
}

/**
 * Partial success is the normal outcome, so this always arrives as a 200 and
 * the caller reads `failed` rather than catching.
 */
export interface StatusBulkResult {
  status: string;
  updated: { id: string; orderNo: string | null; clientReference?: string | null }[];
  /**
   * Only for a step sent with `occurredAt`: the order was there or past it already, or
   * dispatch has changed it since the tap. Nothing moved, and nothing is left to do.
   */
  alreadyDone?: { id: string; orderNo: string | null; clientReference?: string | null }[];
  failed: BulkFailure[];
  counts: { requested: number; updated: number; failed: number };
}

// ------------------------------------- POST /consignments/pickup-batch

/** One order handed over in a batch pickup — sent as part of a JSON string field. */
export interface BatchOrder {
  consignmentId: string;
  /** Pieces counted for this order at the pickup. */
  itemCount: number;
  /** The code scanned (or typed) to prove this order is on the vehicle. */
  scanCode: string;
  scanMethod: ScanMethod;
  note?: string;
}

/**
 * One signature + one photo became a pickup proof on every order in
 * `pickedUp`. `replayed` marks an order a retry of the same Idempotency-Key
 * found already done — still a success.
 *
 * `savedToHistory` is neither picked up nor refused: dispatch had already changed
 * the order, so its proof is kept on record and there is nothing left to do here.
 * Optional because older servers do not send it.
 */
export interface PickupBatchResult {
  batchId: string;
  pickedUp: {
    id: string;
    orderNo: string | null;
    clientReference?: string | null;
    replayed: boolean;
  }[];
  failed: BulkFailure[];
  savedToHistory?: { id: string; orderNo: string | null; clientReference?: string | null }[];
  counts: { requested: number; pickedUp: number; failed: number };
}
