# Onboarding a walk-in event (MyKiya Trade Fair API)

This guide maps the attached `API-DOCUMENTATION.md` onto the organizer recipe
contract and walks through creating the organizer, binding the event, assigning
ambassadors, and verifying accreditation in the mobile app.

> **Who adapts.** Organizer APIs are not ours to change, so the gaps below are
> our recipe layer's job, not the organizer's. The contract is being extended in
> `HUB_RECIPE_V2.md` so auth, path parameters, response envelopes, guest field
> mapping, and search strategy are configuration. The one thing configuration
> cannot invent is an operation that records attendance. The attached API has
> no check-in endpoint, so it cannot accredit a guest until either the organizer
> exposes one or we import the roster and accredit natively.

---

## 1. What the attached API provides

| Method | Endpoint | Auth | What it does |
| --- | --- | --- | --- |
| POST | `/auth/login` | No | Obtains a bearer token |
| GET | `/auth/me` | Yes | Current user |
| POST | `/walkin/register` | No | Creates a walk-in guest and returns `checkin_code` |
| GET | `/walkin/table/{table_code}` | No | Event branding for a table QR |
| GET | `/walkin/event/{event_id}/submissions` | Yes (owner) | Lists walk-in registrations |

The event in the examples is **MyKiya Trade Fair - Walk-In Registration**
(`event_id: 107`). The guest code is a short numeric string such as `"442"`.

---

## 2. Recipe-contract readiness

Each row is checked against the actual engine
(`src/services/organizerRecipes/engine.ts`, `strategies.ts`,
`src/services/organizerCommon.ts`). **Status describes today's v1 recipe
contract, not what the organizer must change.** Everything marked “Blocker”
below becomes expressible in v2 except the check-in operation.

| API doc feature | Recipe contract | Status |
| --- | --- | --- |
| Base URL `https://accredit.vip/api/v1` | `api.base_url` | Supported |
| Bearer token from `/auth/login` (7-day expiry) | No auth field; requests send only `Content-Type` | **Blocker** for owner-only endpoints |
| Roster `GET /walkin/event/{event_id}/submissions` | `roster.path` is concatenated literally; no path templating | **Blocker** unless the base URL is event-scoped |
| Pagination `offset` / `limit` | `roster.pagination: "limit_offset"` | Supported, but not documented on the submissions endpoint |
| Guest fields `first_name`, `last_name`, `full_name`, `checkin_code` | Engine reads `name` and `unique_code` (daily passes raw rows through; lifetime maps `name`/`unique_code`/`code`) | **Blocker**; there is no per-field mapping block |
| Search / lookup | `search.path` + `query_param` | **Blocker**; no search endpoint is documented |
| Scan / manual check-in | `endpoints.scan` or `endpoints.manual` is required by the schema | **Blocker**; no check-in endpoint exists |
| “Already accredited” conflict | `responses.already_status` / `already_codes` | **Blocker**; no check-in semantics documented |
| ISO 8601 timestamps | `time.date_format: "iso"` | Supported |
| `429 Retry-After` | Treated as a transient error and queued | Supported |
| Errors `{ "detail": ... }` | Engine reads `message`, not `detail` | Cosmetic (UI falls back to a status message) |

### Why the URL scoping is a blocker

`fetchOrganizerRoster()` does:

```ts
request(recipe, `${recipe.roster.path}${query}`)
```

It never substitutes `{event_id}`. A path of
`/walkin/event/{event_id}/submissions` is requested literally, braces included.

There is a temporary workaround: make the organizer's `api_base_url`
`https://accredit.vip/api/v1/walkin/event/107` and the roster path
`/submissions`. That binds one Organizer row to exactly one event, so the same
vendor cannot serve a second event without a second organizer row. It also
does not solve auth, search, fields, or check-in.

---

## 3. Minimum API surface the app needs

The shared engine needs three things. The shapes below are the smallest set
that works with today's contract (no engine change).

### 3.1 Roster page

```http
GET {base}/guests/?limit=200&offset=0
Authorization: Bearer <event-service-token>
```

```json
{
  "total": 481,
  "guests": [
    {
      "id": 18,
      "name": "Jane Doe",
      "unique_code": "442",
      "phone": "+2348101143265",
      "is_accredited": true,
      "accredited_at": "2026-12-10T09:12:04.120Z"
    }
  ]
}
```

`name` and `unique_code` are mandatory names. If the API keeps
`first_name`/`last_name`/`checkin_code`, either normalize in an adapter or add a
generic `fields` mapping to the recipe contract.

