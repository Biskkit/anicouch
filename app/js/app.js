/* AniCouch - Tizen 3.0 (Chrome ~47) safe: ES5 only, no CSS grid/variables. */
(function () {
  'use strict';

  var K = { LEFT: 37, UP: 38, RIGHT: 39, DOWN: 40, ENTER: 13, BACK: 10009,
            PLAY: 415, PAUSE: 19, PLAYPAUSE: 10252, STOP: 413, FF: 417, RW: 412, CHUP: 427, CHDOWN: 428 };
  try {
    tizen.tvinputdevice.registerKeyBatch(['MediaPlay', 'MediaPause', 'MediaPlayPause', 'MediaStop',
      'MediaFastForward', 'MediaRewind', 'ChannelUp', 'ChannelDown']);
  } catch (e) {}

  function $(id) { return document.getElementById(id); }
  var screenEl = $('screen'), toastEl = $('toast');
  var base = '';
  try { base = localStorage.getItem('hub') || ''; } catch (e) {}
  var av = (window.webapis && window.webapis.avplay) || null;

  var cur = null, stack = [], view = null, renders = {}, detailScrollEl = null, detailScrollHandler = null;
  var P = { on: false, anime: null, ep: 0, dur: 0, pos: 0, paused: false, audio: [], text: [],
            ui: 'hidden', ri: 0, pcol: 0, pi: [0, 0], pcols: [], hideT: null, subT: null, lastSave: 0,
            tracks: [], track: null, srcIdx: 0, subs: [], subSel: -1, cues: [], cueText: '', subReq: 0, switchReq: 0, skip: [] };

  // ---------- helpers ----------
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined && text !== null) e.textContent = text;
    return e;
  }
  var toastT = null;
  function toast(msg, ms) {
    toastEl.textContent = msg; toastEl.style.display = 'block';
    clearTimeout(toastT);
    toastT = setTimeout(function () { toastEl.style.display = 'none'; }, ms || 3500);
  }
  function fmt(ms) {
    var s = Math.floor(ms / 1000), h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
    s = s % 60;
    var ss = (s < 10 ? '0' : '') + s;
    if (h) return h + ':' + (m < 10 ? '0' : '') + m + ':' + ss;
    return m + ':' + ss;
  }
  function xhr(method, path, body, cb) {
    var x = new XMLHttpRequest();
    x.open(method, base + path);
    x.timeout = 25000;
    if (body) x.setRequestHeader('Content-Type', 'application/json');
    x.onload = function () {
      var j = null;
      try { j = JSON.parse(x.responseText); } catch (e) {}
      if (x.status >= 200 && x.status < 300) cb(null, j);
      else cb((j && j.error) || ('HTTP ' + x.status));
    };
    x.onerror = x.ontimeout = function () { cb('Cannot reach server'); };
    x.send(body ? JSON.stringify(body) : null);
  }
  function exitApp() { try { tizen.application.getCurrentApplication().exit(); } catch (e) {} }

  // ---------- focus + spatial navigation ----------
  function list() { return screenEl.querySelectorAll('.f'); }
  function focusIndex() {
    var l = list();
    for (var i = 0; i < l.length; i++) if (l[i] === cur) return i;
    return 0;
  }
  function ensureVisible(e) {
    if (detailScrollEl) {
      var r = e.getBoundingClientRect(), cr = detailScrollEl.getBoundingClientRect();
      if (r.top < cr.top + 10) detailScrollEl.scrollTop -= (cr.top + 10 - r.top);
      else if (r.bottom > cr.bottom - 10) detailScrollEl.scrollTop += (r.bottom - cr.bottom + 10);
      return;
    }
    var r = e.getBoundingClientRect();
    if (r.top + screenEl.scrollTop < 420) { screenEl.scrollTop = 0; return; }
    if (r.top < 140) screenEl.scrollTop -= (140 - r.top);
    else if (r.bottom > 1000) screenEl.scrollTop += (r.bottom - 1000);
  }
  function setFocus(e) {
    if (cur) cur.classList.remove('focus');
    cur = e;
    if (!e) return;
    e.classList.add('focus');
    if (e._onFocus) e._onFocus();
    ensureVisible(e);
  }
  function focusFirst() {
    var l = list();
    if (!l.length) return;
    if (!cur || !screenEl.contains(cur)) setFocus(l[Math.min((view && view.fi) || 0, l.length - 1)]);
  }
  function move(dir) {
    if (!cur || !screenEl.contains(cur)) { focusFirst(); return; }
    var l = list(), cr = cur.getBoundingClientRect();
    var cx = cr.left + cr.width / 2, cy = cr.top + cr.height / 2;
    var best = null, bs = 1e12;
    var rects = new Array(l.length);
    for (var i = 0; i < l.length; i++) rects[i] = l[i].getBoundingClientRect();
    for (var i = 0; i < l.length; i++) {
      var e = l[i];
      if (e === cur) continue;
      var r = rects[i];
      if (r.width === 0) continue;
      var x = r.left + r.width / 2, y = r.top + r.height / 2, gap, edge, ctr;
      if (dir === 'right' || dir === 'left') {
        if (dir === 'right' ? x <= cx + 2 : x >= cx - 2) continue;
        gap = dir === 'right' ? Math.max(0, r.left - cr.right) : Math.max(0, cr.left - r.right);
        edge = Math.max(0, r.top - cr.bottom, cr.top - r.bottom);
        ctr = Math.abs(y - cy);
      } else {
        if (dir === 'down' ? y <= cy + 2 : y >= cy - 2) continue;
        gap = dir === 'down' ? Math.max(0, r.top - cr.bottom) : Math.max(0, cr.top - r.bottom);
        // edge distance, not center distance: wide elements (e.g. stretched Continue button) shouldn't be penalised
        edge = Math.max(0, r.left - cr.right, cr.left - r.right);
        ctr = Math.abs(x - cx);
      }
      var score = gap * 4 + edge + ctr * 0.1;
      if (score < bs) { bs = score; best = e; }
    }
    if (best) setFocus(best);
  }
  function activate() {
    if (!cur) return;
    if (cur.tagName === 'INPUT') { cur.focus(); return; }
    cur.click();
  }
  function editing() {
    var a = document.activeElement;
    return !!(a && a.tagName === 'INPUT');
  }

  // ---------- screens ----------
  function clear() {
    if (detailScrollHandler) { screenEl.removeEventListener('scroll', detailScrollHandler); detailScrollHandler = null; }
    screenEl.innerHTML = ''; screenEl.scrollTop = 0; cur = null; detailScrollEl = null;
  }
  function show(name, params, push) {
    if (push && view) { view.fi = focusIndex(); stack.push(view); }
    view = { name: name, params: params || {}, fi: 0 };
    renders[name](view.params);
  }
  function back() {
    if (stack.length) { view = stack.pop(); renders[view.name](view.params); }
    else exitApp();
  }
  function btn(text, fn) { var b = el('div', 'btn f', text); b.onclick = fn; return b; }
  function card(a, sub) {
    var c = el('div', 'card f');
    var img = el('div', 'cover');
    img.style.backgroundImage = 'url("' + base + a.cover + '")';
    c.appendChild(img);
    c.appendChild(el('div', 'ct', a.title));
    if (sub) c.appendChild(el('div', 'cs', sub));
    c.onclick = function () { show('detail', { id: a.id }, true); };
    return c;
  }
  function gridOf(items, subFn) {
    var g = el('div', 'grid');
    for (var i = 0; i < items.length; i++) g.appendChild(card(items[i], subFn ? subFn(items[i]) : null));
    return g;
  }

  renders.setup = function (p) {
    clear();
    var s = el('div', 'sec');
    screenEl.appendChild(s);

    function onFound(url) {
      base = url;
      try { localStorage.setItem('hub', url); } catch (e) {}
      stack = []; view = null; show('home');
    }

    function tryOne(url, onOk, onFail) {
      var x = new XMLHttpRequest();
      x.open('GET', url + '/discover', true);
      x.timeout = 2000;
      x.onload = function () {
        try { var d = JSON.parse(x.responseText); if (d.anicouch) { onOk(); return; } } catch (e) {}
        onFail();
      };
      x.onerror = x.ontimeout = function () { onFail(); };
      x.send();
    }

    function fullScan() {
      var found = false;
      var pending = 254;
      for (var i = 1; i <= 254; i++) {
        (function (ip) {
          var x = new XMLHttpRequest();
          x.open('GET', 'http://192.168.1.' + ip + ':8080/discover', true);
          x.timeout = 2000;
          x.onload = function () {
            if (found) return;
            try { var d = JSON.parse(x.responseText); if (d.anicouch) { found = true; onFound('http://192.168.1.' + ip + ':8080'); return; } } catch (e) {}
            if (--pending === 0) showManual('Server not found automatically. Enter the address:');
          };
          x.onerror = x.ontimeout = function () {
            if (found) return;
            if (--pending === 0) showManual('Server not found automatically. Enter the address:');
          };
          x.send();
        })(i);
      }
    }

    function startScan() {
      if (base) {
        tryOne(base, function () { onFound(base); }, function () { fullScan(); });
      } else {
        fullScan();
      }
    }

    function showManual(hint) {
      setFocus(null);
      s.innerHTML = '';
      s.appendChild(el('h1', null, 'AniCouch server'));
      s.appendChild(el('div', 'muted', hint || 'Enter your server address'));
      var inp = document.createElement('input');
      inp.className = 'f big'; inp.type = 'text'; inp.placeholder = '192.168.1.50:8080';
      inp.value = base.replace(/^https?:\/\//, '');
      s.appendChild(inp);
      var msg = el('div', 'muted', '');
      var go = btn('Save and connect', function () {
        var v = inp.value.replace(/\s+/g, '');
        if (!v) { msg.textContent = 'Enter an address first'; return; }
        var cand = (/^https?:\/\//i.test(v) ? v : 'http://' + v).replace(/\/+$/, '');
        var old = base; base = cand; msg.textContent = 'Connecting...';
        xhr('GET', '/api/ping', null, function (err) {
          if (err) { base = old; msg.textContent = 'Cannot reach ' + cand; return; }
          try { localStorage.setItem('hub', cand); } catch (e) {}
          stack = []; view = null; show('home');
        });
      });
      var retry = btn('Scan again', function () { showScanning(); startScan(); });
      s.appendChild(go); s.appendChild(retry); s.appendChild(msg);
      focusFirst();
    }

    function showScanning() {
      setFocus(null);
      s.innerHTML = '';
      s.appendChild(el('h1', null, 'AniCouch'));
      s.appendChild(el('div', 'muted', 'Searching for server on your network...'));
    }

    if (p.manual) {
      showManual(p.err ? ('Problem: ' + p.err) : '');
    } else {
      showScanning();
      startScan();
    }
  };

  renders.home = function () {
    clear();
    var tok = view;
    var h = el('div', 'head');
    var logo = document.createElement('img');
    logo.src = 'logo.png'; logo.className = 'logo'; logo.alt = '';
    var brand = el('div', 'brand');
    brand.appendChild(logo);
    brand.appendChild(el('span', '', 'AniCouch'));
    h.appendChild(brand);
    var bar = el('div', 'bar');
    bar.appendChild(btn('Search', function () { show('search', {}, true); }));
    bar.appendChild(btn('Server', function () { show('setup', { manual: true }, true); }));
    h.appendChild(bar);
    screenEl.appendChild(h);
    var cont = el('div', 'sec'), tr = el('div', 'sec');
    screenEl.appendChild(cont); screenEl.appendChild(tr);
    tr.appendChild(el('div', 'muted', 'Loading trending...'));
    focusFirst();

    xhr('GET', '/api/continue', null, function (err, l) {
      if (view !== tok || err || !l || !l.length) return;
      cont.appendChild(el('h2', null, 'Continue watching'));
      cont.appendChild(gridOf(l, function (a) { return 'Episode ' + a.episode; }));
    });
    xhr('GET', '/api/trending', null, function (err, l) {
      if (view !== tok) return;
      tr.innerHTML = '';
      if (err) { tr.appendChild(el('div', 'muted', 'Could not load trending: ' + err)); return; }
      tr.appendChild(el('h2', null, 'Trending'));
      tr.appendChild(gridOf(l));
    });
  };

  renders.search = function () {
    clear();
    var tok = view;
    var w = el('div', 'sec');
    w.appendChild(el('h1', null, 'Search'));
    var inp = document.createElement('input');
    inp.className = 'f big'; inp.type = 'text'; inp.placeholder = 'Search for anime...';
    w.appendChild(inp);
    var res = el('div');
    w.appendChild(res);
    screenEl.appendChild(w);
    // last search survives going back and app restarts
    var saved = null;
    try { saved = JSON.parse(localStorage.getItem('search')); } catch (e) {}
    if (saved && saved.q) {
      inp.value = saved.q;
      res.appendChild(saved.l.length ? gridOf(saved.l) : el('div', 'muted', 'No results'));
    }
    inp.onkeydown = function (e) {
      if (e.keyCode !== K.ENTER) return;
      e.preventDefault(); inp.blur();
      var q = inp.value.replace(/^\s+|\s+$/g, '');
      if (!q) return;
      res.innerHTML = ''; res.appendChild(el('div', 'muted', 'Searching...'));
      xhr('GET', '/api/search?q=' + encodeURIComponent(q), null, function (err, l) {
        if (view !== tok) return;
        res.innerHTML = '';
        if (err) { res.appendChild(el('div', 'muted', 'Search failed: ' + err)); return; }
        try { localStorage.setItem('search', JSON.stringify({ q: q, l: l })); } catch (e) {}
        if (!l.length) { res.appendChild(el('div', 'muted', 'No results')); return; }
        res.appendChild(gridOf(l));
        move('down');
      });
    };
    focusFirst();
  };

  renders.detail = function (p) {
    clear();
    var box = el('div', '');
    screenEl.appendChild(box);
    var loading = el('div', 'sec'); loading.appendChild(el('div', 'muted', 'Loading...')); box.appendChild(loading);
    xhr('GET', '/api/anime/' + p.id, null, function (err, a) {
      if (view.params !== p) return;
      box.innerHTML = '';
      if (err) { var e2 = el('div','sec'); e2.appendChild(el('div','muted','Failed: '+err)); box.appendChild(e2); return; }

      // hero banner
      var hero = el('div', 'dhero');
      var bg = el('div', 'dhero-bg');
      if (a.banner) {
        bg.style.backgroundImage = 'url("' + a.banner + '")';
      }
      hero.appendChild(bg);
      hero.appendChild(el('div', 'dhero-vignette'));
      var hc = el('div', 'dhero-content');

      var backB = el('div', 'back-btn f', '← Back');
      backB.onclick = function () { back(); };

      var poster = el('div', 'poster');
      poster.style.backgroundImage = 'url("' + base + a.cover + '")';
      hc.appendChild(poster);

      var info = el('div', 'dinfo');
      var titleRow = el('div', '');
      titleRow.appendChild(el('h1', null, a.title));
      var metaParts = [];
      if (a.year) metaParts.push(a.year);
      if (a.format) metaParts.push(a.format);
      if (a.episodes) metaParts.push(a.episodes + ' eps');
      var metaEl = el('div', 'meta', metaParts.join('  ·  '));
      if (a.score) { var sb = el('span', 'score-badge', '★ ' + a.score + '%'); metaEl.appendChild(sb); }
      info.appendChild(titleRow);
      info.appendChild(metaEl);
      info.appendChild(el('div', 'desc', a.desc));

      var pr = a.progress, n = Math.max(a.episodes || 0, pr ? pr.episode : 0, 1);
      var label = pr ? ('▶  Continue · Ep ' + pr.episode + (pr.pos > 5000 ? '  (' + fmt(pr.pos) + ')' : ''))
                     : '▶  Play Episode 1';
      var playB = btn(label, function () { playEpisode(a, pr ? pr.episode : 1); });
      playB.className += ' primary';
      info.appendChild(playB);
      hc.appendChild(info);
      hero.appendChild(hc);

      // back button top-left overlay
      var backWrap = el('div', 'sec');
      backWrap.style.paddingTop = '24px';
      backWrap.appendChild(backB);
      box.appendChild(backWrap);
      box.appendChild(hero);

      // two-column bottom: episode grid (left) + preview panel (right)
      var bottom = el('div', 'detail-bottom');

      // --- left: episode grid ---
      var epsOuter = el('div', '');
      epsOuter.style.cssText = 'flex:1;min-width:0;position:relative;height:100%';
      var epsCol = el('div', 'eps-col');
      epsCol.appendChild(el('div', 'eps-label', 'Episodes'));

      var cap = n;
      var startEp = pr ? pr.episode : 1;
      var CHUNK = 100, activeChunk = 0;
      var chunkRow = null, chunkBtns = [];
      var eps = el('div', 'eps');

      function renderChunk(idx) {
        activeChunk = idx;
        chunkBtns.forEach(function (b, i) {
          b.classList.toggle('active', i === idx);
        });
        eps.innerHTML = '';
        var start = idx * CHUNK + 1;
        var end = Math.min(start + CHUNK - 1, cap);
        for (var i = start; i <= end; i++) {
          (function (ep) {
            var b = el('div', 'ep f' + (pr && ep < pr.episode ? ' seen' : ''), String(ep));
            b.onclick = function () { playEpisode(a, ep); };
            b._onFocus = function () { updatePreview(ep); };
            b.addEventListener('mouseover', function () { updatePreview(ep); }, false);
            eps.appendChild(b);
          })(i);
        }
        epsCol.scrollTop = 0;
        updateFades();
      }

      if (cap > CHUNK) {
        chunkRow = el('div', 'chunk-row');
        for (var ci = 0; ci * CHUNK < cap; ci++) {
          (function (idx) {
            var start = idx * CHUNK + 1;
            var end = Math.min(start + CHUNK - 1, cap);
            var b = el('div', 'chunk-btn f', start + '–' + end);
            b.onclick = function () { renderChunk(idx); };
            chunkBtns.push(b);
            chunkRow.appendChild(b);
          })(ci);
        }
        epsCol.appendChild(chunkRow);
      }

      epsCol.appendChild(eps);
      var fadeTop = el('div', 'eps-fade-top');
      var fadeBot = el('div', 'eps-fade');
      fadeTop.style.opacity = '0';
      epsOuter.appendChild(epsCol);
      epsOuter.appendChild(fadeTop);
      epsOuter.appendChild(fadeBot);
      detailScrollEl = epsCol;
      function updateFades() {
        var atTop = epsCol.scrollTop < 10;
        var atBot = epsCol.scrollTop + epsCol.clientHeight >= epsCol.scrollHeight - 10;
        fadeTop.style.opacity = atTop ? '0' : '1';
        fadeBot.style.opacity = atBot ? '0' : '1';
      }
      epsCol.addEventListener('scroll', updateFades);
      bottom.appendChild(epsOuter);

      // --- right: preview panel ---
      var preview = el('div', 'ep-preview');
      var thumbEl = el('div', 'ep-thumb');
      var thumbNum = el('div', 'ep-thumb-num', 'EP 1');
      var thumbLbl = el('div', 'ep-thumb-label', '');
      thumbEl.appendChild(thumbNum);
      thumbEl.appendChild(thumbLbl);
      var infoBox = el('div', 'ep-info-box');
      var infoTitle = el('div', 'ep-info-title', '');
      var infoDesc = el('div', 'ep-info-desc', '');
      infoBox.appendChild(infoTitle);
      infoBox.appendChild(infoDesc);
      preview.appendChild(thumbEl);
      preview.appendChild(infoBox);
      bottom.appendChild(preview);
      box.appendChild(bottom);

      // episode metadata map, populated after fetch
      var epMeta = a.epMeta = a.epMeta || {}; // kept on the show so the player can show episode titles

      var _previewImg = new Image();
      function updatePreview(epNum) {
        var m2 = epMeta[epNum] || {};
        thumbNum.textContent = 'EP ' + epNum;
        thumbLbl.textContent = m2.title || '';
        infoTitle.textContent = m2.title || ('Episode ' + epNum);
        infoDesc.textContent = m2.description || '';
        if (m2.image) {
          var url = base + '/proxy?u=' + encodeURIComponent(m2.image);
          _previewImg = new Image();
          _previewImg.onload = (function (u, el) { return function () { el.style.backgroundImage = 'url("' + u + '")'; }; })(url, thumbEl);
          _previewImg.src = url;
        } else {
          thumbEl.style.backgroundImage = '';
        }
      }

      // render the starting chunk and set initial preview
      var startChunk = pr ? Math.floor((pr.episode - 1) / CHUNK) : 0;
      renderChunk(startChunk);
      updatePreview(startEp);
      // a freshly opened show starts on Continue; coming back from playback restores the saved focus
      if (view.fi) focusFirst(); else setFocus(playB);

      // fetch episode metadata in background
      xhr('GET', '/api/episodes/' + a.id, null, function (err2, data) {
        if (err2 || !data || !data.episodes) return;
        data.episodes.forEach(function (e) { if (e.number) epMeta[e.number] = e; });
        // refresh preview for currently focused/start ep
        updatePreview(startEp);
      });
    });
  };

  // ---------- playback entry ----------
  function playEpisode(a, ep) {
    toast('Loading episode ' + ep + '...', 20000);
    xhr('GET', '/api/play?id=' + a.id + '&ep=' + ep, null, function (err, info) {
      toastEl.style.display = 'none';
      if (err) { toast(err, 7000); return; }
      var pr = a.progress;
      info.resume = (pr && pr.episode === ep) ? pr.pos : 0;
      startPlayer(a, ep, info);
    });
  }
  function playTest() {
    toast('Loading test stream...', 20000);
    xhr('GET', '/api/play?test=1', null, function (err, info) {
      toastEl.style.display = 'none';
      if (err) { toast(err, 7000); return; }
      info.resume = 0;
      startPlayer({ id: 0, title: 'Test stream', cover: '', episodes: 0 }, 1, info);
    });
  }

  // ---------- player ----------
  function showSub(txt, dur) {
    var s = $('sub');
    clearTimeout(P.subT);
    s.innerHTML = '';
    if (!txt) return;
    var lines = String(txt).replace(/<[^>]+>/g, '').split(/\r?\n/);
    for (var i = 0; i < lines.length; i++) { if (i) s.appendChild(document.createElement('br')); s.appendChild(document.createTextNode(lines[i])); }
    if (dur) P.subT = setTimeout(function () { s.innerHTML = ''; }, dur);
  }
  function parseSrt(text) {
    var cues = [], blocks = String(text).replace(/\r/g, '').split(/\n\n+/);
    var time = /(\d+):(\d+):(\d+)[,.](\d+)\s*-->\s*(\d+):(\d+):(\d+)[,.](\d+)/;
    function toMs(m, i) { return ((+m[i] * 60 + +m[i + 1]) * 60 + +m[i + 2]) * 1000 + +m[i + 3]; }
    for (var i = 0; i < blocks.length; i++) {
      var lines = blocks[i].split('\n');
      for (var j = 0; j < lines.length; j++) {
        var m = time.exec(lines[j]);
        if (!m) continue;
        var raw = lines.slice(j + 1).join('\n');
        cues.push({ start: toMs(m, 1), end: toMs(m, 5), text: raw.replace(/\{[^}]*\}/g, ''), sign: /^\{\\an8\}/.test(raw) });
        break;
      }
    }
    return cues;
  }
  // per-anime Dub/Sub and subtitle choice, kept on the TV: { "<anilistId>": { track: 'dub', sub: 'English' | 'off' } }
  function getPref() {
    try { return JSON.parse(localStorage.getItem('prefs') || '{}')[P.anime.id] || {}; } catch (e) { return {}; }
  }
  function setPref(key, val) {
    try {
      var all = JSON.parse(localStorage.getItem('prefs') || '{}');
      var p = all[P.anime.id] || (all[P.anime.id] = {});
      p[key] = val;
      localStorage.setItem('prefs', JSON.stringify(all));
    } catch (e) {}
  }
  function defaultSub() {
    var want = getPref().sub;
    if (want === 'off') return -1;
    for (var i = 0; want && i < P.subs.length; i++) if (P.subs[i].label === want) return i;
    return P.track.name === 'sub' && P.subs.length && !P.subs[0].live ? 0 : -1;
  }
  function selectSub(i) {
    var req = ++P.subReq;
    P.subSel = i; P.cues = []; P.cueText = ''; P.signText = '';
    showSub(''); showSign('');
    if (i < 0 || !P.subs[i]) return;
    if (P.subs[i].live) { toast('Starting live captions...', 3000); pollCaptions(req, P.subs[i]); return; }
    var x = new XMLHttpRequest();
    x.open('GET', P.subs[i].url);
    x.timeout = 25000;
    x.onload = function () {
      if (req !== P.subReq) return;
      if (x.status === 200) P.cues = parseSrt(x.responseText);
      if (!P.cues.length) toast('Could not load subtitles: ' + P.subs[i].label, 4000);
    };
    x.onerror = x.ontimeout = function () { if (req === P.subReq) toast('Could not load subtitles', 4000); };
    x.send();
  }
  // AI captions are transcribed on the PC while we watch: re-fetch every 2 s (sending the position, so the
  // part being watched goes first) until the whole episode is done
  function pollCaptions(req, sub) {
    if (req !== P.subReq || !P.on) return;
    var a = P.audio.filter(function (t) { return t.index === P.audioCur; })[0];
    var x = new XMLHttpRequest();
    x.open('GET', sub.url + '?pos=' + Math.round(P.pos) + '&audio=' + encodeURIComponent(a ? a.label : ''));
    x.timeout = 25000;
    x.onload = function () {
      if (req !== P.subReq) return;
      var d = null;
      try { d = JSON.parse(x.responseText); } catch (e) {}
      if (d && d.cues) P.cues = d.cues;
      if (!d || d.error) { toast('Live captions failed' + (d && d.error ? ': ' + d.error : ''), 5000); return; }
      if (!d.done) setTimeout(function () { pollCaptions(req, sub); }, 2000);
    };
    x.onerror = x.ontimeout = function () { if (req === P.subReq) setTimeout(function () { pollCaptions(req, sub); }, 5000); };
    x.send();
  }
  function showSign(txt) {
    var s = $('ssub');
    s.innerHTML = '';
    if (!txt) return;
    var lines = String(txt).replace(/<[^>]+>/g, '').split(/\r?\n/);
    for (var i = 0; i < lines.length; i++) { if (i) s.appendChild(document.createElement('br')); s.appendChild(document.createTextNode(lines[i])); }
  }
  function drawCue(ms) {
    if (P.subSel < 0) return;
    var active = [], signs = [];
    for (var i = 0; i < P.cues.length; i++) {
      if (ms >= P.cues[i].start && ms < P.cues[i].end) (P.cues[i].sign ? signs : active).push(P.cues[i].text);
    }
    var text = active.join('\n'), sign = signs.join('\n');
    if (text !== P.cueText) { P.cueText = text; showSub(text); }
    if (sign !== P.signText) { P.signText = sign; showSign(sign); }
  }
  function playTrack(track) {
    // hosts can carry differently timed copies, so stay on the same one to keep the position accurate
    var host = P.track.sources[P.srcIdx].host;
    for (var i = 0; i < track.sources.length; i++) {
      if (track.sources[i].host === host) { track.sources.unshift(track.sources.splice(i, 1)[0]); break; }
    }
    var restart = P._trySource, req = ++P.switchReq;
    $('buf').style.display = 'block';
    loadSegmentStarts(track.sources[0].url, function (starts) {
      if (!P.on || req !== P.switchReq || P._trySource !== restart) return;
      P.pos = seekPointBefore(starts, P.pos);
      P.track = track; P.srcIdx = 0; P.paused = false;
      restart();
    });
  }
  function loadSegmentStarts(url, cb, isVariant) {
    var x = new XMLHttpRequest();
    x.open('GET', url);
    x.timeout = 8000;
    x.onload = function () {
      var lines = x.responseText.split('\n'), starts = [], at = 0, variant = false;
      for (var i = 0; i < lines.length; i++) {
        var line = lines[i].trim();
        if (line.indexOf('#EXT-X-STREAM-INF') === 0) variant = true;
        else if (variant && line && line.charAt(0) !== '#') {
          if (isVariant) cb([]); else loadSegmentStarts(line, cb, true);
          return;
        } else if (line.indexOf('#EXTINF:') === 0) {
          starts.push(at);
          at += parseFloat(line.slice(8)) * 1000;
        }
      }
      cb(starts);
    };
    x.onerror = x.ontimeout = function () { cb([]); };
    x.send();
  }
  // AVPlay snaps a seek forward to the next segment, so aim just ahead of the segment we are in
  function seekPointBefore(starts, ms) {
    if (!starts.length) return ms;
    var start = 0;
    for (var i = 0; i < starts.length && starts[i] <= ms; i++) start = starts[i];
    return Math.max(0, Math.floor(start) - 200);
  }
  var _bigT;
  function showBigIcon(paused, persist) {
    var p = $('pbig');
    p.className = paused ? 'vis paused' : 'vis playing';
    clearTimeout(_bigT);
    // keep the icon's own state while it fades out, so the other icon never shows for a moment
    if (!persist) _bigT = setTimeout(function () { p.className = paused ? 'paused' : 'playing'; }, 900);
  }
  function updateOsd() {
    var pct = P.dur ? Math.min(100, (P.scrubbing ? P.seekPos : P.pos) / P.dur * 100) : 0;
    $('ofill').style.width = pct + '%';
    $('oknob').style.left = pct + '%';
    if (P.scrubbing && P.dur) {
      var sb = $('oscrub');
      sb.style.display = 'block';
      sb.style.left = pct + '%';
      $('oscrubtime').textContent = fmt(P.seekPos);
    } else {
      $('oscrub').style.display = 'none';
    }
    $('otime').textContent = fmt(P.pos) + '  /  ' + fmt(P.dur);
  }
  // controls: 'hidden', 'bar' (timeline focused), 'row' (button row focused) or 'panel' (audio & subtitles)
  function hideOsd() {
    clearTimeout(P.hideT);
    P.ui = 'hidden';
    $('osd').style.display = 'none';
    $('sub').className = '';
  }
  function showOsd() {
    if (P.ui === 'hidden') P.ui = 'bar';
    $('osd').style.display = 'block';
    $('sub').className = 'up';
    drawRow();
    updateOsd();
    clearTimeout(P.hideT);
    if (!P.paused && P.ui !== 'panel') P.hideT = setTimeout(hideOsd, 4000);
  }
  function saveProgress(done) {
    var a = P.anime;
    if (!a || !a.id) return;
    var ep = P.ep, pos = P.pos;
    if (done || (P.dur > 0 && pos > P.dur * 0.92)) {
      if (ep < (a.episodes || 0)) ep = ep + 1;
      pos = 0;
    }
    xhr('POST', '/api/progress', { id: a.id, title: a.title, cover: a.cover, episodes: a.episodes,
                                    episode: ep, pos: pos, dur: P.dur }, function () {});
  }
  function readTracks() {
    P.audio = []; P.text = [];
    try {
      var t = av.getTotalTrackInfo();
      for (var i = 0; i < t.length; i++) {
        var info = {};
        try { info = JSON.parse(t[i].extra_info); } catch (e) {}
        var lang = info.language || info.track_lang || ('track ' + t[i].index);
        if (t[i].type === 'AUDIO') P.audio.push({ index: t[i].index, label: lang });
        else if (t[i].type === 'TEXT') P.text.push({ index: t[i].index, label: lang });
      }
    } catch (e) {}
  }
  // Netflix-style releases carry many audio languages in one file (Dub and Sub are then the same video),
  // so with 2+ audio tracks we pick the saved language there instead of switching servers.
  function applyAudioPref() {
    P.audioCur = -1;
    try {
      var cur = av.getCurrentStreamInfo();
      for (var i = 0; i < cur.length; i++) if (cur[i].type === 'AUDIO') P.audioCur = cur[i].index;
    } catch (e) {}
    var want = getPref().audio;
    for (var j = 0; want && j < P.audio.length; j++) {
      if (P.audio[j].label === want && P.audio[j].index !== P.audioCur) { selectAudio(P.audio[j]); break; }
    }
  }
  function selectAudio(t) {
    try { av.setSelectTrack('AUDIO', t.index); P.audioCur = t.index; } catch (e) {}
    if (P.subs[P.subSel] && P.subs[P.subSel].live) selectSub(P.subSel); // caption the new language
  }
  function startPlayer(a, ep, info) {
    if (!av) { toast('AVPlay not available - run this app on the TV', 6000); return; }
    view.fi = focusIndex();
    P.on = true; P.anime = a; P.ep = ep; P.dur = 0; P.pos = info.resume || 0;
    P.paused = false; P.ui = 'hidden'; P.lastSave = P.pos;
    cancelScrub(); P.seekPos = 0; _lastCPT = -1;
    P.skip = info.skip || []; showSkip(null);
    P.tracks = info.tracks || [];
    var wantTrack = getPref().track;
    P.track = P.tracks.filter(function (t) { return t.name === wantTrack; })[0] || P.tracks[0]; P.srcIdx = 0;
    if (!P.track) { P.on = false; toast('No playable stream found', 6000); return; }
    document.body.className = 'playing';
    screenEl.style.display = 'none';
    $('player').style.display = 'block';
    $('panel').style.display = 'none';
    $('buf').style.display = 'block';
    var m = (a.epMeta || {})[ep], epTitle = m && m.title && !/^Episode \d+$/i.test(m.title) ? m.title : '';
    $('otitle').textContent = epTitle ? 'E' + ep + '  ·  ' + epTitle : 'Episode ' + ep;
    showSub(''); showSign(''); showOsd();
    function trySource() {
      var source = P.track.sources[P.srcIdx];
      P.subs = source.subtitles.concat(source.captions ? [{ label: 'Live captions (AI)', url: source.captions, live: true }] : []);
      selectSub(defaultSub());
      refreshPanel();
      try { av.stop(); } catch (e) {}
      try { av.close(); } catch (e) {}
      try {
        av.open(source.url);
        av.setDisplayRect(0, 0, 1920, 1080);
        av.setDisplayMethod('PLAYER_DISPLAY_MODE_LETTER_BOX');
        av.setListener({
          onbufferingstart: function () { $('buf').style.display = 'block'; },
          onbufferingprogress: function () {},
          onbufferingcomplete: function () { $('buf').style.display = 'none'; },
          oncurrentplaytime: function (ms) {
            P.pos = ms;
            if (P.paused && !P.scrubbing && ms > _lastCPT) {
              try { av.pause(); } catch (e) {}
            }
            _lastCPT = ms;
            if (!P.dur) { try { P.dur = av.getDuration(); } catch (e) {} }
            drawCue(ms);
            updateSkip();
            if ($('osd').style.display === 'block') updateOsd();
            if (Math.abs(ms - P.lastSave) > 15000) { P.lastSave = ms; saveProgress(false); }
          },
          onstreamcompleted: function () { nextEpisode(true); },
          onevent: function () {},
          onerror: function (e) {
            var retryable = e === 'PLAYER_ERROR_NOT_SUPPORTED_FORMAT' || e === 'PLAYER_ERROR_CONNECTION_FAILED';
            var total = P.track.sources.length;
            if (retryable && P.srcIdx < total - 1) {
              P.srcIdx++;
              toast('Source ' + P.srcIdx + ' failed (' + e.replace('PLAYER_ERROR_', '') + '), trying ' + (P.srcIdx + 1) + ' of ' + total + '...', 2500);
              trySource();
              return;
            }
            fail('Playback error: ' + e);
          },
          onsubtitlechange: function (dur, text) { if (P.subSel === -2) showSub(text || '', dur || 3000); }
        });
        av.prepareAsync(function () {
          try { P.dur = av.getDuration(); } catch (e) {}
          var go = function () {
            info.resume = 0; // the saved position only applies to the first start, not to later switches
            try { av.play(); } catch (e) {}
            readTracks(); applyAudioPref(); $('buf').style.display = 'none';
            refreshPanel();
          };
          var resumePos = P.pos > 5000 ? P.pos : (info.resume || 0);
          if (resumePos > 5000) av.seekTo(resumePos, go, go); else go();
        }, function (e) { fail('Could not open stream: ' + e); });
      } catch (e) { fail('Player error: ' + e); }
    }
    P._trySource = trySource;
    trySource();
  }
  function fail(msg) { exitPlayer(false); toast(msg, 7000); }
  function exitPlayer(save) {
    if (!P.on) return;
    if (save !== false) saveProgress(false);
    try { av.stop(); } catch (e) {}
    try { av.close(); } catch (e) {}
    P.on = false; P.ui = 'hidden'; P._trySource = null; $('panel').style.display = 'none';
    cancelScrub(); showSkip(null);
    clearTimeout(P.hideT); clearTimeout(_bigT);
    $('pbig').className = '';
    document.body.className = '';
    $('player').style.display = 'none';
    screenEl.style.display = 'block';
    renders[view.name](view.params);
  }
  function nextEpisode(auto) {
    var a = P.anime, n = P.ep + 1;
    if (!a || !a.id || (a.episodes && n > a.episodes)) { saveProgress(true); exitPlayer(false); return; }
    if (auto) saveProgress(true); else saveProgress(false);
    try { av.stop(); av.close(); } catch (e) {}
    P.on = false;
    a.progress = { episode: n, pos: 0 };
    playEpisode(a, n);
  }
  function prevEpisode() {
    var a = P.anime, n = P.ep - 1;
    if (!a || !a.id || n < 1) return;
    saveProgress(false);
    try { av.stop(); av.close(); } catch (e) {}
    P.on = false;
    a.progress = { episode: n, pos: 0 };
    playEpisode(a, n);
  }
  var _lastCPT = -1;
  var scrubGen = 0, seekBusy = false, seekAgain = false;
  function cancelScrub() {
    scrubGen++; seekBusy = false; seekAgain = false;
    clearTimeout(P.scrubT); P.scrubT = null; P.scrubbing = false;
  }
  // Scrubbing only moves the on-screen position; a seek is sent once the key presses stop.
  // AVPlay refuses a seek made while another is running, so seeks go out one at a time.
  // P.paused is the state to end in, so toggling pause mid-scrub is applied after the seek.
  function commitScrub() {
    clearTimeout(P.scrubT); P.scrubT = null; scrubRun = 0;
    if (seekBusy) { seekAgain = true; return; }
    seekBusy = true; seekAgain = false;
    var gen = scrubGen, finished = false, guard;
    function done() {
      if (finished || gen !== scrubGen) return;
      finished = true; clearTimeout(guard);
      seekBusy = false;
      if (seekAgain) { commitScrub(); return; }
      if (P.scrubT) return; // more key presses came in; their own commit follows
      P.scrubbing = false;
      if (P.paused) { try { av.pause(); } catch (e) {} }
      updateOsd();
    }
    guard = setTimeout(done, 5000);
    // seekTo resumes playback on Tizen even when paused, so the pause is re-applied in done()
    if (P.paused) { try { av.play(); } catch (e) {} }
    try { av.seekTo(P.seekPos, done, done); } catch (e) { done(); }
  }
  // the longer a key is pressed in one direction, the bigger each step: x1 for 4 presses, then x2, up to x6
  var scrubRun = 0, scrubDir = 0;
  function seek(ms) {
    var dir = ms < 0 ? -1 : 1;
    if (!P.scrubbing || dir !== scrubDir) scrubRun = 0;
    scrubDir = dir; scrubRun++;
    var step = ms * Math.min(6, 1 + Math.floor((scrubRun - 1) / 4));
    P.seekPos = Math.max(0, Math.min(P.dur || 0, (P.scrubbing ? P.seekPos : P.pos) + step));
    P.scrubbing = true;
    clearTimeout(P.scrubT);
    P.scrubT = setTimeout(commitScrub, 450);
    updateSkip();
    showOsd();
  }
  function togglePause() {
    P.paused = !P.paused;
    showBigIcon(P.paused, P.paused);
    // pausing mid-scrub waits for the seek, which re-applies it; playing is sent right away
    try { if (!P.paused) av.play(); else if (!P.scrubbing) av.pause(); } catch (e) {}
    if (P.scrubbing && P.scrubT) commitScrub();
    showOsd();
  }
  // intro/outro button: shown while the playback position is inside a skip window; OK activates it
  var skipNow = null;
  function showSkip(hit) {
    skipNow = hit;
    var b = $('skip');
    b.style.display = hit ? 'block' : 'none';
    if (hit) b.textContent = 'Skip ' + (hit.kind === 'outro' ? 'Outro' : 'Intro');
  }
  function updateSkip() {
    var s = (P.scrubbing ? P.seekPos : P.pos) / 1000, hit = null;
    for (var i = 0; i < P.skip.length; i++) {
      if (s >= P.skip[i].start && s < P.skip[i].end) { hit = P.skip[i]; break; }
    }
    if (hit !== skipNow) showSkip(hit);
  }
  function skipSection(s) {
    showSkip(null);
    if (s.kind === 'outro') { nextEpisode(true); return; }
    P.seekPos = s.end * 1000; P.scrubbing = true;
    commitScrub();
  }
  function hasNextEpisode() { return P.anime && P.anime.id && (!P.anime.episodes || P.ep < P.anime.episodes); }

  // button row under the timeline
  function rowItems() {
    var items = [];
    if (P.anime && P.anime.id && P.ep > 1) items.push({ label: 'Previous', act: prevEpisode });
    items.push({ label: P.paused ? 'Play' : 'Pause', icon: P.paused ? 'play' : 'pause', act: togglePause, main: true });
    if (hasNextEpisode()) items.push({ label: 'Next episode', act: function () { nextEpisode(false); } });
    items.push({ label: 'Audio & Subtitles', icon: 'subs', act: openPanel });
    return items;
  }
  function drawRow() {
    var row = $('orow'), items = rowItems();
    row.innerHTML = '';
    if (P.ui === 'row') P.ri = Math.max(0, Math.min(P.ri, items.length - 1));
    for (var i = 0; i < items.length; i++) {
      // icon buttons are drawn with CSS shapes, so no font is needed
      var b = el('div', 'obtn' + (items[i].icon ? ' ico' : '') + (P.ui === 'row' && i === P.ri ? ' sel' : ''), items[i].icon ? '' : items[i].label);
      if (items[i].icon) b.appendChild(el('span', 'ic ic-' + items[i].icon));
      row.appendChild(b);
    }
    $('obar').className = P.ui === 'bar' ? 'on' : '';
  }
  function focusRow() {
    var items = rowItems();
    P.ui = 'row';
    for (var i = 0; i < items.length; i++) if (items[i].main) P.ri = i;
    showOsd();
  }

  // audio and subtitles panel: two columns, as on most TV players
  function panelColumns() {
    readTracks();
    var audio = [], subs = [];
    if (P.audio.length > 1) {
      P.audio.forEach(function (t) {
        audio.push({ label: t.label, on: t.index === P.audioCur, act: function () { setPref('audio', t.label); selectAudio(t); } });
      });
    } else {
      P.tracks.forEach(function (t) {
        audio.push({ label: t.name === 'dub' ? 'Dub' : 'Sub', on: t === P.track, act: function () { setPref('track', t.name); if (t !== P.track) playTrack(t); } });
      });
    }
    subs.push({ label: 'Off', on: P.subSel === -1, act: function () { setPref('sub', 'off'); selectSub(-1); } });
    P.subs.forEach(function (s, i) {
      subs.push({ label: s.label, on: P.subSel === i, act: function () { setPref('sub', s.label); selectSub(i); } });
    });
    P.text.forEach(function (t) {
      subs.push({ label: 'Built-in: ' + t.label, on: false, act: function () {
        selectSub(-1); P.subSel = -2;
        try { av.setSilentSubtitle(false); av.setSelectTrack('TEXT', t.index); } catch (e) {}
      } });
    });
    return [audio, subs];
  }
  function openPanel() {
    P.pcols = panelColumns();
    P.pcol = 0;
    P.pi = [0, 0];
    for (var c = 0; c < 2; c++) for (var i = 0; i < P.pcols[c].length; i++) if (P.pcols[c][i].on) { P.pi[c] = i; break; }
    clearTimeout(P.hideT);
    P.ui = 'panel';
    $('osd').style.display = 'none';
    $('sub').className = '';
    drawPanel();
    $('panel').style.display = 'block';
  }
  function drawPanel() {
    var p = $('panel'), titles = ['Audio', 'Subtitles'], SHOWN = 7;
    p.innerHTML = '';
    for (var c = 0; c < 2; c++) {
      var col = el('div', 'pcol'), items = P.pcols[c];
      col.appendChild(el('div', 'ph', titles[c]));
      var first = Math.max(0, Math.min(P.pi[c] - 3, items.length - SHOWN));
      for (var i = first; i < Math.min(items.length, first + SHOWN); i++) {
        col.appendChild(el('div', 'pi' + (items[i].on ? ' on' : '') + (c === P.pcol && i === P.pi[c] ? ' sel' : ''), items[i].label));
      }
      p.appendChild(col);
    }
  }
  // the panel stays open after a choice; it also updates itself when a track switch finishes
  function refreshPanel() {
    if (P.ui !== 'panel') return;
    P.pcols = panelColumns();
    for (var c = 0; c < 2; c++) P.pi[c] = Math.min(P.pi[c], P.pcols[c].length - 1);
    drawPanel();
  }
  function closePanel() {
    $('panel').style.display = 'none';
    hideOsd();
  }
  function panelKey(k) {
    var items = P.pcols[P.pcol];
    if (k === K.UP) P.pi[P.pcol] = Math.max(0, P.pi[P.pcol] - 1);
    else if (k === K.DOWN) P.pi[P.pcol] = Math.min(items.length - 1, P.pi[P.pcol] + 1);
    else if (k === K.LEFT) P.pcol = 0;
    else if (k === K.RIGHT) P.pcol = 1;
    else if (k === K.ENTER) { try { items[P.pi[P.pcol]].act(); } catch (e) {} refreshPanel(); return true; }
    else if (k === K.BACK) { closePanel(); return true; }
    else return false;
    drawPanel();
    return true;
  }

  // Controls hidden: left/right scrub, up/down show the controls, OK pauses (or skips an intro/outro).
  // Timeline: up hides the controls, down moves to the button row. Button row: left/right choose, OK activates, up goes back.
  function playerKey(k) {
    if (P.ui === 'panel') return panelKey(k);
    if (k === K.RW) seek(-30000);
    else if (k === K.FF) seek(30000);
    else if (k === K.PLAYPAUSE) togglePause();
    else if (k === K.PLAY) { if (P.paused) togglePause(); else showOsd(); }
    else if (k === K.PAUSE) { if (!P.paused) togglePause(); else showOsd(); }
    else if (k === K.CHUP) nextEpisode(false);
    else if (k === K.CHDOWN) prevEpisode();
    else if (k === K.STOP || k === K.BACK) exitPlayer(true);
    else if (P.ui === 'row') {
      var items = rowItems();
      if (k === K.LEFT) { P.ri = Math.max(0, P.ri - 1); showOsd(); }
      else if (k === K.RIGHT) { P.ri = Math.min(items.length - 1, P.ri + 1); showOsd(); }
      else if (k === K.UP) { P.ui = 'bar'; showOsd(); }
      else if (k === K.DOWN) showOsd();
      else if (k === K.ENTER) { items[P.ri].act(); if (P.ui === 'row') showOsd(); }
      else return false;
    }
    else if (k === K.LEFT) seek(-10000);
    else if (k === K.RIGHT) seek(10000);
    else if (k === K.ENTER) { if (skipNow) skipSection(skipNow); else togglePause(); }
    else if (k === K.UP) { if (P.ui === 'bar') hideOsd(); else showOsd(); }
    else if (k === K.DOWN) { if (P.ui === 'bar') focusRow(); else showOsd(); }
    else return false;
    return true;
  }

  // ---------- global keys ----------
  var _lastMove = 0;
  document.addEventListener('keydown', function (e) {
    var k = e.keyCode;
    if (P.on) { if (playerKey(k)) e.preventDefault(); return; }
    if (editing()) {
      if (k === K.UP || k === K.DOWN) { document.activeElement.blur(); move(k === K.UP ? 'up' : 'down'); e.preventDefault(); }
      else if (k === K.BACK) { document.activeElement.blur(); e.preventDefault(); }
      return;
    }
    var h = true;
    if (k === K.LEFT || k === K.RIGHT || k === K.UP || k === K.DOWN) {
      var now = Date.now();
      if (now - _lastMove < 100) { e.preventDefault(); return; }
      _lastMove = now;
      if (k === K.LEFT) move('left');
      else if (k === K.RIGHT) move('right');
      else if (k === K.UP) move('up');
      else move('down');
    } else if (k === K.ENTER) activate();
    else if (k === K.BACK) back();
    else h = false;
    if (h) e.preventDefault();
  }, true);

  // Mouse hover → focus (browser preview only; TV uses d-pad)
  document.addEventListener('mouseover', function (e) {
    var t = e.target;
    while (t && t !== document.body) {
      if (t.classList && t.classList.contains('f')) { setFocus(t); return; }
      t = t.parentElement;
    }
  }, false);

  document.addEventListener('visibilitychange', function () {
    if (!P.on || !av) return;
    try {
      if (document.hidden) { saveProgress(false); av.suspend(); } else { av.restore(); }
    } catch (e) {}
  });

  // ---------- boot ----------
  if (!base) { show('setup', {}); }
  else {
    xhr('GET', '/api/ping', null, function (err) {
      if (err) show('setup', { manual: true, err: err }); else show('home');
    });
  }
})();
