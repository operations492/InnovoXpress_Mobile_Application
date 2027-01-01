# InnovoXpress — Driver App

A React Native (Expo SDK 57) app for InnovoXpress couriers. It runs against the
existing `InnovoXpress-Management-System-Backend` **without any change to it** —
every endpoint used here already existed and is already driver-authorised.

Built to the four HTML mockups: Tasks, Task info, Items & packages, Complete task.

---

## 0. Demo mode — run it with no backend at all

```bash
npm install
npx expo start --go     # scan the QR with Expo Go
```

That is the whole setup. No API, no Supabase, no `.env`, no account.

The app detects that credentials are missing and runs on built-in fixtures:
three sample jobs (one not started, one part-way, one delivered), a working
sign-in that accepts anything, and the full pickup → delivery flow including
proof capture. An orange **DEMO** strip sits across the top; tapping it resets
the sample run.

The fixtures enforce the same rules the server does — forward-only status,
`PICKED_UP`/`DELIVERED` reachable only through proof, both files mandatory, 409
on an illegal move. A demo that lets you do things the real API would refuse
would teach the wrong flow.

Not simulated: GPS reporting is inert (there is nowhere to send a fix, and
asking a reviewer for background location to look at a design would be the app
taking something it has no use for), and captured proof has no signed URL to
display back.

Force it on with real credentials present by setting `EXPO_PUBLIC_DEMO=1`.

---

## 1. Getting it running against the real API

```bash
cd innovo-driver-app
npm install
cp .env.example .env      # then fill in the two Supabase values
```

`.env` needs:

| Variable | What it is |
|---|---|
| `EXPO_PUBLIC_API_URL` | The Express API. **Must be reachable from the phone** — `localhost` only works on a simulator; on a real device use your machine's LAN IP, e.g. `http://192.168.1.20:4000`. |
| `EXPO_PUBLIC_SUPABASE_URL` | Already filled in: `https://nrphdvaeujwspfohaesu.supabase.co` |
| `EXPO_PUBLIC_SUPABASE_ANON_KEY` | **Still a placeholder.** Supabase dashboard → Project Settings → API → `anon` `public`. |
| `GOOGLE_MAPS_API_KEY_ANDROID` | Needed for the embedded map on Android. iOS uses Apple Maps and needs nothing. |

> **Never put `SUPABASE_SERVICE_ROLE_KEY` in this file.** It bypasses every
> Supabase security rule, and anything prefixed `EXPO_PUBLIC_` is compiled into
> the JS bundle that ships to every phone. The app only ever needs the anon key —
> that key is designed to be public, and the backend verifies the resulting token
> against the project JWKS anyway.

Then:

```bash
npx expo start          # QR code; most of the app works in Expo Go
```

**Background GPS, the camera and the signature pad need a dev build**, not Expo
Go — Expo Go does not carry those native modules.

### Building locally, phone over USB (no cloud, no Expo account)

`npx expo prebuild --platform android` has already been run, so **`android/` is a
real Gradle project** — the same thing `react-native init` produces. Build it
with Android Studio's Run button, with `./gradlew`, or with `npx expo run:android`;
all three drive the same Gradle build.

One-time setup:

1. Install **Android Studio** — it bundles the JDK, the SDK and `adb`. During
   setup accept the SDK and "Android SDK Platform-Tools".
2. On the phone: **Settings → About phone → tap Build number seven times**, then
   **Settings → Developer options → USB debugging: on**.
3. Plug the phone in and accept the "Allow USB debugging?" prompt. Check it is
   seen: `adb devices` should list it as `device`, not `unauthorized`.

Then, from the project root:

```bash
npx expo run:android
```

That compiles, installs and launches on the connected phone, and starts Metro.
Afterwards `npx expo start` alone is enough — JS changes reload without rebuilding.

An emulator works identically: create one in Android Studio's **Device Manager**,
start it, and run the same command.

> **`android/` is gitignored**, which is Expo's continuous-native-generation
> convention: the folder is an output of `app.config.ts`, not a source. So
> `prebuild --clean` regenerates it and **discards hand edits to native files**.
> Change permissions and plugins in `app.config.ts` and re-run prebuild. If you
> would rather own the native code by hand, remove `/android` from `.gitignore`
> and stop running prebuild.

### Building the APK in the cloud (no Android Studio)

```bash
npm i -g eas-cli
eas login                        # free Expo account
eas init                         # writes extra.eas.projectId into app.json
eas build --profile development --platform android
```