### 3.2 Lookup

```http
GET {base}/guests/?q=jane&limit=200
```

The engine accepts the same `guests` array (or a single `guest` object). A
dedicated `/guests/lookup/?q=` path works too, as long as it returns the same
shape.

### 3.3 Check-in

```http
POST {base}/checkin/
Authorization: Bearer <event-service-token>
Content-Type: application/json

{ "unique_code": "442" }
```

- Success `200`:

```json
{
  "message": "Guest accredited",
  "guest": {
    "id": 18,
    "name": "Jane Doe",
    "unique_code": "442",
    "is_accredited": true,
    "accredited_at": "2026-12-10T09:12:04.120Z"
  }
}
```

- Already accredited `409` (this is the idempotent success the app displays):

```json
{
  "message": "Guest already accredited",
  "already_accredited": true,
  "guest": {
    "id": 18,
    "name": "Jane Doe",
    "unique_code": "442",
    "is_accredited": true,
    "accredited_at": "2026-12-10T09:12:04.120Z"
  }
}
```

- Manual check-in by id: same endpoint with `{ "guest_id": 18 }`, or a separate
  `/checkin/manual/` path.
- The success body must include `guest`; the engine rejects a response without
  it. Do not send `"ok": false` on a successful check-in, because the engine
  treats that as an error.

### 3.4 Auth decision

The app cannot attach a bearer token today. Pick one:

1. **Public, event-scoped endpoints** for roster/search/check-in, protected by a
   per-event key in the path or query and rate limiting. This needs no engine
   change.
2. **Add `api.auth` to the recipe** (for example a revocable per-event token
   delivered with the recipe) and send `Authorization` from `request()`. This is
   an engine change and needs tests; never embed a 7-day user token in a recipe.

The owner-only `/walkin/event/{id}/submissions` endpoint cannot be used as-is.

---

## 4. Create the organizer in the dashboard

1. Sign in to the dashboard as an admin.
2. Open **Organizers → New organizer**.
3. Fill in:
   - **Name**: `MyKiya Trade Fair`
   - **Slug**: `mykiya-walkin` (`a-z`, `0-9`, single dashes; cannot change once
     an event is bound)
   - **API base URL**: the final accreditable base, for example
     `https://accredit.vip/api/v1/walkin/event/107`
   - **Active**: on
4. Replace the starter recipe with the target recipe in section 5, adjusted to
   the final endpoint paths.
5. Save. The dashboard derives the database filename from the slug:
   `guest_accreditation_mykiya_walkin.db`. Do not hand-edit it unless you have a
   reason; a bound device cannot follow a rename.

Validate locally before saving if you keep recipes in the repo:

```bash
npm run validate:recipe -- ./mykiya.recipe.json
```

---

## 5. Target recipe (valid only after Gate 0)

This is the recipe shape for the API contract in section 3. It intentionally
uses an event-scoped base URL because the engine does not template paths. If the
engine gains `{event_id}` path support, move `/walkin/event/107` back into the
paths instead.

```json
{
  "schema_version": 1,
  "organizer": { "slug": "mykiya-walkin", "name": "MyKiya Trade Fair" },
  "database": {
    "key": "mykiya-walkin",
    "filename": "guest_accreditation_mykiya_walkin.db"
  },
  "api": { "base_url": "https://accredit.vip/api/v1/walkin/event/107" },
  "capabilities": { "staff": false, "gifts": false, "roster_search": true },
  "accreditation": { "scope": "lifetime", "unique": true },
  "roster": {
    "path": "/guests/",
    "pagination": "limit_offset",
    "page_size": 200,
    "limit_param": "limit",
    "offset_param": "offset",
    "items_field": "guests",
    "total_field": "total"
  },
  "search": {
    "path": "/guests/",
    "query_param": "q",
    "min_length": 2,
    "field_params": {
      "q": "q",
      "unique_code": "unique_code",
      "name": "name"
    }
  },
  "code": { "field": "unique_code", "aliases": ["checkin_code", "code"] },
  "endpoints": {
    "scan": {
      "method": "POST",
      "path": "/checkin/",
      "body": { "unique_code": "{code}" }
    },
    "manual": {
      "method": "POST",
      "path": "/checkin/",
      "body": { "guest_id": "{guest_id}" }
    },
    "gift": null,
    "gift_status": null,
    "staff_list": null,
    "staff_lookup": null,
    "staff_accredit": null
  },
  "responses": {
    "already_status": [409],
    "already_codes": ["already_accredited"],
    "conflict_codes": []
  },
  "time": {
    "timezone": "Africa/Lagos",
    "utc_offset_minutes": 60,
    "date_format": "iso"
  }
}
```

