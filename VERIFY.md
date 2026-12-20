# VERIFY: garmin-connect-personal 0.1.0

Date: 2026-12-19 (America/Costa_Rica)

## Paths

- Source: `/workspace/garmin-connect-personal-plugin`
- Local install: `/home/box/.cursor/plugins/local/garmin-connect-personal`. It is a real directory, not a symlink, and contains 0 symlinks. It holds `plugin.json`, `mcp.json`, `README.md`, `server/` and `skills/`.
- Research copies (kept outside the plugin, not committed): `/workspace/garmin-research/connect-personal-api-python` (official client, commit 958ef58), `/workspace/garmin-research/personal-api-openapi.json` (OpenAPI 3.0.1 extracted from the Garmin Swagger page), and the two schema files
- Validator: ajv 8 in `/workspace/garmin-tools` (kept outside the plugin so the plugin stays zero-dependency)

## Sources used for API facts

- Official client `src/garmin_personal_api/{constants,auth,client}.py`: base URL, token path, headers, the token as a raw JWT body, the `exp` claim, the 1-hour refresh window, and the endpoint paths.
- Garmin Personal API FAQ: `POST .../token` with `Authorization: ApiKey [key]`. Tokens last 24 hours or until the key expires. There are no refresh tokens.
- Personal API OpenAPI spec: response schemas, per-request maximum date ranges, and 204 "no data" on the HRV endpoints.

## Results

| Check | Result | Evidence |
| --- | --- | --- |
| `plugin.json` valid against Agent Plugins 1.0.0 plugin schema (ajv 2020) | PASS | 0 errors |
| `mcp.json` valid against Agent Plugins 1.0.0 mcp schema (ajv 2020) | PASS | 0 errors |
| Validator sanity: a manifest with a `variables` field is rejected; `env.PLUGIN_ROOT` is rejected | PASS | Both rejected, so the validator is actually enforcing the schema |
| `node --check server/index.mjs` | PASS | |
| `initialize`, `ping`, `tools/list` (11 tools) | PASS | |
| `tools/call` with no key gives a clean error naming the key page and both key locations | PASS | |
| Literal unexpanded `${GARMIN_PERSONAL_API_KEY}` is treated as no key | PASS | |
| Token exchange: POST, `Authorization: ApiKey <key>`, `Accept: */*`, JWT body | PASS | mock |
| Data calls send `Authorization: Bearer <token>` | PASS | mock |
| Token cached across calls | PASS | 1 exchange for several calls |
| Token with under 1 hour left is refreshed | PASS | |
| 401 on a data call triggers one re-exchange and a retry | PASS | |
| Invalid key gives a 401 message pointing to the key page | PASS | |
| 403 and 429 (with Retry-After) give actionable messages | PASS | |
| Date validation, unknown-argument rejection, ranges over 366 days rejected | PASS | |
| Range chunking: sleep 71 days becomes 3 requests of at most 31 days; stress 48 days becomes 2 requests of at most 28 days | PASS | |
| Shaped output for HRV (night and range, 204 handled), sleep, Body Battery (descriptor-decoded series), daily summary, stress, activities, activity detail, heart rate, activity types | PASS | |
| Activity ZIP saved, entries listed, overwrite refused by default | PASS | |
| Key-file fallback `~/.config/garmin/connect-personal-api-key` | PASS | |
| Key never appears in server output | PASS | |
| Test suite total | PASS | 44/44 after live fixes (`node tests/run-tests.mjs`) |
| Local install is a real directory and the installed copy runs | PASS | `node --check` OK; initialize and tools/list answered |
| `@anysphere/cursor-plugins` `loadUserLocalPlugins` | SKIPPED | The package is not installed anywhere on the box (searched the filesystem), and `npm view @anysphere/cursor-plugins` returns 404. The `cursor`/`cursor-agent` CLIs are not on the box either. |

## Live smoke test against Luis's Garmin account (2026-12-19, America/Costa_Rica)

