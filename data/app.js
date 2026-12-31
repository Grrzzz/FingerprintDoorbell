(function () {
  'use strict';

  // R503 LED values: colors 1-7, sequences 1=breathing 2=flashing 3=on 4=off
  var COLORS = [null,
    { n: 'Red', h: '#ef4444' }, { n: 'Blue', h: '#3b82f6' }, { n: 'Purple', h: '#a855f7' },
    { n: 'Green', h: '#22c55e' }, { n: 'Yellow', h: '#eab308' }, { n: 'Cyan', h: '#06b6d4' }, { n: 'White', h: '#f8fafc' }];
  var SEQS = [{ v: 4, n: 'Off' }, { v: 3, n: 'On' }, { v: 1, n: 'Breathing' }, { v: 2, n: 'Blinking' }];

  var $ = function (id) { return document.getElementById(id); };
  var st = null;        // /api/status
  var cfg = null;       // /api/settings
  var fingers = [];     // /api/fingerprints
  var logLines = [];    // oldest first
  var enroll = null;    // running enrollment {iterations, logBefore}
  var loggedOut = false;
  var es = null;

  // ---------- authentication ----------
  function showLogin(msg) {
    if (es) { es.close(); es = null; }
    loggedOut = true;
    $('app').hidden = true;
    $('savebar').hidden = true;
    $('loginScreen').hidden = false;
    $('loginPassword').value = '';
    var err = $('loginError');
    err.textContent = msg || '';
    err.hidden = !msg;
    $('loginPassword').focus();
  }

  function connectEvents() {
    if (es || !window.EventSource) return;
    es = new EventSource('/events');
    es.addEventListener('message', function (e) { setLog(e.data.split('<br>').filter(function (l) { return l; })); });
    es.addEventListener('fingerlist', function (e) { try { fingers = normalizeFingers(JSON.parse(e.data)); renderFingers(); } catch (x) { /* ignore */ } });
  }

  function handleAuthStatus(r) {
    if (r.status === 401) {
      showLogin(st ? 'Session expired. Please sign in again.' : '');
      var err = new Error('Authentication required');
      err.auth = true;
      throw err;
    }
    return r;
  }

  // ---------- helpers ----------
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }

  // changes need the token from /api/status (see AGENTS.md), it is added to every call
  function tok(url) {
    return url + (url.indexOf('?') >= 0 ? '&' : '?') + 'token=' + encodeURIComponent((st && st.token) || '');
  }

  function getJson(url) {
    return fetch(tok(url), { cache: 'no-store' }).then(handleAuthStatus).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    });
  }

  // actions of the device answer with a redirect to the web interface, we only care that the request was sent
  function action(url) {
    return fetch(tok(url), { cache: 'no-store' }).then(handleAuthStatus).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
    });
  }

  var toastTimer;
  function toast(msg, bad) {
    var t = $('toast');
    t.textContent = msg;
    t.className = 'show' + (bad ? ' bad' : '');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { t.className = ''; }, 2400);
  }

  function fail(e) { if (e && e.auth) return; toast('Request failed: ' + e.message, true); }

  // MQTT switched off or without broker: shown as inactive, not as an error
  function mqttOff() { return st.mqtt === 'disabled' || st.mqtt === 'unconfigured'; }
  function mqttText() {
    return st.mqtt === 'connected' ? 'Connected' : st.mqtt === 'disabled' ? 'Disabled' : st.mqtt === 'unconfigured' ? 'Not configured' : 'Offline';
  }

  function fmtUptime(s) {
    var d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60);
    if (d) return d + 'd ' + h + 'h';
    if (h) return h + 'h ' + m + 'm';
    return m + 'm ' + (s % 60) + 's';
  }

  function fmtBytes(b) { return Math.round(b / 1024) + ' KB'; }

  function confirmDialog(title, text, okLabel, cb) {
    $('cfTitle').textContent = title;
    $('cfText').textContent = text;
    $('btnConfirmOk').textContent = okLabel;
    $('btnConfirmOk').onclick = function () { $('dlgConfirm').close(); cb(); };
    $('dlgConfirm').showModal();
  }

  // ---------- routing ----------
  var VIEWS = ['overview', 'fingerprints', 'led', 'system-info', 'system-setup', 'system-update', 'system-reboot'];
  var ALIASES = {
    settings: 'system-setup', connectivity: 'system-setup', system: 'system-info',
    'system/info': 'system-info', 'system/setup': 'system-setup', 'system/update': 'system-update', 'system/reboot': 'system-reboot',
    'system/mqtt': 'system-setup', 'system/general': 'system-setup'
  };

  function setDrawer(open) {
    $('app').classList.toggle('nav-open', open);
    $('burger').setAttribute('aria-expanded', open ? 'true' : 'false');
    $('burger').setAttribute('aria-label', open ? 'Close menu' : 'Open menu');
  }
  var FP_PATHS = ['M12 11a3 3 0 0 0-3 3c0 2.5.5 4.5 1.5 6.5', 'M12 7a7 7 0 0 0-7 7c0 2 .3 3.6.9 5', 'M12 3a11 11 0 0 0-11 11', 'M12 3a11 11 0 0 1 11 11c0 1.8-.2 3-.5 4.5', 'M12 7a7 7 0 0 1 7 7c0 2-.3 3.8-.8 5.5', 'M12 11a3 3 0 0 1 3 3c0 1.8-.2 3.3-.6 4.8'];
  var FAV_DOT = { ok: '#22c55e', warn: '#f59e0b', bad: '#ef4444' };
  var newRelease = false;

  // favicon: gradient tile with the fingerprint glyph and a status dot in the corner
  function writeFavicon(level) {
    var svg = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#5b6cff"/><stop offset="1" stop-color="#8b5cf6"/></linearGradient></defs>' +
      '<rect width="64" height="64" rx="19" fill="url(#g)"/><g transform="translate(12 12) scale(1.6667)" fill="none" stroke="#fff" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">' +
      FP_PATHS.map(function (d) { return '<path d="' + d + '"/>'; }).join('') + '</g>' +
      (FAV_DOT[level] ? '<circle cx="51" cy="51" r="10" fill="' + FAV_DOT[level] + '" stroke="#fff" stroke-width="3"/>' : '') + '</svg>';
    var old = $('favicon'), link = document.createElement('link');
    link.id = 'favicon'; link.rel = 'icon'; link.type = 'image/svg+xml';
    link.href = 'data:image/svg+xml,' + encodeURIComponent(svg);
    old.parentNode.replaceChild(link, old);
  }

  function setUpdateAvailable(on) {
    newRelease = on;
    $('updateHint').hidden = !on;
    $('updateHint').title = on ? 'Newer version available' : '';
    updateNavDot();
  }

  function setNavOpen(open) {
    $('navSystem').classList.toggle('open', open);
    $('navSystemBtn').setAttribute('aria-expanded', open ? 'true' : 'false');
    updateNavDot();
  }

  function updateNavDot() {
    $('navSystemBtn').classList.toggle('has-update', newRelease);
    var u = document.querySelector('.nav-sub-item[data-view="system-update"]');
    if (u) u.classList.toggle('has-update', newRelease);
  }
  // ---------- release check (the browser asks GitHub, the device itself needs no internet access) ----------
  var RELEASES_API = 'https://api.github.com/repos/Grrzzz/FingerprintDoorbell/releases/latest';
  var updateChecked = false;

  // Release versions look like "2.1 Grrzzz" or "v2.1". Dev builds ("Develop: branch @ hash", no release tag) and
  // modified builds (version + "+") have no clean version and can always be replaced by an official release.
  function versionParts(v) {
    var m = /^\s*v?(\d+)\.(\d+)(?:\.(\d+))?/i.exec(v || '');
    return m ? [parseInt(m[1], 10), parseInt(m[2], 10), parseInt(m[3] || '0', 10)] : null;
  }

  function isNewer(candidate, installed) {
    var a = versionParts(candidate), b = versionParts(installed);
    if (!a) return false;
    if (!b) return true;
    for (var i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i];
    return /\+\s*$/.test(String(installed || ''));
  }
  // one-click update: the device downloads firmware and web interface from the GitHub release itself
  function startSelfUpdate(tag) {
    confirmDialog('Update to ' + tag + '?', 'The device downloads update.zip from GitHub, installs it and restarts. This takes a few minutes. Do not unplug it meanwhile.', 'Update', function () {
      fetch(tok('/api/selfupdate/start?tag=' + encodeURIComponent(tag)), { cache: 'no-store' }).then(function (r) {
        return r.text().then(function (t) { if (!r.ok) throw new Error(t || 'HTTP ' + r.status); });
      }).then(function () { watchSelfUpdate(tag); }).catch(function (e) { toast('Update not started: ' + e.message, true); });
    });
  }

  function watchSelfUpdate(tag) {
    $('ovTitle').textContent = 'Updating to ' + tag;
    $('ovText').textContent = 'Starting...';
    $('ovBar').style.width = '0%';
    $('ovBarWrap').hidden = false;
    $('overlay').hidden = false;
    var failures = 0;
    (function poll() {
      getJson('/api/status').then(function (s) {
        failures = 0;
        var u = s.update || {};
        if (u.state === 'error') {
          $('overlay').hidden = true;
          $('ovBarWrap').hidden = true;
          toast('Update failed: ' + u.message, true);
          return;
        }
        if (u.state === 'restarting') {
          $('ovBarWrap').hidden = true;
          restartOverlay('Restarting...');
          return;
        }
        $('ovText').textContent = (u.message || 'Working') + ' (' + u.percent + ' %)';
        $('ovBar').style.width = u.percent + '%';
        setTimeout(poll, 1000);
      }).catch(function () {
        failures++;
        if (failures > 6) { $('ovBarWrap').hidden = true; restartOverlay('Restarting...'); return; }
        setTimeout(poll, 1500);
      });
    })();
  }

  // manual update: upload update.zip (or firmware.bin) to the device, it unpacks and installs it itself
  function setupUpload() {
    var zone = $('updPick'), file = $('updFile'), btn = $('btnUpload');
    var MAX = 4 * 1024 * 1024;
    function size(n) { return n >= 1048576 ? (n / 1048576).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1024)) + ' KB'; }
    function show(f, text, cls) {
      $('updInfo').hidden = !f;
      if (!f) return;
      $('updName').textContent = f.name;
      $('updSize').textContent = size(f.size);
      $('updFileBadge').className = 'badge ' + cls;
      $('updFileBadge').textContent = text;
    }
    function validate() {
      var f = file.files[0];
      if (!f) { show(null); btn.disabled = true; return; }
      var err = !/\.(zip|bin|spiffs?)$/i.test(f.name) ? 'Not a .zip or .bin'
        : /\s/.test(f.name) ? 'No spaces in the name'
        : f.size <= 0 ? 'Empty file'
        : f.size > MAX ? 'Too large' : '';
      show(f, err || 'Ready', err ? 'badge-error' : 'badge-success');
      btn.disabled = !!err;
    }
    zone.onclick = function () { file.click(); };
    zone.onkeydown = function (e) { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); file.click(); } };
    ['dragenter', 'dragover'].forEach(function (n) { zone.addEventListener(n, function (e) { e.preventDefault(); zone.classList.add('over'); }); });
    ['dragleave', 'drop'].forEach(function (n) { zone.addEventListener(n, function (e) { e.preventDefault(); zone.classList.remove('over'); }); });
    zone.addEventListener('drop', function (e) {
      if (!e.dataTransfer.files.length) return;
      file.files = e.dataTransfer.files;
      validate();
    });
    file.onchange = validate;
    $('updClear').onclick = function () { file.value = ''; validate(); };
    btn.onclick = function () {
      var f = file.files[0];
      if (!f) return;
      confirmDialog('Install ' + f.name + '?', 'The device installs the update and restarts. Do not unplug it meanwhile.', 'Install', function () { uploadUpdate(f); });
    };
  }
  function uploadUpdate(f) {
    $('ovTitle').textContent = 'Uploading ' + f.name;
    $('ovText').textContent = 'Starting...';
    $('ovBar').style.width = '0%';
    $('ovBarWrap').hidden = false;
    $('overlay').hidden = false;
    var fail = function (msg) {
      $('overlay').hidden = true;
      $('ovBarWrap').hidden = true;
      toast('Update failed: ' + msg, true);
    };
    var fd = new FormData();
    fd.append('file', f, f.name);
    var x = new XMLHttpRequest();
    x.open('POST', tok('/api/update/upload'));
    x.upload.onprogress = function (ev) {
      if (!ev.lengthComputable) return;
      var p = Math.round(ev.loaded * 100 / ev.total);
      $('ovText').textContent = 'Uploading and installing (' + p + ' %)';
      $('ovBar').style.width = p + '%';
    };
    x.onload = function () {
      if (x.status !== 200) { fail(x.responseText || 'HTTP ' + x.status); return; }
      $('ovBarWrap').hidden = true;
      restartOverlay('Restarting...');
    };
    x.onerror = function () { fail('connection lost'); };
    x.send(fd);
  }
  // ---------- storage chart ----------
  // the flash area is organized in 32 byte entries, show plain kilobytes
  function kb(entries) { return (entries * 32 / 1024).toFixed(1) + ' KB'; }

  function renderStack(host, title, total, segments, format, note, bad) {
    host.textContent = '';
    host.appendChild(el('div', 'stack-title'));
    host.firstChild.appendChild(el('span', '', title));
    host.firstChild.appendChild(el('span', '', format(total)));
    var bar = el('div', 'stack-bar'), legend = el('div', 'stack-legend');
    segments.forEach(function (s) {
      var pct = s.value * 100 / total;
      if (s.value > 0) {
        var seg = el('div', 'stack-seg ' + s.cls);
        seg.style.width = pct + '%';
        seg.title = s.label + ': ' + format(s.value);
        bar.appendChild(seg);
      }
      var item = el('span');
      item.appendChild(el('i', s.cls));
      item.appendChild(document.createTextNode(s.label + ' '));
      item.appendChild(el('b', '', format(s.value)));
      item.appendChild(document.createTextNode(' (' + pct.toFixed(0) + '%)'));
      legend.appendChild(item);
    });
    host.appendChild(bar);
    host.appendChild(legend);
    if (note) host.appendChild(el('div', 'stack-note' + (bad ? ' bad' : ''), note));
  }

  function loadStorage() {
    getJson('/api/storage').then(function (d) {
      if (!d.total) return;
      var usable = d.total - d.reserved;
      var free = Math.max(0, d.total - d.reserved - d.fingers - d.settings - d.other);
      var perFinger = d.fingerCount > 0 && d.fingers > 0 ? d.fingers / d.fingerCount : 1.5;
      var more = Math.floor(free / Math.max(1, perFinger));
      var pct = Math.round((d.total - d.reserved - free) * 100 / usable);
      renderStack($('stStack'), 'Flash area for fingerprints, schedules and settings', d.total, [
        { cls: 'seg-1', label: 'Fingerprints', value: d.fingers },
        { cls: 'seg-2', label: 'Settings', value: d.settings },
        { cls: 'seg-3', label: 'System and other', value: d.other },
        { cls: 'seg-free', label: 'Free', value: free },
        { cls: 'seg-res', label: 'Reserved', value: d.reserved }
      ], kb);
      fillKv('stKv', [['Used', kb(d.total - d.reserved - free)], ['Usable', kb(usable)], ['Fingerprints', d.fingerCount], ['Room for more', '~' + more]]);
      $('stStack').appendChild(el('div', 'stack-note' + (pct >= 85 ? ' bad' : ''), pct + '% used' + (pct >= 85 ? '. Almost full: delete fingerprints or shorten names.' : '')));
    }).catch(function () {});
  }

  function checkUpdate(manual) {
    var box = $('sysUpdate'), badge = $('updBadge'), go = $('btnUpdateNow');
    if (!st || (updateChecked && !manual)) return;
    updateChecked = true;
    function setBadge(cls, text) { badge.className = 'badge' + (cls ? ' badge-' + cls : ''); badge.textContent = text; }
    setBadge('', 'Checking');
    box.textContent = 'Looking up the latest release on GitHub...';
    go.hidden = true;
    fetch(RELEASES_API, { headers: { Accept: 'application/vnd.github+json' } }).then(function (r) {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(function (rel) {
      var newer = isNewer(rel.tag_name, st.version);
      setUpdateAvailable(newer);
      $('updLatest').textContent = rel.tag_name;
      box.textContent = '';
      var a = el('a', '', 'release notes');
      a.href = rel.html_url; a.target = '_blank'; a.rel = 'noopener noreferrer';
      if (newer) {
        setBadge('warning', 'Update available');
        box.appendChild(document.createTextNode('Version ' + rel.tag_name + ' is ready to install. ('));
        go.hidden = false;
        go.onclick = function () { startSelfUpdate(rel.tag_name); };
      } else {
        setBadge('success', 'Up to date');
        box.appendChild(document.createTextNode('This device runs the newest version. ('));
      }
      box.appendChild(a);
      box.appendChild(document.createTextNode(')'));
    }).catch(function () {
      updateChecked = false;
      setBadge('error', 'Not possible');
      box.textContent = 'Could not check for updates (no internet connection in this browser?).';
    });
  }

  function route() {
    var v = location.hash.replace('#', '');
    var sec = '';
    if (v.indexOf('system/setup/') === 0) { sec = v.slice(13); v = 'system/setup'; }
    v = ALIASES[v] || v;
    if (v === 'system-setup') showSection(sec || sessionStorage.getItem('cfgSection') || 'general');
    if (VIEWS.indexOf(v) < 0) v = 'overview';
    VIEWS.forEach(function (name) { $('view-' + name).hidden = (name !== v); });
    Array.prototype.forEach.call(document.querySelectorAll('#nav a'), function (a) {
      a.classList.toggle('active', a.getAttribute('data-view') === v);
    });
    var cur = document.querySelector('#nav a.active');
    $('topbarTitle').textContent = cur ? (v.indexOf('system-') === 0 ? 'System - ' : '') + cur.textContent.trim() : 'FingerprintDoorbell';
    setDrawer(false);
    var inSystem = v.indexOf('system-') === 0;
    $('navSystem').classList.toggle('active', inSystem);
    if (inSystem) setNavOpen(true);
    updateSaveBar(v);
    if (v === 'system-info') loadStorage();
    $('main').scrollTo(0, 0);
  }

  // ---------- LED ring preview ----------
  function paintDisc(disc, colorIdx, seq) {
    var c = COLORS[colorIdx] || COLORS[7];
    disc.style.setProperty('--c', c.h);
    disc.setAttribute('data-seq', seq || 3);
  }

  // ---------- rendering: system info ----------
  function setBadge(id, text, level) {
    var b = $(id);
    b.textContent = text;
    b.className = 'badge' + (level ? ' badge-' + level : '');
  }

  // fills a key/value grid, rows without a value are skipped
  function fillKv(id, rows) {
    var host = $(id);
    host.textContent = '';
    rows.forEach(function (r) {
      if (r[1] === undefined || r[1] === null || r[1] === '') return;
      var cell = el('div');
      cell.appendChild(el('span', 'sys-k', r[0]));
      cell.appendChild(el('output', '', String(r[1])));
      host.appendChild(cell);
    });
  }

  function fillChips(id, rows) {
    var host = $(id);
    host.textContent = '';
    rows.forEach(function (r) {
      if (!r[1]) return;
      var c = el('span', 'chip');
      c.appendChild(el('b', '', r[0]));
      c.appendChild(el('output', '', String(r[1])));
      host.appendChild(c);
    });
  }

  function renderSignal(rssi) {
    return renderBars('#rssi_svg .bar', rssi, 'netRssi');
  }

  function renderBars(selector, rssi, outId) {
    var bars = document.querySelectorAll(selector);
    var label, count;
    if (rssi === undefined || rssi === null || isNaN(rssi)) { label = 'Offline'; count = 0; }
    else if (rssi <= -255) { label = 'Disconnected'; count = 0; }
    else {
      label = rssi >= -55 ? 'Excellent' : rssi >= -67 ? 'Good' : rssi >= -78 ? 'Fair' : rssi >= -85 ? 'Weak' : 'Unreliable';
      count = [-85, -78, -67, -55].filter(function (t) { return rssi >= t; }).length;
      label += ' (' + rssi + ' dBm)';
    }
    bars.forEach(function (bar, i) {
      var active = i < count;
      bar.style.opacity = active ? '1' : (count ? '0.2' : '0.1');
      bar.style.fill = active ? 'var(--primary)' : 'currentColor';
    });
    $(outId).textContent = label;
    return label;
  }

  function renderInfo() {
    var sys = st.sys || {}, sen = st.sensor || {};
    var rssiLevel = st.rssi >= -67 ? 'success' : st.rssi >= -78 ? 'warning' : 'error';

    var ok = st.sensorConnected && st.pairingValid;
    setBadge('iStatus', ok ? 'Healthy' : 'Attention', ok ? 'success' : 'error');
    $('iUptime').textContent = fmtUptime(st.uptime);
    $('iWifi').textContent = st.rssi + ' dBm';
    $('iFw').textContent = String(st.version);
    $('iFingers').textContent = st.fingerCount + ' / ' + (sen.capacity || 200);
    $('iMem').textContent = fmtBytes(st.heap);

    var sig = renderSignal(st.rssi);
    setBadge('netBadge', 'Connected', rssiLevel);
    $('netIp').textContent = st.ip;
    fillChips('netChips', [['Host', st.hostname], ['Mode', st.mode]]);
    fillKv('netKv', [
      ['Network name', st.ssid], ['Channel', sys.channel], ['Netmask', sys.netmask],
      ['Gateway', sys.gateway], ['DNS', sys.dns], ['MAC address', sys.mac]
    ]);

    $('sysVersion').textContent = String(st.version);
    $('fwWebui').textContent = String(st.version);
    fillKv('fwKv', [
      ['Build time', sys.build], ['SDK', sys.sdk], ['Last reset', st.resetReason],
      ['Self-update', st.update && st.update.state ? st.update.state : undefined]
    ]);

    if (!st.sensorConnected) setBadge('senBadge', 'Not found', 'error');
    else setBadge('senBadge', st.pairingValid ? 'Paired' : 'Not paired', st.pairingValid ? 'success' : 'error');
    fillKv('senKv', [
      ['Model', st.sensorConnected && sen.capacity ? 'Grow R503' : undefined],
      ['Template capacity', sen.capacity], ['Templates stored', sen.templates],
      ['Security level', sen.security], ['Packet length', sen.packetLen ? sen.packetLen + ' bytes' : undefined],
      ['Baud rate', sen.baud], ['Status register', sen.status !== undefined ? '0x' + Number(sen.status).toString(16).toUpperCase() : undefined],
      ['Sensor address', sen.address !== undefined ? '0x' + Number(sen.address).toString(16).toUpperCase() : undefined]
    ]);

    $('devFlash').textContent = sys.flash ? Math.round(sys.flash / 1048576) + ' MB' : '-';
    $('devChip').textContent = sys.chip || '-';
    fillChips('devChips', [['Cores', sys.cores], ['Revision', sys.rev], ['Clock', sys.mhz ? sys.mhz + ' MHz' : undefined]]);
    $('devReset').textContent = st.resetReason || '-';
    if (sys.temp !== undefined) {
      $('devTemp').textContent = sys.temp + ' °C';
      var tf = $('devTempFill');
      tf.style.width = Math.max(4, Math.min(100, (sys.temp - 20) / 60 * 100)) + '%';
      tf.className = sys.temp >= 70 ? 'hot' : sys.temp >= 55 ? 'warm' : '';
    }

    $('memFree').textContent = fmtBytes(st.heap);
    if (sys.heapTotal && sys.heapBlock) {
      var blk = Math.min(sys.heapBlock, st.heap);
      var used = Math.max(0, sys.heapTotal - st.heap);
      renderStack($('memStack'), 'Heap', sys.heapTotal, [
        { cls: 'seg-1', label: 'Used', value: used },
        { cls: 'seg-2', label: 'Largest free block', value: blk },
        { cls: 'seg-3', label: 'Fragmented free', value: Math.max(0, st.heap - blk) }
      ], fmtBytes);
    }
    fillKv('memKv', [
      ['Free heap', fmtBytes(st.heap)], ['Minimum free', sys.heapMin ? fmtBytes(sys.heapMin) : undefined],
      ['Largest free block', sys.heapBlock ? fmtBytes(sys.heapBlock) : undefined]
    ]);

    var hasClock = !!st.clock;
    setBadge('timeBadge', hasClock ? 'Synchronized' : 'Not Synchronized', hasClock ? 'success' : 'warning');
    var nowText = '-', startText;
    var m = hasClock && st.clock.iso ? /^(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)([+-]\d\d)(\d\d)$/.exec(st.clock.iso) : null;
    if (m) {
      var utc = (m[7][0] === '-' ? '-' : '+') + m[7].slice(1) + ':' + m[8];
      nowText = m[1] + '-' + m[2] + '-' + m[3] + ' ' + m[4] + ':' + m[5] + ':' + m[6] + ' (UTC' + utc + ')';
      var t = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]) - st.uptime * 1000).toISOString();
      startText = t.slice(0, 10) + ' ' + t.slice(11, 19) + ' (UTC' + utc + ')';
    }
    $('timeNow').textContent = nowText;
    fillKv('timeKv', [['Started', startText], ['Uptime', fmtUptime(st.uptime)]]);

    var list = $('svcList');
    list.textContent = '';
    [
      ['MQTT', mqttText(), mqttOff() ? 'disabled' : st.mqtt === 'connected' ? 'success' : 'error'],
      ['Home Assistant', mqttOff() ? mqttText() : (st.haDiscovery ? 'Discovery on' : 'Discovery off'), !mqttOff() && st.haDiscovery ? 'success' : 'disabled']
    ].forEach(function (s) {
      var row = el('div', 'sys-svc');
      row.appendChild(el('span', '', s[0]));
      row.appendChild(el('output', 'badge badge-' + s[2], s[1]));
      list.appendChild(row);
    });
  }

  // ---------- rendering: status ----------
  function renderStatus() {
    if (!st) return;
    document.title = st.hostname + ' - FingerprintDoorbell';
    renderCfgHero();
    $('brandName').textContent = st.hostname;
    renderInfo();
    $('brandVersion').textContent = 'Firmware ' + st.version;
    $('sysVersion2').textContent = st.version;
    $('updSensor').textContent = st.sensorConnected ? 'Connected' : 'Not found';
    $('footVersion').textContent = (/^\d/.test(String(st.version)) ? 'v' : '') + String(st.version).replace(/^v/i, '');
    $('btnLogout').hidden = !st.authEnabled;

    var title, cls, busy = false;
    if (!st.sensorConnected) { title = 'Sensor not found'; cls = 'state-bad'; }
    else if (st.mode === 'enroll') { title = 'Enrolling'; cls = 'state-warn'; busy = true; }
    else if (st.mode === 'maintenance') { title = 'Busy'; cls = 'state-warn'; busy = true; }
    else if (!st.pairingValid) { title = 'Pairing invalid'; cls = 'state-bad'; }
    else if (st.ignoreTouch) { title = 'Touch ignored'; cls = 'state-warn'; }
    else { title = 'Ready'; cls = 'state-ok'; }
    var h = $('heroTitle');
    h.textContent = title;
    h.className = 'dash-hero-value ' + cls;
    $('view-overview').classList.remove('is-syncing');

    var e = st.lastEvent, sub = 'Waiting for a finger.';
    if (!st.sensorConnected) sub = 'Check the wiring of the fingerprint sensor.';
    else if (!st.pairingValid) sub = 'Matches are not sent until the sensor is paired again (Setup).';
    else if (st.mode === 'enroll') sub = 'A new fingerprint is being enrolled.';
    else if (st.ignoreTouch) sub = 'The touch ring is ignored, only the bell button works.';
    $('heroSub').textContent = sub;

    var evText = 'No event yet', evTime = '';
    if (e && e.type === 'match') evText = (e.name || 'Finger #' + e.id) + ' recognized (confidence ' + e.confidence + ')';
    else if (e && e.type === 'ring') evText = 'Unknown finger rang the bell';
    else if (e && e.type === 'disabled') evText = 'Disabled fingerprint ' + (e.name || '#' + e.id) + ', treated as unknown';
    if (e && e.time) evTime = String(e.time).replace(/^\d{4}-\d{2}-\d{2}\s+/, '');
    $('tEvent').textContent = evText;
    $('tEventTime').textContent = evTime;
    $('tEventTime').hidden = !evTime;

    var disc = $('heroDisc'), ringText;
    disc.classList.toggle('busy', busy);
    if (cfg) {
      var ci, sq;
      if (!st.ringEnabled) { ci = cfg.gongOffColor; sq = cfg.gongOffSequence; ringText = 'Gong off'; }
      else if (st.ignoreTouch) { ci = cfg.ignoreColor; sq = cfg.ignoreSequence; ringText = 'Ignoring touch'; }
      else { ci = cfg.touchRingActiveColor; sq = cfg.touchRingActiveSequence; ringText = 'Ready'; }
      paintDisc(disc, ci, sq);
      var cn = COLORS[ci] ? COLORS[ci].n : '', sn = SEQS.filter(function (x) { return x.v === Number(sq); })[0];
      ringText += (cn || sn) ? ' - ' + [cn, sn ? sn.n.toLowerCase() : ''].filter(Boolean).join(', ') : '';
    }
    if (busy) ringText = title;
    $('heroRing').textContent = ringText || '--';

    setBadge('svcSensor', st.sensorConnected ? (st.pairingValid ? 'Paired' : 'Not paired') : 'Missing',
      st.sensorConnected && st.pairingValid ? 'success' : 'error');
    setBadge('svcMqtt', mqttText(), mqttOff() ? 'disabled' : st.mqtt === 'connected' ? 'success' : 'error');
    $('svcHaBox').hidden = mqttOff();
    setBadge('svcHa', st.haDiscovery ? 'Discovery on' : 'Discovery off', st.haDiscovery ? 'success' : 'disabled');

    $('swIgnore').checked = st.ignoreTouch;
    $('swRing').checked = st.ringEnabled;

    $('tFingers').textContent = String(st.fingerCount);
    $('tFingers').appendChild(el('small', 'stat-of', '/ 200'));
    updateFingerHeader();
    $('tUptime').textContent = fmtUptime(st.uptime);
    $('tIp').textContent = st.ip;
    renderBars('#tRssiSvg .bar', st.rssi, 'tRssi');

    $('sysPairing').textContent = st.pairingValid ? 'Paired with this sensor.' : 'Pairing invalid. Pair the sensor again.';

    if (st.log) setLog(st.log);
    Array.prototype.forEach.call(document.querySelectorAll('.wk-now'), positionNow);
    writeFavicon(!st.sensorConnected || !st.pairingValid ? 'bad' : (st.mqtt !== 'connected' && !mqttOff()) ? 'warn' : 'ok');
    checkUpdate(false);
  }

  function setLog(lines) {
    logLines = lines;
    var box = $('log');
    box.textContent = '';
    var shown = lines.filter(function (l) { return l; }).reverse();
    if (!shown.length) { box.appendChild(el('span', 'dash-log-empty', 'No messages yet')); return; }
    shown.forEach(function (line) {
      var m = /^\[(.*?)\]:\s?(.*)$/.exec(line);
      var msg = m ? m[2] : line;
      var lvl = /error|fail|invalid|not found|missing/i.test(msg) ? 'ERR' : /warn|no match|unknown|disabled|ignor|offline|lost/i.test(msg) ? 'WRN' : 'INF';
      var row = el('div', 'dash-log-line lvl-' + lvl);
      row.appendChild(el('span', 'dash-log-ts', m ? m[1].replace(/^\d{4}-\d{2}-\d{2}\s+/, '') : ''));
      row.appendChild(el('span', 'dash-log-lvl', lvl));
      row.appendChild(el('span', 'dash-log-msg', msg));
      box.appendChild(row);
    });
    if (enroll) updateEnroll();
  }

  // ---------- rendering: fingerprints ----------
  // names like "Christopher (Daumen rechts) #Garage": name bold, finger italic, action as colored badge
  var ACTION_CLASSES = { 'haustür': 'act-door', 'haustuer': 'act-door', 'garage': 'act-garage', 'reinigung': 'act-clean', 'front door': 'act-door', 'cleaning': 'act-clean' };

  // "Name (Finger) #Action" -> parts, otherwise null
  function parseFingerName(name) {
    var m = /^(.+?)\s*\(([^()]+)\)\s*#(.+)$/.exec(name || '');
    if (!m) return null;
    var action = m[3].trim();
    return { name: m[1].trim(), finger: m[2].trim(), action: action, cls: ACTION_CLASSES[action.toLowerCase()] || 'act-other' };
  }

  // structured names ("Name (Finger) #Action") are shortened to the name in small places
  function shortName(name) {
    var p = parseFingerName(name);
    return p ? p.name : name;
  }

  function icon(id) {
    var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    var use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
    use.setAttribute('href', '#' + id);
    svg.appendChild(use);
    return svg;
  }

  function iconButton(id, label, cls, onclick, withText) {
    var b = el('button', 'button sm ' + cls);
    b.type = 'button';
    b.title = label;
    b.setAttribute('aria-label', label);
    b.appendChild(icon(id));
    if (withText) b.appendChild(document.createTextNode(label));
    b.onclick = onclick;
    return b;
  }

  // ---------- fingerprint on/off and time window ----------
  var DAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function fmtMinutes(m) { return pad2(Math.floor(m / 60)) + ':' + pad2(m % 60); }
  function parseMinutes(v) { var m = /^(\d{1,2}):(\d{2})/.exec(v || ''); return m ? Math.min(1439, parseInt(m[1], 10) * 60 + parseInt(m[2], 10)) : 0; }

  function describeDays(mask) {
    if (mask === 127) return 'Every day';
    if (mask === 31) return 'Mon-Fri';
    if (mask === 96) return 'Sat-Sun';
    var out = [];
    DAY_NAMES.forEach(function (n, i) { if (mask & (1 << i)) out.push(n); });
    return out.length ? out.join(', ') : 'No day selected';
  }

  function describeWindows(f) {
    return (f.windows || []).map(function (w) {
      return describeDays(w.days) + ' ' + (w.allDay ? 'all day' : fmtMinutes(w.from) + '-' + fmtMinutes(w.to));
    });
  }

  function setPolicy(f, params) {
    var q = '/api/finger/policy?id=' + f.id;
    Object.keys(params).forEach(function (k) { q += '&' + k + '=' + encodeURIComponent(params[k]); });
    return getJson(q).then(function (list) { fingers = normalizeFingers(list); renderFingers(); });
  }

  var MAX_WINDOWS = 4;
  var sch = null;            // {f, rules: [{days, from, to, allDay}]}
  var schInit = false;

  // custom hour/minute picker instead of the browser's native time popup
  function closeTimePicker() { $('timePop').hidden = true; }

  function openTimePicker(anchor, cur, onPick) {
    var pop = $('timePop');
    pop.textContent = '';

    function section(title, cls) {
      var wrap = el('div', 'tp-sec');
      wrap.appendChild(el('div', 'tp-title', title));
      var grid = el('div', 'tp-grid ' + cls);
      wrap.appendChild(grid);
      pop.appendChild(wrap);
      return grid;
    }
    function apply(h, m, close) {
      cur = h * 60 + m;
      onPick(cur);
      if (close) closeTimePicker(); else openTimePicker(anchor, cur, onPick);
    }
    var hGrid = section('Hour', 'hours');
    for (var h = 0; h < 24; h++) (function (hh) {
      var b = el('button', hh === Math.floor(cur / 60) ? 'on' : '', pad2(hh));
      b.type = 'button';
      b.onclick = function () { apply(hh, cur % 60, false); };
      hGrid.appendChild(b);
    })(h);
    var mGrid = section('Minute', 'mins');
    var mins = [];
    for (var m = 0; m < 60; m += 5) mins.push(m);
    if (mins.indexOf(cur % 60) < 0) { mins.push(cur % 60); mins.sort(function (x, y) { return x - y; }); }
    mins.forEach(function (mm) {
      var b = el('button', mm === cur % 60 ? 'on' : '', pad2(mm));
      b.type = 'button';
      b.onclick = function () { apply(Math.floor(cur / 60), mm, true); };
      mGrid.appendChild(b);
    });

    // fixed position: the rule list scrolls, the popover must not be clipped by it
    pop.hidden = false;
    var r = anchor.getBoundingClientRect();
    var left = Math.min(Math.max(8, r.left), window.innerWidth - pop.offsetWidth - 8);
    var top = r.bottom + 8;
    if (top + pop.offsetHeight > window.innerHeight - 8) top = Math.max(8, r.top - pop.offsetHeight - 8);
    pop.style.left = left + 'px';
    pop.style.top = top + 'px';
  }

  function durationText(r) {
    if (r.allDay) return '24 h';
    if (r.from === r.to) return 'Invalid';
    var len = r.to > r.from ? r.to - r.from : 1440 - r.from + r.to;
    return Math.floor(len / 60) + ' h' + (len % 60 ? ' ' + (len % 60) + ' min' : '') + (r.to < r.from ? ' · overnight' : '');
  }

  // one row per weekday: where the windows put the fingerprint into "active"
  function renderWeek() { drawWeek($('schWeek'), sch.rules); }

  // red marker at the current device time inside a week overview
  function positionNow(node) {
    if (!st || !st.clock) { node.hidden = true; return; }
    node.hidden = false;
    node.style.left = 'calc(30px + (100% - 30px) * ' + (st.clock.min / 1440) + ')';
    node.firstChild.textContent = fmtMinutes(st.clock.min);
  }

  function drawWeek(box, rules) {
    box.textContent = '';
    box.classList.add('wk-box');
    DAY_NAMES.forEach(function (n, k) {
      var row = el('div', 'wk-row' + (st && st.clock && st.clock.day === k ? ' today' : ''));
      row.appendChild(el('b', '', n.slice(0, 2)));
      var track = el('div', 'wk-track');
      var prev = (k + 6) % 7;
      function seg(a, b) {
        if (b <= a) return;
        var i = el('i');
        i.style.left = (a / 14.4) + '%';
        i.style.width = ((b - a) / 14.4) + '%';
        track.appendChild(i);
      }
      rules.forEach(function (r) {
        var today = r.days & (1 << k), yesterday = r.days & (1 << prev);
        if (r.allDay) { if (today) seg(0, 1440); return; }
        if (r.from === r.to) return;
        if (r.from < r.to) { if (today) seg(r.from, r.to); }
        else { if (today) seg(r.from, 1440); if (yesterday) seg(0, r.to); }
      });
      row.appendChild(track);
      box.appendChild(row);
    });
    var now = el('div', 'wk-now');
    now.appendChild(el('span', ''));
    box.appendChild(now);
    positionNow(now);
  }

  function renderRules() {
    var host = $('schRules');
    host.textContent = '';
    closeTimePicker();
    sch.rules.forEach(function (r, idx) {
      var card = el('div', 'rule');
      var head = el('div', 'rule-head');
      head.appendChild(el('span', 'rule-title', 'Window ' + (idx + 1)));
      var dur = el('span', 'dur-pill');
      function setDur() { dur.textContent = durationText(r); dur.classList.toggle('bad', !r.allDay && r.from === r.to); }
      head.appendChild(dur);
      if (sch.rules.length > 1) {
        var del = el('button', 'icon-only');
        del.type = 'button';
        del.title = 'Remove window';
        del.setAttribute('aria-label', 'Remove window');
        del.appendChild(icon('i-trash'));
        del.onclick = function () { sch.rules.splice(idx, 1); renderRules(); renderWeek(); };
        head.appendChild(del);
      }
      card.appendChild(head);

      var days = el('div', 'day-seg');
      DAY_NAMES.forEach(function (n, k) {
        var b = el('button', r.days & (1 << k) ? 'on' : '', n.slice(0, 2));
        b.type = 'button';
        b.title = n;
        b.onclick = function () { r.days ^= (1 << k); b.classList.toggle('on'); renderWeek(); };
        days.appendChild(b);
      });
      card.appendChild(days);

      var times = el('div', 'rule-times');
      function timeBox(label, key) {
        var box = el('div', 'time-box');
        box.appendChild(el('span', '', label));
        var btn = el('button', 'time-val', fmtMinutes(r[key]));
        btn.type = 'button';
        btn.onclick = function (e) {
          e.stopPropagation();
          openTimePicker(box, r[key], function (v) { r[key] = v; btn.textContent = fmtMinutes(v); setDur(); renderWeek(); });
        };
        box.appendChild(btn);
        return box;
      }
      var from = timeBox('From', 'from'), to = timeBox('To', 'to');
      var arrow = el('span', 'time-arrow', '→');
      var allDay = el('label', 'allday');
      var cb = el('input');
      cb.type = 'checkbox';
      cb.checked = !!r.allDay;
      var track = el('span', 'switch sm');
      track.appendChild(cb);
      track.appendChild(el('span', 'track'));
      allDay.appendChild(track);
      allDay.appendChild(el('span', '', 'All day'));
      function syncAllDay() { from.hidden = to.hidden = arrow.hidden = !!r.allDay; setDur(); }
      cb.onchange = function () { r.allDay = cb.checked; syncAllDay(); renderWeek(); };
      times.appendChild(from);
      times.appendChild(arrow);
      times.appendChild(to);
      times.appendChild(allDay);
      card.appendChild(times);
      syncAllDay();
      host.appendChild(card);
    });
    $('btnAddWindow').hidden = sch.rules.length >= MAX_WINDOWS;
  }

  // hover preview of the weekly schedule on the fingerprint cards
  var weekTip = null;
  function showWeekTip(anchor, f) {
    if (!weekTip) {
      weekTip = el('div', 'week-tip');
      weekTip.hidden = true;
      document.body.appendChild(weekTip);
    }
    weekTip.textContent = '';
    weekTip.appendChild(el('div', 'wt-title', 'Weekly schedule · ' + (f.active === false ? 'inactive now' : 'active now')));
    var grid = el('div');
    weekTip.appendChild(grid);
    drawWeek(grid, f.windows || []);
    var scale = el('div', 'wk-scale');
    ['0', '6', '12', '18', '24'].forEach(function (t) { scale.appendChild(el('span', '', t)); });
    weekTip.appendChild(scale);
    weekTip.hidden = false;
    var r = anchor.getBoundingClientRect();
    var left = Math.min(Math.max(8, r.left), window.innerWidth - weekTip.offsetWidth - 8);
    var top = r.bottom + 8;
    if (top + weekTip.offsetHeight > window.innerHeight - 8) top = Math.max(8, r.top - weekTip.offsetHeight - 8);
    weekTip.style.left = left + 'px';
    weekTip.style.top = top + 'px';
  }
  function hideWeekTip() { if (weekTip) weekTip.hidden = true; }

  function openSchedule(f) {
    hideWeekTip();
    if (!schInit) {
      schInit = true;
      document.addEventListener('mousedown', function (e) {
        var pop = $('timePop');
        if (!pop.hidden && !pop.contains(e.target) && !e.target.classList.contains('time-val')) closeTimePicker();
      });
      $('dlgSchedule').addEventListener('cancel', function (e) {
        if (!$('timePop').hidden) { e.preventDefault(); closeTimePicker(); }
      });
      $('schOn').onchange = function () { $('schBody').classList.toggle('off', !this.checked); };
      $('btnAddWindow').onclick = function () {
        if (sch.rules.length >= MAX_WINDOWS) return;
        sch.rules.push({ days: 31, from: 480, to: 1080, allDay: false });
        renderRules();
        renderWeek();
      };
      $('btnScheduleOk').onclick = function () {
        var on = $('schOn').checked;
        if (on) {
          for (var i = 0; i < sch.rules.length; i++) {
            var r = sch.rules[i];
            if (!r.days) { toast('Window ' + (i + 1) + ': select at least one day', true); return; }
            if (!r.allDay && r.from === r.to) { toast('Window ' + (i + 1) + ': From and To must differ', true); return; }
          }
        }
        var w = sch.rules.map(function (r) { return [r.days, r.from, r.to, r.allDay ? 1 : 0].join(','); }).join(';');
        setPolicy(sch.f, { scheduled: on ? 1 : 0, w: w })
          .then(function () { $('dlgSchedule').close(); toast('Saved'); }).catch(fail);
      };
    }
    sch = { f: f, rules: (f.windows && f.windows.length ? f.windows : [{ days: 31, from: 480, to: 1080, allDay: false }]).map(function (w) {
      return { days: w.days, from: w.from, to: w.to, allDay: !!w.allDay };
    }) };
    $('schSlot').textContent = 'Slot #' + f.id + (f.name ? ' - ' + f.name : '');
    $('schOn').checked = !!f.scheduled;
    $('schBody').classList.toggle('off', !f.scheduled);
    renderRules();
    renderWeek();
    $('dlgSchedule').showModal();
  }

  function sensorTemplateCount() {
    return st && st.sensorConnected && st.sensor && typeof st.sensor.templates === 'number' ? st.sensor.templates : null;
  }

  function updateFingerHeader() {
    var tpl = sensorTemplateCount();
    $('btnImport').hidden = !(tpl !== null && tpl > fingers.length);
    if (($('fpSearch').value || '').trim()) return;
    var manualOff = fingers.filter(function (f) { return !f.scheduled && f.enabled === false; }).length;
    var plans = fingers.filter(function (f) { return f.scheduled; }).length;
    var sensorNote = (tpl !== null && tpl !== fingers.length) ? ' · ' + tpl + ' on sensor' : '';
    $('fpSub').textContent = fingers.length + ' of 200 slots used · ' + manualOff + ' manually disabled · ' + plans + ' schedule' + (plans === 1 ? '' : 's') + ' active' + sensorNote;
  }

  function renderFingers() {
    hideWeekTip();
    var grid = $('fingerGrid');
    grid.textContent = '';
    updateFingerHeader();
    if (!fingers.length) {
      var empty = el('div', 'card empty-state');
      var svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      svg.setAttribute('viewBox', '0 0 24 24');
      var use = document.createElementNS('http://www.w3.org/2000/svg', 'use');
      use.setAttribute('href', '#i-fp');
      svg.appendChild(use);
      empty.appendChild(svg);
      empty.appendChild(el('div', '', 'No fingerprints stored yet.'));
      grid.appendChild(empty);
      grid.style.display = 'block';
      return;
    }
    grid.style.display = '';
    var q = ($('fpSearch').value || '').trim().toLowerCase();
    var list = fingers.filter(function (f) {
      if (!q) return true;
      var state = f.scheduled ? (f.active === false ? 'inactive scheduled' : 'active scheduled') : (f.enabled === false ? 'disabled' : 'active');
      return ('#' + f.id + ' ' + (f.name || 'unnamed') + ' ' + state).toLowerCase().indexOf(q) >= 0;
    });
    if (q) $('fpSub').textContent = list.length + ' of ' + fingers.length + ' fingerprints match.';
    if (!list.length) {
      var none = el('div', 'card empty-state');
      none.appendChild(el('div', '', 'No fingerprint matches "' + $('fpSearch').value.trim() + '".'));
      grid.appendChild(none);
      grid.style.display = 'block';
      return;
    }
    list.forEach(function (f) {
      var info = parseFingerName(f.name);
      // with a schedule the schedule decides: the switch then only shows the current state
      var on = f.scheduled ? f.active !== false : f.enabled !== false;
      // greyed out like a manually disabled card whenever the fingerprint is currently inactive (switch or schedule)
      var card = el('div', 'card cfg fp-card ' + (on ? 'ok' : 'off') + (info ? ' ' + info.cls : ''));

      var head = el('div', 'card-header');
      var title = el('div', 'fp-title');
      title.appendChild(el('span', 'slot', '#' + f.id));
      title.appendChild(el('span', 'fp-name' + (f.name ? '' : ' unnamed'), info ? info.name : (f.name || 'unnamed')));
      head.appendChild(title);
      var sw = el('label', 'cfg-switch' + (f.scheduled ? ' locked' : ''));
      sw.title = f.scheduled ? 'Controlled by the schedule' : on ? 'Enabled - click to disable' : 'Disabled - click to enable';
      var cb = el('input');
      cb.type = 'checkbox';
      cb.checked = on;
      cb.disabled = !!f.scheduled;
      cb.setAttribute('aria-label', 'Fingerprint #' + f.id + ' enabled');
      cb.onchange = function () { setPolicy(f, { enabled: cb.checked ? 1 : 0 }).catch(function (e) { cb.checked = !cb.checked; fail(e); }); };
      sw.appendChild(cb);
      sw.appendChild(el('span'));
      head.appendChild(sw);

      var body = el('div', 'fp-body');
      var meta = el('div', 'fp-meta');
      if (info) {
        meta.appendChild(el('span', 'fn-action', info.action));
        meta.appendChild(el('span', 'fn-finger', info.finger));
      }
      // state badge: schedule (green active / amber inactive, hover shows the week) or manual on/off
      var badge;
      if (f.scheduled) {
        badge = el('button', 'badge fp-badge ' + (on ? 'badge-success' : 'badge-warning'), on ? 'Schedule: active' : 'Schedule: inactive');
        badge.type = 'button';
        badge.onmouseenter = function () { showWeekTip(badge, f); };
        badge.onmouseleave = hideWeekTip;
        badge.onclick = function () { openSchedule(f); };
      } else {
        badge = el('span', 'badge ' + (on ? 'badge-success' : 'badge-disabled'), on ? 'Active' : 'Disabled');
      }
      meta.appendChild(badge);
      body.appendChild(meta);

      var foot = el('div', 'fp-foot');
      var schBtn = iconButton('i-clock', 'Schedule', f.scheduled ? 'set' : '', function () { openSchedule(f); }, true);
      if (f.scheduled) {
        schBtn.removeAttribute('title');
        schBtn.onmouseenter = function () { showWeekTip(schBtn, f); };
        schBtn.onmouseleave = hideWeekTip;
      }
      foot.appendChild(schBtn);
      foot.appendChild(iconButton('i-edit', 'Rename', '', function () { openRename(f); }, true));
      foot.appendChild(el('span', 'sys-grow'));
      foot.appendChild(iconButton('i-trash', 'Delete', 'danger icon-btn', function () {
        confirmDialog('Delete fingerprint #' + f.id + '?', (f.name || 'This fingerprint') + ' will be removed from the sensor.', 'Delete', function () {
          action('/editFingerprints?selectedFingerprint=' + f.id + '&btnDelete=1').then(function () { toast('Deleted'); return loadFingers(); }).catch(fail);
        });
      }, false));

      card.appendChild(head);
      card.appendChild(body);
      card.appendChild(foot);
      grid.appendChild(card);
    });
  }

  function openRename(f) {
    $('rnSlot').textContent = 'Slot #' + f.id;
    $('rnName').value = f.name || '';
    $('btnRenameOk').onclick = function () {
      var name = $('rnName').value.trim();
      action('/editFingerprints?selectedFingerprint=' + f.id + '&btnRename=1&renameNewName=' + encodeURIComponent(name))
        .then(function () { $('dlgRename').close(); toast('Saved'); return loadFingers(); }).catch(fail);
    };
    $('dlgRename').showModal();
    $('rnName').focus();
  }

  // ---------- recover a fingerprint that is only on the sensor ----------
  function openImport() {
    $('btnImport').disabled = true;
    getJson('/api/finger/unregistered').then(function (ids) {
      $('btnImport').disabled = false;
      if (!ids || !ids.length) {
        toast('No fingerprints to recover found on the sensor', true);
        return;
      }
      var sel = $('impSlot');
      sel.textContent = '';
      ids.forEach(function (id) {
        var opt = el('option', '', '#' + id);
        opt.value = String(id);
        sel.appendChild(opt);
      });
      $('impName').value = '';
      $('dlgImport').showModal();
      $('impName').focus();
    }).catch(function (e) { $('btnImport').disabled = false; fail(e); });
  }

  function submitImport() {
    var slot = parseInt($('impSlot').value, 10);
    if (!(slot >= 1 && slot <= 200)) { toast('Select a valid slot', true); return; }
    var q = '/api/finger/add?id=' + slot + '&name=' + encodeURIComponent($('impName').value.trim());
    $('btnImportOk').disabled = true;
    fetch(tok(q), { cache: 'no-store' }).then(function (r) {
      if (!r.ok) return r.text().then(function (t) { throw new Error(t || 'HTTP ' + r.status); });
      return r.json();
    }).then(function (list) {
      $('btnImportOk').disabled = false;
      fingers = normalizeFingers(list);
      renderFingers();
      loadStatus();
      $('dlgImport').close();
      toast('Fingerprint recovered');
    }).catch(function (e) { $('btnImportOk').disabled = false; fail(e); });
  }

  // ---------- enrollment ----------
  var enIterations = 5;
  function buildIterSeg() {
    var seg = $('enIter');
    seg.textContent = '';
    for (var i = 1; i <= 5; i++) (function (n) {
      var b = el('button', n === enIterations ? 'on' : '', String(n));
      b.type = 'button';
      b.onclick = function () { enIterations = n; buildIterSeg(); };
      seg.appendChild(b);
    })(i);
  }

  function openEnroll() {
    var used = {};
    fingers.forEach(function (f) { used[f.id] = true; });
    var free = 1;
    while (used[free] && free < 200) free++;
    $('enSlot').value = free;
    $('enName').value = '';
    buildIterSeg();
    $('enrollForm').hidden = false;
    $('enrollProgress').hidden = true;
    $('dlgEnroll').showModal();
  }

  function startEnroll() {
    var slot = parseInt($('enSlot').value, 10);
    if (!(slot >= 1 && slot <= 200)) { toast('Slot must be between 1 and 200', true); return; }
    if (fingers.some(function (f) { return f.id === slot; }) && !window.confirm('Slot ' + slot + ' is already used. Replace this fingerprint?')) return;
    enroll = { iterations: enIterations, logBefore: logLines.slice(), started: Date.now() };
    $('enrollForm').hidden = true;
    $('enrollProgress').hidden = false;
    $('btnEnrollDone').hidden = true;
    $('enDisc').classList.add('busy');
    $('enTitle').textContent = 'Place your finger';
    $('enText').textContent = 'Starting enrollment...';
    renderSteps(0);
    var q = '/enroll?startEnrollment=1&newFingerprintId=' + slot + '&newFingerprintName=' + encodeURIComponent($('enName').value.trim()) + '&newFingerprintIteration=' + enIterations;
    action(q).catch(function (e) { enroll = null; $('dlgEnroll').close(); fail(e); });
  }

  function renderSteps(done) {
    var box = $('enSteps');
    box.textContent = '';
    for (var i = 1; i <= enroll.iterations; i++) box.appendChild(el('i', i <= done ? 'done' : i === done + 1 ? 'now' : ''));
  }

  function updateEnroll() {
    if (!enroll) return;
    var fresh = logLines.filter(function (l) { return l && enroll.logBefore.indexOf(l) < 0; });
    var last = fresh.length ? fresh[fresh.length - 1] : '';
    var text = last.replace(/^\[.*?\]:\s?/, '');
    var take = 0;
    fresh.forEach(function (l) { var m = /Take #(\d+)/.exec(l); if (m) take = Math.max(take, parseInt(m[1], 10)); });
    if (text) $('enText').textContent = text;
    if (take) renderSteps(Math.max(0, take - 1));
    var ok = fresh.some(function (l) { return l.indexOf('Enrollment successfull') >= 0; });
    var bad = fresh.some(function (l) { return l.indexOf('Enrollment failed') >= 0 || l.indexOf('Invalid') >= 0; });
    if (ok || bad) {
      enroll = null;
      $('enDisc').classList.remove('busy');
      $('enTitle').textContent = ok ? 'Fingerprint saved' : 'Enrollment failed';
      $('enText').textContent = text;
      if (ok) renderStepsAllDone();
      $('btnEnrollDone').hidden = false;
      loadFingers();
    }
  }

  function renderStepsAllDone() {
    var box = $('enSteps');
    Array.prototype.forEach.call(box.children, function (i) { i.className = 'done'; });
  }

  // ---------- rendering: LED ----------
  // one card per LED state; cfg keys for color/animation and the /api/led setting names
  var LED_SLOTS = [
    { id: 'Ready', title: 'Ready', sub: 'Idle, touch ring active.', color: 'touchRingActiveColor', colorApi: 'touchRingColor', seq: 'touchRingActiveSequence', seqApi: 'touchRingSequence' },
    { id: 'Scan', title: 'Finger detected', sub: 'While a finger is on the sensor.', color: 'scanColor', colorApi: 'scanColor', seq: 'scanSequence', seqApi: 'scanSequence' },
    { id: 'Match', title: 'Match', sub: 'Fingerprint was recognized.', color: 'matchColor', colorApi: 'matchColor', seq: 'matchSequence', seqApi: 'matchSequence' },
    { id: 'Ignore', title: 'Touch ring ignored', sub: 'Shown while "Ignore touch ring" is on.', color: 'ignoreColor', colorApi: 'ignoreColor', seq: 'ignoreSequence', seqApi: 'ignoreSequence' },
    { id: 'GongOff', title: 'Gong disabled', sub: 'Shown while the hardware gong is switched off (highest priority).', color: 'gongOffColor', colorApi: 'gongOffColor', seq: 'gongOffSequence', seqApi: 'gongOffSequence' }
  ];

  var SEQ_HINTS = { 4: 'Ring stays dark', 3: 'Steady light', 1: 'Slow fade in and out', 2: 'Flashes on and off' };

  function buildLed() {
    var host = $('ledCards');
    host.textContent = '';
    LED_SLOTS.forEach(function (slot) {
      var card = el('section', 'card cfg-card cfg led-card');
      var head = el('div', 'card-header');
      var ttl = el('div', 'led-title');
      ttl.appendChild(el('span', 'cfg-card-title', slot.title));
      ttl.appendChild(el('span', 'led-sub', slot.sub));
      head.appendChild(ttl);
      var disc = el('div', 'sensor-disc led-disc');
      disc.id = 'prev' + slot.id;
      disc.title = 'Preview';
      disc.setAttribute('data-seq', 3);
      disc.innerHTML = '<svg class="ring-svg" viewBox="0 0 100 100"><circle class="ring-track" cx="50" cy="50" r="42"/><circle class="ring-led" cx="50" cy="50" r="42"/></svg><svg class="fp"><use href="#i-fp"/></svg>';
      head.appendChild(disc);
      card.appendChild(head);

      var body = el('div', 'card-body cfg-body');
      var rc = el('div', 'cfg-row cfg-l0');
      var lc = el('div', 'cfg-label');
      lc.appendChild(el('span', '', 'Color'));
      rc.appendChild(lc);
      var cc = el('div', 'cfg-ctl');
      var box = el('div', 'swatches');
      box.setAttribute('data-led', slot.color);
      for (var i = 1; i <= 7; i++) (function (idx) {
        var b = el('button', 'swatch' + (idx > 3 ? ' legacy' : ''));
        b.type = 'button';
        b.style.setProperty('--c', COLORS[idx].h);
        b.title = COLORS[idx].n + (idx > 3 ? ' (newer sensors only)' : '');
        b.setAttribute('aria-label', COLORS[idx].n);
        b.setAttribute('data-v', idx);
        b.onclick = function () { setLed(slot.colorApi, idx); };
        box.appendChild(b);
      })(i);
      cc.appendChild(box);
      rc.appendChild(cc);
      body.appendChild(rc);

      var rs = el('div', 'cfg-row cfg-l0');
      var ls = el('div', 'cfg-label');
      ls.appendChild(el('span', '', 'Animation'));
      rs.appendChild(ls);
      var cs = el('div', 'cfg-ctl');
      var opts = el('div', 'cfg-opt-cards');
      opts.setAttribute('data-led', slot.seq);
      SEQS.forEach(function (sq) {
        var b = el('button', 'cfg-opt-card');
        b.type = 'button';
        b.setAttribute('data-v', sq.v);
        b.setAttribute('aria-label', sq.n);
        b.appendChild(el('b', '', sq.n));
        b.appendChild(el('span', '', SEQ_HINTS[sq.v]));
        b.onclick = function () { setLed(slot.seqApi, sq.v); };
        opts.appendChild(b);
      });
      cs.appendChild(opts);
      rs.appendChild(cs);
      body.appendChild(rs);

      card.appendChild(body);
      host.appendChild(card);
    });
  }
  function setLed(setting, value) {
    getJson('/api/led?setting=' + setting + '&value=' + value).then(function (c) { cfg = c; renderLed(); renderStatus(); toast('Saved'); }).catch(fail);
  }

  function renderLed() {
    if (!cfg) return;
    Array.prototype.forEach.call(document.querySelectorAll('#ledCards [data-led]'), function (box) {
      var cur = cfg[box.getAttribute('data-led')];
      Array.prototype.forEach.call(box.children, function (b) { var hit = parseInt(b.getAttribute('data-v'), 10) === cur; b.classList.toggle(box.classList.contains('cfg-opt-cards') ? 'cfg-on' : 'on', hit); b.setAttribute('aria-pressed', hit ? 'true' : 'false'); });
    });
    LED_SLOTS.forEach(function (slot) { paintDisc($('prev' + slot.id), cfg[slot.color], cfg[slot.seq]); });
    if (!ringTouched) setRing(cfg.ringDuration); // later changes belong to the user until saved or discarded
  }

  // ---------- connectivity form ----------
  // [id, kind]: v = text value, c = checkbox, d = select derived from other settings
  var FIELDS = [['mqttEnabled', 'c'], ['mqttServer', 'v'], ['mqttAuth', 'd'], ['mqttUsername', 'v'], ['mqttPassword', 'v'], ['mqttRootTopic', 'v'],
    ['ntpServer', 'v'], ['timezone', 'v'], ['haDiscovery', 'c'], ['haDiscoveryPrefix', 'v']];
  var NET_FIELDS = [['hostname', 'v'], ['ssid', 'v'], ['wifiPassword', 'v'], ['networkConfig', 'd'], ['ip', 'v'], ['subnet', 'v'], ['gateway', 'v'], ['dns', 'v'], ['txMode', 'd'], ['txPower', 'v'], ['txSleep', 'd']];
  var WEB_AUTH_FIELDS = [['webAuthEnabled', 'c'], ['webPassword', 'v']];
  var SWITCHES = ['mqttEnabled', 'haDiscovery', 'webAuthEnabled'];

  function savedValue(id) {
    if (id === 'mqttAuth') return cfg.mqttUsername ? '1' : '0';
    if (id === 'networkConfig') return cfg.staticIp ? '1' : '0';
    if (id === 'txMode') return cfg.txPower > 0 ? '1' : '0';
    if (id === 'txSleep') return cfg.modemSleep ? '1' : '0';
    if (id === 'txPower') return cfg.txPower > 0 ? cfg.txPower : 11;
    return cfg[id] === undefined ? '' : cfg[id];
  }

  function fillFields(list) {
    list.forEach(function (f) {
      var input = $(f[0]), v = savedValue(f[0]);
      if (f[1] === 'c') input.checked = !!v;
      else {
        if (input.tagName === 'SELECT' && v && !Array.prototype.some.call(input.options, function (o) { return o.value === v; }))
          input.appendChild(el('option', '', 'Custom: ' + v)).value = v;
        input.value = v;
      }
    });
  }

  function showTx() { $('txPowerOut').textContent = $('txPower').value + ' dBm'; }

  function fillForm() {
    fillFields(FIELDS);
    fillFields(NET_FIELDS);
    fillFields(WEB_AUTH_FIELDS);
    showTx();
    if (tzCombo) tzCombo.sync();
    syncSwitchText();
    applyVisibility();
    updateTopicHint();
    updateSaveBar();
  }

  // rows with data-show="a b" are visible while all their conditions hold (as the reference: an enable switch keeps the card visible)
  function applyVisibility() {
    var cond = {
      mqtt: $('mqttEnabled').checked,
      auth: $('mqttAuth').value === '1',
      ha: $('haDiscovery').checked,
      'static': $('networkConfig').value === '1',
      adv: $('txMode').value === '1',
      webauth: $('webAuthEnabled').checked
    };
    Array.prototype.forEach.call(document.querySelectorAll('#view-system-setup [data-show]'), function (row) {
      row.hidden = !row.getAttribute('data-show').split(' ').every(function (c) { return cond[c]; });
    });
  }

  // digits and dots only, max 4 octets of 0-255 (validateIpMasks of the reference)
  function ipMask(input) {
    input.setAttribute('maxlength', '15');
    input.setAttribute('autocomplete', 'off');
    input.addEventListener('input', function () {
      input.value = input.value.replace(/[^0-9.]/g, '').split('.').slice(0, 4).map(function (octet) {
        var o = octet.slice(0, 3);
        return parseInt(o, 10) > 255 ? '255' : o;
      }).join('.');
    });
    input.addEventListener('keydown', function (e) {
      if (e.key !== 'Backspace') return;
      var pos = input.selectionStart;
      if (pos === input.selectionEnd && pos > 0 && input.value[pos - 1] === '.') {
        e.preventDefault();
        input.value = input.value.slice(0, pos - 1) + input.value.slice(pos);
        input.setSelectionRange(pos - 1, pos - 1);
      }
    });
  }

  function validIp(v) { return /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.test(v) && v.split('.').every(function (o) { return +o <= 255; }); }

  // ---------- Wi-Fi scan (reference: signalBars, signalIcon, cleanNetworks, runScan, pickSsid) ----------
  var scanToken = 0;
  function signalBars(rssi) { return rssi >= -55 ? 4 : rssi >= -67 ? 3 : rssi >= -78 ? 2 : rssi >= -85 ? 1 : 0; }

  function signalIcon(bars, secured) {
    var svgNs = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(svgNs, 'svg');
    svg.setAttribute('viewBox', '0 0 40 16');
    svg.setAttribute('class', 'cfg-scan-icon');
    svg.setAttribute('aria-hidden', 'true');
    function add(tag, attrs, cls) {
      var e = document.createElementNS(svgNs, tag);
      Object.keys(attrs).forEach(function (k) { e.setAttribute(k, attrs[k]); });
      if (cls) e.setAttribute('class', cls);
      svg.appendChild(e);
    }
    if (secured) {
      add('rect', { x: 0, y: 7, width: 9, height: 8, rx: 1.5 }, 'cfg-scan-lock');
      add('path', { d: 'M2 7V5a2.5 2.5 0 0 1 5 0v2', fill: 'none', 'stroke-width': 1.5 }, 'cfg-scan-lock');
    }
    for (var i = 0; i < 4; i++)
      add('rect', { x: 15 + i * 6.5, y: 15 - (i + 1) * 3.5, width: 4.5, height: (i + 1) * 3.5, rx: 1 }, i < bars ? 'cfg-scan-bar on' : 'cfg-scan-bar');
    return svg;
  }

  // visible networks only, one entry per SSID (the strongest), strongest first
  function cleanNetworks(networks) {
    var best = {};
    networks.forEach(function (n) {
      var ssid = String(n.ssid == null ? '' : n.ssid).trim();
      if (!ssid) return; // hidden network without name
      if (!best[ssid] || n.rssi > best[ssid].rssi) best[ssid] = { ssid: ssid, rssi: n.rssi, channel: n.channel, authmode: n.authmode };
    });
    return Object.keys(best).map(function (k) { return best[k]; }).sort(function (x, y) { return y.rssi - x.rssi; });
  }

  // the device scans asynchronously: poll until the result is there (max ~15 s)
  function wlanScan() {
    var tries = 0;
    return new Promise(function (resolve, reject) {
      (function poll() {
        getJson('/api/wifi/scan').then(function (r) {
          if (!r.running) resolve(r.networks || []);
          else if (++tries > 30) reject(new Error('scan timeout'));
          else setTimeout(poll, 500);
        }).catch(reject);
      })();
    });
  }

  function runScan() {
    var list = $('scanList');
    var token = ++scanToken;
    $('btnRunScan').disabled = true;
    list.replaceChildren(el('div', 'cfg-scan-empty', 'Scanning ...'));
    wlanScan().catch(function () { return []; }).then(function (networks) {
      if (token !== scanToken) return;
      $('btnRunScan').disabled = false;
      list.replaceChildren();
      var visible = cleanNetworks(networks);
      if (!visible.length) { list.appendChild(el('div', 'cfg-scan-empty', 'No networks found')); return; }
      var current = $('ssid').value.trim();
      visible.forEach(function (n) {
        // SSIDs come from the air: textContent only
        var row = el('button', 'cfg-scan-item');
        row.type = 'button';
        var text = el('span', 'cfg-scan-text');
        var name = el('span', 'cfg-scan-ssid', n.ssid);
        if (n.ssid === current) name.appendChild(el('span', 'cfg-scan-current', 'current'));
        var secured = n.authmode !== 'OPEN';
        text.append(name, el('span', 'cfg-scan-meta', 'Channel ' + n.channel + ' \u00b7 ' + n.rssi + ' dBm \u00b7 ' + (secured ? n.authmode : 'Open')));
        row.append(text, signalIcon(signalBars(n.rssi), secured));
        row.onclick = function () { pickSsid(n.ssid); };
        list.appendChild(row);
      });
    });
  }

  function pickSsid(ssid) {
    $('dlgScan').close();
    $('ssid').value = ssid;
    $('ssid').dispatchEvent(new Event('input', { bubbles: true }));
  }

  // ---------- setup: section navigation, hero, combo ----------
  function syncSwitchText() { SWITCHES.forEach(function (id) { $(id + 'Text').textContent = $(id).checked ? 'On' : 'Off'; }); }

  var tzCombo = null;

  function showSection(id) {
    var btns = document.querySelectorAll('#cfgNav button');
    var known = Array.prototype.some.call(btns, function (b) { return b.getAttribute('data-section') === id; });
    if (!known) id = 'general';
    try { sessionStorage.setItem('cfgSection', id); } catch (e) { /* ignore */ }
    Array.prototype.forEach.call(btns, function (b) { b.classList.toggle('cfg-active', b.getAttribute('data-section') === id); });
    Array.prototype.forEach.call(document.querySelectorAll('#view-system-setup .cfg-panel'), function (p) { p.hidden = p.getAttribute('data-section') !== id; });
  }

  function renderCfgHero() {
    if (!st) return;
    fillChips('cfgChips', [['Hostname', st.hostname], ['IP address', st.ip], ['Firmware', st.version]]);
  }

  function createCombo(select) {
    var combo = el('div', 'theme-combo is-wide');
    var btn = el('button', 'theme-combo-btn');
    btn.type = 'button';
    btn.setAttribute('aria-haspopup', 'listbox');
    btn.setAttribute('aria-expanded', 'false');
    var list = el('ul', 'theme-combo-list');
    list.setAttribute('role', 'listbox');
    list.hidden = true;
    combo.append(btn, list);
    var active = -1;
    function close() { list.hidden = true; btn.setAttribute('aria-expanded', 'false'); }
    function mark(i) {
      active = i;
      Array.prototype.forEach.call(list.children, function (li, k) { li.classList.toggle('active', k === i); });
    }
    function open() { list.hidden = false; btn.setAttribute('aria-expanded', 'true'); mark(select.selectedIndex); }
    function pick(i) {
      select.selectedIndex = i;
      select.dispatchEvent(new Event('input', { bubbles: true }));
      close();
      btn.focus();
      sync();
    }
    function sync() {
      var cur = select.options[select.selectedIndex];
      var name = el('span', 'theme-opt');
      name.appendChild(el('span', 'theme-opt-name', cur ? cur.textContent : ''));
      btn.replaceChildren(name, el('span', 'theme-combo-chev', '\u25BE'));
      list.replaceChildren();
      Array.prototype.forEach.call(select.options, function (o, i) {
        var li = el('li', 'theme-combo-item' + (i === select.selectedIndex ? ' selected' : ''));
        li.setAttribute('role', 'option');
        li.setAttribute('aria-selected', String(i === select.selectedIndex));
        var w = el('span', 'theme-opt');
        w.appendChild(el('span', 'theme-opt-name', o.textContent));
        li.appendChild(w);
        li.onclick = function () { pick(i); };
        li.onpointermove = function () { mark(i); };
        list.appendChild(li);
      });
    }
    btn.onclick = function () { if (list.hidden) open(); else close(); };
    btn.onkeydown = function (e) {
      var n = select.options.length;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (list.hidden) open(); else mark((active + (e.key === 'ArrowDown' ? 1 : n - 1)) % n);
      } else if ((e.key === 'Enter' || e.key === ' ') && !list.hidden) {
        e.preventDefault();
        pick(active);
      } else if (e.key === 'Escape' && !list.hidden) {
        e.stopPropagation();
        close();
      }
    };
    document.addEventListener('pointerdown', function (e) { if (!combo.contains(e.target)) close(); });
    select.hidden = true;
    select.parentNode.insertBefore(combo, select);
    return { sync: sync };
  }
  function fieldsDirty(list) {
    if (!cfg) return false;
    return list.some(function (f) {
      var input = $(f[0]);
      return f[1] === 'c' ? input.checked !== !!savedValue(f[0]) : input.value !== String(savedValue(f[0]));
    });
  }
  function networkDirty() { return fieldsDirty(NET_FIELDS); }
  function settingsDirty() { return fieldsDirty(FIELDS) || networkDirty(); }
  function webAuthDirty() { return fieldsDirty(WEB_AUTH_FIELDS); }

  // the slider moves in steps of 25 ms, a stored value in between would look changed without the user touching it
  var ringTouched = false;
  function showRing() { $('ringDurationOut').textContent = $('ringDuration').value + ' ms'; }
  function setRing(v) { $('ringDuration').value = v; ringTouched = false; showRing(); }

  function ringDirty() {
    if (!cfg || !ringTouched) return false;
    var d = parseInt($('ringDuration').value, 10);
    return !isNaN(d) && d !== cfg.ringDuration;
  }

  function formDirty() { return settingsDirty() || ringDirty() || webAuthDirty(); }

  // one save bar for Connectivity and System: changes that need a restart say so, the ring duration applies immediately
  function updateSaveBar(view) {
    view = view || location.hash.replace('#', '');
    if (view.indexOf('system/setup/') === 0) view = 'system/setup';
    view = ALIASES[view] || view;
    $('savebar').hidden = !(view === 'system-setup' && formDirty());
    $('btnSaveAll').textContent = settingsDirty() ? 'Save & restart' : 'Save';
  }

  function updateTopicHint() {
    var r = $('mqttRootTopic').value || '...';
    $('topicHint').textContent = 'Topics: ' + r + '/ring, matchName, matchId, matchConfidence, connection, uptime, ... (commands: ' + r + '/ignoreTouchRing, ringEnabled, reboot)';
  }

  function saveAll() {
    var sd = settingsDirty(), rd = ringDirty(), wd = webAuthDirty();
    var d = parseInt($('ringDuration').value, 10);
    if (rd && !(d >= 50 && d <= 5000)) { toast('Duration must be 50-5000 ms', true); return; }
    var webOn = $('webAuthEnabled').checked, webPw = $('webPassword').value;
    if (wd && webOn && !webPw) { toast('Password is required to enable protection', true); return; }
    var mqttOn = $('mqttEnabled').checked, basic = $('mqttAuth').value === '1', staticIp = $('networkConfig').value === '1';
    if (sd && mqttOn && (!$('mqttServer').value.trim() || !$('mqttRootTopic').value.trim())) { toast('URI and main topic are required', true); return; }
    if (sd && mqttOn && basic && !$('mqttUsername').value.trim()) { toast('Username is required for basic authentication', true); return; }
    var nd = networkDirty();
    if (nd && (!$('hostname').value.trim() || !$('ssid').value.trim())) { toast('Hostname and SSID are required', true); return; }
    if (nd && staticIp && !(validIp($('ip').value) && validIp($('subnet').value) && validIp($('gateway').value) && ($('dns').value === '' || validIp($('dns').value)))) {
      toast('Enter valid IP addresses', true); return;
    }
    var authSaved = wd ? fetch(tok('/api/auth/password'), {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: 'enabled=' + (webOn ? '1' : '0') + '&password=' + encodeURIComponent(webOn ? webPw : '')
    }).then(handleAuthStatus).then(function (r) {
      if (!r.ok) return r.json().catch(function () { return {}; }).then(function (j) { throw new Error(j.error || 'HTTP ' + r.status); });
    }) : Promise.resolve();
    authSaved.then(function () {
      return rd ? action('/ring?btnSaveRing=1&ringDuration=' + d + (st && st.ringEnabled ? '&ringEnabled=on' : '')) : Promise.resolve();
    }).then(function () {
      if (!sd) {
        toast('Saved');
        return Promise.all([getJson('/api/settings').then(function (c) { cfg = c; fillForm(); setRing(cfg.ringDuration); renderLed(); }), loadStatus()]);
      }
      var n = new URLSearchParams();
      if (nd) {
        n.set('hostname', $('hostname').value.trim());
        n.set('ssid', $('ssid').value.trim());
        n.set('password', $('wifiPassword').value);
        if (staticIp) n.set('staticIp', '1');
        n.set('ip', staticIp ? $('ip').value : '');
        n.set('subnet', staticIp ? $('subnet').value : '');
        n.set('gateway', staticIp ? $('gateway').value : '');
        n.set('dns', staticIp ? $('dns').value : '');
        n.set('txPower', $('txMode').value === '1' ? $('txPower').value : '0');
        n.set('modemSleep', $('txMode').value === '1' && $('txSleep').value === '1' ? '1' : '0');
        n.set('noReboot', '1');
      }
      var p = new URLSearchParams();
      p.set('btnSaveSettings', '1');
      if (mqttOn) p.set('mqttEnabled', '1');
      p.set('mqtt_server', $('mqttServer').value.trim());
      p.set('mqtt_username', basic ? $('mqttUsername').value : '');
      p.set('mqtt_password', basic ? $('mqttPassword').value : '');
      p.set('mqtt_rootTopic', $('mqttRootTopic').value.trim());
      p.set('ntpServer', $('ntpServer').value.trim());
      p.set('timezone', $('timezone').value);
      if ($('haDiscovery').checked) p.set('haDiscovery', '1');
      p.set('haDiscoveryPrefix', $('haDiscoveryPrefix').value.trim());
      return (nd ? action('/network?' + n.toString()) : Promise.resolve()).then(function () {
        return action('/settings?' + p.toString());
      }).then(function () { restartOverlay('Saving and restarting...'); });
    }).catch(fail);
  }

  // ---------- restart handling ----------
  function restartOverlay(title, noReload) {
    $('ovTitle').textContent = title;
    $('overlay').hidden = false;
    if (noReload) { $('ovText').textContent = 'Connect to the Wi-Fi "FingerprintDoorbell-Config" to set up the device again.'; return; }
    setTimeout(function wait() {
      fetch('/api/status', { cache: 'no-store' }).then(function (r) { if (r.ok || r.status === 401) location.reload(); else setTimeout(wait, 1500); }).catch(function () { setTimeout(wait, 1500); });
    }, 5000);
  }

  // ---------- data loading ----------
  // windows arrive compact as [days, from, to, allDay]
  function normalizeFingers(list) {
    list.forEach(function (f) {
      f.windows = (f.windows || []).map(function (a) { return { days: a[0], from: a[1], to: a[2], allDay: !!a[3] }; });
    });
    return list;
  }

  function loadFingers() { return getJson('/api/fingerprints').then(function (f) { fingers = normalizeFingers(f); renderFingers(); }); }
  function loadStatus() {
    return getJson('/api/status').then(function (s) { st = s; renderStatus(); }).catch(function () {});
  }

  // ---------- init ----------
  function init() {
    buildLed();
    setupUpload();
    window.addEventListener('hashchange', route);
    $('updateHint').onclick = function () { location.hash = '#system/update'; };
    $('burger').onclick = function () { setDrawer(!$('app').classList.contains('nav-open')); };
    $('railBackdrop').onclick = function () { setDrawer(false); };
    document.addEventListener('keydown', function (ev) { if (ev.key === 'Escape') setDrawer(false); });
    window.addEventListener('resize', function () { if (window.innerWidth > 860) setDrawer(false); });
    $('navSystemBtn').onclick = function () { setNavOpen(!$('navSystem').classList.contains('open')); };

    $('swIgnore').onchange = function () {
      getJson('/api/control?ignoreTouchRing=' + (this.checked ? 'on' : 'off')).then(function (s) { st = s; renderStatus(); }).catch(fail);
    };
    $('swRing').onchange = function () {
      getJson('/api/control?ringEnabled=' + (this.checked ? 'on' : 'off')).then(function (s) { st = s; renderStatus(); }).catch(fail);
    };
    // theme: auto follows the system, light/dark are remembered in this browser
    function applyTheme(t) {
      if (t !== 'light' && t !== 'dark') t = 'auto';
      var dark = t === 'dark' || (t === 'auto' && window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches);
      document.documentElement.classList.remove('light', 'dark');
      document.documentElement.classList.add(dark ? 'dark' : 'light');
      Array.prototype.forEach.call($('themeSeg').children, function (b) { b.classList.toggle('on', b.getAttribute('data-theme') === t); });
      return t;
    }
    var theme = 'auto';
    try { theme = localStorage.getItem('theme') || 'auto'; } catch (e) {}
    applyTheme(theme);
    Array.prototype.forEach.call($('themeSeg').children, function (b) {
      b.onclick = function () {
        var t = applyTheme(b.getAttribute('data-theme'));
        try { if (t === 'auto') localStorage.removeItem('theme'); else localStorage.setItem('theme', t); } catch (e) {}
      };
    });
    $('btnCheckUpdate').onclick = function () { checkUpdate(true); };
    $('fpSearch').oninput = function () { renderFingers(); };
    $('btnAdd').onclick = openEnroll;
    $('btnImport').onclick = openImport;
    $('btnImportOk').onclick = submitImport;
    $('btnEnrollStart').onclick = startEnroll;
    $('btnEnrollDone').onclick = function () { $('dlgEnroll').close(); };
    // closing the dialog (X, Esc, backdrop) while an enrollment is running cancels it on the device
    $('dlgEnroll').addEventListener('close', function () {
      if (!enroll) return;
      enroll = null;
      $('enDisc').classList.remove('busy');
      action('/api/enroll/cancel').then(function () { toast('Enrollment cancelled'); }).catch(fail);
    });
    Array.prototype.forEach.call(document.querySelectorAll('[data-close]'), function (b) {
      b.onclick = function () { b.closest('dialog').close(); };
    });

    tzCombo = createCombo($('timezone'));
    document.getElementById('timezone').addEventListener('input', function () { if (tzCombo) tzCombo.sync(); });
    Array.prototype.forEach.call(document.querySelectorAll('#cfgNav button'), function (b) {
      b.onclick = function () { location.hash = '#system/setup/' + b.getAttribute('data-section'); };
    });
    FIELDS.concat(NET_FIELDS, WEB_AUTH_FIELDS).forEach(function (f) {
      var ev = f[1] === 'v' ? 'input' : 'change';
      $(f[0]).addEventListener(ev, function () { syncSwitchText(); applyVisibility(); updateTopicHint(); updateSaveBar(); });
    });
    ['ip', 'subnet', 'gateway', 'dns'].forEach(function (id) { ipMask($(id)); });
    $('btnOpenScan').onclick = function () { $('dlgScan').showModal(); };
    $('btnRunScan').onclick = runScan;
    $('txPower').addEventListener('input', showTx);
    $('ringDuration').addEventListener('input', function () { ringTouched = true; showRing(); updateSaveBar(); });
    $('btnDiscard').onclick = function () { fillForm(); setRing(cfg.ringDuration); updateSaveBar(); };
    $('btnSaveAll').onclick = saveAll;
    ['btnShowPw', 'btnShowWifiPw', 'btnShowWebPw', 'btnShowLoginPw'].forEach(function (id) {
      $(id).onclick = function () {
        var pw = this.previousElementSibling;
        pw.type = pw.type === 'password' ? 'text' : 'password';
        this.textContent = pw.type === 'password' ? 'Show' : 'Hide';
      };
    });

    $('loginForm').onsubmit = function (e) {
      e.preventDefault();
      var pw = $('loginPassword').value;
      var err = $('loginError');
      err.hidden = true;
      $('btnLogin').disabled = true;
      fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'password=' + encodeURIComponent(pw)
      }).then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (j) { return { ok: r.ok, data: j }; });
      }).then(function (res) {
        $('btnLogin').disabled = false;
        if (!res.ok) {
          err.textContent = (res.data && res.data.error) || 'Wrong password';
          err.hidden = false;
          $('loginPassword').select();
          return;
        }
        loadAppData();
      }).catch(function () {
        $('btnLogin').disabled = false;
        err.textContent = 'Device not reachable';
        err.hidden = false;
      });
    };

    $('btnLogout').onclick = function () {
      fetch('/api/logout', { method: 'POST' }).catch(function () {}).then(function () {
        st = null;
        showLogin('');
      });
    };

    $('btnPair').onclick = function () {
      confirmDialog('Pair a new sensor?', 'Use this after replacing the fingerprint sensor. Only do this if you trust the sensor.', 'Pair', function () {
        action('/pairing?btnDoPairing=1').then(function () { toast('Pairing requested'); setTimeout(loadStatus, 800); }).catch(fail);
      });
    };
    $('btnReboot').onclick = function () {
      confirmDialog('Restart device?', 'The device is unavailable for a few seconds.', 'Restart', function () {
        action('/reboot').then(function () { restartOverlay('Restarting...'); }).catch(fail);
      });
    };
    $('btnDeleteAll').onclick = function () {
      confirmDialog('Delete all fingerprints?', 'This removes every fingerprint from the sensor.', 'Delete all', function () {
        action('/deleteAllFingerprints?btnDeleteAllFingerprints=1').then(function () { toast('Deleted'); return loadFingers(); }).catch(fail);
      });
    };
    $('btnFactory').onclick = function () {
      confirmDialog('Factory reset?', 'This deletes all fingerprints, your settings and the Wi-Fi configuration.', 'Reset everything', function () {
        action('/factoryReset?btnFactoryReset=1').then(function () { restartOverlay('Factory reset...', true); }).catch(fail);
      });
    };

    function loadAppData() {
      Promise.all([getJson('/api/settings'), getJson('/api/fingerprints'), getJson('/api/status')]).then(function (r) {
        loggedOut = false;
        $('loginScreen').hidden = true;
        $('app').hidden = false;
        cfg = r[0]; fingers = normalizeFingers(r[1]); st = r[2];
        fillForm(); renderLed(); renderFingers(); renderStatus(); route();
        connectEvents();
      }).catch(function (e) {
        if (e && e.auth) return;
        route();
        fail(new Error('device not reachable'));
      });
    }

    loadAppData();

    setInterval(function () { if (!document.hidden && !loggedOut) loadStatus(); }, 4000);
  }

  init();
})();