Notes:

- `scope: "lifetime"` matches one accreditation per guest. Use `"daily"` only if
  the venue re-admits guests on multiple days.
- `already_status: [409]` also treats a bare 409 as “already”. If the API uses
  409 for a real conflict, add the conflict flag to `conflict_codes`.
- `roster.items_field` is also used to read search results. Keep it `guests`.
- `code.field` is currently validated but not used for normalization; the guest
  rows themselves must carry `unique_code` (or `code` for lifetime mapping).

---

## 6. Create and bind the event

1. Open **Events → New event**.
2. Enter the basics: name (`MyKiya Trade Fair`), description, venue
   (`MTN Plaza, Falomo Underbridge, Falomo Ikoyi`), start and end dates.
3. Choose the organizer from the required **Organizer** selector. The event
   cannot be saved without one.
4. Add at least one **accreditation point** (location) and any guest categories.
   The app uses these for manual check-in and reporting.
5. Save. The backend now returns this event's organizer in the ambassador API.

Event IDs are assigned by the backend, not by the walk-in API. If the walk-in
API is event-scoped (`/walkin/event/107`), keep the mapping from this event to
`107` in the organizer's `api_base_url` or in the eventual path template; do not
copy `107` into the app.

---

## 7. Assign ambassadors

1. Open the event from **Events**.
2. Go to the **Ambassadors** tab.
3. Click **Add ambassadors**, select the staff who will scan at the gate, and
   assign them.
4. Confirm they appear in the assigned list.

Only assigned ambassadors see the event in the app. The app lists events
newest-first.

---

## 8. Verify recipe delivery

With an admin session token:

```bash
curl -H "Authorization: Bearer <admin-token>" \
  https://<backend>/api/events/<event-id>/recipe/
```

Confirm:

- `organizer.slug` is `mykiya-walkin`
- `api.base_url` is the final base
- `endpoints.scan` and `endpoints.manual` are present
- `roster` and `search` match section 5

The admin event form must also show the organizer when editing the event.

---

## 9. App smoke test

On a device/development build (not Expo web; SecureStore is native-only):

1. Log in as an assigned ambassador.
2. Confirm the event appears, newest-first, and select it.
3. Wait for the roster download to finish.
4. **Scan**: scan a walk-in guest QR that carries the `checkin_code` (for
   example `442`). Expect success and the guest's name.
5. Scan the same code again. Expect “already accredited”, not an error, and no
   duplicate queue entry.
6. **Manual check-in**: search by name or code, open the guest, and check in.
7. Go offline, scan once, come back online, and confirm the queued action
   replays against `mykiya-walkin` only.
8. An unknown/unbound event must fail with an explicit unsupported-organizer
   message; it must never fall back to Flying Fish.

Environment requirements for a locally built app:

```bash
EXPO_PUBLIC_HUB_RECIPES=1
EXPO_PUBLIC_DYNAMIC_RECIPES=0   # optional; registry list, not required
EXPO_PUBLIC_LEGACY_ORGANIZER_FALLBACK=0
```

`HUB_RECIPES=1` is required for a new organizer that has no bundled fallback.
Restart the bundler after changing `.env`.

---

## 10. Verify reporting

1. Complete a check-in in the app.
2. Open **Reports**, choose the event, and confirm the check-in appears in the
   totals, category/location charts, ambassador activity, recent check-ins, and
   guest list, labelled as an organizer accreditation.
3. Export the Excel report and confirm the organizer totals are included.

---

## 11. What we do next

Organizer APIs stay as they are; we extend our layer to absorb their shape.
`HUB_RECIPE_V2.md` is the contract for that work.

1. **Confirm the attendance operation.** Ask the organizer whether their full
   API has a check-in endpoint that the walk-in summary omitted. If not, decide
   between importing walk-ins into our event (native check-in) and treating
   registration as the only operation.
2. **Ship recipe v2 slices 1–3** (schema, engine core, search modes) so paths,
   auth, envelopes, field names, and search no longer need organizer changes.
3. **Ship v2 slices 4–5** (safe credential delivery and the dashboard “Test
   connection”) so onboarding fails in the form, not at the gate.
4. **Then** finish this guide's recipe and run the device smoke test in section
   9 against the real event.

No organizer is asked to change their API to fit our schema.
