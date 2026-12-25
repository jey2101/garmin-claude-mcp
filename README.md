# garmin-claude-mcp

Connect your Garmin training data to Claude, and let Claude push structured workouts back to your watch. Free to run. No subscription.

Claude reads your recent activities and wellness data, designs a workout, and writes it to your intervals.icu calendar. Intervals.icu syncs it to Garmin Connect, and it lands on your watch.

> **About this fork:** based on [kbaudour/garmin-claude-mcp](https://github.com/kbaudour/garmin-claude-mcp). It adds tools for detailed activity analysis (`getActivityIntervals`, `getActivityStreams`) and for checking the watch's heart rate settings (`getWatchSettings`) (see [Detailed activity data](#detailed-activity-data)), plus notes on writing workouts that sync cleanly to Garmin.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/kbaudour/garmin-claude-mcp)

## Why it works this way

Garmin's developer API is closed to individuals. Applications are approved for companies, and the program is currently suspended to new applicants. Unofficial libraries that log in with your Garmin password exist, but Garmin has broken them before by changing its auth flow.

Intervals.icu has an official Garmin partnership that predates the program closing. It already syncs both directions, including pushing planned workouts to your watch. It also has a documented API with a personal key. So Claude talks to intervals.icu, and intervals.icu talks to Garmin. Your Garmin password never leaves Garmin.

## What you need

- A Garmin device syncing to Garmin Connect
- A free [intervals.icu](https://intervals.icu) account with Garmin connected under Settings > Integrations, and **"Upload planned workouts" turned on**
- Your intervals.icu API key and athlete id, both under Settings > Developer Settings
- A free Cloudflare account

If "Upload planned workouts" is off, everything below will work perfectly and nothing will ever reach your watch. Check it first.

## Setup

### Option 1: Deploy button

1. Click the button above. Cloudflare forks this repo to your GitHub, provisions the KV namespace and Durable Object, and prompts you for three secrets.
2. Fill in `INTERVALS_API_KEY`, `INTERVALS_ATHLETE_ID`, and `MCP_PASSWORD`. Generate the password with `openssl rand -hex 32`.
3. Deploy. You get a URL like `https://garmin-claude-mcp.<subdomain>.workers.dev`.

### Option 2: Manual

```bash
git clone https://github.com/kbaudour/garmin-claude-mcp
cd garmin-claude-mcp
npm install

npx wrangler kv namespace create OAUTH_KV
# paste the printed id into wrangler.jsonc

npx wrangler secret put INTERVALS_API_KEY
npx wrangler secret put INTERVALS_ATHLETE_ID
npx wrangler secret put MCP_PASSWORD

npm run deploy
```

### Connect it to Claude

In claude.ai, go to Settings > Connectors > Add custom connector and enter your worker URL **with `/mcp` on the end**:

```
https://garmin-claude-mcp.<subdomain>.workers.dev/mcp
```

That path matters. OAuth discovery lives at the domain root, so login will succeed even with the wrong URL, then the connection fails afterward with "Couldn't connect to the server." If you hit that, delete the connector and re-add it with the `/mcp` path rather than editing the URL in place, so the stale registration is discarded.

You will see a password page. Enter your `MCP_PASSWORD`. Once connected on web, it works on mobile too.

## Tools

| Tool | What it does |
| --- | --- |
| `getRecentActivities` | Recent training history |
| `getWellness` | Sleep, HRV, resting HR, recovery signals |
| `listUpcomingEvents` | What is already on the calendar |
| `createWorkout` | Writes a structured workout, which syncs to Garmin |
| `updateWorkout` | Edits an existing planned workout |
| `deleteEvent` | Removes a planned workout |
| `getActivityIntervals` | Per-interval/lap stats for one activity (pace, HR, cadence, power, stride) |
| `getActivityStreams` | Second-by-second data for one activity, or summarised per 10 s / 30 s / minute / km |
| `getWatchSettings` | The heart rate settings the watch used for one activity (max, resting and threshold HR, zone method and zone limits), read from the original Garmin file |
| `getAthleteSettings` | The settings stored in intervals.icu: threshold HR, max HR, HR zones, threshold pace and pace zones per sport, plus resting HR and weight |
| `updateSportSettings` | Changes the settings stored in intervals.icu for one sport: HR zones (top bpm of each zone), LTHR, max HR, threshold pace. Changes intervals.icu's charts and targets, not the watch |
| `getEvents` | Calendar events between two dates, past dates included, to compare planned and completed workouts |
| `getPaceCurve` | Best efforts (400 m, 1 km, mile, 3 km, 5 km, 10 km, half, marathon) over chosen periods, e.g. the last 42 days vs the last year |
| `getGear` | Distance, time and activity count for each pair of shoes tracked in intervals.icu, plus any distance reminders. Can also list other gear types and retired gear. Read-only |

## Detailed activity data

Both tools take an activity id from `getRecentActivities` (for example `i221708978`).

**`getActivityIntervals`** returns one row per interval or lap: start and end time, moving time, distance, pace, grade-adjusted pace, average and max heart rate, cadence (steps/min), power, stride length, intensity and training load. Repeated intervals are also summarised as groups. Use it for rep-by-rep analysis of interval and race-pace sessions.

**`getActivityStreams`** returns the recorded data over time, as compact columns and rows:

| `resolution` | What you get |
| --- | --- |
| `second` | Every recorded point (large: about 3,600 rows per hour) |
| `10s`, `30s`, `minute` (default) | Averages per time bucket, plus the highest heart rate in each bucket |
| `km` | Per-kilometre splits with split time and pace from the split time |

Optional `startSec` and `endSec` limit the data to part of the activity, for example minutes 10 to 20 (`startSec: 600, endSec: 1200`).

Columns appear only when the activity recorded them: distance, pace, heart rate, cadence (steps/min), power, altitude, ground contact time (ms), vertical oscillation (cm) and step length (m).

**`getWatchSettings`** reads the activity's original FIT file and returns the heart rate settings the watch was using: max, resting and threshold heart rate, the zone method (% max HR, % HRR or % LTHR) and the top of each zone. Useful to spot Garmin's auto-detection quietly changing your zones. Activities imported from other devices as TCX/GPX return a "not a FIT file" message.

## Tips for workouts that sync well to Garmin

- **Pace targets need a threshold pace.** Set one in intervals.icu (Settings, Run sport settings). Without it, pace steps arrive on the watch with no target, while heart rate targets still work.
- **Heart rate targets:** write them as a percentage of threshold heart rate, for example `- 30m 81-90% LTHR`.
- **Pace targets:** absolute paces work once threshold pace is set, for example `- 2km 5:35-5:45/km Pace`. The watch may show the middle of the range.
- **Repeats:** a header line such as `Main Set 2x` followed by the steps to repeat.
- **Strength workouts:** use type `WeightTraining` and put the exercise name before the duration, for example `- Squats x12 60s`. Avoid numbers with time units inside the name (`Side plank 30s each side 60s` is read as a 30-second step).
- **Garmin Connect hides the steps** of workouts sent by partner apps. The steps show on the watch and in intervals.icu.
- **Editing:** these workouts are read-only in Garmin Connect. Edit them in intervals.icu (Chrome or Firefox work better than Safari) or ask Claude to update them.

## First prompt to try

```
Pull my wellness data for the last 7 days and my recent activities for the
last 14 days.

Based on what you see there, recovery, training load, how recent runs have
gone, design one run for tomorrow. Walk me through your reasoning before you
create it.

Then create it, and list my upcoming events so I can confirm it landed.
```

Then open Garmin Connect and check tomorrow's date.

## Known issues and limits

- **Claude's free plan allows one custom connector.** This uses that slot.
- **The password page has no rate limiting and no CSRF token.** It is a single-user server behind a random 64 character password. Fine for that. Not production auth.
- **`updateWorkout` and `deleteEvent` are lightly tested.** The read tools and `createWorkout` are confirmed working end to end, watch included.
- **`getActivityIntervals` and `getActivityStreams` are new in this fork.** Large `second` results can be big; prefer `minute`, `km` or a `startSec`/`endSec` window unless you need every point.
- **Token refresh over long periods is untested.** If the connector goes stale, reconnecting takes a few seconds.
- **Anyone with your worker URL sees the password page.** They cannot get further without the password, but the URL is not secret.

## Cost

$0/month. Cloudflare Workers free tier covers 100,000 requests per day. Intervals.icu's free tier includes Garmin sync. Durable Objects have been on the free tier since April 2025, so older guides saying otherwise are out of date.

## License

MIT
