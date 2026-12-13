/* Study site shell (plain JS, no libraries, no build step). Talks to Supabase with fetch only.
   - Sign in with e-mail + password, keep and refresh the session.
   - Download lesson files (private bucket), cache them, show them unchanged in a blob: iframe (same origin as the shell,
     so the lesson's own localStorage and IndexedDB are the shell's too).
   - Sync the lesson's saved work (localStorage keys + IndexedDB ink) with the table study_state.
   Nothing here holds study content or a secret. */
(function () {
'use strict';

var CFG = window.SITE_CONFIG || {};
var API = String(CFG.url || '').replace(/\/+$/, '');
var KEY = String(CFG.anonKey || '');
var BUCKET = CFG.bucket || 'lessons';
var SKEY = 'site_session_v1', MKEY = 'site_sync_meta_v1', LCACHE = 'site-lessons-v1';
var RX = /^bioa_(p\d\d)_lesson_(answers_v2|notes_v1|place_v1|open_v1)$/;
var KIND = { answers_v2: 'ans', notes_v1: 'notes', place_v1: 'place', open_v1: 'open' };
var IDB_NAME = 'bioa_lesson_ink', IDB_STORE = 'strokes';
var TOMB_MAX = 1000, PUSH_DEBOUNCE = 2000, POLL_MS = 4000;
var doc = document;
function $(id) { return doc.getElementById(id); }
function now() { return Date.now(); }
var LOG = [];                              /* last 200 sync events, for diagnosis (window.__site.log()) */
function log(m) { LOG.push(new Date().toISOString().slice(11, 23) + ' ' + m); if (LOG.length > 200) LOG.shift(); }

/* ---------------- small helpers ---------------- */
function h53(str) {                     /* cyrb53: fast 53-bit string hash */
  var h1 = 0xdeadbeef, h2 = 0x41c6ce57;
  for (var i = 0; i < str.length; i++) { var ch = str.charCodeAt(i); h1 = Math.imul(h1 ^ ch, 2654435761); h2 = Math.imul(h2 ^ ch, 1597334677); }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36);
}
function canon(x) {                     /* JSON with sorted keys, for comparing values */
  if (x === null || typeof x !== 'object') return JSON.stringify(x === undefined ? null : x);
  if (Array.isArray(x)) return '[' + x.map(canon).join(',') + ']';
  return '{' + Object.keys(x).sort().map(function (k) { return JSON.stringify(k) + ':' + canon(x[k]); }).join(',') + '}';
}
function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
function lsSet(k, v) { try { localStorage.setItem(k, v); return true; } catch (e) { return false; } }
function lsDel(k) { try { localStorage.removeItem(k); } catch (e) {} }
function lsKeys() { var out = []; try { for (var i = 0; i < localStorage.length; i++) out.push(localStorage.key(i)); } catch (e) {} return out; }
function err(kind, msg) { var e = new Error(msg || kind); e[kind] = true; return e; }
function strokeId(s) { return h53(JSON.stringify([s.t, s.c, s.w, s.W, s.p, s.a, s.ay])); }
/* extra synced localStorage keys registered by other shell files (cards.js): [{rx, kind, merge(L, R)}].
   They belong to no lesson (part null), so they are never held back while a lesson is on screen. */
var PLUG = (window.SITE_SYNC_KINDS || []).filter(function (p) { return p && p.rx && p.kind && typeof p.merge === 'function'; });
function plugOf(k) { for (var i = 0; i < PLUG.length; i++) if (PLUG[i].rx.test(k)) return PLUG[i]; return null; }
function synced(k) { return RX.test(k) || !!plugOf(k); }
function kindOf(k) {
  var m = RX.exec(k); if (m) return { part: m[1], kind: KIND[m[2]] };
  m = /^ink:(p\d\d):([^:]+)$/.exec(k); if (m) return { part: m[1], kind: 'ink', seg: m[2] };
  var p = plugOf(k); if (p) return { part: null, kind: p.kind };
  return null;
}

/* ---------------- status line ---------------- */
var STATUS_TEXT = { ok: 'נשמר בענן', saving: 'שומר…', offline: 'אין חיבור, נשמר במכשיר', error: 'שגיאה בסנכרון, נשמר במכשיר', idle: '…' };
var curStatus = 'idle';
function setStatus(s, detail) {
  curStatus = s;
  var el = $('status'); if (!el) return;
  el.className = 'status ' + s;
  $('statusText').textContent = STATUS_TEXT[s] || s;
  el.title = detail ? STATUS_TEXT[s] + ' (' + detail + ')' : STATUS_TEXT[s];
  el.setAttribute('aria-label', STATUS_TEXT[s] || s);   /* read out also when the text is hidden on a narrow bar (F-006) */
}

/* ---------------- session ---------------- */
function sess() { try { var s = JSON.parse(lsGet(SKEY)); return s && s.access_token ? s : null; } catch (e) { return null; } }
function saveSess(j, user) {
  var ttl = (+j.expires_in > 0 ? +j.expires_in : 3600) * 1000;   /* device clock, not the server's expires_at */
  var u = j.user || user || {};
  lsSet(SKEY, JSON.stringify({ access_token: j.access_token, refresh_token: j.refresh_token, expires_at: now() + ttl, ttl: ttl,
    user: { id: u.id, email: u.email } }));
}
function lead(s) { return Math.min(60000, (s.ttl || 3600000) / 4); }
var refreshTimer = 0, refreshing = null;
function planRefresh() {
  clearTimeout(refreshTimer);
  var s = sess(); if (!s) return;
  var wait = Math.max(1000, s.expires_at - lead(s) - now());
  refreshTimer = setTimeout(function () { refresh().catch(function () {}); }, Math.min(wait, 2147483000));
}
function refresh() {
  if (refreshing) return refreshing;
  var s = sess(); if (!s) return Promise.reject(err('auth'));
  refreshing = fetch(API + '/auth/v1/token?grant_type=refresh_token', {
    method: 'POST', cache: 'no-store', headers: { apikey: KEY, 'Content-Type': 'application/json' },
    body: JSON.stringify({ refresh_token: s.refresh_token })
  }).then(function (r) {
    if (r.ok) return r.json().then(function (j) { if (!sess()) throw err('auth'); saveSess(j, s.user); planRefresh(); return sess(); });
    if (r.status === 400 || r.status === 401 || r.status === 403) throw err('auth', 'refresh refused ' + r.status);
    throw err('http', 'refresh ' + r.status);
  }, function () { throw err('offline'); }).then(function (v) { refreshing = null; return v; }, function (e) {
    refreshing = null;
    if (e.auth) sessionLost();
    else planRetryRefresh();
    throw e;
  });
  return refreshing;
}
function planRetryRefresh() { clearTimeout(refreshTimer); refreshTimer = setTimeout(function () { refresh().catch(function () {}); }, 30000); }
function isAuthFail(r) {
  if (r.status === 401) return Promise.resolve(true);
  if (r.status !== 400 && r.status !== 403) return Promise.resolve(false);
  return r.clone().text().then(function (t) { return /jwt|token.*expired|expired.*token|invalid.*token/i.test(t); }, function () { return false; });
}
/* every Supabase call goes through here: fresh token, one refresh + retry on an auth failure */
function api(path, o, retried) {
  o = o || {};
  var s = sess(); if (!s) return Promise.reject(err('auth'));
  var pre = (s.expires_at - now() < lead(s)) ? refresh().catch(function (e) { if (e.auth) throw e; }) : Promise.resolve();
  return pre.then(function () {
    s = sess(); if (!s) throw err('auth');
    var h = { apikey: KEY, Authorization: 'Bearer ' + s.access_token };
    Object.keys(o.headers || {}).forEach(function (k) { h[k] = o.headers[k]; });
    var init = { method: o.method || 'GET', headers: h, cache: 'no-store' };
    if (o.body !== undefined) init.body = o.body;
    if (o.keepalive) init.keepalive = true;
    return fetch(API + path, init).catch(function () { throw err('offline'); });
  }).then(function (r) {
    if (retried) return r;
    return isAuthFail(r).then(function (bad) {
      if (!bad) return r;
      return refresh().then(function () { return api(path, o, true); });
    });
  });
}
function httpErr(r, what) {
  return r.text().then(function (t) { var e = err('http', (what || 'HTTP') + ' ' + r.status + ': ' + String(t).slice(0, 160)); e.status = r.status; throw e; },
    function () { var e = err('http', (what || 'HTTP') + ' ' + r.status); e.status = r.status; throw e; });
}

/* ---------------- sync meta (local only) ----------------
   snap[k]     hash of the raw localStorage value last seen (change detection)
   notesH[k]   {seg: hash of the text}, notesT[k] {seg: change time}   (the lesson keeps no times)
   chT[k]      change time of an open_v1 key
   inkBase[k]  stroke ids of the local IndexedDB record last seen; tomb[k] erased stroke ids
   ansN[k]     number of answer attempts last seen; ansR[k] reset time inferred when a lesson file older than 13.12.2026
               (no reset marker of its own) emptied its answers: the sync then treats it as a reset (F-001)
   dirty[k]    counter of local changes not yet confirmed by the server; since = newest updated_at pulled */
var M = loadMeta();
function loadMeta() {
  var m = null; try { m = JSON.parse(lsGet(MKEY)); } catch (e) {}
  m = (m && typeof m === 'object') ? m : {};
  ['snap', 'notesH', 'notesT', 'chT', 'inkBase', 'tomb', 'dirty', 'ansN', 'ansR'].forEach(function (k) { if (!m[k] || typeof m[k] !== 'object') m[k] = {}; });
  m.since = m.since || '';
  return m;
}
function saveMeta() { if (!lsSet(MKEY, JSON.stringify(M))) setStatus('error', 'אין מקום בדפדפן'); }
function markDirty(k) { M.dirty[k] = (M.dirty[k] || 0) + 1; }

/* ---------------- IndexedDB (the lesson's ink store) ---------------- */
var idbP = null;
function idb() {
  if (idbP) return idbP;
  idbP = new Promise(function (res) {
    var done = false; function fin(v) { if (!done) { done = true; res(v); } }
    try {
      if (!window.indexedDB) return fin(null);
      var rq = indexedDB.open(IDB_NAME, 1);
      rq.onupgradeneeded = function () { try { rq.result.createObjectStore(IDB_STORE); } catch (e) {} };
      rq.onsuccess = function () { var db = rq.result; db.onversionchange = function () { db.close(); idbP = null; }; fin(db); };
      rq.onerror = function () { fin(null); }; rq.onblocked = function () { fin(null); };
      setTimeout(function () { fin(null); }, 4000);
    } catch (e) { fin(null); }
  });
  return idbP.then(function (db) { if (!db) idbP = null; return db; });
}
function inkAll() {                      /* -> {'ink:p08:3': {s:[…], t}} or null when unreadable */
  return idb().then(function (db) {
    if (!db) return null;
    return new Promise(function (res) {
      var out = {};
      try {
        var rq = db.transaction(IDB_STORE, 'readonly').objectStore(IDB_STORE).openCursor();
        rq.onsuccess = function () { var c = rq.result;
          if (c) { var v = c.value; if (v && Array.isArray(v.s)) out['ink:' + c.key] = v; c.continue(); } else res(out); };
        rq.onerror = function () { res(null); };
      } catch (e) { res(null); }
    });
  });
}
function inkGet(k) {
  return idb().then(function (db) {
    if (!db) throw err('local', 'IndexedDB not available');
    return new Promise(function (res, rej) {
      try { var rq = db.transaction(IDB_STORE, 'readonly').objectStore(IDB_STORE).get(k.slice(4));
        rq.onsuccess = function () { var v = rq.result; res(v && Array.isArray(v.s) ? v : null); }; rq.onerror = function () { rej(err('local')); };
      } catch (e) { rej(err('local')); }
    });
  });
}
function inkPut(k, d) {
  return idb().then(function (db) {
    if (!db) throw err('local', 'IndexedDB not available');
    return new Promise(function (res, rej) {
      try {
        var tx = db.transaction(IDB_STORE, 'readwrite'), os = tx.objectStore(IDB_STORE);
        if (d && d.s && d.s.length) os.put({ s: d.s, t: d.t || now() }, k.slice(4)); else os.delete(k.slice(4));
        tx.oncomplete = function () { res(); }; tx.onabort = tx.onerror = function () { rej(err('local', 'IndexedDB write')); };
      } catch (e) { rej(err('local')); }
    });
  });
}

/* ---------------- envelopes and merge rules ----------------
   The synced value v = {d: <the lesson's own value>, m: <sync meta>}.
   answers: union of attempts per question by (letter, time t) - no attempt is ever lost.
   notes:   per segment, the side whose change time is newer wins (m = {seg: time}).
   place:   newer d.t wins.   open: newer m.t wins.
   ink:     union of strokes by id (hash of the stroke) minus the erased ids of both sides (m.x, capped). */
function normEnv(v) { return (v && typeof v === 'object' && 'd' in v) ? { d: v.d, m: v.m || {} } : { d: v === undefined ? null : v, m: {} }; }
/* answers also carry d.r = time of the last «למחוק את התשובות» (13.12.2026, F-001): the newer marker of both sides
   wins and every attempt not newer than it is dropped, so a reset holds on every device and later answers survive */
function mergeAns(L, R) {
  var q = {}, any = false, rs = 0;
  [L, R].forEach(function (e) { var d = e && e.d; if (d && typeof d === 'object' && +d.r > rs) rs = +d.r; });
  [L, R].forEach(function (e) {
    var d = e && e.d; if (!d || typeof d !== 'object') return; any = true;
    var qq = d.q || {};
    Object.keys(qq).forEach(function (id) {
      var a = qq[id]; if (typeof a === 'string') a = [{ l: a, t: 0 }]; if (!Array.isArray(a)) return;
      q[id] = (q[id] || []).concat(a.filter(function (x) { return x && typeof x.l === 'string'; }));
    });
  });
  if (!any) return { d: null, m: {} };
  Object.keys(q).forEach(function (id) {
    var seen = {}, out = [];
    q[id].forEach(function (x) { var key = x.l + '|' + (+x.t || 0); if (!seen[key] && !(rs && (+x.t || 0) <= rs)) { seen[key] = 1; out.push({ l: x.l, t: +x.t || 0 }); } });
    out.forEach(function (x, i) { x._i = i; });
    out.sort(function (a, b) { return a.t - b.t || a._i - b._i; });
    if (out.length) q[id] = out.map(function (x) { return { l: x.l, t: x.t }; }); else delete q[id];
  });
  var d = { v: 2, m1: 1, q: q }; if (rs) d.r = rs;
  return { d: d, m: {} };
}
function mergeNotes(L, R) {
  var dl = (L && L.d) || {}, dr = (R && R.d) || {}, tl = (L && L.m) || {}, tr = (R && R.m) || {};
  var d = {}, m = {}, segs = {};
  [dl, dr, tl, tr].forEach(function (o) { Object.keys(o).forEach(function (s) { segs[s] = 1; }); });
  Object.keys(segs).forEach(function (s) {
    var a = +tl[s] || 0, b = +tr[s] || 0, va = dl[s], vb = dr[s], v;
    if (a > 1 || b > 1) v = a >= b ? va : vb;
    else if (va && vb && va !== vb) v = va + '\n\n— — —\n\n' + vb;   /* both untimed and different: keep both texts */
    else v = va || vb;
    if (typeof v === 'string' && v.trim()) d[s] = v;
    m[s] = Math.max(a, b);
  });
  return { d: d, m: m };
}
function mergePlace(L, R) {
  var a = L && L.d, b = R && R.d;
  if (!a) return { d: b || null, m: {} }; if (!b) return { d: a, m: {} };
  return { d: (+b.t || 0) > (+a.t || 0) ? b : a, m: {} };
}
function mergeOpen(L, R) {
  var a = (L && L.m && +L.m.t) || 0, b = (R && R.m && +R.m.t) || 0, da = (L && L.d) || null, db = (R && R.d) || null;
  if (a <= 1 && b <= 1) {                 /* both untimed: union */
    var u = {}; [da, db].forEach(function (o) { Object.keys(o || {}).forEach(function (s) { if (o[s]) u[s] = o[s]; }); });
    return { d: (da || db) ? u : null, m: { t: Math.max(a, b) } };
  }
  return { d: a >= b ? da : db, m: { t: Math.max(a, b) } };
}
function mergeInk(L, R) {
  var x = {}, order = [];
  [L, R].forEach(function (e) { ((e && e.m && e.m.x) || []).forEach(function (h) { if (!x[h]) { x[h] = 1; order.push(h); } }); });
  if (order.length > TOMB_MAX) { order = order.slice(order.length - TOMB_MAX); x = {}; order.forEach(function (h) { x[h] = 1; }); }
  var seen = {}, s = [];
  [L, R].forEach(function (e) { ((e && e.d && e.d.s) || []).forEach(function (st) { var h = strokeId(st); if (seen[h] || x[h]) return; seen[h] = 1; s.push(st); }); });
  var t = Math.max((L && L.d && +L.d.t) || 0, (R && R.d && +R.d.t) || 0);
  return { d: { s: s, t: t }, m: { x: order } };
}
function merge(kind, L, R) {
  if (kind === 'ans') return mergeAns(L, R);
  if (kind === 'notes') return mergeNotes(L, R);
  if (kind === 'place') return mergePlace(L, R);
  if (kind === 'open') return mergeOpen(L, R);
  if (kind === 'ink') return mergeInk(L, R);
  for (var i = 0; i < PLUG.length; i++) if (PLUG[i].kind === kind) return PLUG[i].merge(L, R);
  throw err('local', 'unknown kind');
}
function sameData(kind, a, b) {
  var da = a && a.d, db = b && b.d;
  if (kind === 'ink') { da = da && da.s && da.s.length ? da.s.map(strokeId).sort() : []; db = db && db.s && db.s.length ? db.s.map(strokeId).sort() : []; }
  if (kind === 'notes' || kind === 'open') { da = da || {}; db = db || {}; }
  return canon(da) === canon(db);
}

/* the local value of a key as an envelope (null = nothing saved) */
function localEnv(k) {
  var info = kindOf(k);
  if (info.kind === 'ink') return inkGet(k).then(function (v) { return v ? { d: { s: v.s, t: v.t || 0 }, m: { x: (M.tomb[k] || []).slice() } } : { d: null, m: { x: (M.tomb[k] || []).slice() } }; });
  return Promise.resolve(lsEnv(k, info));
}
function lsEnv(k, info) {                 /* synchronous: also used on pagehide */
  var raw = lsGet(k), d = null;
  if (raw != null) { d = JSON.parse(raw); if (!d || typeof d !== 'object') throw err('local', 'unreadable ' + k); }
  if (info.kind === 'ans' && !d) {        /* a device that still has only the old v1 answers: import them like the lesson does */
    var r1 = lsGet(k.replace('_v2', '_v1')), o1 = null; try { o1 = r1 && JSON.parse(r1); } catch (e) {}
    if (o1 && typeof o1 === 'object') { d = { v: 2, m1: 1, q: {} }; Object.keys(o1).forEach(function (id) { if (typeof o1[id] === 'string' && o1[id]) d.q[id] = [{ l: o1[id], t: 0 }]; }); }
  }
  if (info.kind === 'ans' && d && M.ansR[k] && !(+d.r >= M.ansR[k])) { d = JSON.parse(JSON.stringify(d)); d.r = M.ansR[k]; }   /* reset seen on an older lesson file */
  var m = {};
  if (info.kind === 'notes') m = JSON.parse(JSON.stringify(M.notesT[k] || {}));
  if (info.kind === 'open') m = { t: M.chT[k] || 0 };
  return { d: d, m: m };
}
/* write a merged value into the device (only for a lesson that is not on screen) */
function writeLocal(k, env) {
  var info = kindOf(k);
  if (info.kind === 'ink') {
    return inkPut(k, env.d).then(function () {
      M.inkBase[k] = ((env.d && env.d.s) || []).map(strokeId);
      M.tomb[k] = ((env.m && env.m.x) || []).slice();
    });
  }
  if (env.d == null) { lsDel(k); M.snap[k] = '-'; }
  else {
    var raw = JSON.stringify(env.d);
    if (!lsSet(k, raw)) return Promise.reject(err('local', 'localStorage full'));
    M.snap[k] = h53(raw);
  }
  if (info.kind === 'notes') {
    M.notesT[k] = JSON.parse(JSON.stringify(env.m || {}));
    var hs = {}; Object.keys(env.d || {}).forEach(function (s) { hs[s] = h53(String(env.d[s])); }); M.notesH[k] = hs;
  }
  if (info.kind === 'open') M.chT[k] = (env.m && +env.m.t) || 0;
  if (info.kind === 'ans') M.ansN[k] = ansCount(env.d);
  return Promise.resolve();
}
function ansCount(d) { var n = 0; if (d && d.q && typeof d.q === 'object') Object.keys(d.q).forEach(function (id) { n += Array.isArray(d.q[id]) ? d.q[id].length : 1; }); return n; }

/* ---------------- local change detection ---------------- */
var detecting = null, lastInk = {};
function detect() {
  if (detecting) return detecting;
  detecting = Promise.resolve().then(function () {
    var first = !M.inited, changed = detectLS(first ? 1 : now());
    return inkAll().then(function (all) {
      if (all) {
        lastInk = all;
        Object.keys(all).forEach(function (k) { if (inkChanged(k, all[k].s, first)) changed = true; });
        Object.keys(M.inkBase).forEach(function (k) { if (!all[k] && M.inkBase[k].length && inkChanged(k, [], first)) changed = true; });
      }
      M.inited = 1;
      if (changed || first) saveMeta();
      return changed;
    });
  }).then(function (c) { detecting = null; return c; }, function (e) { detecting = null; throw e; });
  return detecting;
}
/* the localStorage half of detect(), synchronous: run also on pagehide, so a note typed a moment before a reload or
   close leaves with its real change time and not with an old one or none (13.12.2026, F-003) */
function detectLS(t) {
  var seen = {}, changed = false;
  lsKeys().forEach(function (k) {
    if (!synced(k)) return;
    seen[k] = 1;
    var raw = lsGet(k); if (raw == null) return;
    if (!(k in M.ansN) && RX.test(k) && /_answers_v2$/.test(k)) { try { M.ansN[k] = ansCount(JSON.parse(raw)); } catch (e) {} }
    var h = h53(raw);
    if (M.snap[k] === h) return;
    onLocalChange(k, raw, t); M.snap[k] = h; markDirty(k); changed = true;
  });
  Object.keys(M.snap).forEach(function (k) {
    if (!seen[k] && synced(k) && M.snap[k] !== '-') { onLocalChange(k, null, t); M.snap[k] = '-'; markDirty(k); changed = true; }
  });
  return changed;
}
function onLocalChange(k, raw, t) {
  var kind = kindOf(k).kind;
  if (kind === 'ans') {                   /* an older lesson file's reset: its answers emptied, no marker of its own */
    var a = null; try { a = raw ? JSON.parse(raw) : null; } catch (e) {}
    var n = ansCount(a);
    if (t > 1 && a && typeof a === 'object' && !n && !(+a.r > 0) && (M.ansN[k] || 0) > 0) M.ansR[k] = t;
    M.ansN[k] = n;
  }
  if (kind === 'notes') {
    var o = {}; try { o = raw ? JSON.parse(raw) || {} : {}; } catch (e) { o = {}; }
    var prev = M.notesH[k] || {}, T = M.notesT[k] || (M.notesT[k] = {}), cur = {}, segs = {};
    Object.keys(o).forEach(function (s) { cur[s] = h53(String(o[s])); segs[s] = 1; });
    Object.keys(prev).forEach(function (s) { segs[s] = 1; });
    Object.keys(segs).forEach(function (s) { if (cur[s] !== prev[s]) T[s] = t; });
    M.notesH[k] = cur;
  } else if (kind === 'open') M.chT[k] = t;
}
function inkChanged(k, strokes, first) {
  var ids = strokes.map(strokeId), base = M.inkBase[k];
  if (base && ids.slice().sort().join() === base.slice().sort().join()) return false;
  var tomb = M.tomb[k] || (M.tomb[k] = []);
  if (base && !first) {
    var now_ = {}; ids.forEach(function (h) { now_[h] = 1; });
    var was = {}; base.forEach(function (h) { was[h] = 1; });
    base.forEach(function (h) { if (!now_[h] && tomb.indexOf(h) < 0) tomb.push(h); });         /* erased here */
    M.tomb[k] = tomb.filter(function (h) { return !(now_[h] && !was[h]); });                   /* drawn again (undo) */
    if (M.tomb[k].length > TOMB_MAX) M.tomb[k] = M.tomb[k].slice(M.tomb[k].length - TOMB_MAX);
  }
  M.inkBase[k] = ids; markDirty(k);
  return true;
}

/* ---------------- pull ---------------- */
var lastRemote = {};                       /* newest server value seen per key (memory) */
function pullRows(filter) {
  return api('/rest/v1/study_state?select=k,v,updated_at' + (filter || '') + '&order=updated_at.asc')
    .then(function (r) { return r.ok ? r.json() : httpErr(r, 'pull'); });
}
/* merge server rows into the device. Keys of the lesson on screen are not written (the page would overwrite them):
   they are only compared, and «news» tells whether the other device brought something new. */
function applyRows(rows, holdPart) {
  var news = false, failed = 0, wrote = [];
  var chain = Promise.resolve();
  rows.forEach(function (row) {
    var info = kindOf(row.k); if (!info) return;
    chain = chain.then(function () {
      var R = normEnv(row.v);
      lastRemote[row.k] = R;
      return localEnv(row.k).then(function (L) {
        var mg = merge(info.kind, L, R);
        if (holdPart && info.part === holdPart) {
          if (!sameData(info.kind, mg, L)) news = true;
          if (canon(mg) !== canon(R)) markDirty(row.k);     /* the server lacks something this device has: send it */
          return;
        }
        var same = sameData(info.kind, mg, L), p = same && info.kind !== 'ink' && info.kind !== 'notes' ? Promise.resolve() : writeLocal(row.k, mg);
        if (!same) wrote.push(row.k);
        return p.then(function () { if (canon(mg) !== canon(R)) markDirty(row.k); });
      });
    }).catch(function (e) { failed++; if (window.console) console.warn('sync: kept the local copy of ' + row.k + ': ' + e.message); });
  });
  return chain.then(function () {
    if (wrote.length && window.SITE_CARDS && window.SITE_CARDS.remoteChanged) { try { window.SITE_CARDS.remoteChanged(wrote); } catch (e) {} }   /* C-003 */
    saveMeta(); log('pull ' + rows.length + ' rows' + (holdPart ? ' (held ' + holdPart + ')' : '') + (news ? ' NEWS' : '') + (failed ? ' failed ' + failed : '')); return { news: news, failed: failed }; });
}
function advanceSince(rows) { rows.forEach(function (r) { if (r.updated_at && r.updated_at > M.since) M.since = r.updated_at; }); }
function pullIncremental(holdPart) {
  var f = M.since ? '&updated_at=gt.' + encodeURIComponent(M.since) : '';
  return pullRows(f).then(function (rows) {
    return applyRows(rows, holdPart).then(function (res) { if (!res.failed) advanceSince(rows); saveMeta(); return res; });
  });
}
function pullPart(part) {                 /* every row of one lesson, before it is shown */
  return pullRows('&k=like.' + encodeURIComponent('*' + part + '*')).then(function (rows) {
    rows = rows.filter(function (r) { var i = kindOf(r.k); return i && i.part === part; });
    return applyRows(rows, null);
  });
}

/* ---------------- push ---------------- */
var pushing = null, pushAgain = false, pushTimer = 0, backoff = 0;
var BACKOFF = [2000, 4000, 8000, 15000, 30000, 60000];
function schedulePush(ms) { clearTimeout(pushTimer); pushTimer = setTimeout(function () { push(); }, ms == null ? PUSH_DEBOUNCE : ms); }
function buildBody(keys) {
  var uid = (sess() || {}).user ? sess().user.id : null;
  var chain = Promise.resolve(), body = [];
  keys.forEach(function (k) {
    chain = chain.then(function () { return localEnv(k); }).then(function (L) {
      var info = kindOf(k), env = lastRemote[k] ? merge(info.kind, L, lastRemote[k]) : L;
      if (info.kind !== 'ink' && env.d == null && !lastRemote[k]) return;      /* nothing to say about it */
      body.push({ user_id: uid, k: k, v: env });
    }).catch(function (e) { if (window.console) console.warn('sync: skipped ' + k + ': ' + e.message); });
  });
  return chain.then(function () { return body; });
}
function push(opt) {
  opt = opt || {};
  if (!sess()) return Promise.resolve();
  if (pushing) { pushAgain = true; return pushing; }
  clearTimeout(pushTimer);
  pushing = detect().then(function () {
    var keys = Object.keys(M.dirty);
    if (!keys.length) { if (curStatus !== 'error' || !backoff) setStatus('ok'); return; }
    if (curStatus !== 'offline') setStatus('saving');       /* while retrying offline, keep saying so */
    return pullIncremental(openPart).then(function (res) {
      if (res.news) showNews('work');
      keys = Object.keys(M.dirty);
      var marks = {}; keys.forEach(function (k) { marks[k] = M.dirty[k]; });
      return buildBody(keys).then(function (body) {
        if (!body.length) { keys.forEach(function (k) { if (M.dirty[k] === marks[k]) delete M.dirty[k]; }); saveMeta(); return; }
        var text = JSON.stringify(body);
        return api('/rest/v1/study_state?on_conflict=user_id,k', {
          method: 'POST', body: text, keepalive: !!opt.keepalive && text.length < 60000,
          headers: { 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' }
        }).then(function (r) {
          if (!r.ok) return httpErr(r, 'push');
          log('pushed ' + body.map(function (x) { return x.k; }).join(','));
          planVerify();
          body.forEach(function (row) { lastRemote[row.k] = row.v; });
          keys.forEach(function (k) { if (M.dirty[k] === marks[k]) delete M.dirty[k]; });
          saveMeta();
        });
      });
    }).then(function () {
      backoff = 0;
      if (Object.keys(M.dirty).length) { setStatus('saving'); schedulePush(500); } else setStatus('ok');
    });
  }).catch(onSyncError).then(function () {
    pushing = null;
    if (pushAgain) { pushAgain = false; schedulePush(300); }
  });
  return pushing;
}
/* Two devices that push at the same moment can overwrite each other's row (last write wins on the server).
   A check-pull a few seconds after each push finds that: a row that lacks something this device has is sent again. */
var verifyTimer = 0;
function planVerify() { clearTimeout(verifyTimer); verifyTimer = setTimeout(checkPull, 3000); }
function checkPull() {
  if (!sess() || pushing) return Promise.resolve();
  return detect().catch(function () {}).then(function () { return pullIncremental(openPart); }).then(function (res) {
    if (res.news) showNews('work');
    if (Object.keys(M.dirty).length) return push();
  }).catch(function (e) { if (!e.offline && !e.auth) log('check-pull error ' + e.message); });
}
function onSyncError(e) {
  log('error ' + (e && (e.offline ? 'offline' : e.message)));
  if (e && e.auth) return;                                   /* sessionLost() already showed the sign-in form */
  var wait = BACKOFF[Math.min(backoff, BACKOFF.length - 1)]; backoff++;
  if (e && e.offline) setStatus('offline');
  else { setStatus('error', e && e.message ? e.message.slice(0, 80) : ''); if (window.console) console.warn('sync error: ' + (e && e.message)); }
  if (sess()) schedulePush(wait);
}
/* the page is going away: send what is known now in one keepalive request (no pull first) */
function flushOnLeave() {
  var s = sess(); if (!s) return;
  frameFlush();
  var keys = [];
  try {
    lsKeys().forEach(function (k) { if (synced(k)) { var raw = lsGet(k); if (raw != null && M.snap[k] !== h53(raw)) keys.push(k); } });
    if (M.inited && detectLS(now())) saveMeta();             /* stamp what changed with its real time before sending (F-003) */
  } catch (e) {}
  Object.keys(M.dirty).forEach(function (k) { if (keys.indexOf(k) < 0) keys.push(k); });
  if (!keys.length) return;
  var body = [];
  keys.forEach(function (k) {
    try {
      var info = kindOf(k), L;
      if (info.kind === 'ink') { var v = lastInk[k]; if (!v) return; L = { d: { s: v.s, t: v.t || 0 }, m: { x: (M.tomb[k] || []).slice() } }; }
      else { L = lsEnv(k, info); if (L.d == null) return; if (info.kind === 'open' && !L.m.t) L.m.t = now(); }
      body.push({ user_id: s.user.id, k: k, v: lastRemote[k] ? merge(info.kind, L, lastRemote[k]) : L });
    } catch (e) {}
  });
  var text = JSON.stringify(body);
  if (!body.length || text.length > 60000) return;           /* too big for keepalive: stays dirty, sent next time */
  try {
    fetch(API + '/rest/v1/study_state?on_conflict=user_id,k', { method: 'POST', keepalive: true, body: text,
      headers: { apikey: KEY, Authorization: 'Bearer ' + s.access_token, 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates,return=minimal' } }).catch(function () {});
  } catch (e) {}
}

/* ---------------- lesson files: download, cache, background refresh ---------------- */
function fileOf(n) { return n === 'index' ? 'index.html' : 'p' + n + '.html'; }
function cacheKey(name) { return new URL('__lesson/' + name, location.href).href; }
function openCache() { try { return window.caches ? caches.open(LCACHE).catch(function () { return null; }) : Promise.resolve(null); } catch (e) { return Promise.resolve(null); } }
var memCache = {};
function download(name) {
  return api('/storage/v1/object/authenticated/' + encodeURIComponent(BUCKET) + '/' + encodeURIComponent(name)).then(function (r) {
    if (!r.ok) return httpErr(r, 'file');
    return r.text().then(function (text) { return { text: text, etag: r.headers.get('ETag') || r.headers.get('Last-Modified') || '', hash: h53(text) }; });
  });
}
function storeFile(name, f) {
  memCache[name] = f;
  return openCache().then(function (c) {
    if (!c) return;
    return c.put(cacheKey(name), new Response(f.text, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'X-Etag': f.etag, 'X-Hash': f.hash } })).catch(function () {});
  });
}
function cachedFile(name) {
  if (memCache[name]) return Promise.resolve(memCache[name]);
  return openCache().then(function (c) {
    if (!c) return null;
    return c.match(cacheKey(name)).then(function (hit) {
      if (!hit) return null;
      var etag = hit.headers.get('X-Etag') || '', hash = hit.headers.get('X-Hash') || '';
      return hit.text().then(function (t) { var f = { text: t, etag: etag, hash: hash || h53(t) }; memCache[name] = f; return f; });
    });
  });
}
function getFile(name) {
  return cachedFile(name).then(function (f) {
    if (f) { f.fromCache = true; return f; }
    return download(name).then(function (g) { return storeFile(name, g).then(function () { return g; }); });
  });
}
function refreshFile(name, old) {         /* background: newer version on the server? */
  return download(name).then(function (g) {
    var same = (g.etag && old.etag) ? g.etag === old.etag : g.hash === old.hash;
    if (same) return false;
    return storeFile(name, g).then(function () { return true; });
  });
}
function dropFiles(names) {
  names.forEach(function (n) { delete memCache[n]; });
  return openCache().then(function (c) { if (c) return Promise.all(names.map(function (n) { return c.delete(cacheKey(n)); })); });
}

/* ---------------- the lesson frame ---------------- */
var frame = null, frameUrl = null, shownName = null, openPart = null, routeSeq = 0;
function frameFlush() {
  if (!frame) return;
  try {
    var w = frame.contentWindow, d = w.document, ae = d.activeElement;
    if (ae && ae.blur && ae !== d.body) ae.blur();          /* the lesson saves a note on blur */
    w.dispatchEvent(new Event('pagehide'));                 /* and its pending note/place on pagehide */
  } catch (e) {}
}
function teardown() {
  if (!frame) return Promise.resolve();
  frameFlush();
  var f = frame, u = frameUrl;
  frame = null; frameUrl = null; shownName = null; openPart = null;
  if (f.parentNode) f.parentNode.removeChild(f);
  if (u) setTimeout(function () { try { URL.revokeObjectURL(u); } catch (e) {} }, 1000);
  return detect().catch(function () {});
}
var soonTimer = 0;
function soon() {                         /* something may have been saved by the lesson */
  clearTimeout(soonTimer);
  soonTimer = setTimeout(function () {
    detect().then(function (changed) { if (changed || Object.keys(M.dirty).length) { if (curStatus !== 'offline') setStatus('saving'); schedulePush(); } })
      .catch(function () {});
  }, 800);
}
function showFrame(text, name, part, seg) {
  var stage = $('stage');
  var blob = new Blob([text], { type: 'text/html;charset=utf-8' });
  frameUrl = URL.createObjectURL(blob);
  frame = doc.createElement('iframe');
  frame.title = name === 'index.html' ? 'רשימת השיעורים' : 'שיעור';
  frame.addEventListener('load', function () {
    var w, d; try { w = frame.contentWindow; d = w.document; } catch (e) { return; }
    d.addEventListener('click', onFrameClick, true);
    ['pointerup', 'input', 'change', 'keyup'].forEach(function (ev) { d.addEventListener(ev, soon, true); });
    d.addEventListener('click', soon, false);
    w.addEventListener('scroll', soon, { passive: true });
  });
  frame.src = frameUrl + (seg ? '#seg' + seg : '');      /* the lesson opens at that segment (step and classic lessons) */
  shownName = name; openPart = part;
  stage.appendChild(frame);
}
function onFrameClick(e) {
  var a = e.target && e.target.closest ? e.target.closest('a[href]') : null; if (!a) return;
  var href = a.getAttribute('href') || '';
  if (href.charAt(0) === '#') return;                       /* in-page link (#segN): the lesson handles it */
  var name = href; try { name = decodeURIComponent(href); } catch (x) {}
  name = name.split('#')[0].split('?')[0].replace(/^.*\//, '');
  var m = /^(\d\d)[^\/]*\.html?$/i.exec(name);
  if (m) { e.preventDefault(); e.stopPropagation(); go('#/p' + m[1]); return; }
  if (/^index\.html?$/i.test(name)) { e.preventDefault(); e.stopPropagation(); go('#/'); return; }
  if (/^https?:/i.test(href)) { e.preventDefault(); try { window.open(href, '_blank', 'noopener'); } catch (x) {} }
}
function go(h) { if (location.hash === h) route(); else location.hash = h; }
function stageMsg(text) { var m = $('stageMsg'); m.textContent = text || ''; m.hidden = !text; }

function openFile(n, seg) {
  var seq = ++routeSeq, name = fileOf(n), part = n === 'index' ? null : 'p' + n;
  hideNews(); $('upload').hidden = true; hideCards(); $('stage').hidden = false;
  if (frame && shownName === name && !pendingReload && !seg) return Promise.resolve();
  pendingReload = false;
  stageMsg('טוען…');
  return teardown().then(function () {
    return getFile(name).catch(function (e) {
      if (e.offline) throw err('show', 'השיעור הזה עוד לא נפתח במכשיר הזה, ואין חיבור לאינטרנט. מתחברים ופותחים שוב.');
      if (e.http && (e.status === 400 || e.status === 404)) throw err('show', name === 'index.html' ? 'עוד לא הועלו שיעורים. לוחצים «עדכון שיעורים» ומעלים את הקבצים.' : 'השיעור הזה לא נמצא בענן. אפשר להעלות אותו ב«עדכון שיעורים».');
      throw err('show', 'לא הצלחתי להוריד את הקובץ (' + (e.message || '') + ').');
    });
  }).then(function (f) {
    if (seq !== routeSeq) return;
    /* local changes are stamped first (notes, open, erased strokes), so the merge never lets an older copy win (F-003) */
    var pre = part ? detect().catch(function () {}).then(function () { return pullPart(part); }).then(function (r) { if (r.failed) setStatus('error', 'חלק מהנתונים לא מוזגו'); }, function (e) {
      if (e.auth) throw e;
      setStatus(e.offline ? 'offline' : 'error');            /* show the local copy anyway */
    }) : Promise.resolve();
    return pre.then(function () {
      if (seq !== routeSeq) return;
      stageMsg('');
      showFrame(f.text, name, part, seg);
      if (Object.keys(M.dirty).length) schedulePush(300); else if (curStatus === 'idle' || curStatus === 'saving') setStatus('ok');
      if (f.fromCache) refreshFile(name, f).then(function (changed) { if (changed && shownName === name) showNews('version'); }, function () {});
    });
  }).catch(function (e) {
    if (seq !== routeSeq) return;
    if (e.auth) return;
    stageMsg(e.show ? e.message : 'משהו השתבש: ' + (e.message || e));
  });
}

/* ---------------- «newer work» / «new version» bar ---------------- */
var pendingReload = false;
function showNews(kind) {
  $('newsText').textContent = kind === 'version' ? 'יש גרסה חדשה של הקובץ הזה.' : 'הגיעה עבודה חדשה מהמכשיר השני.';
  $('news').hidden = false;
}
function hideNews() { $('news').hidden = true; }
function reloadShown() {
  var h = location.hash; pendingReload = true; hideNews();
  var m = /^#\/p(\d\d)(?:\/s\d+)?$/.exec(h); openFile(m ? m[1] : 'index');
}
function onVisible() {
  if (!sess()) return Promise.resolve();
  return detect().then(function () { return pullIncremental(openPart); }).then(function (res) {
    if (res.news) showNews('work');
    if (Object.keys(M.dirty).length) return push(); else if (curStatus !== 'error') setStatus('ok');
  }).catch(onSyncError);
}

/* ---------------- flashcards screen (cards.js) ---------------- */
function hideCards() { var c = $('cards'); if (c && !c.hidden) { c.hidden = true; if (window.SITE_CARDS) window.SITE_CARDS.leave(); } }
function showCards(part) {
  var seq = ++routeSeq;
  hideNews();
  return teardown().then(function () {
    if (seq !== routeSeq) return;
    stageMsg(''); $('stage').hidden = true; $('upload').hidden = true; $('cards').hidden = false;
    window.SITE_CARDS.show(part);
    if (Object.keys(M.dirty).length) schedulePush(300);
  });
}

/* ---------------- upload page ---------------- */
var CTYPE = { html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', json: 'application/json; charset=utf-8',
  webp: 'image/webp', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg' };
function targetOf(fname) {
  var n = String(fname || '').normalize ? String(fname).normalize('NFC') : String(fname);
  if (/^index\.html?$/i.test(n)) return 'index.html';
  var m = /^(\d\d)_.+\.html?$/i.exec(n);
  if (m && +m[1] >= 1 && +m[1] <= 99) return 'p' + m[1] + '.html';
  if (/^cards_index\.json$/.test(n) || /^cards_p\d\d\.json$/.test(n)) return n;        /* flashcards data */
  if (/^cimg_[A-Za-z0-9._-]+\.(webp|png|jpe?g)$/i.test(n)) return n;                 /* flashcard images */
  return null;
}
function ctypeOf(target) { return CTYPE[String(target).split('.').pop().toLowerCase()] || 'application/octet-stream'; }
var upPlan = [];
function onFiles() {
  var files = Array.prototype.slice.call($('files').files || []), used = {}, list = $('upList');
  list.innerHTML = ''; upPlan = []; $('upSum').hidden = true;
  files.sort(function (a, b) { return a.name < b.name ? -1 : 1; }).forEach(function (f) {
    var t = targetOf(f.name), li = doc.createElement('li'), st = doc.createElement('span');
    var a = doc.createElement('bdi'); a.textContent = f.name; li.appendChild(a);
    if (t) { li.appendChild(doc.createTextNode(' ← ')); var b = doc.createElement('bdi'); b.dir = 'ltr'; b.textContent = t; li.appendChild(b); }
    st.className = 'st';
    if (!t) { st.textContent = 'לא קובץ שיעור או כרטיסיות, לא יועלה'; st.classList.add('skip'); }
    else if (used[t]) { st.textContent = 'כפול (' + used[t] + '), לא יועלה'; st.classList.add('skip'); }
    else { used[t] = f.name; st.textContent = 'ממתין'; upPlan.push({ file: f, target: t, st: st }); }
    li.appendChild(st); list.appendChild(li);
  });
  $('upGo').disabled = !upPlan.length;
}
function doUpload() {
  var plan = upPlan.slice(), ok = 0, bad = 0, done = [];
  $('upGo').disabled = true; $('files').disabled = true;
  var chain = Promise.resolve();
  plan.forEach(function (p) {
    chain = chain.then(function () {
      p.st.textContent = 'מעלה…'; p.st.className = 'st';
      return api('/storage/v1/object/' + encodeURIComponent(BUCKET) + '/' + encodeURIComponent(p.target), {
        method: 'POST', body: p.file, headers: { 'Content-Type': ctypeOf(p.target), 'x-upsert': 'true', 'cache-control': 'no-cache' }
      }).then(function (r) {
        if (!r.ok) return httpErr(r, 'upload');
        ok++; done.push(p.target); p.st.textContent = 'הועלה ✓'; p.st.className = 'st ok';
      }).catch(function (e) {
        bad++; p.st.textContent = 'נכשל: ' + (e.offline ? 'אין חיבור' : (e.message || '').slice(0, 80)); p.st.className = 'st bad';
        if (e.auth) throw e;
      });
    });
  });
  return chain.catch(function () {}).then(function () { return dropFiles(done); }).then(function () {
    if (window.SITE_CARDS) return window.SITE_CARDS.dropped(done).catch(function () {});
  }).then(function () {
    var s = $('upSum'); s.hidden = false; s.className = 'msg' + (bad ? ' bad' : '');
    s.textContent = 'הועלו ' + ok + ' מתוך ' + plan.length + ' קבצים.' + (bad ? ' את מה שנכשל מעלים שוב.' : '');
    $('files').disabled = false; $('upGo').disabled = !upPlan.length;
    window.__uploadDone = { ok: ok, bad: bad, total: plan.length };
  });
}
function showUpload() {
  routeSeq++;
  hideNews();
  return teardown().then(function () {
    stageMsg(''); $('stage').hidden = true; hideCards(); $('upload').hidden = false;
    $('upList').innerHTML = ''; $('upSum').hidden = true; $('files').value = ''; upPlan = []; $('upGo').disabled = true;
    if (Object.keys(M.dirty).length) schedulePush(300);
  });
}

/* ---------------- views, sign-in, sign-out ---------------- */
function configured() { return /^https?:\/\//.test(API) && KEY && !/YOUR-/.test(API + KEY); }
function showLogin(msg) {
  $('app').hidden = true; $('login').hidden = false;
  var m = $('loginMsg'); m.textContent = msg || ''; m.hidden = !msg; m.className = 'msg' + (msg ? ' bad' : '');
  if (!configured()) { m.hidden = false; m.className = 'msg bad'; m.textContent = 'האתר עוד לא הוגדר: חסרים הערכים בקובץ config.js.'; }
}
function showApp() { $('login').hidden = true; $('app').hidden = false; }
function sessionLost() {
  teardown();
  lsDel(SKEY); clearTimeout(refreshTimer);
  showLogin('הכניסה פגה. נכנסים שוב; העבודה שמורה במכשיר ותישלח אחרי הכניסה.');
}
function route() {
  if (!sess()) { showLogin(); return Promise.resolve(); }
  showApp();
  var h = location.hash, m = /^#\/p(\d\d)(?:\/s(\d{1,3}))?$/.exec(h), mc = /^#\/cards(?:\/p(\d\d)|\/(parts))?$/.exec(h);
  if (window.SITE_CARDS) window.SITE_CARDS.entry(!m && !mc && h !== '#/upload');   /* the «כרטיסיות» button: lesson list only */
  var back = !!(m && window.SITE_CARDS && window.SITE_CARDS.returnable());          /* a lesson opened from a card (C-006) */
  if (!m && window.SITE_CARDS) window.SITE_CARDS.forgetReturn();
  if ($('cardsBackBtn')) $('cardsBackBtn').hidden = !back;
  if (m) return openFile(m[1], m[2] ? +m[2] : 0);
  if (h === '#/upload') return showUpload();
  if (mc && window.SITE_CARDS) return showCards(mc[1] || mc[2] || null);
  return openFile('index');
}
function signIn(e) {
  e.preventDefault();
  var email = $('email').value.trim(), pwEl = $('password'), pw = pwEl.value, btn = $('loginBtn'), m = $('loginMsg');
  if (!configured()) { showLogin(); return; }
  if (!email || !pw) { m.hidden = false; m.className = 'msg bad'; m.textContent = 'כותבים אימייל וסיסמה.'; return; }
  btn.disabled = true; m.hidden = false; m.className = 'msg'; m.textContent = 'נכנס…';
  fetch(API + '/auth/v1/token?grant_type=password', { method: 'POST', cache: 'no-store',
    headers: { apikey: KEY, 'Content-Type': 'application/json' }, body: JSON.stringify({ email: email, password: pw }) })
    .then(function (r) {
      pw = null; pwEl.value = '';
      if (r.ok) return r.json().then(function (j) {
        saveSess(j); planRefresh(); m.hidden = true; setStatus('idle');
        return forUser(j.user && j.user.id).then(function () {
          if (!location.hash || location.hash === '#') location.hash = '#/'; else route();
          push();
        });
      });
      return r.text().then(function (t) {
        m.className = 'msg bad';
        if (r.status === 429) m.textContent = 'יותר מדי ניסיונות. מחכים כמה דקות ומנסים שוב.';
        else if (/not.?confirmed/i.test(t)) m.textContent = 'החשבון עוד לא אושר בדואר.';
        else if (r.status === 400 || r.status === 401 || r.status === 422) m.textContent = 'האימייל או הסיסמה לא נכונים. בודקים ומנסים שוב.';
        else m.textContent = 'השרת לא ענה כמו שצריך (קוד ' + r.status + '). מנסים שוב עוד מעט.';
      });
    }, function () { pwEl.value = ''; m.className = 'msg bad'; m.textContent = 'אין חיבור לשרת. בודקים את האינטרנט ומנסים שוב.'; })
    .then(function () { btn.disabled = false; });
}
/* the account whose work is on this device. When another account signs in, the device copy of the previous account's
   work (synced keys, lesson keys, ink, sync meta, local card keys) is removed before anything is pulled or pushed (R-004). */
function inkClear() {
  return idb().then(function (db) {
    if (!db) return;
    return new Promise(function (res) {
      try { var tx = db.transaction(IDB_STORE, 'readwrite'); tx.objectStore(IDB_STORE).clear(); tx.oncomplete = tx.onabort = tx.onerror = function () { res(); }; }
      catch (e) { res(); }
    });
  });
}
function forUser(uid) {
  if (!uid) return Promise.resolve();
  if (!M.uid || M.uid === uid) { if (!M.uid) { M.uid = uid; saveMeta(); } return Promise.resolve(); }
  log('another account signed in: the previous account\'s device copy is removed');
  var local = (window.SITE_CARDS && window.SITE_CARDS.localKeys) || [];
  lsKeys().forEach(function (k) { if (synced(k) || /^bioa_p\d\d_/.test(k) || local.indexOf(k) >= 0) lsDel(k); });
  lsDel(MKEY); M = loadMeta(); M.uid = uid; lastRemote = {}; lastInk = {};
  saveMeta();
  return inkClear();
}
function signOut() {
  var s = sess();
  var before = s ? push().catch(function () {}) : Promise.resolve();
  return before.then(teardown).then(function () {
    if (s) { try { fetch(API + '/auth/v1/logout', { method: 'POST', keepalive: true, headers: { apikey: KEY, Authorization: 'Bearer ' + s.access_token } }).catch(function () {}); } catch (e) {} }
    lsDel(SKEY); clearTimeout(refreshTimer); memCache = {};
    try { if (window.caches) caches.delete(LCACHE); } catch (e) {}
    hideCards(); if (window.SITE_CARDS) window.SITE_CARDS.reset();
    lastRemote = {}; hideNews(); stageMsg('');
    history.replaceState(null, '', location.pathname + location.search);
    showLogin();
  });
}

/* ---------------- theme: follow the lesson's own light/dark choice ---------------- */
function applyTheme() { var t = lsGet('bioa_lesson_theme'); if (t === 'dark' || t === 'light') doc.documentElement.setAttribute('data-theme', t); else doc.documentElement.removeAttribute('data-theme'); }

/* ---------------- start ---------------- */
applyTheme();
$('loginForm').addEventListener('submit', signIn);
$('homeBtn').addEventListener('click', function () { go('#/'); });
$('updBtn').addEventListener('click', function () { go('#/upload'); });
$('outBtn').addEventListener('click', function () { signOut(); });
if ($('cardsBackBtn')) $('cardsBackBtn').addEventListener('click', function () { if (window.SITE_CARDS) window.SITE_CARDS.comeBack(); });
$('newsReload').addEventListener('click', reloadShown);
$('newsClose').addEventListener('click', hideNews);
$('files').addEventListener('change', onFiles);
$('upGo').addEventListener('click', doUpload);
$('upBack').addEventListener('click', function () { go('#/'); });
window.addEventListener('hashchange', route);
window.addEventListener('storage', function (e) { if (e.key === 'bioa_lesson_theme') applyTheme(); if (!e.key || synced(e.key)) soon(); });
if ($('cardsEntryBtn')) $('cardsEntryBtn').addEventListener('click', function () { go('#/cards'); });
if (window.SITE_CARDS) window.SITE_CARDS.init({ api: api, httpErr: httpErr, bucket: BUCKET, go: go,
  signedIn: function () { return !!sess(); },
  changed: function () { if (curStatus !== 'offline') setStatus('saving'); soon(); },     /* same debounce as the lessons */
  sync: function () { return onVisible(); },
  repair: function (k) {                  /* an unreadable card key: kept aside, then taken again from the server (R-005) */
    if (!sess() || !synced(k)) return Promise.resolve();
    return pullRows('&k=eq.' + encodeURIComponent(k)).then(function (rows) {
      var raw = lsGet(k); if (raw != null) lsSet(k + '_unreadable', raw);
      lsDel(k); delete lastRemote[k];
      return applyRows(rows, null);
    }).catch(function () {});
  } });
window.addEventListener('online', function () { backoff = 0; if (sess()) push(); });
window.addEventListener('offline', function () { if (sess()) setStatus('offline'); });
doc.addEventListener('visibilitychange', function () {
  if (!sess()) return;
  if (doc.visibilityState === 'hidden') { frameFlush(); push({ keepalive: true }); }
  else onVisible();
});
window.addEventListener('pagehide', flushOnLeave);
setInterval(function () {                 /* slow pull while the page is visible: news from the other device without a tab switch */
  if (sess() && doc.visibilityState === 'visible' && !pushing && curStatus !== 'offline') checkPull();
}, 60000);
setInterval(function () {
  if (!sess() || pushing) return;
  detect().then(function (c) { if (c) { if (curStatus !== 'offline') setStatus('saving'); schedulePush(); } }).catch(function () {});
}, POLL_MS);
if ('serviceWorker' in navigator && location.protocol !== 'file:') { try { navigator.serviceWorker.register('sw.js').catch(function () {}); } catch (e) {} }
if (sess()) { if (!M.uid && sess().user && sess().user.id) { M.uid = sess().user.id; saveMeta(); } planRefresh(); route(); } else showLogin();

/* hooks for the automated test (read-only views and the same actions the events trigger) */
window.__site = { meta: function () { return M; }, status: function () { return curStatus; }, push: push, detect: detect,
  onVisible: onVisible, checkPull: checkPull, frame: function () { return frame; }, openPart: function () { return openPart; }, merge: merge, strokeId: strokeId, log: function () { return LOG.slice(); },
  cards: window.SITE_CARDS ? window.SITE_CARDS.test : null };
})();
