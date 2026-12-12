/*! ═══════════════════════════════════════════════════════════════════
 *  NEXUS SOVEREIGN SHIELD BRIDGE v1.1.0 — jembatan SovereignShield ↔ NEXUS
 *  Aditif, idempoten, non-breaking. Tidak menyentuh modul lain.
 *   • Membungkus SovereignShield (Worker zero-trust) sebagai NexusSovereignShield
 *   • Instance bersama (lazy) — Worker TIDAK dibuat saat boot, hanya saat dipakai
 *   • guard(): lewatkan data tak tepercaya (mis. postMessage) lewat batas isolasi
 *   • selfTest(): bukti fungsional untuk NexusIntegrity (runModuleTests)
 *   • Semua API publik tidak melempar sinkron; kegagalan → Promise ditolak/ok:false
 *   • v1.1.0: facts() (fakta terukur untuk Dewan), probeBreaker() (bukti circuit-breaker),
 *     report() (log mentah runtime untuk perintah "periksa SovereignShield")
 * ═══════════════════════════════════════════════════════════════════ */
(function (root) {
  'use strict';
  if (!root || root.NexusSovereignShield) return;

  var VERSION = '1.1.0';
  var SHIELD_REV = 'r2';
  var shared = null, sharedErr = null;

  function log(msg) {
    try { if (typeof root.logEvent === 'function') root.logEvent('INFO', '[SHIELD] ' + msg); } catch (e) {}
  }
  function available() {
    return typeof root.SovereignShield === 'function' && typeof root.SovereignShieldError === 'function' &&
      typeof root.Worker !== 'undefined' && typeof root.Blob !== 'undefined' &&
      !!(root.URL && typeof root.URL.createObjectURL === 'function');
  }
  function fail(code, msg) {
    var E = root.SovereignShieldError;
    var err = typeof E === 'function' ? new E(code, msg) : new Error(msg);
    if (!err.code) err.code = code;
    return Promise.reject(err);
  }
  function create(opts) { return new root.SovereignShield(opts || {}); }

  /* Instance bersama: dibuat saat dibutuhkan; bila mati/hancur dibuat ulang. */
  function get() {
    try {
      if (shared && shared.healthy) return shared;
      if (shared) { try { shared.destroy(); } catch (e) {} shared = null; }
      if (!available()) { sharedErr = 'runtime tidak mendukung Worker/Blob atau SovereignShield belum termuat'; return null; }
      shared = create({});
      sharedErr = null;
      log('boundary aktif (Worker terisolasi, batas payload 64 KiB)');
      return shared;
    } catch (e) {
      shared = null; sharedErr = String((e && e.message) || e);
      return null;
    }
  }

  function execute(action, payload) {
    var s = get();
    if (!s) return fail('TERMINATED', 'SovereignShield tidak tersedia: ' + (sharedErr || 'unknown'));
    try { return s.execute(action, payload); }
    catch (e) { return fail('PROTOCOL_VIOLATION', String((e && e.message) || e)); }
  }

  /* guard(action, payload, fn): payload divalidasi batas zero-trust; fn hanya
     dipanggil dengan data kanonik yang lolos. Fail-closed: tanpa lolos, fn tak jalan. */
  function guard(action, payload, fn) {
    return execute(action, payload).then(function (clean) {
      return { ok: true, data: clean, value: typeof fn === 'function' ? fn(clean) : undefined };
    }, function (err) {
      return { ok: false, code: (err && err.code) || 'ERROR', reason: String((err && err.message) || err) };
    });
  }

  function status() {
    return {
      available: available(),
      active: !!shared,
      healthy: shared ? shared.healthy : null,
      inflight: shared ? shared.inflight : 0,
      lastError: sharedErr,
      maxPayloadBytes: available() ? root.SovereignShield.MAX_PAYLOAD_BYTES : null,
      maxActionBytes: available() ? root.SovereignShield.MAX_ACTION_BYTES : null,
      shieldRev: SHIELD_REV,
      scope: 'local-client-boundary'
    };
  }

  function destroy() {
    if (shared) { try { shared.destroy(); } catch (e) {} shared = null; }
    return true;
  }

  function within(p, ms, label) {
    var t;
    var timeout = new Promise(function (_, rej) { t = setTimeout(function () { rej(new Error('timeout ' + label)); }, ms); });
    return Promise.race([p, timeout]).then(function (v) { clearTimeout(t); return v; }, function (e) { clearTimeout(t); throw e; });
  }

  function selfTest() {
    if (!available()) {
      return Promise.resolve({ ok: null, skipped: true, reason: 'runtime tanpa Worker/Blob', results: [] });
    }
    var results = [], made = [];
    function T(name, ok, detail) { results.push({ name: name, ok: !!ok, detail: detail || '' }); }
    function rejected(p) { return p.then(function () { return null; }, function (e) { return e; }); }
    function mk(o) { var s = create(o); made.push(s); return s; }

    return Promise.resolve().then(function () {
      var s = mk({ timeoutMs: 4000 });
      return within(s.execute('ping', { a: 1, b: [1, 2, { c: 'x' }] }), 5000, 'S1').then(function (d) {
        T('S1 round-trip VERIFIED', d && d.a === 1 && d.b[2].c === 'x', 'data kanonik kembali utuh');
      }).then(function () {
        return within(s.execute('proto', JSON.parse('{"__proto__":{"nxPolluted":1},"k":2}')), 5000, 'S2').then(function (d) {
          T('S2 kunci __proto__ tidak mencemari', ({}).nxPolluted === undefined && Object.getPrototypeOf(d) === Object.prototype && d.k === 2, 'prototipe Object bersih');
        });
      }).then(function () {
        var big = new Array(21847).join('€'); /* 21846 char < 64Ki, tetapi 65538 byte UTF-8 */
        return within(rejected(s.execute('big', big)), 5000, 'S3').then(function (e) {
          T('S3 batas byte UTF-8 eksak', e && e.code === 'CAPABILITY_DENIED' && big.length < 65536, 'len=' + big.length + ' ditolak');
        });
      }).then(function () {
        return within(rejected(s.execute(42, 1)), 3000, 'S4').then(function (e) {
          T('S4 action non-string ditolak', e && e.code === 'CAPABILITY_DENIED');
        });
      }).then(function () {
        var circ = {}; circ.self = circ;
        return within(Promise.all([rejected(s.execute('x', 10n)), rejected(s.execute('x', circ)), rejected(s.execute('x', undefined))]), 3000, 'S5').then(function (r) {
          T('S5 payload tak serializable ditolak', r[0] && r[1] && r[2] && r[0].code === 'CAPABILITY_DENIED', 'BigInt/siklik/undefined');
        });
      }).then(function () {
        var a = mk({ allowedActions: ['ok'], timeoutMs: 4000 });
        return within(Promise.all([a.execute('ok', 7), rejected(a.execute('nope', 1))]), 5000, 'S6').then(function (r) {
          T('S6 allowlist default-deny', r[0] === 7 && r[1] && r[1].code === 'CAPABILITY_DENIED', 'ok→7, nope→ditolak');
        });
      }).then(function () {
        return within(Promise.all([s.execute('o', 1), s.execute('o', 2), s.execute('o', 3)]), 5000, 'S7').then(function (r) {
          T('S7 urutan FIFO terjaga', r.join() === '1,2,3', r.join());
        });
      }).then(function () {
        var d = mk({}); d.destroy();
        return rejected(d.execute('x', 1)).then(function (e) {
          T('S8 destroy → TERMINATED', e && e.code === 'TERMINATED' && d.healthy === false);
        });
      });
    }).catch(function (e) {
      T('ERROR', false, String((e && e.message) || e));
    }).then(function () {
      made.forEach(function (s) { try { s.destroy(); } catch (e) {} });
      var passed = results.filter(function (x) { return x.ok; }).length;
      return { ok: results.length > 0 && passed === results.length, passed: passed, total: results.length, results: results };
    });
  }

  function rowOf() {
    try { var I = root.NexusIntegrity; if (I && typeof I.report === 'function') {
      var rows = I.report({ print: false }); for (var i = 0; i < rows.length; i++) if (rows[i].id === 'NexusSovereignShield') return rows[i];
    } } catch (e) {}
    return null;
  }

  /* Fakta ringkas, sinkron, hanya yang terukur saat ini (untuk blok [RUNTIME-NYATA]). */
  function facts(en) {
    var T = function (id, e) { return en ? e : id; };
    try {
      if (!available()) return T('shield: SovereignShield TIDAK tersedia di runtime ini (tanpa Worker/Blob)', 'shield: SovereignShield NOT available in this runtime (no Worker/Blob)');
      var st = status(), r = rowOf();
      var inst = st.active ? (T('instance-aktif, healthy=', 'instance-active, healthy=') + st.healthy + ', inflight=' + st.inflight)
                           : T('instance=belum-dibuat (lazy, dibuat saat execute/guard pertama)', 'instance=not-created-yet (lazy, created on first execute/guard)');
      return 'shield: ' + T('termuat+API (execute/guard/create), ', 'loaded+API (execute/guard/create), ') + inst +
        T(', circuit-breaker=', ', circuit-breaker=') + (st.active && st.healthy === false ? T('TERBUKA (mati permanen)', 'OPEN (permanently dead)') : T('tertutup/normal', 'closed/normal')) +
        ', max-payload=' + st.maxPayloadBytes + 'B' +
        (r ? (', status=' + r.status + ', checksum=' + r.checksumStatus + ', self-test=' + r.selfTest) : '') +
        T(' — bukti penuh: perintah "periksa SovereignShield" menjalankan uji langsung dan menampilkan log mentah', ' — full proof: the command "check SovereignShield" runs live tests and prints the raw log');
    } catch (e) { return ''; }
  }

  /* Bukti circuit-breaker: instance sekali pakai dengan timeout 1 ms & ambang 2 galat. */
  function probeBreaker() {
    if (!available()) return Promise.resolve({ ok: null, reason: 'tanpa Worker/Blob' });
    var s, attempts = 0, last = null;
    try { s = create({ timeoutMs: 1, maxConsecutiveFaults: 2 }); } catch (e) { return Promise.resolve({ ok: null, reason: String((e && e.message) || e) }); }
    function step() {
      if (!s.healthy || attempts >= 8) return Promise.resolve();
      attempts++;
      return s.execute('probe', attempts).then(function () { last = 'VERIFIED'; }, function (e) { last = (e && e.code) || 'ERROR'; }).then(step);
    }
    return step().then(function () {
      var tripped = s.healthy === false, after = null;
      return (tripped ? s.execute('probe', 0).then(function () { return 'VERIFIED'; }, function (e) { return (e && e.code) || 'ERROR'; }) : Promise.resolve(null)).then(function (c) {
        after = c;
        try { s.destroy(); } catch (e) {}
        return { ok: tripped, tripped: tripped, attempts: attempts, lastCode: last, afterTripCode: after };
      });
    }, function (e) { try { s.destroy(); } catch (x) {} return { ok: false, reason: String((e && e.message) || e) }; });
  }

  /* Log mentah runtime — semua baris dihasilkan dari pemeriksaan langsung, bukan dari teks pengguna. */
  function report() {
    var L = [], push = function (s) { L.push(String(s)); };
    push('=== NEXUS SOVEREIGN SHIELD · RUNTIME REPORT ===');
    push('waktu: ' + new Date().toISOString());
    push('sumber: pemeriksaan langsung di browser (bukan dari teks pengguna)');
    push('typeof SovereignShield=' + typeof root.SovereignShield + ' · SovereignShieldError=' + typeof root.SovereignShieldError + ' · NexusSovereignShield=' + typeof root.NexusSovereignShield);
    if (!available()) { push('STATUS: TIDAK TERSEDIA (Worker/Blob/SovereignShield tidak ada)'); push('=== END REPORT ==='); return Promise.resolve({ ok: false, text: L.join('\n') }); }
    var S = root.SovereignShield;
    push('API: execute=' + typeof api.execute + ' guard=' + typeof api.guard + ' create=' + typeof api.create + ' selfTest=' + typeof api.selfTest + ' · prototype.execute=' + typeof S.prototype.execute + ' destroy=' + typeof S.prototype.destroy);
    push('konstanta: MAX_PAYLOAD_BYTES=' + S.MAX_PAYLOAD_BYTES + ' MAX_ACTION_BYTES=' + S.MAX_ACTION_BYTES);
    var st = status();
    push('instance-bersama: ' + (st.active ? 'aktif healthy=' + st.healthy + ' inflight=' + st.inflight : 'belum dibuat (lazy)') + ' · scope=' + st.scope + ' · rev=' + st.shieldRev);
    var r = rowOf();
    if (r) push('integrity: status=' + r.status + ' checksum=' + r.checksumStatus + ' (' + r.checksum + ') api=' + r.api + ' tier=' + r.tier + ' via=' + r.via);
    var t0 = Date.now(), live = {};
    return execute('nx-report-probe', { n: 1, s: 'ok' }).then(function (d) { live.ok = !!(d && d.n === 1 && d.s === 'ok'); }, function (e) { live.ok = false; live.err = (e && e.code) || String(e); })
    .then(function () { push('live execute(): ' + (live.ok ? 'VERIFIED round-trip OK' : 'GAGAL ' + live.err) + ' · ' + (Date.now() - t0) + ' ms'); })
    .then(function () { return execute('nx-report-probe', new Array(70000).join('a')).then(function () { return 'LOLOS (SALAH)'; }, function (e) { return ((e && e.code) || 'ERROR') + ' — ' + String((e && e.message) || '').slice(0, 90); }); })
    .then(function (m) { push('live penolakan payload >64KiB: ' + m); return probeBreaker(); })
    .then(function (b) {
      if (b.ok === null) push('circuit-breaker: TIDAK DAPAT DIUJI — ' + b.reason);
      else push('circuit-breaker: ' + (b.tripped ? 'TERBUKTI — terpicu setelah ' + b.attempts + ' percobaan (galat terakhir=' + b.lastCode + '); setelah terpicu execute() → ' + b.afterTripCode + ' (fail-closed permanen)' : 'tidak terpicu dalam ' + b.attempts + ' percobaan (pengaturan 1 ms bergantung kecepatan Worker; bukan bukti kegagalan)'));
      return selfTest();
    })
    .then(function (s) {
      push('self-test: ' + (s.ok === null ? 'SKIP' : (s.ok ? 'PASS ' : 'FAIL ') + s.passed + '/' + s.total));
      (s.results || []).forEach(function (x) { push('  ' + (x.ok ? 'PASS' : 'FAIL') + ' · ' + x.name + (x.detail ? ' — ' + x.detail : '')); });
      push('=== END REPORT ===');
      push('Catatan: bukti ini menyatakan modul termuat, execute() berfungsi, dan circuit-breaker dapat terpicu pada instance uji. Bukan klaim bahwa setiap jalur postMessage NEXUS sudah dilewatkan lewat Shield.');
      return { ok: !!s.ok, text: L.join('\n') };
    })
    .catch(function (e) { push('ERROR: ' + String((e && e.message) || e)); return { ok: false, text: L.join('\n') }; });
  }

  var api = Object.freeze({
    version: VERSION, shieldRev: SHIELD_REV,
    available: available, create: create, get: get, execute: execute, guard: guard,
    status: status, destroy: destroy, selfTest: selfTest,
    facts: facts, probeBreaker: probeBreaker, report: report,
    getMeta: function () {
      var b = { id: 'NexusSovereignShield', version: VERSION, checksum: null, fingerprint: null, source: 'none', status: 'SKIP' };
      try { var I = root.NexusIntegrity; if (I && typeof I.describe === 'function') return I.describe(b.id, b); } catch (e) {}
      return b;
    }
  });
  try { Object.defineProperty(root, 'NexusSovereignShield', { value: api, enumerable: true, configurable: false, writable: false }); }
  catch (e) { try { root.NexusSovereignShield = api; } catch (e2) {} }
})(typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : this);
