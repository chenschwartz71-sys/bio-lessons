/* Flashcards with spaced repetition for the study shell (plain JS, no libraries, no build step).
   Data (made by another tool, uploaded to the same private bucket as the lessons):
     cards_index.json, cards_pNN.json, optional images cimg_*.webp|png|jpg
   A card's picture: img = "cimg_….webp" (old form) or {f: file, alt, l: [{n, t, x, y}] numbered labels (x, y = 0..1 from the
   top-left), h: hash of the file}. It is shown on the answer side only, loaded when the answer is shown, cached like the
   card files (so it opens offline once seen) and fetched again when h changes.
   They are downloaded with the user's token (app.js api()), cached with the Cache API for offline use, and refreshed
   when online (a part file is downloaded again when its "v" in the index changes).
   Synced (app.js, through window.SITE_SYNC_KINDS):
     bioa_pNN_cards_v1      {cardId: {b, due, ok, bad, t, last, rm?}, _reset?: ms}   (b:0 = "new again", written by undo;
                            rm:1 = the student removed the card («להסיר את הכרטיסייה»): it is never offered or counted again;
                            the rest of the record is kept, so «ביטול» / «להחזיר אותן» bring the card back as it was)
     bioa_cards_settings_v1 {perDay, mustOnly, t}
     bioa_cards_day_v1      {date, by: {deviceId: {n, t}}, t}   new cards first answered in «היום», per device; summed
   Local only (never synced): bioa_cards_device_v1 (device id), bioa_cards_resume_v1 (place in a session),
     bioa_cards_intro_v1 (the explanation was seen), bioa_cards_hints_v1 (answers given, for the button hints).
   This file is loaded before app.js and holds no study content. */
