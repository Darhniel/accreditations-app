# Android terminal build and hardware

The app is an Expo-managed project: there is no committed `android/` or `ios/`
directory. Native behavior lives in `app.json` and local Expo modules, and the
installable binary is produced by EAS. `npx expo prebuild` generates native
projects on demand; never edit generated native files by hand.

## Build and install the preview APK

The `preview` profile in `eas.json` builds an installable Android APK
(`distribution: internal`, `android.buildType: apk`) with both recipe flags on
(`EXPO_PUBLIC_HUB_RECIPES=1`, `EXPO_PUBLIC_DYNAMIC_RECIPES=1`) and the
production API URL.

```bash
# from accreditations-app
npx eas-cli@latest build --platform android --profile preview
```

When the build finishes, EAS prints a download URL for the `.apk`. On the
terminal you can either open that URL in a browser or sideload over USB:

```bash
adb install -r path/to/accredit-preview.apk
```

For a fresh reinstall replace `-r` as needed; `-r` keeps app data (signed-in
session and the per-organizer SQLite databases with any queued offline actions).

## Before device validation: create the Hakuna Matata event

The app resolves each event's organizer from the signed-in event list (the
backend event → organizer binding). Nothing on the device hardcodes a Hakuna
event id. In the target environment:

1. Apply backend migration `0013_seed_hakuna_organizer`. It creates the
   `hakunamatata` organizer and its recipe.
2. In the dashboard, open **Events → New event**, enter the Hakuna Matata event
   details and choose **Hakuna Matata** in **Organizer \***.
3. Assign at least one ambassador to the event.

The local development database already has `Hakuna Matata (Local Test)`
(id 18, organizer 3) assigned to the test ambassador.

## Local Expo module: `modules/terminal-hardware`

The vendor SDK behavior from the QS5501L/5501H demo (`printersdk/`) is wrapped
in a local Expo module. It is discovered by Expo autolinking and included in
every Android build; no `app.json` plugin entry is needed.

Native files:

- `TerminalHardwareModule.kt` – Expo module `TerminalHardware`. Exposes
  `getStatus()`, `printSlip(payload)`, `triggerScan()` and the `onScan` event.
- `TerminalHardware.kt` – opens `/dev/ttyMT1` at `115200` baud through the
  vendor `android.zyapi.CommonApi` / `libzyapi_common.so`, selects GPIO pin
  `68` for the 5501H and `84` for every other model, runs the vendor startup
  commands, listens for the hardware scan key (`ismart.intent.scandown`) and
  scanner result broadcasts (`com.qs.scancode` with a `code` extra), and emits
  scanned codes to JavaScript. It also reads scan codes from the serial port.
- `SlipRenderer.kt` – builds the centered ESC/POS text slip (accreditation
  point, divider, guest name, divider, package type, package days, family
  size, card used, print date/time) for the 58 mm printer, matching the
  organizer's slip. `TerminalHardware.printSlip` sends it to the printer serial
  port in small chunks so the printer buffer does not cut the slip off.
- `android/libs/` is not used; the vendor `core.jar` is only needed for the
  barcode examples, which the check-in slip does not use.
- `android/src/main/jniLibs/` ships the vendor `libzyapi_common.so` for
  `arm64-v8a`, `armeabi-v7a` and `armeabi`.

JavaScript side (`src/services/terminalHardware.ts`):

- `printOrganizerSlip(print)` sends the check-in response's `print` object to
  the printer. It never throws; on failure it returns a notice that the screen
  shows without undoing the check-in. It runs on Android only and returns
  silently on web/other platforms. Print failures are logged in logcat under
  `TerminalHardware` (native) and with `console.warn` (JS). Out-of-paper is
  detected from the printer status packet `1C 00 0C 0F` on the serial port and
  shown as "Slip not printed: Printer is out of paper…". The verify screen
  shows a **Reprint slip** button under the result when the response has a
  print payload, so staff can print again after fixing a printer problem
  without checking the guest in again.
- `subscribeToTerminalScans(listener)` feeds hardware scans into the same
  verification path as camera scans.
- `getTerminalHardwareStatus()` drives the "Hardware scanner ready" hint. The
  scanner screen can work without camera permission when the built-in scanner
  is present.

## What works in the current build

- Online and offline guest lookup for Hakuna Matata: booking id, roster search,
  and card-token search against cached cards (including secondary cards).
- Family members: the search lists matching pass cards as separate rows, the
  verify screen lets the operator select a family member, and each member is
  accredited individually with its own card token. Offline queues keep the
  selected card token and mark only that member.
- Selectable accreditation point: the app loads `GET /api/mobile/accreditation-points/`,
  caches the options per organizer database, remembers the selection, and
  requires one before check-in. Offline check-ins queue the selected point with
  the lookup field so `POST /api/mobile/checkin/` can be replayed later.
- Check-in status handling: `is_already_accredited: true` responses are treated
  as idempotent "already" results; date-window / no-days 400 responses surface
  the server message as a conflict and are not retried forever.
- Guest detail fields: photo URL, package type, booking status, used/remaining
  days, pass cards, and the active card are stored and shown from the local
  roster cache.
- The check-in response's `print` object is shown as a preview slip on the
  verification screen and sent to the built-in printer on online check-ins. For
  an offline check-in the app builds the slip from the cached guest, the
  selected family member card and the chosen accreditation point, and prints it
  at once. The queued row is marked `slip_printed = 1`, so the sync worker does
  not print again when it replays that check-in. Rows queued by an older build
  keep `slip_printed = 0` and still print their slip on replay.
- The hardware scan key delivers codes through the scanner screen without the
  camera. Camera scanning still works as a fallback on devices without the
  built-in scanner.

## On-device validation checklist

Test on the actual QS5501 terminal(s):

1. Install the fresh preview APK with `adb install -r <apk>`.
2. Sign in as an ambassador assigned to the Hakuna Matata event and open it.
3. Open the scanner screen. After about two seconds the hint should read
   "Hardware scanner ready — press the scan key".
4. Press the hardware scan key on a known booking or card QR code. The verify
   screen should open with the scanned code.
5. Choose an accreditation point, press **Check-In**, and confirm the paper
   slip prints with the logo, guest name, point, package, family size, card
   used and date/time.
6. Test one offline check-in: the slip must print at once. Then reconnect and
   confirm the replay does not print a second slip. Check also that a check-in
   queued before this update still prints its slip once on replay.
7. Test a secondary card code (`<booking>-C2`) and an already-accredited guest
   (the server's 400 `is_already_accredited` response should show "Already
   recorded" with no new slip).

If the scanner key or printer does nothing, check `adb logcat -s TerminalHardware`
for serial open (`/dev/ttyMT1`), GPIO and print failure messages. A failed
print also shows "Slip not printed: …" on the screen: the verify screen shows it
in red under the result, and the events screen adds it to the result popup.
The vendor firmware must allow the app to access the serial device.