EAS builds it on their servers (~10-20 min on the free tier) and gives you a URL.
Open that URL **on the phone**, download, install — Android will ask you to allow
installing from unknown sources.

Then, on the PC:

```bash
npx expo start --dev-client
```

Open the installed app and it connects to your Metro bundler.

**Build once, then never again** unless you add a native module or change
`app.config.ts`. All JS/TS changes hot-reload from Metro.

#### Which profile

| Profile | What you get | Where env comes from |
|---|---|---|
| `development` | Dev-client APK. Needs Metro running on the PC. Live reload. | Your local `.env`, at bundle time |
| `preview` | Standalone APK. Runs on its own, no PC needed. | The `env` block in `eas.json` |
| `production` | AAB for the Play Store | The `env` block in `eas.json` |

The `development` profile is the one to use while building the app: your `.env`
stays on your machine and never reaches Expo's servers.

For `preview` and `production` you must fill the `env` block in `eas.json` —
`.env` is gitignored and is **not** uploaded to EAS. Put only `EXPO_PUBLIC_*`
values and the Maps key there; anything secret belongs in
`eas env:create` instead, never in a file that ships.

Env values are inlined at build time, so after editing `.env` restart with
`npx expo start -c` — a running bundler will not pick up a new value.

### Checks

```bash
npm run typecheck       # tsc --noEmit
npx expo-doctor         # 21/21 at time of writing
```

---

## 2. What it does

| Screen | File | Backend |
|---|---|---|
| Sign in | `app/sign-in.tsx` | Supabase Auth directly |
| Tasks (the run) | `app/(tabs)/index.tsx` | `GET /api/drivers/me/consignments` |
| Routes · one route | `app/(tabs)/routes.tsx`, `app/route/[routeId].tsx` | `GET /api/routes/mine` |
| Map of the run | `app/(tabs)/map.tsx` | one `GET /api/consignments/:id` per job |
| History | `app/(tabs)/history.tsx` | `…/me/consignments?includeDelivered=true` |
| Profile · shift · GPS queue | `app/(tabs)/more.tsx` | `GET /api/auth/me`, `POST /api/drivers/me/shift` |
| Task info | `app/task/[id]/index.tsx` | `GET /api/consignments/:id`, `POST /api/consignments/status-bulk` |
| Items & packages | `app/task/[id]/items.tsx` | `GET /api/consignments/:id` |
| Proof capture | `app/task/[id]/complete.tsx` | `POST /api/consignments/:id/pod/:leg` |
| Chat of a job | `app/task/[id]/chat.tsx` | `POST /api/consignments/:id/chat`, then `/api/chat/conversations/:id/*` |
| Customer shift · ask for one | `app/shift/[id].tsx`, `app/shift/ask.tsx`, the card on Tasks | `/api/customer-shifts/mine` and below it |

Plus position reporting while on shift → `POST /api/drivers/me/locations`.

That is **every driver-reachable route on the API**. Nothing else is called,
because nothing else answers a driver token with anything but 403.

### The job lifecycle

The sticky button at the bottom of Task info always shows the one next step, and
which step that is comes from the server:

```
ASSIGNED ──Start Pickup──► EN_ROUTE_TO_PICKUP ──Arrive──► AT_PICKUP
                                                             │ photo + signature
                                                             ▼
DELIVERED ◄──photo + signature── AT_DELIVERY ◄──Arrive── EN_ROUTE_TO_DELIVERY ◄──Start Delivery── PICKED_UP
```

The four "travelling / arrived" edges go through `POST /api/consignments/status-bulk`,
for one order as for a whole route. **`PICKED_UP` and `DELIVERED` do not** — the
request schema rejects those words. They happen only when a photo *and* a signature
upload succeeds, and the server changes the status inside the same transaction that
stores the proof, so the two can never disagree.

`src/features/tasks/statusFlow.ts` mirrors that machine so the button can be
labelled before the network answers. It is a mirror, not an authority: the server
re-checks every edge, and a step it refuses goes to Needs attention (below).

### Proof of delivery

Both files are mandatory and the server sniffs the actual bytes rather than
trusting the declared content type. The screen therefore keeps Save inert until
both exist, and says which one is missing.

Every capture carries an `Idempotency-Key`, minted **when the screen opens, not
when Save is pressed**. A tap that times out on a bad signal and is tapped again
replays the same key and gets the stored proof back with a 200, instead of
"already captured" with a 409.

