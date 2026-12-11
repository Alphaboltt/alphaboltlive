'use strict';
/**
 * Alphabolt Live — server
 * Serves the static frontend from public/ and provides two server-side
 * proxy endpoints so the browser never hits a provider API directly
 * (avoids CORS errors, e.g. RockyVideo sends no Access-Control-Allow-Origin).
 *
 * No credentials are used or exposed anywhere in this server.
 */
const express = require('express');
const path = require('path');

const app = express();
const PORT = process.env.PORT || 3000;

const ROCKY_URL = 'https://rockyvideo.st/api/events.php?sport=football&limit=1000';
const PPV_URL = 'https://api.ppv.st/api/streams';
const FETCH_TIMEOUT_MS = 10000;
const ROCKY_CACHE_MS = 120 * 1000;
const PPV_CACHE_MS = 60 * 1000;

/** Fetch JSON with a hard timeout. */
async function fetchJson(url) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
  const started = Date.now();
  try {
    const res = await fetch(url, {
      signal: controller.signal,
      headers: { 'User-Agent': 'AlphaboltLive/1.0 (+https://github.com/Alphaboltt/alphaboltlive)', Accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`upstream HTTP ${res.status}`);
    const data = await res.json();
    return { data, latencyMs: Date.now() - started };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Simple validated cache.
 * validate(data) must return true for a good payload, else the fetch is
 * treated as a failure and stale cache (if any) is served with a warning.
 */
function makeProxy({ url, cacheMs, validate, sourceName }) {
  let cache = null; // { data, fetchedAt, latencyMs }
  return async (req, res) => {
    const now = Date.now();
    if (cache && now - cache.fetchedAt < cacheMs) {
      return res.json({ source: 'live', cached: true, fetchedAt: new Date(cache.fetchedAt).toISOString(), latencyMs: cache.latencyMs, ...cache.data });
    }
    try {
      const { data, latencyMs } = await fetchJson(url);
      if (!validate(data)) throw new Error('upstream response failed validation');
      cache = { data, fetchedAt: now, latencyMs };
      return res.json({ source: 'live', cached: false, fetchedAt: new Date(now).toISOString(), latencyMs, ...data });
    } catch (err) {
      if (cache) {
        return res.json({
          source: 'stale',
          warning: `Upstream ${sourceName} fetch failed (${err.message}); serving last validated data from ${new Date(cache.fetchedAt).toISOString()}.`,
          fetchedAt: new Date(cache.fetchedAt).toISOString(),
          latencyMs: cache.latencyMs,
          ...cache.data,
        });
      }
      return res.status(502).json({ source: 'unavailable', error: `Upstream ${sourceName} fetch failed: ${err.message}` });
    }
  };
}

const rockyValidate = (d) =>
  d && typeof d === 'object' && d.success === true && Array.isArray(d.events) &&
  d.events.every((e) => e && typeof e === 'object' && typeof e.id !== 'undefined' && typeof e.title === 'string' && typeof e.start_timestamp === 'number');

const ppvValidate = (d) =>
  d && typeof d === 'object' && d.success === true && Array.isArray(d.streams);

app.get('/api/rockyvideo/events', makeProxy({ url: ROCKY_URL, cacheMs: ROCKY_CACHE_MS, validate: rockyValidate, sourceName: 'RockyVideo' }));
app.get('/api/ppv/streams', makeProxy({ url: PPV_URL, cacheMs: PPV_CACHE_MS, validate: ppvValidate, sourceName: 'PPV.ST' }));

app.get('/api/health', (req, res) => res.json({ ok: true, time: new Date().toISOString() }));

app.use(express.static(path.join(__dirname, '..', 'public')));
// SPA fallback for hash-less deep links
app.get('*', (req, res) => res.sendFile(path.join(__dirname, '..', 'public', 'index.html')));

app.listen(PORT, () => console.log(`Alphabolt Live listening on http://localhost:${PORT}`));