The server ran over stdio with `GARMIN_PERSONAL_API_KEY` inherited from the environment. The key and the bearer token were never printed or written anywhere. Dates below are Costa Rica local dates.

| Tool / call | Result | Evidence |
| --- | --- | --- |
| Token exchange (implicit in first call) | PASS | Every data call succeeded with a bearer token |
| `garmin_profile` | PASS | time zone America/Costa_Rica, metric units |
| `garmin_hrv` night 2026-12-19 | PASS | last-night avg 43 ms, weekly avg 44 ms, status BALANCED, 84 readings |
| `garmin_hrv` night 2026-12-18 | PASS | last-night avg 48 ms, status BALANCED, 77 readings |
| `garmin_hrv` range 2026-12-13..19 | PASS | 7 days, all BALANCED |
| `garmin_sleep` night 2026-12-19 | PASS | 6.87 h, score 89 (GOOD); response is the flat DailySleepDTO, not wrapped in `dailySleepDTO` |
| `garmin_sleep` range 2026-12-13..19 | PASS | 7 nights with scores and stages |
| `garmin_body_battery` range 2026-12-13..19 | PASS | 7 days; 2026-12-19 charged 43, drained 64, high 90, low 26; readings decoded through the descriptors (`timestamp`, `bodyBatteryLevel`) |
| `garmin_daily_summary` range 2026-12-13..19 | PASS | 7 days; 2026-12-19 had 7,030 steps and resting HR 52 |
| `garmin_stress` range 2026-12-13..19 | PASS | 7 days; 2026-12-19 overall stress level 40 |
| `garmin_heart_rate` 2026-12-19 | PASS | resting 52, min 49, max 142 |
| `garmin_activities` limit 5 | PASS | 5 activities, newest "Strength" (strength_training) on 2026-12-19 |
| `garmin_activity` | PASS | walking activity detail shaped (distance, pace, HR, elevation) |
| `garmin_activity_file` | PASS | ZIP saved (29,527 bytes) containing `<id>_ACTIVITY.fit` |
| `garmin_activity_types` | PASS | 156 types |

Live shape notes:
- No wrapper or field-name mismatches were found. Sleep timestamps arrive as epoch milliseconds, which the mapper already handles.
- Cosmetic fixes made after the live run: `garmin_stress` now returns snake_case fields (`overall_stress_level`, `rest_seconds`, `low_stress_seconds`, `medium_stress_seconds`, `high_stress_seconds`) instead of Garmin's camelCase keys. Activity distance, durations, speed and training effect are rounded to remove float32 noise such as `4230.337890625`. A test was added or updated for each.
- Body Battery daily reports return 6 readings per day by default (Garmin's `chunks` behavior). `highest`/`lowest` are computed from those readings.

## Deviations from the brief

- **No `variables` declaration in `plugin.json`.** The 1.0.0 schema has `additionalProperties: false` and no `variables` field, so adding one would fail validation. The negative control above confirms this.
- **No `${GARMIN_PERSONAL_API_KEY}` in `mcp.json` env.** Agent Plugins 1.0.0 section 9.2 expands only `${PLUGIN_ROOT}` and `${PLUGIN_DATA}`, and says other placeholder text stays literal. It also says configured env values must not contain secrets. A literal placeholder would also overwrite a real inherited value. The server reads `GARMIN_PERSONAL_API_KEY` from its environment, or else the official key file.

## Not provable in this environment

- Whether the Cursor IDE loads the plugin from `~/.cursor/plugins/local` and shows it in Customize, and whether it passes the inherited environment to the server. This needs Reload Window in the IDE.
- Teams/Enterprise org policy for plugin installation.
- Grok Bot itself loads plugins only from the Cursor dashboard/marketplace, not from `~/.cursor/plugins/local`. A local install does not prove it works in Grok Bot.
- Live shapes for endpoints and cases not exercised above, such as dates with no data or HRV 204 responses.
- Publishing to Marketplace or cursor.directory. Not done, per instructions.