The mockup's *Recipient* field has no column behind it — the POD endpoint accepts
only `capturedByDriverId` and `note` — so the name is folded into the note as
`Received by <name> — <note>`. It lands on the record where dispatch can read it
rather than nowhere.

### Working without signal

Every step and every proof is **saved on the phone first**, then the screen moves on,
then it is sent. There is one queue for all of it, steps, proofs, document signatures,
batch pickups and the Start and End of a customer shift: `src/features/pod/outbox.ts` holds it, `sync.ts` sends it. An entry
leaves the phone only when the server has it, when the driver deletes it, or at
sign-out. There is no limit on how many can wait.

- **Order.** The entries of one order go strictly oldest first. Other orders do not wait
  for it. A step for many orders is split: the orders that can go, go. A batch pickup is
  one signature and is not split, so it waits until all its orders can go.
- **Time and place.** Every entry carries `occurredAt`, the moment of the tap by the server's
  clock (see "The phone's clock" below). Steps and proofs also carry `fix`, the position at
  that moment, when the phone has one. Waiting is billed from the tap and not from the moment
  the entry arrives.
- **Arrived is checked on the phone, before it is saved** (`src/features/tasks/arrival.ts`):
  within 100 m of that order's own pin, plus the GPS accuracy up to another 100 m. Too
  far, no position or no pin: nothing is saved and the driver is told why, order by order
  when it was for several. The server checks the same rule again.
- **What the screens show.** `queuedStatus.ts` puts the waiting steps on top of the
  server's status. A signed delivery is the exception: it stays "Sending" until the server
  has it. The lists stay in memory for 12 hours. A list that was read before a step landed
  gets that step as well, so a slow answer never moves an order back. A job that was never
  opened is put together from the lists (`src/features/tasks/listedJob.ts`), except when the
  server refuses it.
- **When it sends.** After every save, when the app comes to the front, on a timer (5
  seconds, up to one minute), and from the background location task, because the phone
  suspends the timer while the driver is in the navigation app.
- **Nothing waits for ever.** Every request has a time limit, the sign-in token too. An entry
  that timed out goes behind the others, so one photo that is too heavy for the line does not
  hold them up.
- **No space on the phone.** The proof is then sent straight from the screen, after what is
  still waiting for that order. If that fails nothing is saved, and the screen says so.

| What happened | What the queue does |
|---|---|
| No signal, 401, 408, 426, 429 | Keeps it and tries again. **Never counts as a try** |
| 5xx, or an unexpected error | Counts as a try. After 20 it goes to Needs attention. Two 5xx in a row end the pass |
| 409 on a document signature | Asks the server whether it is stored already. Yes: done. No: Needs attention |
| 409 on a proof | Needs attention. A proof that is stored is answered 200, by its key, so "already captured" is about another proof |
| Any other 4xx, or an order refused in the answer to a step or a batch pickup | Needs attention at once, and the next entry goes |
| Start or End of a customer shift | Has rules of its own, see "Customer shifts" |
| Accepted, but dispatch had changed some orders of a pickup (`savedToHistory`) | Done. A message names them: take them only if the app shows Picked Up, else ask dispatch |

**Needs attention** is on the More tab, which carries a badge with the number. Each
row gives the server's reason, with *Try again* and *Delete from this phone* (asked
twice). *Try again* also releases what else was refused for the same orders, in the old
order. A refused entry is not "waiting", so the driver can also do the stop again. Then the
newer proof goes first, whatever the driver presses, and *Try again* leaves the old one where
it is.

**The phone's clock** may be wrong, and waiting is billed from the times the phone sends. So
`src/api/client.ts` reads the server's time from the `Date` header of our own API's answers,
and `src/lib/serverClock.ts` keeps the difference, in memory only. Take the time of a tap from
`serverTime()`, never from `new Date()`.

- The correction is made once, at the tap, for `occurredAt` and for the time of the position
  that goes with it. Both are stored in the queue, so a retry sends the same values.
- A difference below 30 seconds counts as none. Answers that took over 10 seconds or have no
  readable `Date` are not used. On iOS the system may answer a GET from its cache, with an old
  date, so a GET there only counts when it puts the phone further behind than we knew.
- On Android a position can carry satellite time, which is right already and is not corrected.
  The live position pings are never corrected.
- Until the first answer after a start of the app, a tap gets the phone's own time.
- When the clock is set back, the difference is forgotten at the next request (sent or not) or
  tap, and a tap gets the phone's own time until the next answer. It goes unnoticed when more
  time than the change has passed since the last request; the pings go every 45 seconds. When the
  clock is set forward without signal, the times are too late until the next answer.

