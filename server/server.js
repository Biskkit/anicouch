#!/usr/bin/env node
'use strict';
/*
 * AniCouch server (zero dependencies, Node 18+).
 *  - browse/search metadata via AniList's public API
 *  - resolves an episode to an HLS stream through providers/miruro.js
 *  - relays the stream (rewrites playlists, adds headers the TV can't send)
 *  - stores watch progress in data.json
 */
const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { Readable } = require('stream');
const { spawn } = require('child_process');

const PORT = parseInt(process.env.PORT || '8080', 10);
const DATA_FILE = path.join(__dirname, 'data.json');
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36';
const provider = require('./providers/miruro');

// ---------- spawn Python API ----------
const MIRURO_API_DIR = path.join(__dirname, '..', 'Miruro-API');
// separate venv per OS: this folder can be shared between Windows and Linux
const WIN = process.platform === 'win32';
const VENV_PY = (WIN ? ['.venv/Scripts/python.exe', 'venv/Scripts/python.exe'] : ['.venv-linux/bin/python', '.venv/bin/python', 'venv/bin/python'])
  .map(p => path.join(MIRURO_API_DIR, p)).find(p => fs.existsSync(p)) || (WIN ? 'python' : 'python3');
const pyProc = spawn(VENV_PY, ['-m', 'uvicorn', 'api:app', '--host', '127.0.0.1', '--port', '8000', '--use-colors'], {
  cwd: MIRURO_API_DIR,
  stdio: ['ignore', 'pipe', 'pipe'],
  env: Object.assign({}, process.env, { FORCE_COLOR: '1', PYTHONUNBUFFERED: '1' }),
});
pyProc.stdout.on('data', d => process.stdout.write('[py] ' + d));
pyProc.stderr.on('data', d => process.stderr.write('[py] ' + d));
pyProc.on('exit', code => { if (code !== null) console.error('[py] exited with code', code); });
process.on('exit', () => pyProc.kill());
process.on('SIGINT', () => { pyProc.kill(); process.exit(); });
process.on('SIGTERM', () => { pyProc.kill(); process.exit(); });

let db = { progress: {}, test: null };
try { db = Object.assign(db, JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'))); } catch (e) {}
const saveDb = () => fs.writeFile(DATA_FILE, JSON.stringify(db), () => {});

// ---------- sessions (stream id -> headers to send upstream) ----------
const sessions = new Map();
setInterval(() => {
  const old = Date.now() - 6 * 3600 * 1000;
  for (const [k, v] of sessions) if (v.created < old) sessions.delete(k);
}, 600000).unref();

const b64 = s => Buffer.from(s).toString('base64url');
const unb64 = s => Buffer.from(s, 'base64url').toString();

// ---------- AniList ----------
async function anilist(query, variables) {
  const r = await fetch('https://graphql.anilist.co', {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ query, variables })
  });
  if (!r.ok) throw new Error('AniList HTTP ' + r.status);
  const j = await r.json();
  if (j.errors) throw new Error(j.errors[0].message);
  return j.data;
}
const FIELDS = 'id title{romaji english} coverImage{large} bannerImage description(asHtml:false) episodes status nextAiringEpisode{episode} seasonYear averageScore format';
function slim(m) {
  const eps = m.episodes || (m.nextAiringEpisode ? m.nextAiringEpisode.episode - 1 : 0);
  return {
    id: m.id,
    title: (m.title && (m.title.english || m.title.romaji)) || 'Untitled',
    cover: '/img?u=' + encodeURIComponent((m.coverImage && m.coverImage.large) || ''),
    banner: m.bannerImage || '',
    desc: (m.description || '').replace(/<[^>]+>/g, '').slice(0, 700),
    episodes: eps, year: m.seasonYear, score: m.averageScore, status: m.status, format: m.format
  };
}
let trendCache = { t: 0, v: null };
async function trending() {
  if (trendCache.v && Date.now() - trendCache.t < 600000) return trendCache.v;
  const d = await anilist(`query{Page(perPage:24){media(type:ANIME,sort:TRENDING_DESC,isAdult:false){${FIELDS}}}}`);
  trendCache = { t: Date.now(), v: d.Page.media.map(slim) };
  return trendCache.v;
}
async function search(q) {
  const d = await anilist(`query($q:String){Page(perPage:24){media(type:ANIME,search:$q,sort:SEARCH_MATCH,isAdult:false){${FIELDS}}}}`, { q });
  return d.Page.media.map(slim);
}
async function detail(id) {
  const d = await anilist(`query($id:Int){Media(id:$id,type:ANIME){${FIELDS}}}`, { id });
  return slim(d.Media);
}