(function () {
'use strict';

var doc = document;
var SETK = 'bioa_cards_settings_v1', DAYK = 'bioa_cards_day_v1', DEVK = 'bioa_cards_device_v1', RESK = 'bioa_cards_resume_v1',
  RETK = 'bioa_cards_return_v1' /* sessionStorage */, INTROK = 'bioa_cards_intro_v1', HINTK = 'bioa_cards_hints_v1', CACHE_NAME = 'site-lessons-v1', INDEX = 'cards_index.json';
var PRX = /^bioa_(p\d\d)_cards_v1$/;
var IV = [1, 1, 2, 5, 10, 21];                 /* interval in days by box (index 1..5) */
var PER_DAY = [10, 20, 30, 50], ROUND = 30, GAP = 3, HINT_TIMES = 20, FLIP_LOCK_MS = 350, RM_LOCK_MS = 600;
var REFRESH_MS = 30000, ABSENT_MS = 600000;
var GRADE = {
  n: { label: 'לא ידעתי', hint: 'עוד בתרגול הזה', key: '1' },
  p: { label: 'בערך', hint: 'באותו קצב', key: '2' },
  k: { label: 'ידעתי', hint: 'אחרי יותר ימים', key: '3' }
};
var TYPE_CHIP = { mnemonic: 'דרך לזכור', mistake: 'טעות נפוצה' };

/* ---------------- small helpers ---------------- */
function canon(x) {
  if (x === null || typeof x !== 'object') return JSON.stringify(x === undefined ? null : x);
  if (Array.isArray(x)) return '[' + x.map(canon).join(',') + ']';
  return '{' + Object.keys(x).sort().map(function (k) { return JSON.stringify(k) + ':' + canon(x[k]); }).join(',') + '}';
}
function lsGet(k) { try { return localStorage.getItem(k); } catch (e) { return null; } }
function lsSet(k, v) { try { localStorage.setItem(k, v); return true; } catch (e) { return false; } }
function lsDel(k) { try { localStorage.removeItem(k); } catch (e) {} }
function lsKeys() { var out = []; try { for (var i = 0; i < localStorage.length; i++) out.push(localStorage.key(i)); } catch (e) {} return out; }
function readObj(k) { try { var v = JSON.parse(lsGet(k)); return v && typeof v === 'object' && !Array.isArray(v) ? v : null; } catch (e) { return null; } }
function isObj(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
function copy(o) { return JSON.parse(JSON.stringify(o)); }
function pad(n) { return (n < 10 ? '0' : '') + n; }
var todayOverride = null;                      /* tests only: window.__site.cards.setToday('YYYY-MM-DD') */
function today() {
  if (todayOverride) return todayOverride;
  var d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
}
function addDays(s, n) {
  var p = String(s).split('-'), d = new Date(Date.UTC(+p[0], +p[1] - 1, +p[2] + n));
  return d.getUTCFullYear() + '-' + pad(d.getUTCMonth() + 1) + '-' + pad(d.getUTCDate());
}
function el(tag, cls, text) { var e = doc.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; }
function btn(cls, text, fn) { var b = el('button', cls, text); b.type = 'button'; if (fn) b.addEventListener('click', fn); return b; }
/* a big button with a title and a one-line explanation under it */
function choice(cls, title, sub, fn) {
  var b = btn(cls, null, fn); b.appendChild(el('span', 'ct', title)); if (sub) b.appendChild(el('span', 'cs', sub)); return b;
}

/* ---------------- Hebrew numbers with words ---------------- */
function fmt(n) { return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ','); }
function nCards(n) { return n === 1 ? 'כרטיסייה אחת' : n === 2 ? 'שתי כרטיסיות' : fmt(n) + ' כרטיסיות'; }
function partLabel(p) { return 'חלק ' + (+p); }
function allOf(n) { return n === 1 ? 'הכרטיסייה היחידה' : n === 2 ? 'שתי הכרטיסיות' : 'כל ' + fmt(n) + ' הכרטיסיות'; }

/* ---------------- card html: only <b>, <br>, <span class="eq" dir="ltr"> survive (R-006) ---------------- */
function cleanInto(src, dst) {
  [].slice.call(src.childNodes).forEach(function (n) {
    if (n.nodeType === 3) { dst.appendChild(doc.createTextNode(n.nodeValue)); return; }
    if (n.nodeType !== 1) return;
    var tag = n.tagName;
    if (tag === 'BR') dst.appendChild(el('br'));
    else if (tag === 'B' || tag === 'STRONG') { var b = el('b'); cleanInto(n, b); dst.appendChild(b); }
    else if (tag === 'SPAN' && n.classList.contains('eq')) { var s = el('span', 'eq'); s.dir = 'ltr'; cleanInto(n, s); dst.appendChild(s); }
    else if (tag !== 'SCRIPT' && tag !== 'STYLE') cleanInto(n, dst);
  });
  return dst;
}
function clean(s) {                            /* -> DocumentFragment; the template is inert (no script, no image load) */
  var t = doc.createElement('template'); t.innerHTML = String(s || '');
  return cleanInto(t.content, doc.createDocumentFragment());
}
function html(tag, cls, s) { var e = el(tag, cls); e.appendChild(clean(s)); return e; }
function textOf(s) { var t = doc.createElement('template'); t.innerHTML = String(s || ''); return t.content.textContent || ''; }
/* compare items: the words before the first colon become the label (not when a formula comes first or it is long) */
function labelize(li) {
  var nodes = [].slice.call(li.childNodes), pre = [];
  for (var i = 0; i < nodes.length; i++) {
    var n = nodes[i];
    if (n.nodeType === 3) {
      var k = n.nodeValue.indexOf(':');
      if (k >= 0) {
        var before = n.nodeValue.slice(0, k), lab = pre.map(function (x) { return x.textContent; }).join('') + before;
        if (!lab.trim() || lab.length > 40) return;
        var s = el('strong', 'ckey');
        pre.forEach(function (x) { s.appendChild(x); });
        if (before) s.appendChild(doc.createTextNode(before));
        n.nodeValue = n.nodeValue.slice(k);
        li.insertBefore(s, n);
        return;
      }
    } else if (n.nodeType === 1 && n.classList.contains('eq')) return;
    pre.push(n);
  }
}
function answerEl(c) {
  var box = el('div', 'ca'); box.id = 'cAns'; box.tabIndex = -1;
  var raw = String(c.a || ''), items = raw.split(/<br\s*\/?>/i).filter(function (x) { return textOf(x).trim(); });
  if ((c.type === 'order' || c.type === 'compare') && items.length > 1) {
    var list = el(c.type === 'order' ? 'ol' : 'ul', 'clist ' + (c.type === 'order' ? 'cord' : 'ccmp'));
    items.forEach(function (it) { var li = el('li'); li.appendChild(clean(it)); if (c.type === 'compare') labelize(li); list.appendChild(li); });
    box.appendChild(list);
  } else box.appendChild(clean(raw));
  return box;
}

/* ---------------- sync rules (used by app.js) ----------------
   per part: merge per card id, the state with the larger t wins (ties: a fixed order, so both devices agree);
     the newest reset marker (_reset: ms) wins and every state older than it is dropped;
   settings: newer t wins; day counter: the newer date wins; on the same date, per device the newer t wins (summed when read).
   A card id that is not in the data any more keeps its state.
   Removed cards (rm:1) follow the same rule: a removal is a write with a fresh t, so it wins over an older answer and a
   restore (the record without rm, fresh t) wins over an older removal. A reset does not bring a removed card back: when the
   newest state of a card is a removal older than the reset marker, only {rm:1, t} is kept (its progress is erased like
   every other card's, the removal stays). */
function newer(x, y) {
  if (!isObj(x)) return isObj(y) ? y : null;
  if (!isObj(y)) return x;
  var a = +x.t || 0, b = +y.t || 0;
  if (a !== b) return a > b ? x : y;
  return canon(x) >= canon(y) ? x : y;
}
function mergeCards(L, R) {
  var a = L && L.d, b = R && R.d;
  if (!isObj(a) && !isObj(b)) return { d: null, m: {} };
  a = isObj(a) ? a : {}; b = isObj(b) ? b : {};
  var rs = Math.max(+a._reset || 0, +b._reset || 0), d = {};
  if (rs) d._reset = rs;
  Object.keys(a).concat(Object.keys(b)).forEach(function (id) {
    if (id === '_reset' || Object.prototype.hasOwnProperty.call(d, id)) return;
    var w = newer(a[id], b[id]); if (!w) return;
    if ((+w.t || 0) > rs) d[id] = w;
    else if (w.rm) d[id] = { rm: 1, t: +w.t || 0 };           /* removed before the reset: stays removed, progress erased */
  });
  return { d: d, m: {} };
}
function mergeLatest(L, R) {
  var w = newer(L && L.d, R && R.d);
  return { d: w || null, m: {} };
}
function normDay(d) {                          /* the old shape {date, n, t} counts as one unknown device */
  if (!isObj(d) || typeof d.date !== 'string') return null;
  if (isObj(d.by)) return d;
  return { date: d.date, by: +d.n ? { old: { n: +d.n || 0, t: +d.t || 0 } } : {}, t: +d.t || 0 };
}
function dayEntry(e) {                         /* {n, t, p: {part: new cards of that part}} */
  var o = { n: +e.n || 0, t: +e.t || 0 };
  if (isObj(e.p)) { o.p = {}; Object.keys(e.p).forEach(function (k) { if (/^\d\d$/.test(k) && +e.p[k] > 0) o.p[k] = +e.p[k]; }); }
  return o;
}
function mergeDay(L, R) {
  var a = normDay(L && L.d), b = normDay(R && R.d);
  if (!a || !b) return { d: a || b || null, m: {} };
  if (a.date !== b.date) return { d: a.date > b.date ? a : b, m: {} };
  var by = {};
  Object.keys(a.by).concat(Object.keys(b.by)).forEach(function (k) {
    if (Object.prototype.hasOwnProperty.call(by, k)) return;
    var w = newer(isObj(a.by[k]) ? a.by[k] : null, isObj(b.by[k]) ? b.by[k] : null); if (w) by[k] = dayEntry(w);
  });
  return { d: { date: a.date, by: by, t: Math.max(+a.t || 0, +b.t || 0) }, m: {} };
}
window.SITE_SYNC_KINDS = (window.SITE_SYNC_KINDS || []).concat([
  { rx: PRX, kind: 'cards', merge: mergeCards },
  { rx: /^bioa_cards_settings_v1$/, kind: 'cset', merge: mergeLatest },
  { rx: /^bioa_cards_day_v1$/, kind: 'cday', merge: mergeDay }
]);

/* ---------------- settings, day counter, card states ---------------- */
var ctx = null;                                 /* set by app.js: api, httpErr, bucket, signedIn, changed, sync, go, repair */
function changed() { if (ctx) ctx.changed(); }
function settings() {
  var s = readObj(SETK) || {};
  return { perDay: PER_DAY.indexOf(+s.perDay) >= 0 ? +s.perDay : 20, mustOnly: !!s.mustOnly };
}
function saveSettings(s) { lsSet(SETK, JSON.stringify({ perDay: s.perDay, mustOnly: !!s.mustOnly, t: Date.now() })); changed(); }
function devId() {
  var d = lsGet(DEVK);
  if (!d || !/^[a-z0-9]{6,40}$/.test(d)) { d = (Math.random().toString(36).slice(2, 10) + Date.now().toString(36)).replace(/[^a-z0-9]/g, ''); lsSet(DEVK, d); }
  return d;
}
function dayCount() {
  var d = normDay(readObj(DAYK)), n = 0; if (!d || d.date !== today()) return 0;
  Object.keys(d.by).forEach(function (k) { n += isObj(d.by[k]) ? (+d.by[k].n || 0) : 0; });
  return n;
}
function bumpDay(delta, part) {                 /* only this device's own count changes; the part's share is kept for a reset */
  var td = today(), d = normDay(readObj(DAYK)), me = devId(), now = Date.now();
  if (!d || d.date !== td) d = { date: td, by: {}, t: 0 };
  var e = dayEntry(isObj(d.by[me]) ? d.by[me] : {}), p = e.p || {};
  if (part) { p[part] = Math.max(0, (p[part] || 0) + delta); if (!p[part]) delete p[part]; }
  d.by[me] = { n: Math.max(0, e.n + delta), t: Math.max(now, e.t + 1), p: p };
  d.t = now;
  return lsSet(DAYK, JSON.stringify(d));
}
/* a reset gives back today's new cards of what was reset (C-002): every device's entry, with a newer t so the sync keeps it */
function dayForget(parts) {
  var d = normDay(readObj(DAYK)), now = Date.now(); if (!d || d.date !== today()) return true;
  Object.keys(d.by).forEach(function (k) {
    var e = dayEntry(isObj(d.by[k]) ? d.by[k] : {}), p = e.p || {}, n = e.n;
    if (!parts) { n = 0; p = {}; }
    else parts.forEach(function (x) { if (p[x]) { n -= p[x]; delete p[x]; } });
    if (n === e.n && parts) return;
    d.by[k] = { n: Math.max(0, n), t: Math.max(now, e.t + 1), p: p };
  });
  d.t = now;
  return lsSet(DAYK, JSON.stringify(d));
}
function partKey(p) { return 'bioa_p' + p + '_cards_v1'; }
function states(p) { return readObj(partKey(p)) || {}; }
function validState(s) { return isObj(s) && +s.b >= 1 ? s : null; }
function isRemoved(s) { return isObj(s) && !!s.rm; }
/* -> function(ref) true when that card is removed; the part states are read once per call */
function goneCheck() {
  var cache = {};
  return function (r) { var s = cache[r.p] || (cache[r.p] = states(r.p)); return isRemoved(s[r.c.id]); };
}

/* the schedule of one answer. prev = the card's state or null (new); g = 'n' | 'p' | 'k';
   o = {today, full: keep the box of a not-yet-due card, repeat: the card was answered «לא ידעתי» earlier in this session, now} */
function schedule(prev, g, o) {
  o = o || {};
  var td = o.today || today(), p = validState(prev), b = p ? Math.min(5, Math.max(1, Math.round(+p.b) || 1)) : 0;
  var s = { b: 1, due: addDays(td, 1), ok: p ? (+p.ok || 0) : 0, bad: p ? (+p.bad || 0) : 0, t: o.now || Date.now(), last: g };
  if (g === 'n') { s.bad++; return s; }                        /* box 1, due tomorrow */
  if (g === 'k') s.ok++;
  if (o.repeat) return s;                                       /* the repeat inside the session: stays box 1, due tomorrow */
  if (g === 'k') {
    if (!p) s.b = 2;
    else if (o.full && p.due && p.due > td) s.b = b;            /* not yet due: keep the box */
    else s.b = Math.min(5, b + 1);
  } else s.b = p ? b : 1;                                       /* «בערך» */
  s.due = addDays(td, IV[s.b]);
  return s;
}

/* ---------------- data: download, cache, refresh ---------------- */
var IDX = null, PARTS = {}, absent = false, loaded = null, lastTry = 0, refreshing = null, imgMem = {}, listeners = [], gen = 0;
function ckey(name) { return new URL('__cards/' + name, location.href).href; }
function cacheOpen() { try { return window.caches ? caches.open(CACHE_NAME).catch(function () { return null; }) : Promise.resolve(null); } catch (e) { return Promise.resolve(null); } }
function cacheGet(name) {
  return cacheOpen().then(function (c) { return c ? c.match(ckey(name)) : null; }).catch(function () { return null; });
}
function cachePut(name, body, type, iv) {
  return cacheOpen().then(function (c) {
    if (!c) return;
    var h = { 'Content-Type': type }; if (iv != null) h['X-IV'] = String(iv);
    return c.put(ckey(name), new Response(body, { headers: h }));
  }).catch(function () {});
}
function cacheDel(names) {
  return cacheOpen().then(function (c) { if (c) return Promise.all(names.map(function (n) { return c.delete(ckey(n)); })); }).catch(function () {});
}
function parseIndex(t) {
  var j; try { j = JSON.parse(t); } catch (e) { return null; }
  if (!isObj(j) || !Array.isArray(j.parts)) return null;
  j.parts = j.parts.filter(function (p) { return isObj(p) && /^\d\d$/.test(String(p.part)) && /^cards_p\d\d\.json$/.test(String(p.file)); });
  return j;
}
function parsePart(t) {
  var j; try { j = JSON.parse(t); } catch (e) { return null; }
  if (!isObj(j) || !Array.isArray(j.cards)) return null;
  j.cards = j.cards.filter(function (c) { return isObj(c) && typeof c.id === 'string' && c.id; });
  return j;
}
function loadLocal() {                         /* the cached copy, once per page load */
  if (loaded) return loaded;
  var my = gen;
  loaded = cacheGet(INDEX).then(function (hit) { return hit ? hit.text() : null; }).then(function (t) {
    var j = t && parseIndex(t); if (!j || IDX || my !== gen) return;
    IDX = j;
    return Promise.all(j.parts.map(function (p) {
      return cacheGet(p.file).then(function (hit) {
        if (!hit) return;
        var iv = hit.headers.get('X-IV');
        return hit.text().then(function (t2) { var pj = parsePart(t2); if (pj && !PARTS[p.part] && my === gen) { pj._iv = iv; PARTS[p.part] = pj; } });
      });
    }));
  }).catch(function () {});
  return loaded;
}
function fetchObj(name, asBlob) {
  return ctx.api('/storage/v1/object/authenticated/' + encodeURIComponent(ctx.bucket) + '/' + encodeURIComponent(name)).then(function (r) {
    if (r.ok) return asBlob ? r.blob() : r.text();
    if (r.status === 400 || r.status === 404) {
      return r.text().catch(function () { return ''; }).then(function (t) {
        var e = new Error('missing ' + name);
        if (r.status === 404 || /not.?found|"404"/i.test(t)) e.notFound = true; else e.http = true;
        throw e;
      });
    }
    return ctx.httpErr(r, 'cards');
  });
}
function notify() { listeners.forEach(function (f) { try { f(); } catch (e) {} }); }
/* background check of the server copy; resolves true when something changed. A sign-out (gen changes) drops the result (R-008). */
function refresh(force) {
  if (refreshing) return refreshing;
  if (!ctx || !ctx.signedIn()) return Promise.resolve(false);
  if (!force && Date.now() - lastTry < (absent ? ABSENT_MS : REFRESH_MS)) return Promise.resolve(false);
  lastTry = Date.now();
  var my = gen;
  var p = loadLocal().then(function () { return fetchObj(INDEX); }).then(function (text) {
    var j = parseIndex(text); if (!j || my !== gen) return false;
    var any = !IDX || canon(IDX) !== canon(j);
    absent = false; IDX = j;
    var chain = cachePut(INDEX, text, 'application/json');
    j.parts.forEach(function (pp) {
      var have = PARTS[pp.part];
      if (have && pp.v != null && String(have._iv) === String(pp.v)) return;
      chain = chain.then(function () { if (my === gen) return fetchObj(pp.file); }).then(function (t) {
        if (my !== gen || t == null) return;
        var pj = parsePart(t); if (!pj) return;
        pj._iv = pp.v == null ? '' : String(pp.v); PARTS[pp.part] = pj; any = true;
        return cachePut(pp.file, t, 'application/json', pj._iv);
      }).catch(function (e) { if (e && e.auth) throw e; });
    });
    return chain.then(function () { return my === gen && any; });
  }, function (e) {
    if (!e || !e.notFound || my !== gen) return false;     /* offline or a server error: keep what is cached */
    var had = !!IDX, names = [INDEX].concat(IDX ? IDX.parts.map(function (x) { return x.file; }) : []);
    IDX = null; PARTS = {}; absent = true;
    return cacheDel(names).then(function () { return had; });
  }).catch(function () { return false; }).then(function (c) {
    if (my !== gen) return false;
    refreshing = null; if (c) notify(); return c;
  });
  refreshing = p;
  return p;
}
function ready() { return !!(IDX && IDX.parts.some(function (p) { return PARTS[p.part]; })); }
var IMG_RX = /^cimg_[a-z0-9_]+\.(webp|png|jpe?g)$/;
/* -> a blob: URL. h = the version the card asks for: a cached copy of another version is fetched again (an older copy is
   still shown when the new one cannot be fetched, e.g. offline) */
function imageUrl(name, h) {
  if (!IMG_RX.test(String(name))) return Promise.reject(new Error('bad image name'));
  h = h ? String(h) : '';
  if (imgMem[name] && (!h || imgMem[name].h === h)) return Promise.resolve(imgMem[name].u);
  var my = gen;
  return cacheGet(name).then(function (hit) {
    return hit ? hit.blob().then(function (b) { return { b: b, h: hit.headers.get('X-IV') || '' }; }) : null;
  }).then(function (got) {
    if (got && (!h || got.h === h)) return got;
    return fetchObj(name, true).then(function (b2) {
      var t = /^image\//.test(b2.type) ? b2.type : 'image/' + name.split('.').pop().replace('jpg', 'jpeg');
      return cachePut(name, b2, t, h || null).then(function () { return { b: b2, h: h }; });
    }, function (e) { if (got) return got; throw e; });
  }).then(function (got) {
    if (my !== gen) throw new Error('signed out');
    if (imgMem[name]) { try { URL.revokeObjectURL(imgMem[name].u); } catch (e) {} }
    var u = URL.createObjectURL(got.b); imgMem[name] = { u: u, h: got.h }; return u;
  });
}

/* ---------------- card pictures (answer side) ----------------
   Everything from the data is checked: file name by IMG_RX, label numbers 1..99, positions clamped to 0..1, text as text
   nodes only. The dots are drawn over the picture as elements (aria-hidden, they never take a tap: the picture button
   looks which dot is nearest); the legend under it carries the meaning. A tap on a legend row or near a dot marks both. */
function imgData(c) {
  var v = c && c.img;
  if (typeof v === 'string') return IMG_RX.test(v) ? { f: v, alt: '', l: [], h: '' } : null;
  if (!isObj(v) || !IMG_RX.test(String(v.f))) return null;
  var seen = {}, l = [];
  (Array.isArray(v.l) ? v.l : []).forEach(function (x) {
    if (!isObj(x)) return;
    var n = Math.floor(+x.n), X = +x.x, Y = +x.y, t = typeof x.t === 'string' ? x.t.trim() : '';
    if (!(n >= 1 && n <= 99) || seen[n] || !t || !isFinite(X) || !isFinite(Y)) return;
    seen[n] = 1; l.push({ n: n, t: t.slice(0, 200), x: Math.min(1, Math.max(0, X)), y: Math.min(1, Math.max(0, Y)) });
  });
  l.sort(function (a, b) { return a.n - b.n; });
  return { f: v.f, alt: typeof v.alt === 'string' ? v.alt.slice(0, 600) : '', l: l.slice(0, 30),
    h: typeof v.h === 'string' && /^[A-Za-z0-9]{1,40}$/.test(v.h) ? v.h : '' };
}
/* Latin names and formulas (DNA → mRNA, CO₂, NAD⁺) inside Hebrew text: an isolated left-to-right span, like card text */
var LTR_RX = /[A-Za-z½][A-Za-z0-9½₀-₉⁰-⁹⁺⁻]*(?: ?[—→=+\/] ?[A-Za-z0-9½][A-Za-z0-9½₀-₉⁰-⁹⁺⁻]*)*/g;
function ltrInto(t, dst) {
  var last = 0, m; LTR_RX.lastIndex = 0;
  while ((m = LTR_RX.exec(t))) {
    if (m.index > last) dst.appendChild(doc.createTextNode(t.slice(last, m.index)));
    var s = el('span', 'cltr', m[0]); s.dir = 'ltr'; dst.appendChild(s);
    last = m.index + m[0].length;
  }
  if (last < t.length) dst.appendChild(doc.createTextNode(t.slice(last)));
  return dst;
}
var PIC = null;                                 /* the picture of the card on screen: {d, url, hl, parts, opener, big, state} */
function picEl(d) {
  var pic = el('div', 'cpic'), img = el('img');
  img.alt = d.alt; img.draggable = false; img.decoding = 'async';
  pic.appendChild(img);
  d.l.forEach(function (x) {
    var dot = el('span', 'cdot', String(x.n)); dot.setAttribute('aria-hidden', 'true'); dot.dataset.n = x.n;
    dot.style.left = 'clamp(13px, ' + (100 * x.x).toFixed(2) + '%, calc(100% - 13px))';
    dot.style.top = 'clamp(13px, ' + (100 * x.y).toFixed(2) + '%, calc(100% - 13px))';
    pic.appendChild(dot);
  });
  return { pic: pic, img: img };
}
function legendEl(d) {
  var ol = el('ol', 'cleg');
  d.l.forEach(function (x) {
    var li = el('li'), b = btn('clegb', null, function (e) { e.stopPropagation(); pick(x.n, false); });
    b.dataset.n = x.n; b.setAttribute('aria-pressed', 'false');
    b.appendChild(el('span', 'cln', String(x.n)));
    b.appendChild(ltrInto(x.t, el('span', 'clt')));
    li.appendChild(b); ol.appendChild(li);
  });
  return ol;
}
function markHL() {
  if (!PIC) return;
  PIC.parts.forEach(function (box) {
    [].forEach.call(box.querySelectorAll('.cdot'), function (e) { var on = +e.dataset.n === PIC.hl; e.classList.toggle('on', on); e.classList.toggle('dim', !!PIC.hl && !on); });
    [].forEach.call(box.querySelectorAll('.clegb'), function (e) { var on = +e.dataset.n === PIC.hl; e.classList.toggle('on', on); e.setAttribute('aria-pressed', on ? 'true' : 'false'); });
  });
}
function pick(n, fromDot) {
  if (!PIC) return;
  PIC.hl = PIC.hl === n ? 0 : n; markHL();
  if (fromDot && PIC.hl) {                      /* the row that belongs to the dot comes into view */
    var box = PIC.big || PIC.parts[0], row = box && box.querySelector('.clegb[data-n="' + n + '"]');
    if (row && row.scrollIntoView) row.scrollIntoView({ block: 'nearest' });
  }
}
/* a tap on the picture: near a dot (24px) marks it, anywhere else opens the large view (inline picture only) */
function dotAt(box, e) {
  if (!e || e.detail === 0) return 0;
  var best = 0, bd = 1e9;
  [].forEach.call(box.querySelectorAll('.cdot'), function (dot) {
    var r = dot.getBoundingClientRect(), dx = e.clientX - (r.left + r.width / 2), dy = e.clientY - (r.top + r.height / 2), dd = Math.sqrt(dx * dx + dy * dy);
    if (dd < bd) { bd = dd; best = +dot.dataset.n; }
  });
  return bd <= 24 ? best : 0;
}
function figureEl(d) {                          /* the inline picture block; loaded later by loadPic() */
  var fig = el('div', 'cimg'); fig.id = 'cImg';
  var open = btn('cpicb', null, function (e) {
    e.stopPropagation();
    if (!PIC || PIC.state !== 'ok') return;
    var n = dotAt(fig, e); if (n) { pick(n, true); return; }
    openBig();
  });
  open.id = 'cPicBtn'; open.setAttribute('aria-label', 'להגדיל את התמונה' + (d.alt ? ': ' + d.alt : ''));
  var p = picEl(d), msg = el('span', 'cimsg', 'טוען תמונה…'); msg.setAttribute('aria-live', 'polite');
  p.pic.appendChild(msg);
  open.appendChild(p.pic); fig.appendChild(open);
  if (d.l.length) fig.appendChild(legendEl(d));
  PIC = { d: d, url: null, hl: 0, parts: [fig], opener: open, big: null, state: 'idle', img: p.img, fig: fig, msg: msg };
  return fig;
}
function loadPic() {
  var P = PIC; if (!P || P.state !== 'idle') return;
  P.state = 'loading'; P.fig.classList.add('loading');
  function fail() {
    if (PIC !== P) return;
    P.state = 'fail'; P.fig.classList.remove('loading'); P.fig.classList.add('fail');
    P.msg.textContent = 'התמונה לא נטענה'; P.opener.disabled = true; P.opener.removeAttribute('aria-label');
  }
  imageUrl(P.d.f, P.d.h).then(function (u) {
    if (PIC !== P) return;
    P.img.onload = function () { if (PIC !== P) return; P.url = u; P.state = 'ok'; P.fig.classList.remove('loading'); P.fig.classList.add('ok'); P.msg.textContent = ''; };
    P.img.onerror = fail;
    P.img.src = u;
  }, fail);
}
function trapKeys(e) {
  if (e.key !== 'Tab' || !PIC || !PIC.big) return;
  var f = [].filter.call(PIC.big.querySelectorAll('button'), function (b) { return !b.disabled && b.offsetWidth; });
  if (!f.length) return;
  var i = f.indexOf(doc.activeElement);
  if (e.shiftKey && i <= 0) { e.preventDefault(); f[f.length - 1].focus(); }
  else if (!e.shiftKey && i === f.length - 1) { e.preventDefault(); f[0].focus(); }
}
function openBig() {
  if (!PIC || PIC.state !== 'ok' || PIC.big || !root) return;
  var d = PIC.d, ov = el('div', 'cbig'); ov.id = 'cBig';
  ov.setAttribute('role', 'dialog'); ov.setAttribute('aria-modal', 'true'); ov.setAttribute('aria-label', 'התמונה בגדול');
  var bar = el('div', 'cbigbar'), x = btn('cbigx', 'סגירה', function () { closeBig(); });
  x.id = 'cBigClose'; x.setAttribute('aria-label', 'לסגור את התמונה הגדולה'); bar.appendChild(x); ov.appendChild(bar);
  var inner = el('div', 'cbigin'), p = picEl(d), pb = el('div', 'cbigpic');
  p.img.src = PIC.url; pb.appendChild(p.pic); inner.appendChild(pb);
  pb.addEventListener('click', function (e) { var n = dotAt(pb, e); if (n) pick(n, true); });
  if (d.l.length) inner.appendChild(legendEl(d));
  ov.appendChild(inner);
  ov.addEventListener('keydown', trapKeys);
  ov.addEventListener('click', function (e) { e.stopPropagation(); });
  root.appendChild(ov);
  PIC.big = ov; PIC.parts.push(ov); markHL();
  try { x.focus({ preventScroll: true }); } catch (e) { x.focus(); }
}
function closeBig(noFocus) {
  if (!PIC || !PIC.big) return;
  var ov = PIC.big; PIC.big = null; PIC.parts = PIC.parts.filter(function (b) { return b !== ov; });
  if (ov.parentNode) ov.parentNode.removeChild(ov);
  if (!noFocus && PIC.opener) { try { PIC.opener.focus({ preventScroll: true }); } catch (e) { PIC.opener.focus(); } }
}

/* ---------------- decks ---------------- */
function partOf(n) { return IDX ? IDX.parts.filter(function (x) { return x.part === n; })[0] || null : null; }
function partTitle(p) { var pj = PARTS[p.part]; return (pj && pj.title) || p.title || ''; }
function refs(onlyPart) {                      /* cards in part and card order, «רק חובה» applied, removed cards left out */
  var out = [], must = settings().mustOnly;
  if (!IDX) return out;
  IDX.parts.forEach(function (p) {
    var pj = PARTS[p.part]; if (!pj || (onlyPart && p.part !== onlyPart)) return;
    var st = states(p.part);
    pj.cards.forEach(function (c) { if ((must && c.level === 'extra') || isRemoved(st[c.id])) return; out.push({ p: p.part, c: c }); });
  });
  return out;
}
/* removed cards that are in the card files (an id no longer in the data is not counted); onlyPart: one part */
function removedRefs(onlyPart) {
  var out = [];
  if (!IDX) return out;
  IDX.parts.forEach(function (p) {
    var pj = PARTS[p.part]; if (!pj || (onlyPart && p.part !== onlyPart)) return;
    var st = states(p.part);
    pj.cards.forEach(function (c) { if (isRemoved(st[c.id])) out.push({ p: p.part, c: c }); });
  });
  return out;
}
function cardRef(p, id) {                       /* any card, the switch not applied (resume) */
  var pj = PARTS[p]; if (!pj) return null;
  for (var i = 0; i < pj.cards.length; i++) if (pj.cards[i].id === id) return { p: p, c: pj.cards[i] };
  return null;
}
function withState(list) {
  var cache = {};
  return list.map(function (r) { var s = cache[r.p] || (cache[r.p] = states(r.p)); r.s = validState(s[r.c.id]); return r; });
}
function isDue(r, td) { return r.s && (!r.s.due || r.s.due <= td); }
/* «כרטיסיות שטעיתי בהן» (C-005): the last answer was «לא ידעתי», or «לא ידעתי» at least twice and more often than «ידעתי» */
function isMistake(s) { return !!s && (s.last === 'n' || ((+s.bad || 0) >= 2 && (+s.bad || 0) > (+s.ok || 0))); }
function todayParts() {
  var td = today(), all = withState(refs()), due = all.filter(function (r) { return isDue(r, td); });
  var left = Math.max(0, settings().perDay - dayCount());
  var fresh = all.filter(function (r) { return !r.s; });
  fresh = fresh.filter(function (r) { return r.c.level !== 'extra'; }).concat(fresh.filter(function (r) { return r.c.level === 'extra'; }));
  return { due: due, fresh: fresh.slice(0, left) };
}
function todayDeck() { var t = todayParts(); return t.due.concat(t.fresh); }
function counts(onlyPart) {
  var td = today(), all = withState(refs(onlyPart)), c = { total: all.length, due: 0, fresh: 0, well: 0, mistakes: 0 };
  all.forEach(function (r) { if (!r.s) c.fresh++; else { if (isDue(r, td)) c.due++; if (+r.s.b >= 4) c.well++; if (isMistake(r.s)) c.mistakes++; } });
  return c;
}
function shuffle(a) { for (var i = a.length - 1; i > 0; i--) { var j = Math.floor(Math.random() * (i + 1)), t = a[i]; a[i] = a[j]; a[j] = t; } return a; }
function deckFor(mode, part) {
  var td = today();
  if (mode === 'today') return todayDeck();
  if (mode === 'mistakes') return withState(refs()).filter(function (r) { return isMistake(r.s); });
  if (mode === 'course') return shuffle(withState(refs()));
  if (mode === 'part') return withState(refs(part)).filter(function (r) { return !r.s || isDue(r, td); });
  if (mode === 'full') return withState(refs(part));
  return [];
}
function deckName(mode, part) {
  if (mode === 'today') return 'בתרגול של היום';
  if (mode === 'course') return 'בכל הקורס';
  if (mode === 'mistakes') return 'בכרטיסיות שטעית בהן';
  if (mode === 'full') return 'במעבר על כל הכרטיסיות ב' + partLabel(part);
  return 'ב' + partLabel(part);
}

/* ---------------- views ---------------- */
var root = null, V = { name: 'none' }, S = null, viewSeq = 0, flash = '', setOpen = false;
/* build a screen; a redraw that would show the same thing keeps the old nodes and the scroll place (R-009) */
function page(name, extra, build, redraw) {
  var w = el('div', 'cwrap');
  closeBig(true); PIC = null;                   /* a new screen: the old picture and its large view are gone */
  build(w);
  var old = root.firstChild;
  V = { name: name }; if (extra) Object.keys(extra).forEach(function (k) { V[k] = extra[k]; });
  if (redraw === true && old && old.className === w.className && old.innerHTML === w.innerHTML) return null;   /* redraw 'keep': replace, keep the place */
  var top = root.scrollTop;
  root.innerHTML = ''; root.appendChild(w);
  root.scrollTop = redraw ? top : 0;
  return w;
}
function focusFirst(sel) { var e = root && root.querySelector(sel); if (e) { try { e.focus({ preventScroll: true }); } catch (x) { e.focus(); } } }
function headline(w, text) { var h = el('h1', null, text); h.tabIndex = -1; w.appendChild(h); return h; }
function backBtn(w, text, fn, id) { var b = btn('bbtn cback', text, fn); if (id) b.id = id; w.appendChild(b); return b; }
function note(w, text, cls) { var p = el('p', 'cmsg' + (cls ? ' ' + cls : ''), text); w.appendChild(p); return p; }
function takeFlash(w) { if (flash) { var p = el('p', 'cflash', flash); p.setAttribute('role', 'status'); w.appendChild(p); flash = ''; } }

function renderEmpty(w, text) {
  headline(w, 'כרטיסיות');
  note(w, text);
  w.appendChild(btn('cmode main', 'לרשימת השיעורים', function () { ctx.go('#/'); }));
}
function introSeen() { return lsGet(INTROK) === '1'; }
function renderIntro() {
  page('intro', null, function (w) {
    headline(w, 'איך זה עובד?');
    var ol = el('ol', 'cintro');
    ['רואים שאלה, חושבים על התשובה ולוחצים «להציג תשובה».',
     'אומרים בכנות אם ידעת: «לא ידעתי», «בערך» או «ידעתי».',
     'מה שלא ידעת יחזור עוד בתרגול הזה. מה שידעת בערך יחזור באותו קצב. מה שידעת יחזור רק אחרי יותר ימים.'].forEach(function (t) { ol.appendChild(el('li', null, t)); });
    w.appendChild(ol);
    var ok = btn('cmode main', 'הבנתי', function () { lsSet(INTROK, '1'); renderHome(); focusFirst('h1'); }); ok.id = 'cIntroOk';
    w.appendChild(ok);
  });
  focusFirst('#cIntroOk');
}
function todaySentence(t) {
  var due = t.due.length, fresh = t.fresh.length, all = due + fresh;
  if (!all) return '';
  if (!fresh) return (due === 1 ? 'כרטיסייה אחת מחכה' : fmt(due) + ' כרטיסיות מחכות') + ' לך היום לחזרה.';
  if (!due) return (fresh === 1 ? 'כרטיסייה חדשה אחת מחכה' : fmt(fresh) + ' כרטיסיות חדשות מחכות') + ' לך היום.';
  return nCards(all) + ' מחכות לך היום: ' + (due === 1 ? 'אחת' : fmt(due)) + ' לחזרה ו' + (fresh === 1 ? 'אחת חדשה' : '-' + fmt(fresh) + ' חדשות') + '.';
}
function resumeBox(w, onlyPart) {
  var r = loadResume(onlyPart); if (!r) return false;
  var done = Object.keys(r.first).length, total = Math.max(done, (r.total || r.q.length) - goneIn(r).lost), key = r.key;
  var b = choice('cmode main cresume', 'להמשיך מאיפה שעצרת', 'עצרת ' + deckName(r.mode, r.part) + ', אחרי ' + fmt(done) + ' מתוך ' + fmt(total) + '.', function () { resume(key); });
  b.id = 'cResume'; w.appendChild(b);
  return true;
}
function renderHome(redraw) {
  root = root || doc.getElementById('cards');
  if (ready() && !introSeen() && !redraw) return renderIntro();
  if (ready() && !introSeen()) return;
  page('home', null, function (w) {
    if (!ready()) { renderEmpty(w, absent ? 'עוד לא הועלו כרטיסיות.' : 'הכרטיסיות עוד לא נטענו במכשיר הזה. מתחברים לאינטרנט ופותחים שוב.'); return; }
    var t = todayParts(), c = counts();
    headline(w, 'כרטיסיות');
    takeFlash(w);
    var hasResume = resumeBox(w, null);
    var sentence = todaySentence(t);
    if (sentence) {
      var go = btn('cmode ' + (hasResume ? 'big2' : 'main') + ' cstart', 'להתחיל ללמוד', function () { start('today'); });
      go.dataset.mode = 'today'; go.id = 'cStart'; w.appendChild(go);
      note(w, sentence, 'clead').id = 'cToday';
    } else {
      note(w, dayCount() ? 'סיימת את מה שתוכנן להיום. כל הכבוד!' : 'אין היום כרטיסיות שמחכות לך.', 'clead').id = 'cToday';
      var anyMode = c.mistakes ? 'mistakes' : 'course';            /* not the same screen as «חלק מסוים» (C-012) */
      var any = choice('cmode ' + (hasResume ? 'big2' : 'main'), 'לתרגל עוד בכל זאת',
        anyMode === 'mistakes' ? 'קודם הכרטיסיות שטעית בהן' : ROUND + ' כרטיסיות מכל הקורס', function () { start(anyMode); });
      any.id = 'cAnyway'; any.dataset.mode = anyMode; w.appendChild(any);
    }
    var more = el('div', 'cchoices');
    var b1 = choice('cmode', 'חלק מסוים', 'לבחור חלק אחד ולתרגל רק אותו', function () { ctx.go('#/cards/parts'); });
    b1.dataset.go = 'parts'; more.appendChild(b1);
    var b2 = choice('cmode', 'כל הקורס', 'כרטיסיות מכל החלקים, מעורבבות, ' + ROUND + ' בכל פעם', function () { start('course'); });
    b2.dataset.mode = 'course'; more.appendChild(b2);
    var b3 = choice('cmode' + (c.mistakes ? '' : ' coff'), 'כרטיסיות שטעיתי בהן',
      c.mistakes === 1 ? 'יש עכשיו כרטיסייה אחת כזאת' : c.mistakes ? 'יש עכשיו ' + nCards(c.mistakes) + ' כאלה' : 'אין כרגע כרטיסיות כאלה',
      function () { if (counts().mistakes) start('mistakes'); });
    if (!c.mistakes) b3.setAttribute('aria-disabled', 'true');      /* nothing to open (C-011) */
    b3.dataset.mode = 'mistakes'; more.appendChild(b3);
    w.appendChild(more);
    note(w, 'בקורס יש ' + nCards(c.total) + (settings().mustOnly ? ' חובה' : '') + '. חדשות: ' + fmt(c.fresh) + '. נלמדו היטב: ' + fmt(c.well) + '.', 'csum').id = 'cSum';
    var nr = removedRefs().length;
    if (nr) {                                     /* one quiet line, only when something was removed */
      var rl = el('div', 'crmhome'); rl.id = 'cRemoved';
      rl.appendChild(el('span', 'crmt', 'הסרת ' + nCards(nr) + '.'));
      var rb = btn('bbtn crmb', nr === 1 ? 'להחזיר אותה' : 'להחזיר אותן', confirmRestore); rb.id = 'cRestore';
      rb.setAttribute('aria-label', nr === 1 ? 'להחזיר אותה: את הכרטיסייה שהסרת' : 'להחזיר אותן: את ' + allOf(nr) + ' שהסרת');
      rl.appendChild(rb); w.appendChild(rl);
    }
    settingsBlock(w);
    var how = btn('bbtn clink', 'איך זה עובד?', renderIntro); how.id = 'cHow'; w.appendChild(how);
  }, redraw);
}
function settingsBlock(w) {
  var set = settings(), box = el('div', 'csettings');
  var tg = btn('cset', null, function () { setOpen = !setOpen; renderHome('keep'); focusFirst('#cSetToggle'); });
  tg.id = 'cSetToggle'; tg.setAttribute('aria-expanded', setOpen ? 'true' : 'false'); tg.setAttribute('aria-controls', 'cSetBody');
  tg.appendChild(el('span', null, 'הגדרות')); tg.appendChild(el('span', 'carr', setOpen ? '▴' : '▾'));
  box.appendChild(tg);
  var body = el('div', 'csetbody'); body.id = 'cSetBody'; body.hidden = !setOpen;
  var r1 = el('div', 'crow');
  r1.appendChild(el('span', 'clab', 'כמה כרטיסיות חדשות ביום'));
  var seg = el('div', 'cseg'); seg.setAttribute('role', 'group'); seg.setAttribute('aria-label', 'כמה כרטיסיות חדשות ביום');
  PER_DAY.forEach(function (n) {
    var b = btn('csegb' + (set.perDay === n ? ' on' : ''), String(n), function () { var s = settings(); s.perDay = n; saveSettings(s); renderHome('keep'); focusFirst('.csegb.on'); });
    b.dataset.n = n; b.setAttribute('aria-pressed', set.perDay === n ? 'true' : 'false'); b.setAttribute('aria-label', n + ' כרטיסיות חדשות ביום'); seg.appendChild(b);
  });
  r1.appendChild(seg); body.appendChild(r1);
  var r2 = el('label', 'crow cswitch'); r2.setAttribute('for', 'cMust');
  var lt = el('span', 'clab'); lt.appendChild(el('span', 'ct', 'רק כרטיסיות חובה')); lt.appendChild(el('span', 'cs', 'חובה: מה שחייבים לדעת למבחן.'));
  r2.appendChild(lt);
  var cb = el('input'); cb.type = 'checkbox'; cb.id = 'cMust'; cb.checked = set.mustOnly; cb.setAttribute('role', 'switch');
  cb.addEventListener('change', function () { var s = settings(); s.mustOnly = cb.checked; saveSettings(s); renderHome('keep'); focusFirst('#cMust'); });
  r2.appendChild(cb); r2.appendChild(el('i', 'ctrack'));
  body.appendChild(r2);
  var rs = btn('cmode cdanger', 'לאפס את כל הכרטיסיות', function () { confirmReset(null); }); rs.id = 'cResetAll';
  body.appendChild(rs);
  box.appendChild(body);
  w.appendChild(box);
}
function partLine(k) {
  var bits = [];
  if (k.fresh) bits.push(fmt(k.fresh) + ' חדשות');
  if (k.due) bits.push(fmt(k.due) + ' לחזרה היום');
  if (k.well) bits.push(fmt(k.well) + ' נלמדו היטב');
  return nCards(k.total) + (bits.length ? ': ' + bits.join(', ') : '');
}
function renderParts(redraw) {
  page('parts', null, function (w) {
    backBtn(w, 'חזרה', function () { ctx.go('#/cards'); }, 'cBackList');
    if (!ready()) { renderEmpty(w, 'הכרטיסיות עוד לא נטענו.'); return; }
    headline(w, 'בוחרים חלק');
    var list = el('div', 'cparts'), hidden = 0;
    IDX.parts.forEach(function (p) {
      if (!PARTS[p.part]) return;
      var k = counts(p.part);
      if (!k.total) {                                     /* only extra cards while «רק חובה» is on (R-012), or every card removed */
        if (settings().mustOnly && PARTS[p.part].cards.some(function (c) { return c.level === 'extra' && !isRemoved(states(p.part)[c.id]); })) hidden++;
        return;
      }
      var row = btn('cpart', null, function () { ctx.go('#/cards/p' + p.part); });
      row.dataset.part = 'p' + p.part;
      row.appendChild(el('span', 'ct', partLabel(p.part) + ': ' + partTitle(p)));
      row.appendChild(el('span', 'cs', partLine(k)));
      list.appendChild(row);
    });
    w.appendChild(list);
    if (hidden) note(w, 'חלקים שיש בהם רק כרטיסיות הרחבה לא מופיעים כאן, כי בחרת «רק כרטיסיות חובה».');
  }, redraw);
}
function renderPart(part, redraw) {
  page('part', { part: part }, function (w) {
    var p = partOf(part);
    backBtn(w, 'חזרה', function () { ctx.go('#/cards/parts'); }, 'cBackParts');
    if (!ready() || !p || !PARTS[part]) { renderEmpty(w, 'החלק הזה לא נמצא בכרטיסיות.'); return; }
    var k = counts(part);
    var h = headline(w, partLabel(part) + ': ' + partTitle(p)); h.className = 'cph';
    takeFlash(w);
    if (!k.total) {
      note(w, removedRefs(part).length === PARTS[part].cards.length ? 'הסרת את כל הכרטיסיות בחלק הזה.'
        : 'בחלק הזה יש רק כרטיסיות הרחבה, והן מוסתרות כי בחרת «רק כרטיסיות חובה».');
    } else {
      var withImg = refs(part).filter(function (r) { return imgData(r.c); }).length;
      note(w, 'בחלק הזה ' + partLine(k) + '.' + (withImg ? (withImg === 1 ? ' אחת מהן עם תמונה.' : ' מהן ' + fmt(withImg) + ' עם תמונה.') : ''), 'clead').id = 'cPartSum';
      var hasResume = resumeBox(w, part);
      var waiting = k.due + k.fresh;
      var b1 = choice('cmode ' + (hasResume ? 'big2' : 'main'), 'לתרגל את החלק',
        waiting ? nCards(waiting) + ': מה שמחכה לחזרה ומה שעוד לא ראית' : 'אין עכשיו כרטיסיות לחזרה בחלק הזה', function () { start('part', part); });
      b1.dataset.mode = 'part'; w.appendChild(b1);
      var b2 = choice('cmode', 'לעבור על כל הכרטיסיות', allOf(k.total) + ' של החלק, גם אלה שכבר נלמדו היטב', function () { start('full', part); });
      b2.dataset.mode = 'full'; w.appendChild(b2);
    }
    var rs = btn('cmode cdanger', 'לאפס את ההתקדמות בחלק הזה', function () { confirmReset(part); }); rs.id = 'cResetPart';
    w.appendChild(rs);
  }, redraw);
}

/* ---------------- reset (B) ---------------- */
function confirmReset(part) {
  var back = function () { if (part) renderPart(part); else { setOpen = true; renderHome(); } };
  page('confirm', { part: part }, function (w) {
    var nrm = removedRefs(part || null).length;
    var n = part && PARTS[part] ? PARTS[part].cards.length - nrm : 0;
    headline(w, part ? 'לאפס את ההתקדמות ב' + partLabel(part) + '?' : 'לאפס את כל הכרטיסיות?');
    note(w, part ? 'כל מה שתרגלת ב' + partLabel(part) + ' יימחק, בכל המכשירים: מה ידעת, מה לא ידעת ומתי כל כרטיסייה צריכה לחזור. ' +
      (n ? allOf(n) + ' של החלק ' + (n === 1 ? 'תהיה שוב חדשה.' : 'יהיו שוב חדשות.') : 'כל הכרטיסיות של החלק יהיו שוב חדשות.')
      : 'כל מה שתרגלת בכל החלקים יימחק, בכל המכשירים: מה ידעת, מה לא ידעת ומתי כל כרטיסייה צריכה לחזור. כל הכרטיסיות יהיו שוב חדשות.', 'clead');
    if (nrm) note(w, nrm === 1 ? 'הכרטיסייה שהסרת תישאר מוסרת.' : 'הכרטיסיות שהסרת יישארו מוסרות.', 'clead').id = 'cResetRm';
    note(w, 'אי אפשר לבטל את זה. התשובות שכתבת בשיעורים לא יימחקו.', 'cwarn');
    var row = el('div', 'cconfirm');
    var no = btn('cmode main', 'לא, להשאיר', back); no.id = 'cNo';
    var yes = btn('cmode cdanger', 'כן, לאפס', function () { doReset(part); }); yes.id = 'cYes';
    row.appendChild(no); row.appendChild(yes); w.appendChild(row);
  });
  focusFirst('#cNo');
}
function resetParts(parts, all) {
  var now = Date.now(), ok = true;
  parts.forEach(function (p) {
    var old = readObj(partKey(p)) || {}, o = { _reset: now };
    Object.keys(old).forEach(function (id) { if (id !== '_reset' && isRemoved(old[id])) o[id] = { rm: 1, t: +old[id].t || 0 }; });   /* stays removed (same as the merge) */
    ok = lsSet(partKey(p), JSON.stringify(o)) && ok;
  });
  ok = dayForget(all ? null : parts) && ok;
  dropResumes();                               /* only the saved places that hold cards of these parts (C-004) */
  changed();
  return ok;
}
function allPartIds() {
  var seen = {};
  if (IDX) IDX.parts.forEach(function (p) { seen[p.part] = 1; });
  lsKeys().forEach(function (k) { var m = PRX.exec(k); if (m) seen[m[1].slice(1)] = 1; });
  return Object.keys(seen).sort();
}
function doReset(part) {
  var ok = resetParts(part ? [part] : allPartIds(), !part);
  flash = ok ? (part ? 'ההתקדמות ב' + partLabel(part) + ' אופסה.' : 'כל הכרטיסיות אופסו.') : 'האיפוס לא נשמר במכשיר (אין מקום בדפדפן).';
  if (part) renderPart(part); else renderHome();
  focusFirst('h1');
}

/* ---------------- removed cards: «להחזיר אותן» (home) ---------------- */
function confirmRestore() {
  var n = removedRefs().length; if (!n) { renderHome(); return; }
  page('confirm', { restore: true }, function (w) {
    headline(w, n === 1 ? 'להחזיר את הכרטיסייה שהסרת?' : 'להחזיר את ' + allOf(n) + ' שהסרת?');
    note(w, n === 1 ? 'היא תחזור לתרגול בכל המכשירים, עם ההתקדמות שהייתה לה לפני שהסרת אותה.'
      : 'הן יחזרו לתרגול בכל המכשירים, עם ההתקדמות שהייתה להן לפני שהסרת אותן.', 'clead');
    var row = el('div', 'cconfirm');
    var no = btn('cmode main', 'לא, להשאיר', function () { renderHome(); focusFirst('#cRestore'); }); no.id = 'cNo';
    var yes = btn('cmode', 'כן, להחזיר', doRestore); yes.id = 'cYes';
    row.appendChild(no); row.appendChild(yes); w.appendChild(row);
  });
  focusFirst('#cNo');
}
/* every removed record on this device loses rm and gets a fresh t (so the sync keeps it); box, due, ok, bad stay */
function restoreRec(rec, now) {
  var back = copy(rec); delete back.rm;
  if (!(+back.b >= 1)) back = { b: 0 };                       /* a new card (or one whose progress a reset erased): new again */
  back.t = Math.max(now, (+rec.t || 0) + 1);
  return back;
}
function doRestore() {
  var n = removedRefs().length, now = Date.now(), ok = true;
  allPartIds().forEach(function (p) {
    var k = partKey(p), all = readObj(k), any = false; if (!all) return;
    Object.keys(all).forEach(function (id) { if (id !== '_reset' && isRemoved(all[id])) { all[id] = restoreRec(all[id], now); any = true; } });
    if (any) ok = lsSet(k, JSON.stringify(all)) && ok;
  });
  changed();
  flash = !ok ? 'ההחזרה לא נשמרה במכשיר (אין מקום בדפדפן).' : n === 1 ? 'הכרטיסייה חזרה לתרגול.' : 'הכרטיסיות חזרו לתרגול.';
  renderHome();
  focusFirst('h1');
}

/* ---------------- practice session ---------------- */
function newSession(mode, part, deck) {
  var sess = { mode: mode, part: part || null, full: mode === 'full' || mode === 'course', i: 0, flipped: false,
    repeat: {}, first: {}, tally: { k: 0, p: 0, n: 0 }, order: null, pos: 0, t0: Date.now(), mine: {}, undo: null, rmUndo: null, failed: false, date: today() };
  var q = deck;
  if (mode === 'course') { sess.order = deck.map(function (r) { return { p: r.p, c: r.c }; }); q = deck.slice(0, ROUND); sess.pos = q.length; }
  sess.queue = q.map(function (r) { return { p: r.p, c: r.c }; });
  sess.total = sess.queue.length;
  return sess;
}
function start(mode, part) {
  S = newSession(mode, part, deckFor(mode, part));
  if (!S.queue.length) { clearResume(deckKey(mode, part)); return renderEnd(true); }
  saveResume();
  renderCard();
}
function moreCourse() {
  if (!S || !S.order) return;
  var next = S.order.slice(S.pos, S.pos + ROUND);
  S.pos += next.length; S.queue = next.map(function (r) { return { p: r.p, c: r.c }; }); S.i = 0; S.flipped = false;
  S.repeat = {}; S.first = {}; S.tally = { k: 0, p: 0, n: 0 }; S.undo = null; S.rmUndo = null; S.total = S.queue.length; S.t0 = Date.now(); S.mine = {};
  if (!S.queue.length) { clearResume(deckKey(S.mode, S.part)); return renderEnd(true); }
  saveResume();
  renderCard();
}
/* the place in a session, per deck, on this device only (U-005): {deckKey: {mode, part, q, i, …, at}} */
function pk(r) { return [r.p, r.c.id]; }
function deckKey(mode, part) { return mode + ':' + (part || ''); }
function okResume(r) {
  return isObj(r) && Array.isArray(r.q) && isObj(r.first) && Object.keys(r.first).length > 0 &&   /* nothing answered yet: nothing to resume */
    typeof r.mode === 'string' && +r.i < r.q.length &&
    !(r.mode === 'today' && r.date !== today());                         /* yesterday's «היום» is stale */
}
/* a saved place is dropped when a part it holds was reset after it was saved, here or on another device (C-004) */
function resetAfter(r) {
  var seen = {}, marks = {};
  (r.q || []).concat(r.order || []).forEach(function (x) { if (Array.isArray(x)) seen[x[0]] = 1; });
  if (r.part) seen[r.part] = 1;
  return Object.keys(seen).some(function (p) {
    if (!(p in marks)) marks[p] = +(states(p)._reset) || 0;
    return marks[p] > (+r.t0 || +r.at || 0);                 /* reset after the session began (F-005) */
  });
}
/* removed cards in a saved place (here or on another device): -> {rest: every card still to come is removed, lost: removed cards not answered yet} */
function goneIn(r) {
  var cache = {}, seen = {}, lost = 0;
  function gone(x) { if (!Array.isArray(x)) return true; var s = cache[x[0]] || (cache[x[0]] = states(x[0])); return isRemoved(s[x[1]]); }
  r.q.forEach(function (x) { if (Array.isArray(x) && gone(x) && !(x[1] in r.first) && !seen[x[1]]) { seen[x[1]] = 1; lost++; } });
  var rest = r.q.slice(+r.i || 0).every(gone) && (!Array.isArray(r.order) || r.order.slice(+r.pos || 0).every(gone));
  return { rest: rest, lost: lost };
}
function allResumes() { var o = readObj(RESK) || {}, out = {}; Object.keys(o).forEach(function (k) { if (okResume(o[k]) && !resetAfter(o[k]) && !goneIn(o[k]).rest) out[k] = o[k]; }); return out; }
function dropResumes() {                       /* forget the places that are no longer valid */
  var o = readObj(RESK); if (!o) return;
  var all = allResumes();
  if (Object.keys(all).length === Object.keys(o).length) return;
  if (Object.keys(all).length) lsSet(RESK, JSON.stringify(all)); else lsDel(RESK);
}
function saveResume() {
  if (!S || S.mode === 'preview') return;
  var key = deckKey(S.mode, S.part);
  if (S.i >= S.queue.length) { clearResume(key); return; }
  var all = allResumes();
  all[key] = { mode: S.mode, part: S.part, q: S.queue.map(pk), i: S.i, repeat: S.repeat, first: S.first, tally: S.tally,
    order: S.order ? S.order.map(pk) : null, pos: S.pos, t0: S.t0, mine: S.mine, total: S.total, date: S.date, at: Date.now() };
  Object.keys(all).sort(function (a, b) { return all[b].at - all[a].at; }).slice(6).forEach(function (k) { delete all[k]; });
  lsSet(RESK, JSON.stringify(all));
}
function clearResume(key) {
  if (key == null) { lsDel(RESK); return; }
  var all = allResumes(); delete all[key];
  if (Object.keys(all).length) lsSet(RESK, JSON.stringify(all)); else lsDel(RESK);
}
/* the most recent saved place; onlyPart: only a session of that part */
function loadResume(onlyPart) {
  var all = allResumes(), best = null;
  Object.keys(all).forEach(function (k) {
    var r = all[k]; r.key = k;
    if (onlyPart && !(r.part === onlyPart && (r.mode === 'part' || r.mode === 'full'))) return;
    if (!best || r.at > best.at) best = r;
  });
  return best;
}
function resume(key) {
  var r = allResumes()[key]; if (!r || !ready()) { clearResume(key); return; }
  var q = [], i = 0;
  r.q.forEach(function (x, n) { var ref = Array.isArray(x) && cardRef(x[0], x[1]); if (ref) { q.push(ref); if (n < r.i) i++; } });
  if (i >= q.length) { clearResume(key); if (V.name === 'part') renderPart(V.part); else renderHome(); return; }
  S = newSession(r.mode, r.part, []);
  S.queue = q; S.i = i; S.repeat = isObj(r.repeat) ? r.repeat : {}; S.first = r.first; S.tally = isObj(r.tally) ? r.tally : { k: 0, p: 0, n: 0 };
  S.total = +r.total || q.length; S.t0 = +r.t0 || Date.now(); S.mine = isObj(r.mine) ? r.mine : {}; S.date = r.date || today();
  if (Array.isArray(r.order)) { S.order = r.order.map(function (x) { return Array.isArray(x) && cardRef(x[0], x[1]); }).filter(Boolean); S.pos = Math.min(+r.pos || 0, S.order.length); }
  renderCard();                                 /* cards removed since the place was saved are skipped there (skipGone) */
}
function section(w, cls, title, body) {
  if (!body) return;
  var s = el('div', 'cx ' + cls); if (title) s.appendChild(el('div', 'cxt', title)); s.appendChild(html('div', 'cxb', body)); w.appendChild(s);
}
function hintsLeft() { return (+lsGet(HINTK) || 0) < HINT_TIMES; }
/* removed cards (here, or on another device by sync) leave the rest of the session: the queue from the card on screen on,
   and the rest of «כל הקורס»; a removed card not answered yet no longer counts in «N מתוך M» */
function skipGone() {
  if (!S) return;
  var gone = goneCheck(), seen = {}, keep = S.queue.slice(0, S.i);
  S.queue.slice(S.i).forEach(function (r) {
    if (!gone(r)) { keep.push(r); return; }
    if (!(r.c.id in S.first) && !seen[r.c.id]) { seen[r.c.id] = 1; S.total = Math.max(0, S.total - 1); }
  });
  S.queue = keep;
  if (S.order) S.order = S.order.slice(0, S.pos).concat(S.order.slice(S.pos).filter(function (r) { return !gone(r); }));
}
/* the line under the top bar: «הכרטיסייה הוסרה. ביטול» after a removal, else «ביטול התשובה האחרונה» after an answer,
   else an empty place of the same height (only one of them at a time: the last thing done is what «ביטול» undoes) */
function undoSlot(w, end) {
  if (S && S.rmUndo) {
    var row = el('div', 'crmline'); row.id = 'cRmLine';
    var t = el('span', 'crmt', 'הכרטיסייה הוסרה.'); t.setAttribute('role', 'status'); row.appendChild(t);
    var b = btn('bbtn crmb', 'ביטול', unremove); b.id = 'cRmUndo'; b.setAttribute('aria-label', 'ביטול: להחזיר את הכרטיסייה שהוסרה');
    row.appendChild(b); w.appendChild(row); return;
  }
  if (S && S.undo) { var u = btn('bbtn cundo', 'ביטול התשובה האחרונה', undo); u.id = 'cUndo'; w.appendChild(u); return; }
  if (!end) { var ph = el('div', 'cundo-ph'); ph.setAttribute('aria-hidden', 'true'); w.appendChild(ph); }   /* same height: no jump after the first answer (C-013) */
}
function renderCard(msg) {
  skipGone();
  if (S.i >= S.queue.length) { saveResume(); return renderEnd(true); }
  var cur = S.queue[S.i], c = cur.c; ++viewSeq;
  S.rmLock = Date.now() + RM_LOCK_MS;           /* a second fast tap does not remove the next card too */
  var w = page('session', null, function (w) {
    w.classList.add('csess');
    var top = el('div', 'ctop');
    var stop = btn('bbtn cstop', 'סיום', function () { renderEnd(false); }); stop.id = 'cStop'; stop.setAttribute('aria-label', 'לסיים את התרגול');
    var done = Object.keys(S.first).length, n = Math.min(S.total, done + (S.first[c.id] ? 0 : 1));
    var prog = el('div', 'cprogw');
    var pt = el('span', 'cprog', fmt(n) + ' מתוך ' + fmt(S.total)); pt.id = 'cProg';
    if (S.repeat[c.id]) pt.appendChild(el('span', 'crep', 'חוזרת'));
    prog.appendChild(pt);
    var bar = el('div', 'cbar'); bar.setAttribute('role', 'progressbar'); bar.setAttribute('aria-valuemin', '0'); bar.setAttribute('aria-valuemax', String(S.total));
    bar.setAttribute('aria-valuenow', String(done)); bar.setAttribute('aria-label', 'התקדמות');
    var fill = el('i'); fill.style.width = (S.total ? Math.round(100 * done / S.total) : 0) + '%'; bar.appendChild(fill); prog.appendChild(bar);
    top.appendChild(prog); top.appendChild(stop);
    w.appendChild(top);
    undoSlot(w, false);
    if (msg) { var m = el('p', 'cerr', msg); m.setAttribute('role', 'alert'); w.appendChild(m); }
    var card = el('div', 'ccard'); card.id = 'cCard';
    var meta = el('div', 'cmeta'); meta.appendChild(el('span', null, partLabel(cur.p) + (c.segTitle ? ' · ' + c.segTitle : '')));
    if (TYPE_CHIP[c.type]) meta.appendChild(el('span', 'cchip', TYPE_CHIP[c.type]));
    /* at the top of the card, far from «להציג תשובה» and the answer buttons; the same place on both sides; no shortcut key */
    var rm = btn('crm', 'להסיר את הכרטיסייה', function (e) { e.stopPropagation(); removeCur(); });
    rm.id = 'cRemove'; rm.setAttribute('aria-label', 'להסיר את הכרטיסייה, כדי שלא תחזור יותר');
    meta.appendChild(rm);
    card.appendChild(meta);
    card.appendChild(html('div', 'cq', c.q));
    var flip = btn('cflip', 'להציג תשובה', function (e) { e.stopPropagation(); doFlip(e.detail !== 0); }); flip.id = 'cFlip';   /* detail 0 = Enter/Space */
    card.appendChild(flip);
    var back = el('div', 'cbackside'); back.id = 'cBack'; back.hidden = true;
    back.appendChild(answerEl(c));
    var pd = imgData(c);
    if (pd) back.appendChild(figureEl(pd));     /* under the answer, above «הסבר»; never on the question side */
    section(back, 'cx-x', 'הסבר', c.x);
    section(back, 'cx-e', 'דוגמה', c.e);
    section(back, 'cx-n', 'הערה', c.n);
    var seg = +c.seg > 0 ? Math.floor(+c.seg) : 0;
    var link = el('a', 'clesson', seg ? 'לקרוא על זה בשיעור (מקטע ' + seg + ')' : 'לקרוא על זה בשיעור');
    link.id = 'cLesson'; link.href = '#/p' + cur.p + (seg ? '/s' + seg : '');
    link.addEventListener('click', function () { park(); });         /* «חזרה לכרטיסייה» in the bar brings this card back */
    back.appendChild(link);
    card.appendChild(back);
    card.addEventListener('click', function (e) {
      if (S.flipped || (e.target && e.target.closest && e.target.closest('a,button'))) return;
      doFlip(true);
    });
    w.appendChild(card);
    var gr = el('div', 'cgrades' + (hintsLeft() ? ' hints' : '')); gr.id = 'cGrades'; gr.hidden = true;
    gr.setAttribute('role', 'group'); gr.setAttribute('aria-label', 'כמה ידעת?');
    ['n', 'p', 'k'].forEach(function (g) {
      var G = GRADE[g], b = btn('cgrade g-' + g, null, function () { grade(g); });
      b.appendChild(el('span', 'gl', G.label));
      if (hintsLeft()) b.appendChild(el('span', 'gh', G.hint));
      b.dataset.g = g; b.setAttribute('aria-keyshortcuts', G.key); b.setAttribute('aria-label', G.label + ': חוזרת ' + G.hint);
      gr.appendChild(b);
    });
    w.appendChild(gr);
  });
  S.flipped = false;
  if (w) { fitEq(w); focusFirst('#cFlip'); }
}
/* a formula that is wider than the card breaks at its spaces instead of being cut (C-001); measured while it is visible */
function fitEq(scope) {
  if (!scope) return;
  [].forEach.call(scope.querySelectorAll('.eq'), function (e) {
    e.classList.remove('wrap');
    if (e.offsetParent !== null && e.scrollWidth > e.clientWidth + 1) e.classList.add('wrap');
  });
}
var fitTimer = 0;
window.addEventListener('resize', function () {
  clearTimeout(fitTimer);
  fitTimer = setTimeout(function () { if (root && V.name === 'session') fitEq(root); }, 120);
});
function doFlip(pointer) {
  if (!S || V.name !== 'session' || S.flipped) return;
  if (pointer && S.lockUntil && Date.now() < S.lockUntil) return;     /* a fast second tap after an answer (R-011) */
  S.flipped = true;
  var f = doc.getElementById('cFlip'), b = doc.getElementById('cBack'), g = doc.getElementById('cGrades');
  if (f) f.hidden = true; if (b) b.hidden = false; if (g) g.hidden = false;
  fitEq(b);
  loadPic();                                    /* the picture is fetched only now */
  var a = doc.getElementById('cAns');
  if (a) { try { a.focus({ preventScroll: true }); } catch (e) {} if (a.scrollIntoView) a.scrollIntoView({ block: 'nearest' }); }
}
/* record one answer: the state of the card is saved at once, then synced (debounced).
   -> {s, prev, bumped} or {err: 'quota'|'corrupt'} */
function record(p, id, g, o) {
  o = o || {};
  var k = partKey(p), raw = lsGet(k), all = raw == null ? {} : readObj(k);
  if (!all) { if (ctx && ctx.repair) ctx.repair(k); return { err: 'corrupt' }; }     /* never overwrite an unreadable part (R-005) */
  if (isRemoved(all[id])) return { err: 'removed' };                                /* a removed card is never answered back in */
  var prevRaw = isObj(all[id]) ? copy(all[id]) : null, prev = validState(prevRaw);
  var s = schedule(prev, g, { today: today(), full: !!o.full, repeat: !!o.repeat });
  all[id] = s;
  if (!lsSet(k, JSON.stringify(all))) return { err: 'quota' };
  var bumped = false;
  if (!prev && !o.repeat && o.mode === 'today') bumped = bumpDay(1, p);   /* only «היום» uses the daily allowance */
  changed();
  return { s: s, prev: prevRaw, bumped: bumped };
}
function grade(g) {
  if (!S || V.name !== 'session' || !S.flipped) return;
  var cur = S.queue[S.i], id = cur.c.id, wasRepeat = !!S.repeat[id];
  var raw0 = states(cur.p)[id];
  if (isRemoved(raw0)) { S.flipped = false; S.lockUntil = Date.now() + FLIP_LOCK_MS; renderCard(); return; }   /* removed on another device meanwhile: never answered back */
  /* answered elsewhere after this session started (another device or tab, R-001): keep the box, only due changes */
  var now = validState(raw0);
  var elsewhere = !!now && (+now.t || 0) > S.t0 && S.mine[id] !== +now.t;
  var snap = { queue: S.queue.slice(), i: S.i, repeat: copy(S.repeat), first: copy(S.first), tally: copy(S.tally) };
  var res = record(cur.p, id, g, { full: S.full || elsewhere, repeat: wasRepeat, mode: S.mode });
  if (res.err === 'removed') { S.flipped = false; renderCard(); return; }
  if (res.err) {
    S.failed = true;
    renderCard(res.err === 'quota' ? 'התשובה לא נשמרה: אין מקום בדפדפן. סוגרים לשוניות אחרות ומנסים שוב.'
      : 'התשובה לא נשמרה: הנתונים של החלק הזה במכשיר פגומים. מתחברים לאינטרנט ומנסים שוב.');
    doFlip(false);
    return;
  }
  S.mine[id] = res.s.t;
  S.undo = { p: cur.p, id: id, prev: res.prev, bumped: res.bumped, snap: snap }; S.rmUndo = null;   /* an answer ends «הכרטיסייה הוסרה. ביטול» */
  lsSet(HINTK, String((+lsGet(HINTK) || 0) + 1));
  if (!(id in S.first)) { S.first[id] = g; S.tally[g]++; }
  if (g === 'n') {
    S.repeat[id] = true;
    var rest = S.queue.length - (S.i + 1);
    S.queue.splice(S.i + 1 + Math.min(GAP, rest), 0, { p: cur.p, c: cur.c });
  }
  S.i++;
  S.lockUntil = Date.now() + FLIP_LOCK_MS;
  saveResume();
  if (S.i >= S.queue.length) renderEnd(true); else renderCard();
}
/* «ביטול התשובה האחרונה» (U-006): the card's earlier state comes back (with a new t, so the sync keeps it) */
function undo() {
  var u = S && S.undo; if (!u) return;
  var k = partKey(u.p), all = readObj(k); if (!all) return;
  var cur = all[u.id], t = Math.max(Date.now(), (isObj(cur) ? +cur.t || 0 : 0) + 1);
  var back = u.prev ? copy(u.prev) : { b: 0 };
  back.t = Math.max(t, (+back.t || 0) + 1);
  if (isRemoved(cur)) back.rm = 1;              /* removed on another device since the answer: it stays removed */
  all[u.id] = back;
  if (!lsSet(k, JSON.stringify(all))) { renderCard('הביטול לא נשמר: אין מקום בדפדפן.'); return; }
  if (u.bumped) bumpDay(-1, u.p);
  changed();
  S.queue = u.snap.queue; S.i = u.snap.i; S.repeat = u.snap.repeat; S.first = u.snap.first; S.tally = u.snap.tally;
  S.mine[u.id] = back.t; S.undo = null;
  saveResume();
  renderCard();
}
/* «להסיר את הכרטיסייה»: one tap, no question. The card's record gets rm:1 and a fresh t (box, due, ok, bad stay in it),
   every copy of it leaves the rest of the session, the next card comes. «ביטול» (unremove) puts everything back. */
function removeCur() {
  if (!S || V.name !== 'session' || (S.rmLock && Date.now() < S.rmLock)) return;
  var cur = S.queue[S.i]; if (!cur) return;
  var id = cur.c.id, k = partKey(cur.p), raw = lsGet(k), all = raw == null ? {} : readObj(k), was = S.flipped;
  if (!all) {
    if (ctx && ctx.repair) ctx.repair(k);
    renderCard('הכרטיסייה לא הוסרה: הנתונים של החלק הזה במכשיר פגומים. מתחברים לאינטרנט ומנסים שוב.'); if (was) doFlip(false); return;
  }
  var prev = isObj(all[id]) ? copy(all[id]) : null;
  var rec = prev ? copy(prev) : {};
  rec.rm = 1; rec.t = Math.max(Date.now(), (prev ? +prev.t || 0 : 0) + 1);
  all[id] = rec;
  if (!lsSet(k, JSON.stringify(all))) { renderCard('הכרטיסייה לא הוסרה: אין מקום בדפדפן. סוגרים לשוניות אחרות ומנסים שוב.'); if (was) doFlip(false); return; }
  changed();
  S.rmUndo = { p: cur.p, id: id, prev: prev, snap: { queue: S.queue.slice(), i: S.i, repeat: copy(S.repeat), first: copy(S.first), tally: copy(S.tally),
    total: S.total, order: S.order ? S.order.slice() : null, pos: S.pos, undo: S.undo, flipped: was } };
  S.undo = null;                                /* only the last thing done can be undone: now that is the removal */
  S.flipped = false;
  skipGone();
  saveResume();
  renderCard();                                 /* the next card (focus on its «להציג תשובה»), or the end screen */
}
function unremove() {
  var u = S && S.rmUndo; if (!u) return;
  var k = partKey(u.p), raw = lsGet(k), all = raw == null ? {} : readObj(k); if (!all) return;
  var cur = all[u.id], t = Math.max(Date.now(), (isObj(cur) ? +cur.t || 0 : 0) + 1);
  var back = u.prev ? copy(u.prev) : { b: 0 };
  delete back.rm; back.t = Math.max(t, (+back.t || 0) + 1);
  all[u.id] = back;
  if (!lsSet(k, JSON.stringify(all))) { renderCard('הביטול לא נשמר: אין מקום בדפדפן.'); return; }
  changed();
  var sn = u.snap;
  S.queue = sn.queue; S.i = sn.i; S.repeat = sn.repeat; S.first = sn.first; S.tally = sn.tally; S.total = sn.total;
  S.order = sn.order; S.pos = sn.pos; S.undo = sn.undo; S.rmUndo = null;
  S.mine[u.id] = back.t;                        /* not «answered elsewhere» (R-001) */
  saveResume();
  renderCard();
  if (sn.flipped) doFlip(false);
}
function renderEnd(done) {
  page('end', null, function (w) {
    var t = S ? S.tally : { k: 0, p: 0, n: 0 }, answered = t.k + t.p + t.n;
    w.classList.add('cend'); w.id = 'cEnd';
    if (S && !S.queue.length) {
      headline(w, 'אין כאן כרטיסיות כרגע');
      undoSlot(w, true);                        /* the last card of the session was removed: «ביטול» brings it back */
      note(w, S.mode === 'mistakes' ? 'אין כרגע כרטיסיות שטעית בהן.'
        : S.mode === 'part' ? 'אין בחלק הזה כרטיסיות לחזרה היום. אפשר לעבור על כל הכרטיסיות של החלק.'
        : 'אין כרגע כרטיסיות לתרגול.', 'clead');
    } else {
      headline(w, done ? 'כל הכבוד, סיימת!' : 'עצרת כאן');
      undoSlot(w, true);
      if (!answered) note(w, 'לא ענית על אף כרטיסייה.', 'clead');
      else {
        note(w, 'ענית על ' + nCards(answered) + ':', 'clead');
        var ul = el('ul', 'ctally');
        [['k', 'cEk', 'ידעתי'], ['p', 'cEp', 'בערך'], ['n', 'cEn', 'לא ידעתי']].forEach(function (x) {
          var li = el('li', 'g-' + x[0]); li.appendChild(el('span', null, x[2] + ': ')); var b = el('b', null, String(t[x[0]])); b.id = x[1]; li.appendChild(b); ul.appendChild(li);
        });
        w.appendChild(ul);
        note(w, S.failed ? 'חלק מהתשובות לא נשמרו במכשיר.' : 'הכול נשמר במכשיר.', S.failed ? 'cwarn' : '');
      }
      if (!done && S && allResumes()[deckKey(S.mode, S.part)]) note(w, 'בפעם הבאה אפשר להמשיך מאיפה שעצרת.');
    }
    var row = el('div', 'cendbtns'), mainDone = false;
    if (S && S.mode === 'course' && S.order && S.pos < S.order.length) {
      var more = btn('cmode main', 'עוד ' + nCards(Math.min(ROUND, S.order.length - S.pos)), moreCourse); more.id = 'cMore'; row.appendChild(more); mainDone = true;
    }
    var part = S && S.part;
    if (part) {
      var bp = btn('cmode' + (mainDone ? '' : ' main'), 'חזרה ל' + partLabel(part), function () { S = null; renderPart(part); focusFirst('h1'); });
      bp.id = 'cBackPart'; row.appendChild(bp); mainDone = true;
    }
    var bh = btn('cmode' + (mainDone ? '' : ' main'), 'חזרה לכרטיסיות', function () { S = null; if (location.hash === '#/cards') { renderHome(); focusFirst('h1'); } else ctx.go('#/cards'); });
    bh.id = 'cBackHome'; row.appendChild(bh);
    w.appendChild(row);
  });
  focusFirst('h1');
}

/* keyboard: space/enter flips, 1/2/3 answer; a focused button or link does its own job (R-010) */
doc.addEventListener('keydown', function (e) {
  if (PIC && PIC.big) {                         /* the large picture: Escape closes it; nothing else answers the card */
    if (e.key === 'Escape' || e.key === 'Esc') { e.preventDefault(); closeBig(); }
    return;
  }
  if (!root || root.hidden || V.name !== 'session' || !S || e.altKey || e.ctrlKey || e.metaKey) return;
  var t = e.target, tag = t && t.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || (t && t.isContentEditable)) return;
  if (!S.flipped && (e.key === ' ' || e.key === 'Enter' || e.key === 'Spacebar')) {
    if (tag === 'BUTTON' || tag === 'A') return;
    e.preventDefault(); doFlip(false); return;
  }
  if (S.flipped && (e.key === '1' || e.key === '2' || e.key === '3')) { e.preventDefault(); grade({ 1: 'n', 2: 'p', 3: 'k' }[e.key]); }
});

/* ---------------- entry button on the lesson list ---------------- */
var entryOn = false;
function renderEntry() {
  var box = doc.getElementById('cardsEntry'); if (!box) return;
  if (!entryOn || !ready()) { box.hidden = true; return; }
  var n = todayDeck().length;
  doc.getElementById('cardsEntryN').textContent = n ? (n === 1 ? 'אחת מחכה היום' : fmt(n) + ' מחכות היום') : 'אין על מה לחזור היום';
  box.hidden = false;
}
function entry(on) {
  entryOn = !!on;
  if (!on) { renderEntry(); return; }
  loadLocal().then(renderEntry);
  refresh(false).then(renderEntry);
}

/* ---------------- back from the lesson to the same card (C-006) ---------------- */
var parked = null, returning = null;
function park() {
  if (!S) return;
  parked = { S: S, key: deckKey(S.mode, S.part) };
  try { sessionStorage.setItem(RETK, parked.key); } catch (e) {}
}
function returnable() {
  if (parked) return true;
  try { var k = sessionStorage.getItem(RETK); return !!(k && allResumes()[k]); } catch (e) { return false; }
}
function forgetReturn() { parked = null; try { sessionStorage.removeItem(RETK); } catch (e) {} }
function comeBack() {
  var k = null; try { k = sessionStorage.getItem(RETK); } catch (e) {}
  returning = parked || (k ? { S: null, key: k } : null);
  forgetReturn();
  if (ctx) ctx.go('#/cards');
}
function takeReturn() {                        /* show() of #/cards right after «חזרה לכרטיסייה» */
  var r = returning; returning = null; if (!r) return false;
  if (r.S && r.S.queue && r.S.i < r.S.queue.length) { S = r.S; renderCard(); doFlip(false); return true; }
  var all = allResumes(); if (!all[r.key] || !ready()) return false;
  resume(r.key); doFlip(false); return true;
}

/* ---------------- sync brought new card data (C-003) ---------------- */
function remoteChanged(keys) {
  var mine = (keys || []).filter(function (k) { return PRX.test(k) || k === SETK || k === DAYK; });
  if (!mine.length) return;
  dropResumes();                                /* a reset from the other device ends the places it erased (C-004) */
  renderEntry();
  if (!root || root.hidden) return;
  if (V.name === 'session' && S && S.queue[S.i]) {   /* the card on screen was removed on another device: the next one comes */
    var cur = S.queue[S.i];
    if (isRemoved(states(cur.p)[cur.c.id])) { S.flipped = false; S.lockUntil = Date.now() + FLIP_LOCK_MS; renderCard(); }
    return;
  }
  if (V.name === 'home') renderHome(true);      /* a session is never interrupted; its next card reads the new data */
  else if (V.name === 'parts') renderParts(true);
  else if (V.name === 'part') renderPart(V.part, true);
}

/* ---------------- public face (app.js calls these) ---------------- */
function show(arg) {                           /* route #/cards, #/cards/parts or #/cards/pNN */
  root = doc.getElementById('cards');
  S = null; entryOn = false; setOpen = false; renderEntry();
  var what = arg === 'parts' ? 'parts' : arg ? 'part' : 'home', part = what === 'part' ? arg : null;
  if (what === 'home' && returning && takeReturn()) return;
  returning = null;
  page('loading', { what: what, part: part }, function (w) { w.appendChild(el('p', 'cmsg', 'טוען…')); });
  function draw(redraw) {                      /* only while this same screen (or its loading state) is shown */
    if (!root || root.hidden) return;
    if (V.name === 'loading') { if (V.what !== what || (V.part || null) !== part) return; redraw = false; }
    else if (V.name !== what || (V.part || null) !== part) return;      /* the intro, a session, a dialog: never redrawn */
    if (what === 'part') renderPart(part, redraw); else if (what === 'parts') renderParts(redraw); else renderHome(redraw);
  }
  loadLocal().then(function () {
    if (ready()) draw(false);
    return refresh(!ready()).then(function () { draw(true); });
  });
  if (ctx && ctx.sync) Promise.resolve(ctx.sync()).then(function () { draw(true); }, function () {});   /* news from the other device */
}
function leave() { closeBig(true); PIC = null; S = null; V = { name: 'none' }; viewSeq++; }
function dropped(names) {                      /* files replaced through the upload page */
  var mine = names.filter(function (n) { return n === INDEX || /^cards_p\d\d\.json$/.test(n) || /^cimg_/.test(n); });
  if (!mine.length) return Promise.resolve();
  mine.forEach(function (n) {
    if (imgMem[n]) { try { URL.revokeObjectURL(imgMem[n].u); } catch (e) {} delete imgMem[n]; }
    var m = /^cards_p(\d\d)\.json$/.exec(n); if (m) delete PARTS[m[1]];
  });
  absent = false; lastTry = 0;
  return cacheDel(mine).then(function () { return refresh(true); });
}
function reset() {                             /* sign-out: forget what is in memory (app.js deletes the cache) */
  gen++;
  Object.keys(imgMem).forEach(function (n) { try { URL.revokeObjectURL(imgMem[n].u); } catch (e) {} });
  IDX = null; PARTS = {}; absent = false; loaded = null; lastTry = 0; refreshing = null; imgMem = {}; S = null; entryOn = false; renderEntry();
  forgetReturn(); returning = null;
}
listeners.push(function () { renderEntry(); });
window.addEventListener('online', function () { if (ctx && ctx.signedIn()) refresh(true).then(function (c) { if (c && V.name === 'home') renderHome(true); }); });

window.SITE_CARDS = {
  init: function (c) { ctx = c; },
  show: show, leave: leave, entry: entry, dropped: dropped, reset: reset,
  remoteChanged: remoteChanged, returnable: returnable, comeBack: comeBack, forgetReturn: forgetReturn,
  localKeys: [RESK, INTROK, HINTK],     /* local-only keys (app.js removes them when another user signs in) */
  /* hooks for the automated test */
  test: {
    setToday: function (d) { todayOverride = d || null; return today(); },
    today: today, addDays: addDays, schedule: schedule,
    merge: { cards: mergeCards, settings: mergeLatest, day: mergeDay },
    refresh: function () { return refresh(true); },
    ready: ready, counts: counts, removed: function () { return removedRefs().map(function (r) { return r.c.id; }); },
    todayIds: function () { return todayDeck().map(function (r) { return r.c.id; }); },
    deckIds: function (mode, part) { return deckFor(mode, part).map(function (r) { return r.c.id; }); },
    session: function () { return S ? { mode: S.mode, i: S.i, flipped: S.flipped, ids: S.queue.map(function (r) { return r.c.id; }), first: S.first, tally: S.tally, undo: !!S.undo,
      rmUndo: !!S.rmUndo, total: S.total, order: S.order ? S.order.map(function (r) { return r.c.id; }) : null, pos: S.pos } : null; },
    view: function () { return V.name; },
    answer: function (id, g, o) {             /* the same write path as the buttons, for one card id */
      var r = null;
      if (IDX) IDX.parts.forEach(function (p) { var pj = PARTS[p.part]; (pj ? pj.cards : []).forEach(function (c) { if (c.id === id) r = { p: p.part, c: c }; }); });
      var res = r ? record(r.p, id, g, o) : null;
      return res && res.s ? res.s : null;
    },
    dayCount: dayCount, settings: settings, resume: loadResume, resumes: allResumes, deviceId: devId,
    isMistake: isMistake, dayRaw: function () { return normDay(readObj(DAYK)); }, returnable: returnable,
    startIds: function (ids, flip) {         /* a session of exactly these cards (full-pass rules), to look at hard cards */
      var list = [];
      ids.forEach(function (id) { if (IDX) IDX.parts.forEach(function (p) { var r = cardRef(p.part, id); if (r) list.push(r); }); });
      if (!list.length) return false;
      S = newSession('preview', null, list); S.full = true; renderCard(); if (flip) doFlip(false); return true;
    },
    pic: function () { return PIC ? { state: PIC.state, hl: PIC.hl, big: !!PIC.big, f: PIC.d.f } : null; },
    card: function (id) { var out = null; if (IDX) IDX.parts.forEach(function (p) { (PARTS[p.part] ? PARTS[p.part].cards : []).forEach(function (c) { if (c.id === id) out = c; }); }); return out; }
  }
};
})();