The server never accepts a time in the future or before the step in front of it. So everything
still gets through in those cases, but the waiting time can come out wrong, or zero.

Photos are made smaller before they are saved (1600 px on the long side,
`src/features/pod/capture.ts`), so they get through on a weak line.

### Several routes

A driver can have Route 1, 2 and 3 on one day, each with its own pickup, stops and
progress. `GET /api/routes/mine` returns all of them with their stops, today's
finished ones included, in **one query** (`src/features/route/queries.ts`):

- `useMyRoutes()` is the whole list. `useMyRoute(routeId)` is one of them, and never
  turns into another route: it is null when that id is no longer on the phone.
- `routeRun.ts` holds the rules: which routes are open, which comes first, what Start
  asks about, which button is next. No screen decides these on its own.
- Load scans are stored per route (`scanStore.ts`), and only while the order is at the
  pickup.
- `scanMatch.ts` is a line-for-line copy of the backend's `src/utils/scanMatch.ts`.
  Change both together.

An order with an External ID is shown by that number, with ours small beside it. Use
`mainNumber` and `secondNumber` (`src/features/tasks/orderNumber.ts`).

### Customer shifts

Some customers pay a driver by the hour, and then the driver works a **customer shift** there,
"Dynacare shift" on the screen. It has nothing to do with the on-duty shift on the More tab,
so always write the customer's name with it. `src/features/customerShift/` holds it, and
`GET /api/customer-shifts/mine` returns it: whom the driver may ask for, the open shift and the
last two weeks. While no customer pays by the hour the app shows nothing about it.

- **Start and End are saved on the phone first**, in the queue above, with or without signal.
  The time is that of the tap. The position is added a moment later, when the phone has one,
  and nothing waits for it. `withTaps` in `shift.ts` shows the shift as if the tap had arrived.
- **They are never given up and never kept once refused.** No signal, 401, 408, 426, 429 and
  every 5xx: sent again, without a limit, while the orders behind them go on. Any other 4xx
  is the end of it: the entry goes, and the driver reads the server's message. Two answers say
  nothing about the tap and are tried again: 404 (this server has no customer shifts) and 409
  `SHIFT_BUSY`.
- **`keptAsHistory`** means that the shift had been changed or had run out before the tap
  arrived. The server keeps the time and tells dispatch, and a message tells the driver.
- **Everything else needs signal**: ask, accept, decline, withdraw, report a problem. Without it
  the driver is told that dispatch did not get it, with a button to call.
- **The last answer is kept on the phone** (`copy.ts`), with the login it belongs to, so End is
  there after a restart without signal.
- **Signing out does not end it.** The sign-out question says so, and it names a Start or End
  that would be lost.

### Chat inside a job

Each order has its own thread between the driver and everyone at dispatch. It is opened
with **Chat** on the job, or by tapping the push of a message, and is never on the Chat tab.

- **It follows a switch.** Until `GET /api/auth/me` says `orderChat: true` the job keeps its
  *Text* button. Switch it on (`ORDER_CHAT_ENABLED` on the server) only when every driver has
  1.2.0: an older build shows no count, so a missed push leaves no trace of the message.
- **The count** is `chatUnread`, on the job and on its card in the list. Reading the thread
  clears it.
- **Back** goes to the job of that order. The screen the driver came from stays under it.
- **One thread component**, `src/components/chat/ChatThread.tsx`, for this and for the Chat
  tab. Give it a `key`, so half-typed text never moves from one order's chat to another's.
- **403 closes the thread** with a message: the order went to another driver, was closed off,
  or its route was not sent. Any other failed refresh leaves the messages and the half-typed
  text on screen.

### App version

`version` in `app.config.ts` is the only one the app reads. Every request sends it as
`X-App-Version`, and the More tab shows it. Raise it for every store release: EAS
raises only the build number. Builds before 1.1.0 send no version, and they **delete
waiting proofs on a 426**, so do not set `MIN_DRIVER_APP_VERSION` on the server while
one of them is still in use.

1.2.0 needs two things. The backend that knows `occurredAt` and `fix` must be **live
first**: an older one refuses every step and proof that carries them. And the app needs a
**new native build**, because `expo-image-manipulator` is a native module that older
builds, development builds too, do not contain.

1.3.0 adds customer shifts and no native module. With a backend that does not know them the
app is as it was in 1.2.0, so either may go live first.

### Shift and position

