'use strict';
/* Alphabolt Live — frontend
 * Streaming-first interface. Fixtures come from PPV.ST (via our proxy,
 * direct API as fallback). RockyVideo is the secondary provider: its events
 * are matched to fixtures, but public playback stays DISABLED until
 * commercial permission and broadcast rights are verified.
 */
const PROVIDER_CONFIG = {
  ppv: { name: 'PPV.ST', role: 'fixtures', endpoint: '/api/ppv/streams', directEndpoint: 'https://api.ppv.st/api/streams' },
  rockyvideo: {
    name: 'RockyVideo', role: 'secondary provider', endpoint: '/api/rockyvideo/events',
    // Playback is held until written commercial permission and sublicensed
    // broadcast-rights confirmation are documented for each league/territory.
    playbackEnabled: false,
    commercialPermission: false,
    broadcastRights: false,
  },
  authorized: { name: 'Authorized source', endpoint: '' }, // plug a rights-holder endpoint here
};

const state = {
  fixtures: [],           // {id,name,league,startsAt,endsAt,poster,alwaysLive,category,ppvUri,rocky}
  rockyEvents: [],
  rockySource: 'unknown', // live | cache | stale | unavailable | snapshot
  rockyFetchedAt: null,
  ppvSource: 'unknown',
  ppvFetchedAt: null,
  leagueFilter: 'All',
  search: '',
  diag: [],               // {time, level, message}
  refreshTimer: null,
  roomTimer: null,
  player: null,           // current player controller (cleanup on leave)
};

const $ = (s, r) => (r || document).querySelector(s);
const app = document.getElementById('app');
const WATCH_KEY = 'abl-watchlist-v1';