// ---------- helpers ----------
function json(res, obj, code) {
  const s = JSON.stringify(obj);
  res.writeHead(code || 200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
  res.end(s);
}
function readBody(req) {
  return new Promise((ok, no) => {
    let b = '';
    req.on('data', c => { b += c; if (b.length > 1e6) req.destroy(); });
    req.on('end', () => { try { ok(b ? JSON.parse(b) : {}); } catch (e) { no(e); } });
    req.on('error', no);
  });
}

function rewritePlaylist(text, baseUrl, origin, sid) {
  const abs = u => origin + '/r/' + sid + '/' + b64(new URL(u, baseUrl).href);
  return text.split(/\r?\n/).map(line => {
    if (!line) return line;
    if (line[0] === '#') {
      return line.replace(/URI="([^"]+)"/g, (m, u) => u.indexOf('data:') === 0 ? m : 'URI="' + abs(u) + '"');
    }
    return abs(line.trim());
  }).join('\n');
}

function toSrt(text) {
  text = text.replace(/^﻿/, '').replace(/\r/g, '');
  if (!/^WEBVTT/.test(text)) return text;
  const fix = t => { t = t.trim().replace('.', ','); return t.split(':').length === 2 ? '00:' + t : t; };
  let n = 0;
  const out = [];
  for (const block of text.split(/\n\n+/)) {
    const lines = block.split('\n');
    const i = lines.findIndex(l => l.indexOf('-->') !== -1);
    if (i < 0) continue;
    const parts = lines[i].split('-->');
    const end = parts[1].trim().split(/\s+/)[0];
    out.push((++n) + '\n' + fix(parts[0]) + ' --> ' + fix(end) + '\n' + lines.slice(i + 1).join('\n').replace(/<[^>]+>/g, ''));
  }
  return out.join('\n\n') + '\n';
}

const MIRURO_API = (process.env.MIRURO_API || 'http://localhost:8000').replace(/\/+$/, '');

// ---------- relay ----------
async function relay(req, res, sid, target, origin, isSub) {
  const s = sessions.get(sid);
  if (!s) { res.writeHead(410); return res.end('session expired'); }

  // Route through Python proxy (curl_cffi) so CDN Cloudflare checks pass
  const referer = s.headers && (s.headers.Referer || s.headers.referer) || '';
  const proxyUrl = MIRURO_API + '/proxy?url=' + encodeURIComponent(target) + (referer ? '&referer=' + encodeURIComponent(referer) : '');
  // A failed segment makes the TV skip ahead (an abrupt cut), so retry before giving up.
  let up, err;
  for (let i = 0; i < 3 && !(up && up.status < 500); i++) {
    try { up = await fetch(proxyUrl, { redirect: 'follow' }); err = null; }
    catch (e) { err = e; }
  }
  if (err) { res.writeHead(502); return res.end('upstream error: ' + err.message); }
  if (!up.body) { res.writeHead(up.status); return res.end(); }

  const reader = up.body.getReader();
  req.on('close', () => reader.cancel().catch(() => {}));
  const first = await reader.read();
  const head = first.value ? Buffer.from(first.value.subarray(0, 7)).toString('latin1') : '';

  const readAll = async () => {
    const chunks = first.value ? [Buffer.from(first.value)] : [];
    for (;;) { const n = await reader.read(); if (n.done) break; chunks.push(Buffer.from(n.value)); }
    return Buffer.concat(chunks).toString('utf8');
  };

  if (head === '#EXTM3U') {
    const body = rewritePlaylist(await readAll(), target, origin, sid);
    res.writeHead(200, { 'content-type': 'application/vnd.apple.mpegurl', 'cache-control': 'no-store', 'content-length': Buffer.byteLength(body) });
    return res.end(body);
  }
  if (isSub) {
    const body = markSigns(toSrt(await readAll()));
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'content-length': Buffer.byteLength(body) });
    return res.end(body);
  }

  // A mirror missing a segment answers with a tiny placeholder image instead of video; the TV would just skip it
  // (episode 324 dub), so fail loudly and let the app try the next source.
  const b = first.value;
  const isImage = !!b && b.length > 3 && ((b[0] === 0x89 && b[1] === 0x50) || (b[0] === 0xff && b[1] === 0xd8) || (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46) || (b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46) || (b[0] === 0x42 && b[1] === 0x4d)); // png jpeg gif webp bmp
  let size = +up.headers.get('content-length') || Infinity, more = null;
  if (isImage && size === Infinity && b.length < 4096) { // no length header: the body ends here if nothing follows
    if (first.done) size = b.length;
    else { more = await reader.read(); if (more.done) size = b.length; }
  }
  if (isImage && size < 4096) {
    reader.cancel().catch(() => {});
    console.log('placeholder segment', target.split('?')[0].split('/').pop());
    res.writeHead(502); return res.end('segment missing');
  }
  const h = {};
  for (const k of ['content-type', 'content-range', 'accept-ranges']) if (up.headers.get(k)) h[k] = up.headers.get(k);
  if (up.headers.get('content-length') && !up.headers.get('content-encoding')) h['content-length'] = up.headers.get('content-length');
  res.writeHead(up.status, h);
  try {
    if (first.value) res.write(first.value);
    if (more && !more.done) res.write(more.value);
    if (first.done) return res.end();
    for (;;) {
      const n = await reader.read();
      if (n.done || res.destroyed) break;
      if (!res.write(n.value)) await new Promise(r => res.once('drain', r));
    }
  } catch (e) { /* client went away */ }
  res.end();
}

