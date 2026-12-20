---
name: garmin-connect-personal
description: Use when the user asks about their own Garmin Connect data, such as HRV or HRV status, sleep or sleep score, Body Battery or recovery, resting heart rate, stress, daily steps, workouts or activities, training effect, or downloading an original .FIT activity file. Calls the garmin-connect-personal MCP tools, which read the Garmin Connect Personal API.
---

# Garmin Connect Personal

Read-only access to the user's own Garmin Connect data through Garmin's official Personal API.

## Tools

| Tool | Use for |
| --- | --- |
| `garmin_hrv` | HRV. Pass `date` for one night with readings; pass `start_date`/`end_date` for daily summaries (defaults to the last 7 days). |
| `garmin_sleep` | Sleep. One date gives full detail (stages, score, SpO2, sleep need); a range gives nightly summaries. |
| `garmin_body_battery` | Body Battery charged, drained, high, low and latest per day; `include_readings` adds the intraday series. |
| `garmin_daily_summary` | Steps, calories, resting HR, stress, Body Battery and intensity minutes per day. |
| `garmin_stress` | Daily stress levels and durations. |
| `garmin_heart_rate` | Resting, min and max heart rate for one date. |
| `garmin_activities` | List activities; filter by dates, `activity_type`, `activity_sub_type`; paginate with `start`/`limit`. |
| `garmin_activity` | One activity's details by `activity_id`. |
| `garmin_activity_file` | Save the original activity ZIP (contains the .FIT file) to disk. |
| `garmin_activity_types` | Valid activity type keys for filtering. |
| `garmin_profile` | Confirm the key works; shows time zone and units. |

## Rules

- Dates are `YYYY-MM-DD` in the user's local calendar. Use the same date for one day.
- Report only values the tools return. If a field or day is missing, say the data is not available; do not estimate it.
- Durations from sleep are seconds (an hours field is included); activity distances are meters.
- If a tool reports a missing key, tell the user to create one at https://connect.garmin.com/app/settings/personalApiToken and set `GARMIN_PERSONAL_API_KEY` or save it to `~/.config/garmin/connect-personal-api-key`.
- On HTTP 429, wait before retrying and ask for smaller ranges.
- Add `raw: true` only when the user needs fields the shaped output omits.
