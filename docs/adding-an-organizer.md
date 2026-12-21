# Adding an organizer

An organizer is **configuration, not code**. The app has one shared engine
(`src/services/organizerRecipes/engine.ts`) that reads an organizer recipe and
does the rest. Do not add a screen branch, an `if (slug === ...)`, or a new API
wrapper for an organizer.

## 1. Describe the organizer's API as a recipe

Schema version 1 recipes remain valid. Schema version 2 is additive and optional:
it adds `api.auth`, `context` / path templating, dot-path envelopes and guest
mapping (`mapping.guest`, `mapping.card`), search modes (`server`, `roster`,
`none`), cursor pagination, selectable `context_options`, status/conflict paths,
roster enrichment, and an optional `activity` feed. The full contract, security
model, and redaction behavior live in `../HUB_RECIPE_V2.md`.

A v1 recipe is JSON with this shape:

| Key | Meaning |
| --- | --- |
| `organizer.slug` / `organizer.name` | Stable id and display name |
| `database.key` / `database.filename` | Local SQLite identity (one file per organizer) |
| `api.base_url` | API root; the backend overrides it from `Organizer.api_base_url` |
| `capabilities.staff` | Show staff scanning, search, and roster counts |
| `capabilities.gifts` | Show gift collection and gift badges |
| `capabilities.roster_search` | Optional behavior |
| `accreditation.scope` | `daily` (re-accreditable each day) or `lifetime` (once ever) |
| `roster.pagination` | `page_number`, `limit_offset`, or `none` |
| `roster.page_size` and `*_param` | Page size and query parameter names |
| `search.path`, `query_param`, `field_params` | How to look a guest up |
| `code.field`, `code.aliases` | Which response field carries the pass code |
| `endpoints` | `scan`, `manual`, `gift`, `staff_*`; `null` disables one |
| `responses.already_status` | HTTP statuses that mean "already done" |
| `responses.already_codes` | Body flags/keys that mean "already done" |
| `responses.conflict_codes` | Body flags that make even a 409 a real conflict |
| `time.timezone`, `utc_offset_minutes`, `date_format` | Timestamp/date normalization |

Endpoint bodies and queries are templates: `{code}`, `{guest_id}`, `{name}`,
`{value}`, and `{field}` are substituted by the engine.

### The 409 contract

- A body flag in `already_codes`, or a status listed in `already_status`, is
  an idempotent success: the app shows "already accredited/collected" and
  queues nothing. A flag wins even when the status is not listed.
- A status listed in `already_status` that also sets a flag in
  `conflict_codes` is an error. Ofada's `multiple_matches` must stay an error;
  it means the code matched more than one guest, not that this guest is done.
- Any other failure is surfaced to the ambassador unchanged.

## 2. Create the organizer and bind events

1. In the dashboard (or Django admin) create an `Organizer` row: `slug`, `name`,
   `api_base_url`, `is_active`, and the recipe JSON.
2. Bind each event to that organizer. `EventSerializer` accepts `organizer_id`
   and returns `organizer: { id, slug, name, api_base_url }`.
3. Re-run the backend organizer backfill migration if an environment still has
   legacy events without an organizer. The app no longer has a hardcoded event
   table; an unbound event fails closed instead of guessing. A pre-backfill
   environment can temporarily set `EXPO_PUBLIC_LEGACY_ORGANIZER_FALLBACK=1`.

### The database filename

One organizer owns one device SQLite file, so the filename comes from the slug:
`guest_accreditation_<slug>.db` with dashes written as underscores
(`ofada-rice-day` → `guest_accreditation_ofada_rice_day.db`).

That is a single rule on both sides. The dashboard form derives the block on
create and leaves a hand-written filename alone, and the API
(`default_database_for_slug()` in `accreditation/recipe_validation.py`) applies
the same filename when a recipe reaches it without a `database` block or when it
checks for a filename clash. Store it as written: a device that has queued
actions under a file cannot follow a rename, which is also why a bound
organizer's slug cannot change.

## 3. Validate before shipping

```bash
npm run validate:recipe -- ./ofada.recipe.json
npm run validate:recipe -- ./recipes/
```

The validator uses the same schema the app and the registry apply to remote
recipes (`src/services/organizerRecipes/schema.ts`), so anything it rejects is
rejected on the device too.

## 4. Ship a bundled fallback

Add the recipe to `src/services/organizerRecipes/bundled.ts` and export it from
`BUNDLED_RECIPES`. The bundled copy is what the app uses offline and before the
remote registry is reachable. Keep it byte-for-byte equivalent to the backend
row (apart from `version`/`event_id`, which the backend adds).

Adding a bundled organizer requires no native build: recipes are JavaScript
data, so a bundler restart is enough.

## 5. Drive the UI with capabilities

Screens read `profile.supportsStaff`, `profile.supportsGifts`,
`profile.accreditationScope`, and `profile.minimumSearchLength`. They must never
inspect `profile.key`. If an organizer needs a new kind of control, add a
capability flag to the recipe — not a branch keyed on the organizer.

## 6. Test with a mock organizer

`MOCK_RECIPE` is bundled for development. No native build is needed:

```bash
# .env
EXPO_PUBLIC_MOCK_ORGANIZER=1
EXPO_PUBLIC_MOCK_EVENT_ID=99        # optional: bind this event to the mock
EXPO_PUBLIC_MOCK_API_URL=https://your-mock-host/api
```

Restart the bundler (`npx expo start -c`) and the event binds to the mock
organizer. Unit tests can register a recipe directly with
`registerDynamicRecipe()` instead.

## 7. Feature flags

| Variable | Default | Effect |
| --- | --- | --- |
| `EXPO_PUBLIC_DYNAMIC_RECIPES` | `0` | Fetch `GET /organizer-recipes/` with ETag, cache it on the device, validate, and keep the last-known-good list |
| `EXPO_PUBLIC_HUB_RECIPES` | `0` | Also fetch a per-event `GET /events/<id>/recipe/` and mirror accreditations to the backend reports |
| `EXPO_PUBLIC_LEGACY_ORGANIZER_FALLBACK` | `0` | Treat an unbound event as Flying Fish. Pre-backfill environments only; leave off once the backfill migration has run |

Resolution order per event: dynamic registry → per-event recipe → bundled
recipe → `UnsupportedOrganizerError`. An unknown organizer never falls back to
another organizer's API or database.

## 8. Queued actions

Every queued action stores the organizer it was captured for and the recipe
version (`pending_actions.organizer_id`, `pending_actions.recipe_version`).
Replay refuses to send an action to a different organizer and records it as a
conflict. `recipe_version` is logged with each replay so a support report can
show which recipe produced a write.

## 9. Checklist

- [ ] Recipe validates (`npm run validate:recipe`)
- [ ] Bundled recipe added (offline support)
- [ ] Organizer row created and events bound in each environment
- [ ] `npx tsc --noEmit`, `npx expo lint`, `npm test`
- [ ] Device smoke: roster download, scan, manual check-in, 409 already flow