// The TV's H.264 decoder runs out of frame memory when a stream keeps too many reference frames:
// 1080p with 5 plays, 1080p with 10 fails with NOT_SUPPORTED_FORMAT, 480p with 10 plays.
// shortcut: limit measured on this one TV (UN55MU6290), 5 refs x 1080p; adjust if another TV differs.
const MAX_DPB_MBS = 5 * 120 * 68;

// Find the H.264 SPS in an MPEG-TS segment and return { refs, mbs } (reference frames, macroblocks per frame).
function readSps(buf) {
  let o = 0;
  while (o < buf.length - 376 && !(buf[o] === 0x47 && buf[o + 188] === 0x47 && buf[o + 376] === 0x47)) o++; // skip fake image headers
  const pes = {};
  for (let n = 0; o + 188 <= buf.length && n < 400; o += 188, n++) {
    const pid = ((buf[o + 1] & 0x1f) << 8) | buf[o + 2], afc = (buf[o + 3] >> 4) & 3;
    if (!(afc & 1)) continue;
    const start = o + 4 + (afc === 3 ? 1 + buf[o + 4] : 0);
    (pes[pid] = pes[pid] || []).push(buf.subarray(start, o + 188));
  }
  for (const pid in pes) {
    const b = Buffer.concat(pes[pid]);
    if (!(b[0] === 0 && b[1] === 0 && b[2] === 1 && (b[3] & 0xf0) === 0xe0)) continue; // video PES only
    for (let i = 0; i < b.length - 4; i++) {
      if (b[i] === 0 && b[i + 1] === 0 && b[i + 2] === 1 && (b[i + 3] & 0x1f) === 7) {
        try { return parseSps(b.subarray(i + 4, i + 4 + 256)); } catch (e) { return null; }
      }
    }
  }
  return null;
}
function parseSps(raw) {
  const d = [];
  for (let i = 0; i < raw.length; i++) { // drop emulation-prevention bytes (00 00 03)
    if (i >= 2 && raw[i] === 3 && raw[i - 1] === 0 && raw[i - 2] === 0) continue;
    d.push(raw[i]);
  }
  let bit = 0;
  const u = n => { let v = 0; while (n--) { v = v * 2 + ((d[bit >> 3] >> (7 - (bit & 7))) & 1); bit++; } return v; };
  const ue = () => { let z = 0; while (!u(1)) z++; return (1 << z) - 1 + u(z); };
  const se = () => { const k = ue(); return k & 1 ? (k + 1) / 2 : -k / 2; };
  const profile = u(8); u(16); ue();
  if ([100, 110, 122, 244, 44, 83, 86, 118, 128, 138, 139, 134, 135].indexOf(profile) >= 0) {
    const chroma = ue(); if (chroma === 3) u(1);
    ue(); ue(); u(1);
    if (u(1)) for (let i = 0; i < (chroma === 3 ? 12 : 8); i++) if (u(1)) {
      let last = 8, next = 8;
      for (let j = 0; j < (i < 6 ? 16 : 64); j++) { if (next) next = (last + se() + 256) % 256; last = next || last; }
    }
  }
  ue();
  const poc = ue();
  if (poc === 0) ue(); else if (poc === 1) { u(1); se(); se(); for (let n = ue(); n--;) se(); }
  const refs = ue(); u(1);
  const w = ue() + 1, h = ue() + 1, frameOnly = u(1);
  return { refs, mbs: w * h * (frameOnly ? 1 : 2) };
}