function log(level, message) {
  state.diag.unshift({ time: new Date().toISOString(), level, message });
  if (state.diag.length > 100) state.diag.length = 100;
}
function esc(s) { return String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c])); }
function fmtTime(ts) { // WAT
  return new Date(ts * 1000).toLocaleString('en-GB', { timeZone: 'Africa/Lagos', weekday: 'short', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' });
}
function statusOf(f) {
  const now = Date.now() / 1000;
  if (f.alwaysLive) return 'live';
  if (now < f.startsAt) return 'upcoming';
  if (now <= f.endsAt) return 'live';
  return 'completed';
}
function statusBadge(f) {
  const s = statusOf(f);
  if (s === 'live') return '<span class="badge live">Live</span>';
  if (s === 'upcoming') return '<span class="badge upcoming">Upcoming</span>';
  return '<span class="badge completed">Completed</span>';
}
function normalizeTeam(name) {
  return String(name || '').toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '') // Málaga -> Malaga
    .replace(/&/g, 'and').replace(/[^a-z0-9]+/g, ' ').trim()
    .replace(/\bafc\b/g, '').replace(/\s+/g, ' ').trim();
}
function splitTeams(title) {
  const parts = String(title || '').split(/\s+(?:vs\.?|v\.?|-)\s+/i);
  if (parts.length >= 2) return [parts[0].trim(), parts.slice(1).join(' ').trim()];
  return [String(title || '').trim(), ''];
}
function getWatchlist() { try { return JSON.parse(localStorage.getItem(WATCH_KEY) || '[]'); } catch { return []; } }
function setWatchlist(list) { try { localStorage.setItem(WATCH_KEY, JSON.stringify(list)); } catch {} updateWatchCount(); }
function isWatched(id) { return getWatchlist().includes(id); }
function toggleWatch(id) {
  const list = getWatchlist();
  const i = list.indexOf(id);
  if (i >= 0) list.splice(i, 1); else list.push(id);
  setWatchlist(list);
  render();
}
function updateWatchCount() { const el = document.getElementById('watchCount'); if (el) el.textContent = String(getWatchlist().length); }

/* ---------- fetching + validation ---------- */
async function fetchJson(url, timeoutMs = 10000) {
  const c = new AbortController();
  const t = setTimeout(() => c.abort(), timeoutMs);
  try {
    const res = await fetch(url, { signal: c.signal, headers: { Accept: 'application/json' } });
    if (!res.ok) throw new Error('HTTP ' + res.status);
    return await res.json();
  } finally { clearTimeout(t); }
}
function validatePpv(data) {
  return data && typeof data === 'object' && data.success === true && Array.isArray(data.streams);
}
function validateRocky(data) {
  return data && typeof data === 'object' && data.success === true && Array.isArray(data.events);
}
function ppvToFixtures(data) {
  const out = [];
  for (const cat of data.streams || []) {
    for (const s of cat.streams || []) {
      if (!s || typeof s.name !== 'string' || typeof s.starts_at !== 'number') continue;
      out.push({
        id: 'ppv-' + s.id, name: s.name, league: s.tag || cat.category || 'Football',
        startsAt: s.starts_at, endsAt: s.ends_at || s.starts_at + 7200,
        poster: s.poster || '', colors: Array.isArray(s.colors) ? s.colors.slice(0, 2) : [],
        alwaysLive: s.always_live === 1,
        category: cat.category || '', ppvUri: s.uri_name || '', rocky: null,
      });
    }
  }
  return out;
}
function matchRocky(fixtures, events) {
  let matched = 0, hdZero = 0;
  for (const ev of events) {
    if (!ev || !ev.hd) { hdZero++; continue; }
    const [t1, t2] = splitTeams(ev.title).map(normalizeTeam);
    if (!t1 || !t2) continue;
    for (const f of fixtures) {
      if (f.rocky) continue;
      const [f1, f2] = splitTeams(f.name).map(normalizeTeam);
      const sameTeams = (f1 === t1 && f2 === t2) || (f1 === t2 && f2 === t1);
      const closeKickoff = Math.abs(f.startsAt - ev.start_timestamp) <= 300;
      if (sameTeams && closeKickoff) { f.rocky = ev; matched++; break; }
    }
  }
  return { matched, hdZero };
}
async function loadData() {
  // PPV.ST fixtures (proxy first, direct API as fallback)
  try {
    const data = await fetchJson(PROVIDER_CONFIG.ppv.endpoint);
    if (validatePpv(data)) {
      state.fixtures = ppvToFixtures(data);
      state.ppvSource = data.source || 'live';
      state.ppvFetchedAt = data.fetchedAt || new Date().toISOString();
    } else throw new Error('proxy response failed validation');
  } catch (e) {
    log('warn', 'PPV.ST proxy failed (' + e.message + '); trying direct API');
    try {
      const data = await fetchJson(PROVIDER_CONFIG.ppv.directEndpoint);
      if (validatePpv(data)) {
        state.fixtures = ppvToFixtures(data);
        state.ppvSource = 'live-direct'; state.ppvFetchedAt = new Date().toISOString();
      } else throw new Error('direct response failed validation');
    } catch (e2) {
      log('error', 'PPV.ST fixtures unavailable: ' + e2.message + ' (existing listings kept)');
    }
  }
  // RockyVideo events (proxy only — the API sends no CORS header)
  try {
    const data = await fetchJson(PROVIDER_CONFIG.rockyvideo.endpoint);
    if (validateRocky(data)) {
      state.rockyEvents = data.events;
      state.rockySource = data.source || 'live';
      state.rockyFetchedAt = data.fetchedAt || new Date().toISOString();
      if (data.warning) log('warn', 'RockyVideo: ' + data.warning);
    } else throw new Error('response failed validation');
  } catch (e) {
    state.rockySource = 'unavailable';
    log('error', 'RockyVideo events unavailable: ' + e.message);
  }
  const m = matchRocky(state.fixtures, state.rockyEvents);
  state.rockyMatched = m.matched; state.rockyHdZero = m.hdZero;
}

/* ---------- rendering: home ---------- */
/* Poster with a branded gradient fallback: if the provider image fails to
   load, the initials stay visible instead of a black box. */
function posterHtml(f, h) {
  const height = h || 140;
  const initials = f.name.split(/[\s\-–—]+/).filter(Boolean).slice(0, 2).map((w) => w[0]).join('').toUpperCase() || 'AL';
  const c1 = (f.colors && f.colors[0]) || '#7C3AED', c2 = (f.colors && f.colors[1]) || '#1d1d30';
  return `<div class="poster" style="height:${height}px;background:linear-gradient(135deg,${esc(c1)},${esc(c2)})"><span class="poster-initials">${esc(initials)}</span>${f.poster ? `<img src="${esc(f.poster)}" alt="" loading="lazy" onerror="this.remove()">` : ''}</div>`;
}
function fixtureCard(f) {
  const watched = isWatched(f.id);
  const rockyNote = f.rocky
    ? (PROVIDER_CONFIG.rockyvideo.playbackEnabled ? '<span class="badge live">RockyVideo</span>' : '<span class="badge waiting">RockyVideo matched</span>')
    : '';
  return `<article class="card">
    <a href="#/match/${encodeURIComponent(f.id)}" style="display:block">
      ${posterHtml(f, 140)}
      <div class="card-body">
        <div>${statusBadge(f)} ${rockyNote}</div>
        <h3>${esc(f.name)}</h3>
        <div class="card-meta">${esc(f.league)} · Kickoff (WAT): ${fmtTime(f.startsAt)}</div>
        <div class="card-row"><span class="small muted">Calculated timing</span>
        <button class="star ${watched ? 'on' : ''}" data-watch="${esc(f.id)}" aria-label="Toggle watchlist" title="Watchlist">${watched ? '★' : '☆'}</button></div>
      </div>
    </a>
  </article>`;
}
function section(title, list) {
  if (!list.length) return '';
  return `<h2>${esc(title)} (${list.length})</h2><div class="grid">${list.map(fixtureCard).join('')}</div>`;
}
function renderHome(filter) {
  const q = state.search.trim().toLowerCase();
  let list = state.fixtures.filter((f) => (state.leagueFilter === 'All' || f.league === state.leagueFilter));
  if (q) list = list.filter((f) => (f.name + ' ' + f.league).toLowerCase().includes(q));
  const live = list.filter((f) => statusOf(f) === 'live');
  const up = list.filter((f) => statusOf(f) === 'upcoming').sort((a, b) => a.startsAt - b.startsAt);
  const done = list.filter((f) => statusOf(f) === 'completed').sort((a, b) => b.startsAt - a.startsAt);
  const leagues = ['All', ...new Set(state.fixtures.map((f) => f.league))].sort();
  const hero = live[0] || up[0];
  const heroHtml = hero ? `<section class="hero">
      <div class="hero-media">${posterHtml(hero, 220)}</div>
      <div class="hero-body">
        <div class="kick">${esc(hero.league)} · Kickoff (WAT) ${fmtTime(hero.startsAt)}</div>
        <h1>${esc(hero.name)}</h1>
        <p class="sub">${statusOf(hero) === 'live' ? 'Live now — calculated from kickoff time.' : 'Coming up. Set a reminder with the watchlist star.'}</p>
        <div style="display:flex;gap:8px;flex-wrap:wrap">${statusBadge(hero)}
        <a class="btn" href="#/match/${encodeURIComponent(hero.id)}">Watch match</a></div>
      </div>
    </section>` : '';
  const view = filter || 'home';
  const body = view === 'live' ? section('Live now', live)
    : view === 'upcoming' ? section('Upcoming', up)
    : view === 'completed' ? section('Completed', done)
    : heroHtml + section('Live now', live) + section('Upcoming', up) + section('Completed', done);
  app.innerHTML = `
    <h1>${view === 'home' ? 'Football, live.' : esc(view[0].toUpperCase() + view.slice(1))}</h1>
    <p class="sub">Fixtures refresh every 60 seconds. Times are calculated from kickoff times. A match being live does not mean its stream is available.</p>
    <p class="small muted">Sources: PPV.ST fixtures (${esc(state.ppvSource)}${state.ppvFetchedAt ? ' · ' + esc(state.ppvFetchedAt) : ''}) · RockyVideo (${esc(state.rockySource)}${state.rockyFetchedAt ? ' · ' + esc(state.rockyFetchedAt) : ''})</p>
    <div class="chips">${leagues.map((l) => `<button class="chip ${state.leagueFilter === l ? 'active' : ''}" data-league="${esc(l)}">${esc(l)}</button>`).join('')}</div>
    ${state.fixtures.length === 0 ? '<div class="empty">No fixtures loaded yet. Check the Admin page for provider status.</div>' : body}`;
}

/* ---------- player ---------- */
function destroyPlayer() {
  if (state.player) { try { state.player.destroy(); } catch {} state.player = null; }
  if (state.roomTimer) { clearInterval(state.roomTimer); state.roomTimer = null; }
}
function createPlayer(container, src, opts = {}) {
  // opts: {kind: 'hls'|'mp4'|'file', label}
  const video = document.createElement('video');
  video.playsInline = true; video.preload = 'metadata'; video.controls = false;
  video.setAttribute('aria-label', 'Match player');
  container.innerHTML = '';
  container.appendChild(video);
  const overlay = document.createElement('div');
  overlay.className = 'player-overlay'; overlay.style.display = 'none';
  container.appendChild(overlay);
  const controls = document.createElement('div');
  controls.className = 'controls';
  controls.innerHTML = `
    <input type="range" class="seek" min="0" max="100" value="0" step="0.1" aria-label="Seek">
    <div class="controls-row">
      <button class="cbtn" data-act="play" aria-label="Play or pause">▶</button>
      <button class="cbtn" data-act="back" aria-label="Back 10 seconds">−10s</button>
      <button class="cbtn" data-act="fwd" aria-label="Forward 10 seconds">+10s</button>
      <button class="cbtn" data-act="mute" aria-label="Mute">🔊</button>
      <input type="range" class="vol" min="0" max="1" step="0.05" value="1" aria-label="Volume">
      <span class="time">0:00 / 0:00</span>
      <button class="cbtn wide" data-act="live" aria-label="Go live">Go Live</button>
      <select class="src" data-act="quality" aria-label="Quality"><option value="auto">Auto</option></select>
      <button class="cbtn" data-act="pip" aria-label="Picture in picture">PiP</button>
      <button class="cbtn" data-act="fs" aria-label="Fullscreen">⛶</button>
    </div>`;
  container.appendChild(controls);
  const seek = controls.querySelector('.seek');
  const timeEl = controls.querySelector('.time');
  const playBtn = controls.querySelector('[data-act="play"]');
  const qualitySel = controls.querySelector('[data-act="quality"]');
  const vol = controls.querySelector('.vol');
  let hls = null, reconnectTimer = null, reconnectAttempts = 0, generation = 0, isLive = !!opts.live;
  const fmt = (s) => { if (!isFinite(s)) return '0:00'; s = Math.max(0, Math.floor(s)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); };
  function showState(html) { overlay.innerHTML = html; overlay.style.display = 'flex'; }
  function hideState() { overlay.style.display = 'none'; }
  function updateTime() {
    const d = video.duration;
    if (isFinite(d) && d > 0) seek.value = String((video.currentTime / d) * 100);
    timeEl.textContent = fmt(video.currentTime) + ' / ' + (isFinite(d) && d > 0 ? fmt(d) : (isLive ? 'LIVE' : '0:00'));
    playBtn.textContent = video.paused ? '▶' : '⏸';
  }
  function setError(title, detail, retry) {
    showState(`<h2>${esc(title)}</h2><p class="sub">${esc(detail)}</p>${retry ? '<button class="btn" id="retryBtn">Retry</button>' : ''}`);
    const b = overlay.querySelector('#retryBtn');
    if (b) b.onclick = () => { hideState(); load(); };
    log('error', 'Player error: ' + title + ' — ' + detail);
  }
  function scheduleReconnect(reason) {
    if (reconnectTimer) return; // never duplicate reconnect timers
    reconnectAttempts++;
    const delay = Math.min(5000 * reconnectAttempts, 30000);
    showState(`<div class="spin"></div><p>Reconnecting… (${esc(reason)}) attempt ${reconnectAttempts}</p>`);
    reconnectTimer = setTimeout(() => { reconnectTimer = null; load(); }, delay);
  }
  function attachHlsQuality() {
    if (!hls) return;
    qualitySel.innerHTML = '<option value="auto">Auto</option>';
    (hls.levels || []).forEach((lv, i) => {
      const o = document.createElement('option');
      o.value = String(i); o.textContent = (lv.height ? lv.height + 'p' : 'Level ' + i) + (lv.bitrate ? ' · ' + Math.round(lv.bitrate / 1000) + ' kbps' : '');
      qualitySel.appendChild(o);
    });
    qualitySel.value = hls.autoLevelEnabled === false ? String(hls.currentLevel) : 'auto';
  }
  function load() {
    const gen = ++generation;
    showState('<div class="spin"></div><p>Loading…</p>');
    if (hls) { try { hls.destroy(); } catch {} hls = null; }
    if (opts.kind === 'hls' && window.Hls && Hls.isSupported()) {
      hls = new Hls({ maxBufferLength: 30 });
      hls.on(Hls.Events.MANIFEST_PARSED, () => { if (gen !== generation) return; attachHlsQuality(); hideState(); video.play().catch(() => {}); });
      hls.on(Hls.Events.LEVEL_SWITCHED, () => { if (gen === generation) attachHlsQuality(); });
      hls.on(Hls.Events.ERROR, (e, data) => {
        if (gen !== generation) return; // stale callback cannot affect a new source
        if (data.fatal) {
          if (data.type === Hls.ErrorTypes.NETWORK_ERROR) scheduleReconnect('network error');
          else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) { try { hls.recoverMediaError(); } catch { setError('Playback error', 'The media could not be decoded.', true); } }
          else setError('Playback error', data.details || 'Unknown player error.', true);
        }
      });
      hls.loadSource(src); hls.attachMedia(video);
    } else if (opts.kind === 'hls' && !window.Hls && !video.canPlayType('application/vnd.apple.mpegurl')) {
      // No HLS engine (bundled hls.js missing and no native HLS): say so plainly
      // instead of leaving the player idle on a stream this browser cannot play.
      setError('Playback unavailable', 'The HLS player could not be loaded, so this stream cannot play in this browser.', true);
    } else {
      video.src = src;
      video.load();
      video.play().catch(() => { if (gen === generation) hideState(); });
    }
  }
  video.addEventListener('waiting', () => { if (!video.paused) showState('<div class="spin"></div><p>Buffering…</p>'); });
  video.addEventListener('playing', hideState);
  video.addEventListener('timeupdate', updateTime);
  video.addEventListener('loadedmetadata', updateTime);
  video.addEventListener('error', () => { if (video.error) setError('Playback error', video.error.message || 'The video could not be loaded.', true); });
  video.addEventListener('ended', () => { playBtn.textContent = '▶'; });
  controls.addEventListener('click', (e) => {
    const btn = e.target.closest('[data-act]'); if (!btn) return;
    const act = btn.dataset.act;
    if (act === 'play') { video.paused ? video.play() : video.pause(); updateTime(); }
    else if (act === 'back') { video.currentTime = Math.max(0, video.currentTime - 10); }
    else if (act === 'fwd') { if (isFinite(video.duration)) video.currentTime = Math.min(video.duration, video.currentTime + 10); else video.currentTime += 10; }
    else if (act === 'mute') { video.muted = !video.muted; btn.textContent = video.muted ? '🔇' : '🔊'; }
    else if (act === 'live') { if (isFinite(video.duration) && video.duration > 0) video.currentTime = Math.max(0, video.duration - 5); }
    else if (act === 'pip') { if (document.pictureInPictureElement) document.exitPictureInPicture().catch(() => {}); else video.requestPictureInPicture && video.requestPictureInPicture().catch((err) => log('warn', 'PiP failed: ' + err.message)); }
    else if (act === 'fs') {
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      else container.requestFullscreen && container.requestFullscreen().catch((err) => log('warn', 'Fullscreen failed: ' + err.message));
    }
  });
  seek.addEventListener('input', () => {
    if (isFinite(video.duration) && video.duration > 0) video.currentTime = (Number(seek.value) / 100) * video.duration;
  });
  vol.addEventListener('input', () => { video.volume = Number(vol.value); video.muted = false; });
  qualitySel.addEventListener('change', () => {
    if (!hls) return;
    if (qualitySel.value === 'auto') { hls.currentLevel = -1; hls.autoLevelEnabled = true; }
    else { hls.currentLevel = Number(qualitySel.value); hls.autoLevelEnabled = false; }
  });
  // Touch: double-tap left/right seeks ∓10s; single tap toggles controls
  let lastTap = 0, lastX = 0;
  container.addEventListener('touchend', (e) => {
    const now = Date.now();
    const touch = e.changedTouches[0];
    if (now - lastTap < 300) {
      const rect = container.getBoundingClientRect();
      if (touch.clientX < rect.left + rect.width / 2) video.currentTime = Math.max(0, video.currentTime - 10);
      else if (isFinite(video.duration)) video.currentTime = Math.min(video.duration, video.currentTime + 10);
      lastTap = 0;
    } else { lastTap = now; lastX = touch.clientX; controls.classList.toggle('hidden'); }
  });
  let hideTimer = null;
  function armHide() { clearTimeout(hideTimer); hideTimer = setTimeout(() => { if (!video.paused) controls.classList.add('hidden'); }, 3000); }
  container.addEventListener('mousemove', () => { controls.classList.remove('hidden'); armHide(); });
  container.addEventListener('keydown', (e) => {
    if (e.key === ' ') { e.preventDefault(); video.paused ? video.play() : video.pause(); }
    else if (e.key === 'ArrowRight') video.currentTime += 10;
    else if (e.key === 'ArrowLeft') video.currentTime = Math.max(0, video.currentTime - 10);
    else if (e.key.toLowerCase() === 'f') container.requestFullscreen && container.requestFullscreen().catch(() => {});
    else if (e.key.toLowerCase() === 'm') video.muted = !video.muted;
  });
  load();
  return {
    destroy() {
      generation++;
      if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
      if (hls) { try { hls.destroy(); } catch {} hls = null; }
      try { video.pause(); video.removeAttribute('src'); video.load(); } catch {}
    },
  };
}