Clocking on is not cosmetic: the backend **refuses to assign work to an off-shift
driver** with a 409. Clocking on requests location permission, calls
`POST /me/shift`, then starts background reporting; clocking off stops it.

- Fixes are buffered to disk and flushed in batches of up to 200 — a courier
  spends real time in underground bays, and the API takes a batch precisely
  because one request per point would drop most of the trail.
- The queue depth is visible on the **More** tab, with a manual "send now". GPS
  failures are silent by nature; a driver buffering for two hours has no other
  way to find out.
- `onShift` is read from the server, not a local flag — an admin deactivating a
  driver, or the 04:00 `pg_cron` job closing an abandoned shift, both change it
  behind the app's back. On launch the app makes the device agree with the API.
- **Off shift, nothing is reported.** That is a privacy commitment, not an
  optimisation.

---

## 3. Things that are absent on purpose

- **A job's chat on the Chat tab.** It belongs to the order and is reached from the job.
- **Vehicle tab.** No table, no endpoint, no data.
- **Barcode scanning** on the capture screen. There is no field to store a scan
  against, so the button would do nothing that survives the request.
- **Editing an order, or seeing anyone else's.** `GET /api/consignments` is
  operator+; a driver may read exactly the jobs assigned to them.
- **Undo.** The lifecycle is forward-only and there is no `CANCELLED` or
  `FAILED` — the user's explicit choice. A mis-captured proof is replaced by an
  admin in the console.
- **Realtime subscriptions.** The live topics (`dispatch:tasks`,
  `dispatch:drivers`) are the dispatcher's. The list polls every 45s and refetches
  on focus and on reconnect, which is the same safety net the console runs
  underneath its subscription.

Each of these is a one-session addition the day the backend grows the feature.

---

## 4. Layout

```
app/                      expo-router routes (see the table above)
src/
  api/       client.ts    fetch + token injection + one 401 refresh-and-retry
             types.ts     the wire contract, hand-written from the backend DTOs
             endpoints.ts every driver-reachable route, and nothing else
  features/
    tasks/   statusFlow   mirror of the server state machine
             arrival      the 100 m check before Arrived
             queries      TanStack Query hooks and cache invalidation
             listedJob    a job not read yet, from the jobs list and the route
    pod/     capture      camera, library, signature → upload files
             outbox       the queue on disk: steps, proofs, customer shift taps
             sync         sends it, in order, and sorts out what comes back
    customerShift/shift   what the driver sees of it, with the waiting taps on top
             copy         the last answer, kept on the phone
             queries      the hooks, Start and End, and what needs signal
    location/tracking     background task, permissions, flush
             buffer       offline queue on disk
  state/     AuthProvider Supabase session
             ShiftProvider shift ↔ GPS, reconciled against the server
  components/              UI primitives transcribed from the mockups
  theme/tokens.ts          the "Iris" tokens, 1:1 from the mockup CSS
```

**Design tokens are literal.** If a colour is not in `theme/tokens.ts`, it is not
in the design — that is what stops a screen inventing a near-miss shade.

Session storage is the **Keychain / Keystore**, not AsyncStorage: the refresh
token can mint access tokens for weeks, and on a courier's phone that is the
credential to a live account. It is chunked because SecureStore warns above 2048
bytes and a Supabase session exceeds it (`src/lib/secureStorage.ts`).

---

## 5. Known gaps

- **`GET /api/drivers/me/consignments` returns no coordinates.** The list
  projection omits `senderLat/Lng`; only the detail endpoint has them. The Map
  tab therefore fans out one detail read per job. Fine for a driver's handful of
  stops, and the reads are cached under the same keys the Task screen uses, so
  opening a job from the map is instant. Adding the four columns to that
  projection would remove the fan-out — a backend change, so it was not made. The Task
  screen already uses them when they come (`listedJob.ts`): without them, and without
  signal, a job that is on no route cannot be marked as arrived before it was opened once.
- **`items[].weightKg` is a Prisma `Decimal`** and arrives as a JSON *string*
  from the list endpoint but a *number* from the detail endpoint. Both are
  accepted and normalised by `toNumber()` in `src/lib/format.ts`.
- **The map needs a Google Maps key on Android.** Without one the map area
  renders blank; everything else, including Navigate, works — it deep-links to
  whichever map app the driver has.
- **Not yet run on a device.** Types, the Metro bundle for Android and
  `expo-doctor` all pass; the camera, signature pad and background GPS need a dev
  build on real hardware to be called verified.
- **No test suite.** Matching the existing driver app, which also has none.