// Follow master playlist -> variant -> first segment and download that whole segment within 5s,
// so CDNs that send headers and then stall fail too, and check the TV can decode its H.264 (see MAX_DPB_MBS).
async function probeSource(src) {
  const referer = src.headers && (src.headers.Referer || src.headers.referer) || '';
  const signal = AbortSignal.timeout(5000);
  let url = src.url;
  try {
    for (let depth = 0; depth < 3; depth++) {
      const r = await fetch(MIRURO_API + '/proxy?url=' + encodeURIComponent(url) + (referer ? '&referer=' + encodeURIComponent(referer) : ''), { signal });
      if (!r.ok || !r.body) return false;
      const reader = r.body.getReader();
      const first = await reader.read();
      const head = first.value ? Buffer.from(first.value).toString('utf8') : '';
      if (head.indexOf('#EXTM3U') !== 0) {
        if (!head || head[0] === '<') { reader.cancel().catch(() => {}); return false; }
        const chunks = [Buffer.from(first.value)];
        for (;;) { const n = await reader.read(); if (n.done) break; chunks.push(Buffer.from(n.value)); }
        const sps = readSps(Buffer.concat(chunks));
        return !sps || sps.refs * sps.mbs <= MAX_DPB_MBS;
      }
      let text = head;
      for (;;) { const n = await reader.read(); if (n.done) break; text += Buffer.from(n.value).toString('utf8'); }
      const next = text.split(/\r?\n/).find(l => l && l[0] !== '#');
      if (!next) return false;
      url = new URL(next.trim(), url).href;
    }
    return true;
  } catch (e) { return false; }
}

// AI captions only hear speech, so on-screen text (title cards, signs, letters) is taken from the official
// English subtitles: their lines that fall where the captions found nobody talking. Of all the English files
// the stream offers, the one contributing the most such lines wins (some files leave signs out).
// shortcut: a dialogue line the dub moved to a silent moment also slips through; acceptable so far.
const srtTime = t => { const m = t.match(/(\d+):(\d+):(\d+)[,.](\d+)/); return m ? ((+m[1] * 60 + +m[2]) * 60 + +m[3]) * 1000 + +m[4] : 0; };
function parseSrtCues(text) {
  const out = [];
  for (const block of toSrt(text).split(/\n\n+/)) {
    const lines = block.split('\n');
    const i = lines.findIndex(l => l.indexOf('-->') !== -1);
    if (i < 0) continue;
    const [a, b] = lines[i].split('-->');
    const txt = lines.slice(i + 1).join('\n').replace(/\{[^}]*\}|<[^>]+>/g, '').trim();
    if (txt && !/\b[a-z0-9-]+\.(lt|com|to|tv|net|org|me|top|io)\b/i.test(txt)) out.push({ start: srtTime(a), end: srtTime(b), text: txt }); // drop site watermarks
  }
  return out;
}
// Parsed English subtitle files, kept per URL so the same file isn't downloaded for every poll or episode load.
const englishFiles = new Map();
function englishCues(s) {
  if (englishFiles.size > 300) englishFiles.clear();
  if (!englishFiles.has(s.url)) englishFiles.set(s.url, (async () => {
    try {
      const ref = s.headers.Referer || s.headers.referer || '';
      const r = await fetch(MIRURO_API + '/proxy?url=' + encodeURIComponent(s.url) + (ref ? '&referer=' + encodeURIComponent(ref) : ''), { signal: AbortSignal.timeout(10000) });
      return r.ok ? parseSrtCues(await r.text()) : [];
    } catch (e) { return []; }
  })());
  return englishFiles.get(s.url);
}
async function signCues(sess, ai, covered) {
  sess.signFiles = sess.signFiles || Promise.all((sess.signs || []).map(englishCues));
  const pad = 250;
  const quiet = c => covered.some(([a, b]) => c.start >= a && c.end <= b)
    && (looksLikeSign(c.text) || !ai.some(x => x.start < c.end + pad && x.end > c.start - pad));
  return (await sess.signFiles).map(f => f.filter(quiet)).reduce((best, f) => f.length > best.length ? f : best, [])
    .map(c => Object.assign({ sign: true }, c));
}
// A line formatted like on-screen text (server/sign-formats.js) is kept even while someone talks. Tried telling signs
// apart by comparing each line with a translation of the Japanese audio instead: too noisy (a quarter of the
// dialogue looked like signs).
const SIGN_FORMATS = require('./sign-formats');
const looksLikeSign = t => SIGN_FORMATS.some(re => re.test(t.trim()));