/* ---------- match room ---------- */
function clockText(f) {
  const now = Date.now() / 1000;
  if (f.alwaysLive || !f.startsAt) return '24/7 channel — live (calculated)';
  if (statusOf(f) === 'live') {
    const el = Math.max(0, Math.floor(now - f.startsAt));
    return Math.floor(el / 60) + ':' + String(el % 60).padStart(2, '0') + ' elapsed (calculated)';
  }
  const diff = Math.max(0, f.startsAt - now);
  const h = Math.floor(diff / 3600), m = Math.floor((diff % 3600) / 60), s = Math.floor(diff % 60);
  return 'Starts in ' + (h ? h + 'h ' : '') + m + 'm ' + String(s).padStart(2, '0') + 's (calculated)';
}
function renderRoom(id) {
  destroyPlayer();
  const f = state.fixtures.find((x) => x.id === id);
  if (!f) { app.innerHTML = '<div class="empty">Match not found. <a href="#/">Back home</a></div>'; return; }
  const st = statusOf(f);
  const rv = f.rocky;
  const watched = isWatched(f.id);
  const sameLeague = state.fixtures.filter((x) => x.league === f.league && x.id !== f.id).slice(0, 4);
  const upNext = state.fixtures.filter((x) => statusOf(x) === 'upcoming' && x.id !== f.id).sort((a, b) => a.startsAt - b.startsAt).slice(0, 4);
  const rvStatus = !rv
    ? { badge: '<span class="badge unavailable">No RockyVideo source</span>', text: 'RockyVideo has no matched event for this fixture.' }
    : (!rv.embed_url
      ? { badge: '<span class="badge unavailable">No broadcast available</span>', text: 'RockyVideo lists this event with hd:0 and no embed URL, so there is no stream to play.' }
      : (st === 'upcoming'
        ? { badge: '<span class="badge waiting">Waiting for kickoff</span>', text: 'RockyVideo has a matched embed for this match. The player frame is not loaded before kickoff; a waiting state is shown instead.' }
        : { badge: '<span class="badge waiting">Broadcast held</span>', text: 'A RockyVideo embed exists for this match, but public playback is held pending commercial permission and broadcast-rights verification.' }));
  app.innerHTML = `
    <p><a href="#/" class="small">← All fixtures</a></p>
    <div class="room">
      <div>
        <div class="player-wrap" id="playerWrap" tabindex="0"></div>
        <div class="matchbar">
          ${statusBadge(f)} ${rvStatus.badge}
          <h1>${esc(f.name)}</h1>
          <span class="clock" id="matchClock">${esc(clockText(f))}</span>
          <button class="btn secondary small" id="watchBtn">${watched ? '★ Watched' : '☆ Watchlist'}</button>
        </div>
        <div class="notice">${esc(rvStatus.text)} <strong>No broadcast source is connected for this match.</strong> A match being live does not mean its stream is available.</div>
        <div class="panel"><h3>Authorized playback</h3>
          <p class="sub">The player below plays only content you are authorized to access: your own stream URL, a local video file, or the public test stream. RockyVideo embeds stay off until commercial permission and broadcast rights are verified.</p>
          <div style="display:flex;gap:8px;flex-wrap:wrap">
            <button class="btn small" id="testStreamBtn">Load test stream</button>
            <button class="btn secondary small" id="localFileBtn">Play a local file</button>
            <input id="localFile" type="file" accept="video/*" style="display:none">
            <input id="ownUrl" type="url" placeholder="Paste your authorized stream URL" style="flex:1;min-width:200px;background:var(--surface);border:1px solid var(--border);border-radius:8px;padding:10px">
            <button class="btn secondary small" id="ownUrlBtn">Load URL</button>
          </div>
          <p class="small muted" id="playerNote">Player: idle. Use the controls on the video once loaded.</p>
        </div>
        <div class="panel"><h3>Match centre</h3>
          <dl class="kv">
            <dt>Competition</dt><dd>${esc(f.league)}</dd>
            <dt>Kickoff (WAT)</dt><dd>${fmtTime(f.startsAt)}</dd>
            <dt>Status</dt><dd>${st} (calculated from kickoff time)</dd>
            <dt>Score / events</dt><dd>Not supplied by any data source — no scores, goals, cards or commentary are shown.</dd>
            <dt>RockyVideo</dt><dd>${rv ? esc(rv.title) + ' · hd:' + esc(rv.hd) + (rv.embed_url ? ' · embed available (held)' : ' · no embed URL') : 'No matched event'}</dd>
            <dt>PPV.ST</dt><dd>Fixture source only · ${esc(f.ppvUri || '—')}</dd>
          </dl>
        </div>
      </div>
      <aside class="rail">
        <div class="panel"><h3>Same league</h3>${sameLeague.length ? sameLeague.map(fixtureCard).join('') : '<p class="muted small">No other fixtures in this league.</p>'}</div>
        <div class="panel"><h3>Up next</h3>${upNext.length ? upNext.map(fixtureCard).join('') : '<p class="muted small">Nothing upcoming.</p>'}</div>
      </aside>
    </div>`;
  const wrap = document.getElementById('playerWrap');
  const note = document.getElementById('playerNote');
  // Waiting state: never load the provider frame before kickoff or while held.
  const overlay = document.createElement('div');
  overlay.className = 'player-overlay';
  overlay.innerHTML = `<h2>${esc(f.name)}</h2><p class="sub">${esc(rvStatus.text)}</p><p class="small muted">Kickoff (WAT): ${fmtTime(f.startsAt)} · Status: ${st} (calculated)</p>`;
  wrap.appendChild(overlay);
  state.roomTimer = setInterval(() => { const c = document.getElementById('matchClock'); if (c) c.textContent = clockText(f); }, 1000);
  document.getElementById('watchBtn').onclick = () => toggleWatch(f.id);
  function loadAuthorized(url, kind, label) {
    destroyPlayer();
    state.player = createPlayer(wrap, url, { kind, live: kind === 'hls' });
    note.textContent = 'Player: ' + label;
    log('info', 'Authorized playback started: ' + label);
  }
  document.getElementById('testStreamBtn').onclick = () => loadAuthorized('https://test-streams.mux.dev/x36xhzz/x36xhzz.m3u8', 'hls', 'public test stream (Mux)');
  document.getElementById('localFileBtn').onclick = () => document.getElementById('localFile').click();
  document.getElementById('localFile').onchange = (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    // A fresh object URL is minted per load; the player revokes it only on destroy/replace.
    const url = URL.createObjectURL(file);
    loadAuthorized(url, file.name.endsWith('.m3u8') ? 'hls' : 'mp4', 'local file: ' + file.name);
  };
  document.getElementById('ownUrlBtn').onclick = () => {
    const url = document.getElementById('ownUrl').value.trim();
    if (!/^https?:\/\//i.test(url)) { note.textContent = 'Enter a valid http(s) URL for content you are authorized to access.'; return; }
    loadAuthorized(url, url.includes('.m3u8') ? 'hls' : 'mp4', 'authorized URL');
  };
}

/* ---------- admin + watchlist ---------- */
function renderAdmin() {
  const rows = [
    ['PPV.ST fixtures', state.ppvSource, state.ppvFetchedAt || '—', state.fixtures.length + ' fixtures'],
    ['RockyVideo events', state.rockySource, state.rockyFetchedAt || '—', state.rockyEvents.length + ' events · ' + (state.rockyMatched || 0) + ' matched · ' + (state.rockyHdZero || 0) + ' hd:0'],
    ['RockyVideo playback', PROVIDER_CONFIG.rockyvideo.playbackEnabled ? 'ENABLED' : 'DISABLED (held)', '—', 'commercialPermission: ' + PROVIDER_CONFIG.rockyvideo.commercialPermission + ' · broadcastRights: ' + PROVIDER_CONFIG.rockyvideo.broadcastRights],
    ['PPV.ST playback', 'fixtures only', '—', 'PPV.ST is not connected as a broadcast provider'],
  ];
  app.innerHTML = `
    <h1>Admin diagnostics</h1>
    <p class="sub">Provider availability, matching and playback errors. Data is labelled live, cached or stale — never silently replaced.</p>
    <table class="diag-table"><thead><tr><th>Provider</th><th>Status</th><th>Last fetch</th><th>Detail</th></tr></thead>
    <tbody>${rows.map((r) => `<tr><td>${esc(r[0])}</td><td class="${r[1].includes('live') ? 'ok' : (r[1].includes('stale') || r[1].includes('unavailable') || r[1].includes('DISABLED') ? 'bad' : 'warn-t')}">${esc(r[1])}</td><td>${esc(r[2])}</td><td>${esc(r[3])}</td></tr>`).join('')}</tbody></table>
    <div class="panel"><h3>Outstanding rights checklist</h3>
      <ul>
        <li>Written commercial permission from RockyVideo to embed/redistribute on this website — <strong>not obtained</strong></li>
        <li>Confirmation of sublicensed broadcast rights for each league and territory — <strong>not obtained</strong></li>
        <li>PPV.ST broadcast rights — <strong>not obtained</strong> (fixtures only; PPV.ST is not a rights holder for the matches it lists)</li>
        <li>RockyVideo CORS: the API sends no Access-Control-Allow-Origin header, so the browser cannot fetch it directly — handled by the server-side proxy at /api/rockyvideo/events</li>
      </ul>
    </div>
    <div class="panel"><h3>Error log</h3><div class="diag">${state.diag.length ? state.diag.map((d) => esc(d.time) + ' [' + esc(d.level) + '] ' + esc(d.message)).join('\n') : 'No errors recorded this session.'}</div></div>`;
}
function renderWatchlist() {
  const list = getWatchlist().map((id) => state.fixtures.find((f) => f.id === id)).filter(Boolean);
  app.innerHTML = `<h1>Your watchlist (${list.length})</h1><p class="sub">Saved in this browser (localStorage) and kept after reload.</p>
  ${list.length ? `<div class="grid">${list.map(fixtureCard).join('')}</div>` : '<div class="empty">Nothing saved yet. Tap the star on any fixture to add it.</div>'}`;
}

/* ---------- router + init ---------- */
function setActiveNav(name) {
  document.querySelectorAll('#nav a').forEach((a) => a.classList.toggle('active', a.dataset.nav === name));
}
function render() {
  destroyPlayer();
  const hash = location.hash || '#/';
  const parts = hash.replace(/^#\//, '').split('/');
  const route = parts[0] || '';
  if (route === 'match' && parts[1]) { setActiveNav(''); renderRoom(decodeURIComponent(parts[1])); return; }
  if (route === 'admin') { setActiveNav('admin'); renderAdmin(); return; }
  if (route === 'watchlist') { setActiveNav('watchlist'); renderWatchlist(); return; }
  setActiveNav(route === '' ? 'home' : route);
  renderHome(route === '' ? 'home' : route);
}
document.addEventListener('click', (e) => {
  const star = e.target.closest('[data-watch]');
  if (star) { e.preventDefault(); e.stopPropagation(); toggleWatch(star.dataset.watch); return; }
  const chip = e.target.closest('[data-league]');
  if (chip) { state.leagueFilter = chip.dataset.league; render(); }
});
document.getElementById('search').addEventListener('input', (e) => { state.search = e.target.value; if (!location.hash.startsWith('#/match')) render(); });
window.addEventListener('hashchange', render);
async function init() {
  updateWatchCount();
  await loadData();
  render();
  if (state.refreshTimer) clearInterval(state.refreshTimer);
  state.refreshTimer = setInterval(async () => { await loadData(); if (!location.hash.startsWith('#/match')) render(); }, 60000);
}
init();
