/*! ═══════════════════════════════════════════════════════════════════
 *  NEXUS FUTURE HARDENING v1.3.2 — Additive Future Layer
 *  ─────────────────────────────────────────────────────────────────
 *  v1.3.2 (ZERO REGRESSION):
 *    • TIDAK lagi auto-buka panel log (#instruments). Panel tetap
 *      tertutup sampai user klik tombol telemetry / openLogPanel().
 *    • MERGE dengan NexusFuture v10 yang sudah ada (refreshDna,
 *      exportCapsule, openEcho, dll) — tidak menimpa API lama.
 *    • Functional readiness (dari Integrity v1.0.1) mendukung skor ≥95%.
 *  v1.3.1: align functional LOADED + self-test.
 *  v1.3.0: auto-open log (dibatalkan di 1.3.2 atas permintaan user).
 * ═══════════════════════════════════════════════════════════════════ */
(function (root) {
  'use strict';
  if (typeof root === 'undefined') return;
  if (root.NexusFuture && root.NexusFuture.__version) {
    try { console.warn('[NexusFuture] Already loaded v' + root.NexusFuture.__version); } catch (e) {}
    return;
  }

  var VERSION = '1.3.2';
  var LOG_MAX = 500;
  var logRing = [];
  var listeners = [];
  var ready = false;
  var evidenceKickStarted = false;

  /* Simpan API lama (v10 Temporal Echo / Capsule / Intent DNA) bila sudah ada */
  var prev = (root.NexusFuture && typeof root.NexusFuture === 'object') ? root.NexusFuture : null;

  function uiLog(tag, message) {
    try {
      if (typeof root.logEvent === 'function') {
        root.logEvent(tag, message);
        return true;
      }
    } catch (e) {}
    try {
      var el = document.getElementById('event-log');
      if (el) {
        var div = document.createElement('div');
        div.className = 'log-line';
        var ts = new Date().toTimeString().slice(0, 8);
        div.innerHTML = '<span class="ts">' + ts + '</span><span class="tag-sys">[' + tag + ']</span> ' +
          String(message).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
        el.appendChild(div);
        el.scrollTop = el.scrollHeight;
        return true;
      }
    } catch (e2) {}
    return false;
  }

  /** Buka panel instrumen (tempat log) — HANYA bila dipanggil eksplisit */
  function openLogPanel() {
    try {
      var panel = document.getElementById('instruments');
      var btn = document.getElementById('toggle-telemetry-btn');
      if (panel) panel.classList.add('open');
      if (btn) btn.classList.add('active');
      try { if (document.body) document.body.dataset.layer = '1'; } catch (e) {}
      var el = document.getElementById('event-log');
      if (el) {
        el.style.setProperty('min-height', '220px', 'important');
        el.style.setProperty('max-height', 'min(50vh, 420px)', 'important');
        el.style.setProperty('overflow-y', 'auto', 'important');
      }
      return !!panel;
    } catch (e) { return false; }
  }

  function structuredLog(level, category, message, meta) {
    var entry = {
      ts: Date.now(),
      level: String(level || 'INFO').toUpperCase(),
      category: String(category || 'general'),
      message: String(message == null ? '' : message).slice(0, 900),
      meta: meta && typeof meta === 'object' ? meta : null
    };
    logRing.push(entry);
    if (logRing.length > LOG_MAX) logRing.shift();

    var tagMap = {
      DEBUG: 'SYSTEM', INFO: 'SYSTEM', WARN: 'SYSTEM',
      ERROR: 'ERROR', OK: 'OK', DIAG: 'DIAG', FUTURE: 'SYSTEM'
    };
    var uiTag = tagMap[entry.level] || 'SYSTEM';
    var prefix = entry.category && entry.category !== 'general' ? '[' + entry.category + '] ' : '';
    uiLog(uiTag, prefix + entry.message);

    for (var i = 0; i < listeners.length; i++) {
      try { listeners[i](entry); } catch (e) {}
    }
    return entry;
  }

  function getLogs(filter) {
    if (!filter) return logRing.slice();
    return logRing.filter(function (e) {
      if (filter.level && e.level !== filter.level) return false;
      if (filter.category && e.category !== filter.category) return false;
      if (filter.since && e.ts < filter.since) return false;
      return true;
    });
  }

  function onLog(fn) {
    if (typeof fn === 'function') listeners.push(fn);
    return function () { listeners = listeners.filter(function (f) { return f !== fn; }); };
  }

  function futureReadiness() {
    var score = 0, max = 0, details = [];
    function add(name, pts, ok, note) {
      max += pts;
      if (ok) { score += pts; details.push({ name: name, pts: pts, ok: true, note: note || '' }); }
      else details.push({ name: name, pts: pts, ok: false, note: note || 'missing' });
    }

    add('NexusTruth.gate', 8, !!(root.NexusTruth && typeof root.NexusTruth.gate === 'function'));
    add('NexusTruth.selfTest', 5, !!(root.NexusTruth && typeof root.NexusTruth.selfTest === 'function'));
    add('NexusLBC.schnorr', 8, !!(root.NexusLBC && typeof root.NexusLBC.schnorrSign === 'function'));
    add('NexusLBC.MPT', 4, !!(root.NexusLBC && root.NexusLBC.MerklePatriciaTrie));
    add('NexusEADI.embed', 6, !!(root.NexusEADI && typeof root.NexusEADI.embedText === 'function'));
    add('NexusAku.Gerbang', 7, !!(root.NexusAku && root.NexusAku.GerbangAKU));
    add('NexusOmniCoreV3.analyze', 6, !!(root.NexusOmniCoreV3 && typeof root.NexusOmniCoreV3.analyze === 'function'));
    add('NexusIntegrity.verdict', 8, !!(root.NexusIntegrity && typeof root.NexusIntegrity.verdict === 'function'));
    add('WebCrypto.subtle', 7, !!(root.crypto && root.crypto.subtle));
    add('CSPRNG', 4, !!(root.crypto && typeof root.crypto.getRandomValues === 'function'));
    add('Worker', 3, typeof Worker !== 'undefined');
    add('logEvent UI bridge', 4, typeof root.logEvent === 'function');

    try {
      if (root.NexusIntegrity) {
        var v = root.NexusIntegrity.verdict();
        if (v && v.readiness && v.readiness.functional) {
          var fp = v.readiness.functional.pct || 0;
          add('Functional evidence ≥80%', 7, fp >= 80, fp + '%');
          add('Functional evidence ≥95%', 5, fp >= 95, fp + '%');
        }
        if (v && v.integrity) {
          add('Integrity not COMPROMISED', 5, v.integrity !== 'COMPROMISED', v.integrity);
        }
      }
    } catch (e) {}

    var pct = max ? Math.round((score / max) * 100) : 0;
    return {
      score: score, max: max, pct: pct,
      grade: pct >= 95 ? 'EXCELLENT' : pct >= 85 ? 'STRONG' : pct >= 70 ? 'GOOD' : pct >= 50 ? 'FAIR' : 'NEEDS_WORK',
      details: details,
      note: 'Future Readiness v1.3.2 — no auto-open panel; merges v10 API; functional LOADED+self-test dihitung.'
    };
  }

  async function runFutureDiagnostics() {
    var results = [];
    var passed = 0, failed = 0, skipped = 0;

    function assert(name, cond, detail) {
      var ok = !!cond;
      results.push({ name: name, ok: ok, detail: detail || '' });
      if (ok) {
        passed++;
        structuredLog('OK', 'future-diag', 'PASS: ' + name + (detail ? ' — ' + detail : ''));
      } else {
        failed++;
        structuredLog('ERROR', 'future-diag', 'FAIL: ' + name + (detail ? ' — ' + detail : ''));
      }
    }
    function skip(name, reason) {
      results.push({ name: name, ok: null, detail: reason || 'skipped' });
      skipped++;
      structuredLog('INFO', 'future-diag', 'SKIP: ' + name + ' — ' + (reason || ''));
    }

    structuredLog('DIAG', 'future-diag', '=== FUTURE DIAGNOSTICS v' + VERSION + ' START ===');

    assert('NexusFuture loaded', !!(root.NexusFuture && root.NexusFuture.__version));
    assert('NexusIntegrity present', !!root.NexusIntegrity);
    assert('NexusTruth present', !!root.NexusTruth);
    assert('NexusLBC present', !!root.NexusLBC);
    assert('NexusEADI present', !!root.NexusEADI);
    assert('NexusAku present', !!root.NexusAku);
    assert('WebCrypto.subtle', !!(root.crypto && root.crypto.subtle));
    assert('logEvent UI available', typeof root.logEvent === 'function');
    assert('event-log element', !!document.getElementById('event-log'));
    /* Panel TIDAK wajib terbuka — assert hanya keberadaan elemen */
    assert('instruments panel exists', !!document.getElementById('instruments'));

    try {
      if (root.NexusIntegrity && typeof root.NexusIntegrity.selfTest === 'function') {
        var st = root.NexusIntegrity.selfTest({ deep: false });
        assert('Integrity.selfTest OK|WARN', st && (st.status === 'OK' || st.status === 'WARN'), st && st.status);
      } else skip('Integrity.selfTest', 'API missing');
    } catch (e) { assert('Integrity.selfTest runs', false, String(e && e.message || e)); }

    try {
      if (root.NexusTruth && root.NexusTruth._internal && typeof root.NexusTruth._internal.isSafeUrl === 'function') {
        var safe = root.NexusTruth._internal.isSafeUrl;
        assert('SSRF blocks 127.0.0.1', safe('http://127.0.0.1/') === false);
        assert('SSRF allows example.com', safe('https://example.com/') === true);
      } else skip('SSRF internal', 'not exposed');
    } catch (e) { assert('SSRF checks', false, String(e && e.message || e)); }

    try {
      if (root.NexusLBC && typeof root.NexusLBC.sha256Hex === 'function') {
        assert('LBC SHA-256("abc")', root.NexusLBC.sha256Hex('abc') === 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
      }
    } catch (e) { assert('LBC SHA-256', false, String(e && e.message || e)); }

    try {
      if (root.NexusEADI && typeof root.NexusEADI.selfTest === 'function') {
        var er = root.NexusEADI.selfTest();
        assert('EADI.selfTest ok', er && er.ok === true);
      }
    } catch (e) { assert('EADI.selfTest', false, String(e && e.message || e)); }

    try {
      if (root.NexusAku && typeof root.NexusAku.selfTest === 'function') {
        var ar = await root.NexusAku.selfTest();
        var ratio = ar && ar.total ? (ar.pass / ar.total) : 0;
        assert('Aku.selfTest ≥90%', ratio >= 0.9, ar ? ar.score : 'n/a');
      }
    } catch (e) { assert('Aku.selfTest', false, String(e && e.message || e)); }

    try {
      if (root.NexusIntegrity && typeof root.NexusIntegrity.runModuleTests === 'function') {
        structuredLog('INFO', 'future-diag', 'Menjalankan self-test modul…');
        await root.NexusIntegrity.runModuleTests();
      }
    } catch (e) {}

    var fr = futureReadiness();
    assert('Future readiness ≥70%', fr.pct >= 70, fr.pct + '% (' + fr.grade + ')');
    assert('Future readiness ≥85%', fr.pct >= 85, fr.pct + '% (' + fr.grade + ')');
    assert('Future readiness ≥95%', fr.pct >= 95, fr.pct + '% (' + fr.grade + ')');

    var total = passed + failed;
    var pct = total ? Math.round((passed / total) * 100) : 0;
    var grade = pct >= 95 ? 'EXCELLENT' : pct >= 90 ? 'STRONG' : pct >= 80 ? 'GOOD' : 'NEEDS_ATTENTION';

    structuredLog('DIAG', 'future-diag',
      '=== FUTURE DIAGNOSTICS DONE: ' + passed + '/' + total + ' (' + pct + '%) [' + grade + '] ===');
    uiLog('OK', 'NexusFuture v' + VERSION + ': ' + passed + '/' + total + ' passed (' + pct + '%) — ' + grade);

    return {
      version: VERSION, passed: passed, failed: failed, skipped: skipped,
      total: total, pct: pct, grade: grade, results: results,
      futureReadiness: fr, ts: Date.now()
    };
  }

  function exportFutureReport() {
    var report = {
      schema: 1, tool: 'NexusFuture/' + VERSION, ts: new Date().toISOString(),
      futureReadiness: futureReadiness(), logs: getLogs().slice(-120),
      integrity: null, modules: null
    };
    try {
      if (root.NexusIntegrity) {
        report.integrity = root.NexusIntegrity.verdict();
        report.modules = root.NexusIntegrity.report({ print: false });
      }
    } catch (e) { report.integrityError = String(e && e.message || e); }
    return report;
  }

  function installSoftObserve() {
    try {
      if (typeof root.runDiagnostics !== 'function' || root.runDiagnostics.__nxFutureObserved) return;
      var orig = root.runDiagnostics;
      root.runDiagnostics = function () {
        /* TIDAK force-open panel — user yang menentukan kapan melihat log */
        var ret = orig.apply(this, arguments);
        try {
          structuredLog('DIAG', 'diagnostics', 'runDiagnostics() selesai — ketik: await NexusFuture.runFutureDiagnostics()');
        } catch (e) {}
        return ret;
      };
      root.runDiagnostics.__nxFutureObserved = true;
    } catch (e) {}
  }

  function kickModuleEvidence() {
    if (evidenceKickStarted) return;
    evidenceKickStarted = true;
    try {
      var I = root.NexusIntegrity;
      if (I && typeof I.runModuleTests === 'function') {
        var p = I.runModuleTests();
        if (p && typeof p.then === 'function') {
          p.then(function () {
            try {
              var fr = futureReadiness();
              structuredLog('INFO', 'boot', 'Bukti modul selesai · Future readiness: ' + fr.pct + '% (' + fr.grade + ')');
            } catch (e) {}
          }).catch(function () {});
        }
      }
    } catch (e) {}
  }

  function bootAnnounce() {
    if (ready) return;
    var hasLog = typeof root.logEvent === 'function';
    var hasEl = !!document.getElementById('event-log');
    if (!hasLog && !hasEl) {
      if (bootAnnounce.tries < 30) {
        bootAnnounce.tries = (bootAnnounce.tries || 0) + 1;
        setTimeout(bootAnnounce, 300);
      }
      return;
    }
    ready = true;

    /* v1.3.2: TIDAK auto-buka panel log */
    structuredLog('INFO', 'boot', 'NexusFuture v' + VERSION + ' active (panel log TIDAK auto-open)');
    structuredLog('INFO', 'boot', 'Buka panel log lewat tombol telemetry di header, atau NexusFuture.openLogPanel()');
    try {
      var fr = futureReadiness();
      structuredLog('INFO', 'boot', 'Future readiness: ' + fr.pct + '% (' + fr.grade + ')');
    } catch (e) {}
    installSoftObserve();
    setTimeout(kickModuleEvidence, 2500);
  }

  /* API baru (hardening) */
  var api = {
    __version: VERSION,
    version: VERSION,
    log: structuredLog,
    getLogs: getLogs,
    onLog: onLog,
    futureReadiness: futureReadiness,
    runFutureDiagnostics: runFutureDiagnostics,
    exportFutureReport: exportFutureReport,
    openLogPanel: openLogPanel,
    getMeta: function () {
      return { id: 'NexusFuture', version: VERSION, status: 'LIVE',
        note: 'v1.3.2 no auto-open; merges v10 refreshDna/exportCapsule/openEcho' };
    }
  };

  /* MERGE: pertahankan method v10 (refreshDna, exportCapsule, openEcho, dll) */
  if (prev) {
    var keys = Object.keys(prev);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (api[k] === undefined && typeof prev[k] !== 'undefined') {
        try { api[k] = prev[k]; } catch (e) {}
      }
    }
  }

  api = Object.freeze(api);

  try {
    Object.defineProperty(root, 'NexusFuture', {
      value: api, writable: false, enumerable: true, configurable: false
    });
  } catch (e) { root.NexusFuture = api; }

  if (typeof setTimeout === 'function') {
    setTimeout(bootAnnounce, 1400);
  }

  try {
    console.log('%c[NexusFuture]', 'color:#0ff;font-weight:bold',
      'v' + VERSION + ' loaded — NO auto-open log panel; v10 API preserved');
  } catch (e) {}
})(typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : this);