// A track's "English" subtitle comes from whichever source is playing, and many sources' files leave the signs
// out. Offer the English file with the most sign lines (looksLikeSign) as "English" on every source of that track.
// Only files from the same track are used: the sub and dub versions get differently worded subtitles, and a
// sub file next to dub audio wouldn't match what is said.
async function useSignedSubs(stream, track) {
  const files = [];
  for (const src of stream[track] || []) for (const t of src.subtitles || []) {
    if (/^english/i.test(t.label) && !files.some(f => f.url === t.url)) files.push({ url: t.url, headers: src.headers || {} });
  }
  const cues = await Promise.all(files.map(englishCues));
  const score = i => cues[i].filter(c => looksLikeSign(c.text)).length;
  const best = files.reduce((b, f, i) => score(i) > score(b) ? i : b, 0);
  if (!files.length || !score(best)) return;
  stream[track].forEach(src => {
    const own = (src.subtitles || []).find(t => /^english/i.test(t.label));
    if (own && score(files.findIndex(f => f.url === own.url)) >= score(best)) return;
    src.subtitles = [{ label: 'English', url: files[best].url, headers: files[best].headers }].concat((src.subtitles || [])
      .filter(t => t.url !== files[best].url).map(t => t === own ? { label: t.label + ' (source)', url: t.url } : t));
  });
}
// Mark sign lines with {\an8} (top-centre, as in ASS subtitles); the TV draws those at the top of the screen.
const markSigns = srt => srt.split(/\n\n+/).map(b => {
  const l = b.split('\n'), i = l.findIndex(x => x.indexOf('-->') !== -1);
  if (i < 0 || i === l.length - 1) return b;
  if (looksLikeSign(l.slice(i + 1).join('\n').replace(/\{[^}]*\}|<[^>]+>/g, '').trim())) l[i + 1] = '{\\an8}' + l[i + 1];
  return l.join('\n');
}).join('\n\n');

// ---------- admin page (open on your PC) ----------
function adminPage() {
  const addrs = [];
  const ifs = os.networkInterfaces();
  Object.keys(ifs).forEach(n => ifs[n].forEach(a => { if (a.family === 'IPv4' && !a.internal) addrs.push(a.address + ':' + PORT); }));
  return `<!doctype html><meta charset=utf-8><title>AniCouch</title>
<style>body{font:16px Arial;max-width:720px;margin:40px auto;padding:0 16px;background:#111;color:#eee}
input,button{font-size:16px;padding:8px;width:100%;box-sizing:border-box;margin:6px 0}code{background:#222;padding:2px 6px}</style>
<h1>AniCouch</h1>
<p>Enter this address on the TV: ${addrs.map(a => '<code>' + a + '</code>').join(' ') || '<code>(no network found)</code>'}</p>
<p>Provider: <code>${provider.name}</code></p>
<h2>Test stream</h2>
<p>Paste any .m3u8 (or .mp4) link. The "Test stream" tile on the TV plays it through the relay.</p>
<input id=u placeholder="https://.../master.m3u8" value="${(db.test && db.test.url) || ''}">
<input id=r placeholder="Referer (optional), e.g. https://www.miruro.tv/" value="${(db.test && db.test.referer) || ''}">
<button onclick="fetch('/api/test',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({url:u.value,referer:r.value})}).then(()=>msg.textContent='Saved')">Save</button>
<p id=msg></p>`;
}

