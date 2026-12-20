# Garmin Connect Personal plugin

An Agent Plugin (root `plugin.json`, `mcp.json`, one skill) that lets agents read your own Garmin Connect data through Garmin's official **Garmin Connect Personal API**. It includes a zero-dependency Node.js stdio MCP server (Node 18+).

## Setup

1. Sign in to Garmin Connect and open https://connect.garmin.com/app/settings/personalApiToken. Choose **Create Key**, accept the terms, pick an expiry, and copy the key. It is shown only once.
2. Give the key to the server in one of these ways:
   - Set the environment variable `GARMIN_PERSONAL_API_KEY` where the MCP server runs, or
   - Save the key, and nothing else, to `~/.config/garmin/connect-personal-api-key`. This is the same default file Garmin's official Python client uses.
3. Install the plugin (for local development in Cursor IDE, copy this folder to `~/.cursor/plugins/local/garmin-connect-personal`), then reload.

The server swaps the key for a 24-hour bearer token (`POST /personalapitoken-service/personal-api/personal-api-key/token` with `Authorization: ApiKey <key>`). It keeps the token in memory and gets a new one when less than an hour of validity remains, the same refresh window the official client uses. The key is never written to disk by this plugin.

### Why `mcp.json` has no `env` entry for the key

Agent Plugins 1.0.0 expands only `${PLUGIN_ROOT}` and `${PLUGIN_DATA}`. It says other placeholder text stays literal, and it has no portable way to declare secrets. The 1.0.0 `plugin.json` schema also has no `variables` field. So the key comes from the inherited environment or the key file above. The server treats a literal `${GARMIN_PERSONAL_API_KEY}` value as "no key".

## Tools

| Tool | Endpoint(s) |
| --- | --- |
| `garmin_hrv` | `GET /hrv-service/hrv/{date}`, `GET /hrv-service/hrv/daily/{start}/{end}` |
| `garmin_sleep` | `GET /sleep-service/sleep/dailySleep?date=`, `GET /sleep-service/sleep/dailySleepSummariesByDate` (31 days max per request) |
| `garmin_body_battery` | `GET /wellness-service/wellness/bodyBattery/reports/daily` (31 days max) |
| `garmin_daily_summary` | `GET /usersummary-service/v2/dailysummaries` (1 year max) |
| `garmin_stress` | `GET /usersummary-service/stats/stress/daily/{start}/{end}` (28 days max) |
| `garmin_heart_rate` | `GET /wellness-service/wellness/dailyHeartRate?date=` |
| `garmin_activities` | `GET /activitylist-service/activities/search/activities` |
| `garmin_activity` | `GET /activity-service/activity/{activityId}` |
| `garmin_activity_file` | `GET /download-service/files/activity/{activityId}` (ZIP) |
| `garmin_activity_types` | `GET /activity-service/activity/activityTypes/simple` |
| `garmin_profile` | `GET /userprofile-service/userprofile/settings` |

Every data tool except `garmin_activity_file` accepts `raw: true` to include Garmin's unmodified JSON.

The Personal API also offers steps, hydration, SpO2, VO2 max, fitness age, heart-rate zones, weight, nutrition, menstrual cycle, wellness activity summaries and activity workouts. This version does not wrap them.

## Environment overrides (tests only)

- `GARMIN_API_BASE_URL`: data base URL. Defaults to `https://personal.connectapi.garmin.com`. `GARMIN_PERSONAL_API_BASE_URL` is also accepted, as in the official client.
- `GARMIN_AUTH_URL`: token base URL. Defaults to the data base URL.
- `GARMIN_PERSONAL_API_KEY_FILE`: alternative key file path.

## Development

```
node --check server/index.mjs
node tests/run-tests.mjs
```

Personal use only. Garmin's terms prohibit commercial use of the Personal API.
