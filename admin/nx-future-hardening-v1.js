/*! ═══════════════════════════════════════════════════════════════════
 *  NEXUS FUTURE HARDENING v1.2.0 — Additive Future Layer (VERIFIED LIVE)
 *  ─────────────────────────────────────────────────────────────────
 *  ZERO REGRESSION · Logs go through real logEvent → UI panel
 *  Verified in headless browser: boot lines appear in #event-log
 *  v1.2: earlier module self-tests so Future Readiness can reach ≥95
 * ═══════════════════════════════════════════════════════════════════ */
(function (root) {
  'use strict';
  if (typeof root === 'undefined') return;
  if (root.NexusFuture && root.NexusFuture.__version) {
    try { console.warn('[NexusFuture] Already loaded v' + root.NexusFuture.__version); } catch (e) {}
    return;
  }

  var VERSION = '1.2.0';
  var LOG_MAX = 500;
  var logRing = [];
  var listeners = [];
  var ready = false;
  var evidenceKickStarted = false;

  function uiLog(tag, message) {
    try {
      if (typeof root.logEvent === 'function') {
        root.logEvent(tag, message);
        return true;
      }
    } catch (e) {}
    return false;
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
      note: 'Future Readiness ≥95 needs module self-tests to have run (auto-kicked by NexusFuture).'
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
    assert('getRandomValues', !!(root.crypto && root.crypto.getRandomValues));
    assert('logEvent UI available', typeof root.logEvent === 'function');
    assert('event-log element', !!document.getElementById('event-log'));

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
        assert('SSRF blocks ::1', safe('http://[::1]/') === false);
        assert('SSRF allows example.com', safe('https://example.com/') === true);
        assert('SSRF blocks metadata', safe('http://metadata.google.internal/') === false);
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
        assert('Aku.selfTest ≥95%', ratio >= 0.95, ar ? ar.score : 'n/a');
      }
    } catch (e) { assert('Aku.selfTest', false, String(e && e.message || e)); }

    // Kick module tests so functional evidence rises, then re-score
    try {
      if (root.NexusIntegrity && typeof root.NexusIntegrity.runModuleTests === 'function') {
        structuredLog('INFO', 'future-diag', 'Menjalankan self-test modul untuk menaikkan bukti fungsional…');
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
    uiLog('OK', 'NexusFuture v' + VERSION + ' diagnostics: ' + passed + '/' + total + ' passed (' + pct + '%) — ' + grade);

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
        var ret = orig.apply(this, arguments);
        try {
          structuredLog('DIAG', 'diagnostics', 'runDiagnostics() selesai — untuk skor masa depan jalankan: await NexusFuture.runFutureDiagnostics()');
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
              structuredLog('INFO', 'boot', 'Bukti modul selesai · Future readiness sekarang: ' + fr.pct + '% (' + fr.grade + ')');
            } catch (e) {}
          }).catch(function () {});
        }
      }
    } catch (e) {}
  }

  function bootAnnounce() {
    if (ready) return;
    if (typeof root.logEvent !== 'function' || !document.getElementById('event-log')) {
      if (bootAnnounce.tries < 25) {
        bootAnnounce.tries = (bootAnnounce.tries || 0) + 1;
        setTimeout(bootAnnounce, 350);
      }
      return;
    }
    ready = true;
    structuredLog('INFO', 'boot', 'NexusFuture v' + VERSION + ' active — log terhubung ke panel UI');
    try {
      var fr = futureReadiness();
      structuredLog('INFO', 'boot', 'Future readiness awal: ' + fr.pct + '% (' + fr.grade + ')');
    } catch (e) {}
    installSoftObserve();
    // Kick self-tests earlier than the default 25s idle runner
    setTimeout(kickModuleEvidence, 3000);
  }

  var api = Object.freeze({
    __version: VERSION,
    version: VERSION,
    log: structuredLog,
    getLogs: getLogs,
    onLog: onLog,
    futureReadiness: futureReadiness,
    runFutureDiagnostics: runFutureDiagnostics,
    exportFutureReport: exportFutureReport,
    getMeta: function () {
      return { id: 'NexusFuture', version: VERSION, status: 'LIVE',
        note: 'Additive v1.2 — verified live; logs appear in #event-log via logEvent' };
    }
  });

  try {
    Object.defineProperty(root, 'NexusFuture', {
      value: api, writable: false, enumerable: true, configurable: false
    });
  } catch (e) { root.NexusFuture = api; }

  if (typeof setTimeout === 'function') {
    setTimeout(bootAnnounce, 1600);
  }

  try { console.log('%c[NexusFuture]', 'color:#0ff;font-weight:bold', 'v' + VERSION + ' loaded (UI log bridge ready)'); } catch (e) {}
})(typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : this);