// ---------- server ----------
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://x');
  const p = u.pathname, q = u.searchParams;
  const origin = 'http://' + (req.headers.host || ('localhost:' + PORT));
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'content-type');
  res.setHeader('Access-Control-Allow-Methods', 'GET,POST,OPTIONS');
  if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }

  try {
    if (p === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(adminPage()); }
    if (p === '/discover') { res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' }); return res.end(JSON.stringify({ anicouch: true })); }
    if (p === '/api/ping') return json(res, { ok: true, provider: provider.name });
    if (p === '/api/trending') return json(res, await trending());
    if (p === '/api/search') return json(res, await search(q.get('q') || ''));

    let m = p.match(/^\/api\/anime\/(\d+)$/);
    if (m) {
      const a = await detail(parseInt(m[1], 10));
      a.progress = db.progress[m[1]] || null;
      return json(res, a);
    }

    m = p.match(/^\/api\/episodes\/(\d+)$/);
    if (m) {
      try {
        const r = await fetch(`http://127.0.0.1:8000/episodes/${m[1]}`);
        if (!r.ok) { console.error('Python API /episodes returned', r.status); return json(res, { episodes: [] }); }
        const data = await r.json();
        const prov = data.providers || {};
        const pName = Object.keys(prov)[0];
        const eps = (prov[pName] && prov[pName].episodes) || {};
        const list = eps.sub || eps.dub || [];
        return json(res, { episodes: list });
      } catch (e) {
        console.error('Python API /episodes error:', e.message);
        return json(res, { episodes: [] });
      }
    }

    if (p === '/api/continue') {
      const list = Object.keys(db.progress).map(k => db.progress[k])
        .sort((a, b) => b.updated - a.updated).slice(0, 12);
      return json(res, list);
    }
    if (p === '/api/progress' && req.method === 'POST') {
      const b = await readBody(req);
      if (b && b.id) { b.updated = Date.now(); db.progress[String(b.id)] = b; saveDb(); }
      return json(res, { ok: true });
    }
    if (p === '/api/test' && req.method === 'POST') {
      const b = await readBody(req);
      db.test = b.url ? { url: b.url.trim(), referer: (b.referer || '').trim() } : null;
      saveDb();
      return json(res, { ok: true });
    }

    if (p === '/api/play') {
      let stream;
      if (q.get('test')) {
        if (!db.test) return json(res, { error: 'No test stream saved. Open http://' + (req.headers.host || '') + ' on your PC.' }, 400);
        const headers = {};
        if (db.test.referer) {
          headers.Referer = db.test.referer;
          try { headers.Origin = new URL(db.test.referer).origin; } catch (e) {}
        }
        stream = { preferred: 'sub', sub: [{ url: db.test.url, headers }], dub: [] };
      } else {
        stream = await provider.resolve({ anilistId: parseInt(q.get('id'), 10), episode: parseInt(q.get('ep'), 10) });
      }
      const engSubs = [];
      for (const n of ['sub', 'dub']) for (const src of stream[n] || []) for (const t of src.subtitles || []) {
        if (/^english/i.test(t.label) && !engSubs.some(e => e.url === t.url)) engSubs.push({ url: t.url, headers: src.headers || {} });
      }
      const relaySource = src => {
        const sid = crypto.randomBytes(8).toString('hex');
        const headers = Object.assign({}, src.headers || {});
        if (headers.Referer && !headers.Origin) {
          try { headers.Origin = new URL(headers.Referer).origin; } catch (e) {}
        }
        sessions.set(sid, { headers, created: Date.now(), signs: engSubs });
        // a subtitle borrowed from another source needs that source's headers
        const subSid = t => {
          if (!t.headers) return sid;
          const id = crypto.randomBytes(8).toString('hex');
          sessions.set(id, { headers: Object.assign({}, t.headers), created: Date.now() });
          return id;
        };
        return {
          host: new URL(src.url).host,
          url: origin + '/r/' + sid + '/' + b64(src.url) + (/\.m3u8(\?|$)/i.test(src.url) ? '/index.m3u8' : ''),
          captions: origin + '/cap/' + sid + '/' + b64(src.url),
          subtitles: (src.subtitles || []).map(s => ({ label: s.label, url: origin + '/sub/' + subSid(s) + '/' + b64(s.url) + '.srt' }))
        };
      };
      const order = stream.preferred === 'dub' ? ['dub', 'sub'] : ['sub', 'dub'];
      // Probe all sources at once and answer as soon as one fully delivers its first segment: that one goes
      // first, sources already known dead (banned or stalled CDN) go last, unfinished ones keep their order.
      await Promise.all([useSignedSubs(stream, 'sub'), useSignedSubs(stream, 'dub')].concat(order.filter(n => stream[n] && stream[n].length).map(async n => {
        const ok = stream[n].map(() => null);
        const win = await Promise.any(stream[n].map((s, i) => probeSource(s).then(r => (ok[i] = r) ? i : Promise.reject()))).catch(() => -1);
        const rank = i => i === win ? 0 : ok[i] === false ? 2 : 1;
        stream[n] = stream[n].map((s, i) => i).sort((a, b) => rank(a) - rank(b) || a - b).map(i => stream[n][i]);
      })));
      return json(res, {
        tracks: order.filter(n => stream[n] && stream[n].length).map(n => ({ name: n, sources: stream[n].map(relaySource) })),
        skip: stream.skip || []
      });
    }

    m = p.match(/^\/r\/([0-9a-f]+)\/([A-Za-z0-9_-]+)/);
    if (m) return relay(req, res, m[1], unb64(m[2]), origin, false);
    // live AI captions of this source's audio, transcribed by the Python API (captions.py)
    m = p.match(/^\/cap\/([0-9a-f]+)\/([A-Za-z0-9_-]+)/);
    if (m) {
      const sess = sessions.get(m[1]);
      if (!sess) return json(res, { error: 'session expired' }, 410);
      const referer = sess.headers.Referer || sess.headers.referer || '';
      try {
        const r = await fetch(MIRURO_API + '/captions?url=' + encodeURIComponent(unb64(m[2])) + '&referer=' + encodeURIComponent(referer)
          + '&pos=' + (parseInt(q.get('pos'), 10) || 0) + '&audio=' + encodeURIComponent(q.get('audio') || ''));
        const d = await r.json();
        if (d.cues && d.covered) d.cues = d.cues.concat(await signCues(sess, d.cues, d.covered)).sort((a, b) => a.start - b.start);
        return json(res, d, r.status);
      } catch (e) { return json(res, { error: e.message }, 502); }
    }
    m = p.match(/^\/sub\/([0-9a-f]+)\/([A-Za-z0-9_-]+)/);
    if (m) return relay(req, res, m[1], unb64(m[2]), origin, true);

    if (p === '/AniCouch.wgt') {
      const wgt = path.join(__dirname, '..', 'AniCouch.wgt');
      if (!fs.existsSync(wgt)) { res.writeHead(404); return res.end('WGT not found'); }
      res.writeHead(200, { 'content-type': 'application/widget', 'content-disposition': 'attachment; filename="AniCouch.wgt"' });
      return fs.createReadStream(wgt).pipe(res);
    }

    if (p === '/img' || p === '/proxy') {
      const target = new URL(q.get('u') || 'http://x');
      const allowed = /(^|\.)anilist\.co$/.test(target.hostname) || /(^|\.)tmdb\.org$/.test(target.hostname) || /(^|\.)image\.tmdb\.org$/.test(target.hostname);
      if (!allowed) { res.writeHead(403); return res.end(); }
      const r = await fetch(target.href);
      const buf = Buffer.from(await r.arrayBuffer());
      res.writeHead(r.status, { 'content-type': r.headers.get('content-type') || 'image/jpeg', 'cache-control': 'public, max-age=86400', 'content-length': buf.length });
      return res.end(buf);
    }

    res.writeHead(404); res.end('not found');
  } catch (e) {
    if (!res.headersSent) json(res, { error: e.message }, 500); else res.end();
  }
});

function waitForPython(cb, attempts) {
  if (attempts <= 0) { console.error('[py] failed to start — aborting'); process.exit(1); }
  fetch('http://127.0.0.1:8000/docs').then(() => cb()).catch(() => setTimeout(() => waitForPython(cb, attempts - 1), 500));
}

waitForPython(() => {
  server.listen(PORT, '0.0.0.0', () => {
    console.log('AniCouch server running. Provider: ' + provider.name);
    const ifs = os.networkInterfaces();
    Object.keys(ifs).forEach(n => ifs[n].forEach(a => {
      if (a.family === 'IPv4' && !a.internal) console.log('  Enter on TV:  ' + a.address + ':' + PORT);
    }));
  });
}, 20);
