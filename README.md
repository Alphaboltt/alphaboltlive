# Alphabolt Live — Football Streaming Interface

A streaming-first football interface: live fixtures, match rooms centred on a
video player, watchlists, provider adapters and admin diagnostics.

## Run it

```bash
npm install
npm start
# open http://localhost:3000
```

Requires Node 18+. No build step.

## How it works

- **Fixtures** come from PPV.ST (`/api/ppv/streams` proxy, direct
  `api.ppv.st` as fallback), refreshed every 60 seconds and validated
  before replacing listings.
- **RockyVideo** is the secondary provider. Events are fetched through the
  server-side proxy at `/api/rockyvideo/events` (the RockyVideo API sends no
  CORS header, so the browser cannot fetch it directly) and matched to
  fixtures by normalized team names + kickoff time.
- **Player** supports authorized HLS/MP4 URLs, local video files and the
  public test stream, with seek, volume, fullscreen, PiP, quality selection
  and keyboard shortcuts.
- **Watchlist** is stored in `localStorage` and survives reloads.
- **Admin diagnostics** live at `#/admin`: provider availability, matching,
  error log and the rights checklist.

## Server proxy endpoints

- `GET /api/rockyvideo/events` — fetches
  `https://rockyvideo.st/api/events.php?sport=football&limit=1000` with a 10s
  timeout, validates the JSON, caches it for 120s, and serves labelled stale
  cache on upstream failure. Returns `{source: "live"|"cache"|"stale", fetchedAt, events}`.
- `GET /api/ppv/streams` — same pattern for PPV.ST, 60s cache.
- `GET /api/health`

## Rights notice — read this before public playback

Public RockyVideo playback is **disabled** in this codebase
(`PROVIDER_CONFIG.rockyvideo.playbackEnabled = false`). RockyVideo's docs
invite embedding, but RockyVideo states it embeds third-party players and
does not own the broadcast rights, and no commercial licence is published.
Do not enable public playback until written commercial permission and
sublicensed broadcast-rights confirmation for each league and territory are
documented. PPV.ST is a fixtures source only and is not a rights holder for
the matches it lists. A match being live does not mean its stream is
available, and this site never invents scores, goals, cards or commentary.
