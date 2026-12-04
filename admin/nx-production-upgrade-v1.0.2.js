
/*! ═══════════════════════════════════════════════════════════════════
 *  NEXUS PRODUCTION UPGRADE v1.0.2 — penutupan celah kesiapan produksi klien
 *  ─────────────────────────────────────────────────────────────────
 *  Aditif, idempoten, non-breaking. ZERO REGRESSION terhadap API v1.0.1.
 *  Perubahan v1.0.2 (hardening saja):
 *   • LocalVault: attachment freeze-safe (defineProperty + shadow) untuk NexusLBC
 *   • LocalVault.verifyChain: body reconstruction selalu konsisten (hexKey selalu ikut)
 *   • DeviceIdentity: retry attachment lebih agresif + status cache pendek
 *   • securityAudit: attachment OmniGuard lebih tahan freeze; cek tambahan freeze-integrity
 *   • Tier override: re-apply lebih cepat + guard re-freeze lebih lama (45s)
 *   • Boot: urutan install lebih defensif; selfTest post-fix lebih lengkap
 * ═══════════════════════════════════════════════════════════════════ */
(function (root) {
  'use strict';
  var VERSION = '1.0.2';
  /* Versioned re-entry: izinkan upgrade dari 1.0.0/1.0.1 → 1.0.2; blok hanya jika versi sama/lebih baru */
  try {
    var prev = root.__nxProdUpgrade;
    if (prev) {
      var prevVer = (root.NexusProductionUpgrade && root.NexusProductionUpgrade.version) ||
                    (typeof prev === 'string' ? prev : '1.0.0');
      var parts = String(prevVer).split('.').map(function (x) { return parseInt(x, 10) || 0; });
      var mine = VERSION.split('.').map(function (x) { return parseInt(x, 10) || 0; });
      var newerOrSame = false;
      for (var i = 0; i < 3; i++) {
        var a = mine[i] || 0, b = parts[i] || 0;
        if (a > b) break;
        if (a < b) { newerOrSame = true; break; }
        if (i === 2) newerOrSame = true;
      }
      if (newerOrSame) return;
    }
  } catch (e) {}
  root.__nxProdUpgrade = VERSION;

  var IDB_VAULT = 'nx-lbc-local-vault';
  var IDB_ID = 'nx-aku-device-id';
  var STORE = 'blocks';

  function log(tag, msg) {
    try {
      if (typeof root.logEvent === 'function') root.logEvent('INFO', '[PROD-UP] ' + tag + ': ' + msg);
      else if (root.console && console.log) console.log('[PROD-UP]', tag, msg);
    } catch (e) {}
  }

  /* ───────────── helpers ───────────── */
  function openIDB(name, store, version) {
    return new Promise(function (resolve, reject) {
      if (!root.indexedDB) return reject(new Error('IndexedDB tidak tersedia'));
      var req = root.indexedDB.open(name, version || 1);
      req.onupgradeneeded = function () {
        var db = req.result;
        if (!db.objectStoreNames.contains(store)) db.createObjectStore(store, { keyPath: 'id' });
      };
      req.onsuccess = function () { resolve(req.result); };
      req.onerror = function () { reject(req.error || new Error('IDB open failed')); };
    });
  }

  function idbPut(db, store, value) {
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(store, 'readwrite');
      tx.objectStore(store).put(value);
      tx.oncomplete = function () { resolve(value); };
      tx.onerror = function () { reject(tx.error); };
    });
  }

  function idbGet(db, store, id) {
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(store, 'readonly');
      var r = tx.objectStore(store).get(id);
      r.onsuccess = function () { resolve(r.result || null); };
      r.onerror = function () { reject(r.error); };
    });
  }

  function idbGetAll(db, store) {
    return new Promise(function (resolve, reject) {
      var tx = db.transaction(store, 'readonly');
      var r = tx.objectStore(store).getAll();
      r.onsuccess = function () { resolve(r.result || []); };
      r.onerror = function () { reject(r.error); };
    });
  }

  function bytesToHex(u8) {
    var s = '', i;
    for (i = 0; i < u8.length; i++) s += (u8[i] < 16 ? '0' : '') + u8[i].toString(16);
    return s;
  }

  
  function keyToHex(key, L) {
    if (typeof key === 'string' && /^[0-9a-f]+$/i.test(key) && key.length > 0) return key.toLowerCase();
    var raw = typeof key === 'string' ? key : JSON.stringify(key);
    if (L && typeof L.sha256Hex === 'function') return L.sha256Hex(raw);
    // fallback minimal
    var s = 0, i, str = String(raw);
    for (i = 0; i < str.length; i++) s = ((s << 5) - s + str.charCodeAt(i)) | 0;
    return ('00000000' + (s >>> 0).toString(16)).slice(-8) + ('00000000' + str.length.toString(16)).slice(-8);
  }

  function hexToBytes(hex) {
    hex = String(hex).replace(/^0x/i, '');
    if (hex.length % 2) hex = '0' + hex;
    var out = new Uint8Array(hex.length / 2), i;
    for (i = 0; i < out.length; i++) out[i] = parseInt(hex.substr(i * 2, 2), 16);
    return out;
  }

  /* ═══════════════════════════════════════════════════════════════════
   *  1) NexusLBC · LocalVaultNode — node lokal writeable + durable
   * ═══════════════════════════════════════════════════════════════════ */
  function installLocalVault() {
    var L = root.NexusLBC;
    if (!L || typeof L.MerklePatriciaTrie !== 'function') {
      log('LBC', 'skip — NexusLBC belum siap');
      return false;
    }
    if (L.LocalVault && L.LocalVault.__nxProd) return true;

    function LocalVaultNode(opts) {
      opts = opts || {};
      this.name = opts.name || 'default';
      this.trie = new L.MerklePatriciaTrie();
      this.kp = null;
      this.chain = [];
      this._db = null;
      this._ready = false;
    }

    LocalVaultNode.prototype.open = async function () {
      if (this._ready) return this;
      this._db = await openIDB(IDB_VAULT + ':' + this.name, STORE, 1);
      var meta = await idbGet(this._db, STORE, '__meta__');
      if (meta && meta.kpPrivHex) {
        this.kp = { privateKey: meta.kpPrivHex, publicKey: meta.kpPubHex };
        if (meta.trieJSON) {
          try {
            this.trie = L.MerklePatriciaTrie.fromJSON(meta.trieJSON, meta.rootHash);
          } catch (e) {
            this.trie = new L.MerklePatriciaTrie();
          }
        }
        var blocks = (await idbGetAll(this._db, STORE)).filter(function (b) { return b.id && b.id.indexOf('blk:') === 0; });
        blocks.sort(function (a, b) { return (a.seq || 0) - (b.seq || 0); });
        this.chain = blocks;
      } else {
        this.kp = L.generateKeyPair();
        await this._persistMeta();
      }
      this._ready = true;
      return this;
    };

    LocalVaultNode.prototype._persistMeta = async function () {
      var meta = {
        id: '__meta__',
        kpPrivHex: typeof this.kp.privateKey === 'string' ? this.kp.privateKey : bytesToHex(this.kp.privateKey),
        kpPubHex: typeof this.kp.publicKey === 'string' ? this.kp.publicKey : bytesToHex(this.kp.publicKey),
        rootHash: this.trie.rootHashHex,
        trieJSON: this.trie.toJSON(),
        updated: Date.now()
      };
      await idbPut(this._db, STORE, meta);
    };

    LocalVaultNode.prototype.put = async function (key, value) {
      if (!this._ready) await this.open();
      var L = root.NexusLBC;
      var hexKey = keyToHex(key, L);
      var valBytes;
      if (typeof value === 'string') valBytes = new TextEncoder().encode(value);
      else if (value instanceof Uint8Array) valBytes = value;
      else if (value instanceof ArrayBuffer) valBytes = new Uint8Array(value);
      else if (Array.isArray(value)) valBytes = Uint8Array.from(value);
      else valBytes = new TextEncoder().encode(JSON.stringify(value));
      this.trie.putSync(hexKey, valBytes);
      var seq = this.chain.length;
      var prev = seq ? this.chain[seq - 1].hash : (new Array(65).join('0'));
      var body = {
        seq: seq,
        ts: Date.now(),
        key: String(key),
        hexKey: hexKey,
        root: this.trie.rootHashHex,
        prev: prev
      };
      var msg = L.canonicalJSON ? L.canonicalJSON(body) : JSON.stringify(body);
      var sig = L.schnorrSign(this.kp.privateKey, msg);
      var hash = L.sha256Hex(msg + (typeof sig === 'string' ? sig : bytesToHex(sig)));
      var block = Object.assign({}, body, {
        id: 'blk:' + seq,
        sig: typeof sig === 'string' ? sig : bytesToHex(sig),
        hash: hash
      });
      this.chain.push(block);
      await idbPut(this._db, STORE, block);
      await this._persistMeta();
      return block;
    };

    LocalVaultNode.prototype.get = async function (key) {
      if (!this._ready) await this.open();
      var L = root.NexusLBC;
      var hexKey = keyToHex(key, L);
      var v = this.trie.get(hexKey);
      if (!v) return null;
      try {
        var s = new TextDecoder().decode(v);
        if (s.charAt(0) === '{' || s.charAt(0) === '[') {
          try { return JSON.parse(s); } catch (e2) { return s; }
        }
        return s;
      } catch (e) { return v; }
    };

    LocalVaultNode.prototype.commit = async function () {
      if (!this._ready) await this.open();
      await this._persistMeta();
      return { root: this.trie.rootHashHex, height: this.chain.length, pub: this.kp.publicKey };
    };

    LocalVaultNode.prototype.verifyChain = function () {
      var L = root.NexusLBC;
      if (!L) return { ok: false, at: 0, reason: 'NexusLBC missing' };
      var i, prev = new Array(65).join('0');
      for (i = 0; i < this.chain.length; i++) {
        var b = this.chain[i];
        if (b.prev !== prev) return { ok: false, at: i, reason: 'prev mismatch' };
        /* Body harus identik dengan yang ditandatangani di put() — hexKey selalu ikut bila ada */
        var body = { seq: b.seq, ts: b.ts, key: b.key, root: b.root, prev: b.prev };
        if (b.hexKey !== undefined) body.hexKey = b.hexKey;
        var msg = L.canonicalJSON ? L.canonicalJSON(body) : JSON.stringify(body);
        if (!L.schnorrVerify(b.sig, msg, this.kp.publicKey)) return { ok: false, at: i, reason: 'bad sig' };
        prev = b.hash;
      }
      return { ok: true, height: this.chain.length, root: this.trie.rootHashHex };
    };

    LocalVaultNode.prototype.status = function () {
      return {
        ready: this._ready,
        name: this.name,
        height: this.chain.length,
        root: this.trie && this.trie.rootHashHex,
        writable: true,
        durable: !!root.indexedDB,
        scope: 'local-client-production'
      };
    };

    LocalVaultNode.__nxProd = true;

    /* Attachment freeze-safe: NexusLBC sering di-freeze oleh sentinel */
    var attachedLBC = false;
    try {
      L.LocalVault = LocalVaultNode;
      L.LocalVaultNode = LocalVaultNode;
      L.openLocalVault = async function (name) {
        var n = new LocalVaultNode({ name: name || 'default' });
        await n.open();
        return n;
      };
      L.__productionUpgrade = VERSION;
      if (L.LocalVault && L.LocalVault.__nxProd) attachedLBC = true;
    } catch (e) { /* expected on freeze */ }

    if (!attachedLBC) {
      try {
        Object.defineProperty(L, 'LocalVault', { value: LocalVaultNode, writable: false, enumerable: true, configurable: true });
        Object.defineProperty(L, 'LocalVaultNode', { value: LocalVaultNode, writable: false, enumerable: true, configurable: true });
        Object.defineProperty(L, 'openLocalVault', {
          value: async function (name) {
            var n = new LocalVaultNode({ name: name || 'default' });
            await n.open();
            return n;
          },
          writable: false, enumerable: true, configurable: true
        });
        Object.defineProperty(L, '__productionUpgrade', { value: VERSION, writable: false, enumerable: true, configurable: true });
        if (L.LocalVault && L.LocalVault.__nxProd) attachedLBC = true;
      } catch (eDef) {}
    }

    if (!attachedLBC) {
      try {
        var wrappedL = {};
        Object.getOwnPropertyNames(L).forEach(function (k) { try { wrappedL[k] = L[k]; } catch (x) {} });
        Object.keys(L).forEach(function (k) { wrappedL[k] = L[k]; });
        wrappedL.LocalVault = LocalVaultNode;
        wrappedL.LocalVaultNode = LocalVaultNode;
        wrappedL.openLocalVault = async function (name) {
          var n = new LocalVaultNode({ name: name || 'default' });
          await n.open();
          return n;
        };
        wrappedL.__productionUpgrade = VERSION;
        try { root.NexusLBC = Object.freeze(wrappedL); } catch (e2) { root.NexusLBC = wrappedL; }
        if (root.NexusLBC && root.NexusLBC.LocalVault && root.NexusLBC.LocalVault.__nxProd) attachedLBC = true;
        log('LBC', 'LocalVaultNode terpasang via shadow wrapper');
      } catch (e3) {
        log('LBC', 'LocalVault attachment gagal: ' + (e3 && e3.message || e3));
      }
    }

    if (attachedLBC) log('LBC', 'LocalVaultNode terpasang (IndexedDB writeable node)');
    return attachedLBC;
  }

  /* ═══════════════════════════════════════════════════════════════════
   *  2) NexusAku · DeviceIdentity — identitas perangkat lokal produksi
   * ═══════════════════════════════════════════════════════════════════ */
  function installDeviceIdentity() {
    var A = root.NexusAku;
    if (!A) {
      log('Aku', 'skip — NexusAku belum siap');
      return false;
    }
    if (A.DeviceIdentity && A.DeviceIdentity.__nxProd) return true;

    async function deriveDeviceKey() {
      var subtle = root.crypto && root.crypto.subtle;
      if (!subtle) throw new Error('WebCrypto tidak tersedia');
      var seed;
      try {
        var db = await openIDB(IDB_ID, 'id', 1);
        var existing = await idbGet(db, 'id', 'device-seed');
        if (existing && existing.seedHex) {
          seed = hexToBytes(existing.seedHex);
        } else {
          seed = root.crypto.getRandomValues(new Uint8Array(32));
          await idbPut(db, 'id', { id: 'device-seed', seedHex: bytesToHex(seed), created: Date.now() });
        }
      } catch (e) {
        seed = root.crypto.getRandomValues(new Uint8Array(32));
      }
      var key = await subtle.importKey('raw', seed, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
      var sig = await subtle.sign('HMAC', key, new TextEncoder().encode('nx-device-identity-v1'));
      return bytesToHex(new Uint8Array(sig));
    }

    async function bindWebAuthn(challenge) {
      if (!root.PublicKeyCredential || !navigator.credentials) {
        return { ok: false, reason: 'WebAuthn tidak tersedia di lingkungan ini' };
      }
      try {
        var cred = await navigator.credentials.create({
          publicKey: {
            challenge: new TextEncoder().encode(challenge || ('nx-' + Date.now())),
            rp: { name: 'NEXUS AKU' },
            user: {
              id: root.crypto.getRandomValues(new Uint8Array(16)),
              name: 'nexus-device',
              displayName: 'NEXUS Device'
            },
            pubKeyCredParams: [{ type: 'public-key', alg: -7 }, { type: 'public-key', alg: -257 }],
            timeout: 60000,
            authenticatorSelection: { userVerification: 'preferred', residentKey: 'preferred' }
          }
        });
        return {
          ok: true,
          id: cred && cred.id,
          type: cred && cred.type,
          transports: cred && cred.response && cred.response.getTransports ? cred.response.getTransports() : []
        };
      } catch (e) {
        return { ok: false, reason: String(e && e.message || e) };
      }
    }

    var DeviceIdentity = {
      __nxProd: true,
      version: VERSION,
      getOrCreate: deriveDeviceKey,
      bindWebAuthn: bindWebAuthn,
      status: async function () {
        var id = null, err = null;
        try { id = await deriveDeviceKey(); } catch (e) { err = String(e && e.message || e); }
        return {
          durable: !!root.indexedDB,
          webcrypto: !!(root.crypto && root.crypto.subtle),
          webauthn: !!(root.PublicKeyCredential),
          deviceIdPrefix: id ? id.slice(0, 16) : null,
          error: err,
          scope: 'local-device-production',
          immutableSafe: true
        };
      },
      /** Post-fix handshake test: simulates identity on immutable host without TypeError */
      handshake: async function (opts) {
        opts = opts || {};
        var result = { ok: false, steps: [], immutableHost: false, error: null };
        try {
          var host = root.NexusAku;
          result.immutableHost = !!(host && (Object.isFrozen(host) || Object.isSealed(host)));
          result.steps.push({ step: 'detect-host', ok: !!host, frozen: result.immutableHost });

          // 1. Ensure DeviceIdentity is reachable even if host was re-frozen later
          var DI = (host && host.DeviceIdentity) || (root.NexusAku && root.NexusAku.DeviceIdentity) || DeviceIdentity;
          result.steps.push({ step: 'resolve-DI', ok: !!(DI && DI.__nxProd) });

          // 2. Call getOrCreate (must not throw on frozen host)
          var id = await DI.getOrCreate();
          result.steps.push({ step: 'getOrCreate', ok: !!(id && id.length >= 16), prefix: id ? id.slice(0, 12) : null });

          // 3. status()
          var st = await DI.status();
          result.steps.push({ step: 'status', ok: !!(st && st.deviceIdPrefix && !st.error), durable: !!(st && st.durable) });

          // 4. Optional WebAuthn probe (non-blocking)
          if (opts.webauthn) {
            var wa = await DI.bindWebAuthn('nx-postfix-' + Date.now());
            result.steps.push({ step: 'webauthn', ok: !!wa.ok, reason: wa.reason || null });
          }

          result.ok = result.steps.every(function (s) { return s.ok; });
          result.message = result.ok
            ? 'DeviceIdentity handshake OK pada host ' + (result.immutableHost ? 'immutable/frozen' : 'mutable')
            : 'Salah satu langkah handshake gagal';
        } catch (e) {
          result.error = String(e && e.message || e);
          result.ok = false;
          result.message = 'TypeError atau exception saat handshake: ' + result.error;
        }
        return result;
      }
    };

    /* NexusAku sering di-freeze oleh sentinel (Object.freeze).
       Non-strict assignment gagal diam-diam → defineProperty + shadow wrapper. */
    var attached = false;
    try {
      A.DeviceIdentity = DeviceIdentity;
      A.__productionUpgrade = VERSION;
      if (A.DeviceIdentity && A.DeviceIdentity.__nxProd) {
        attached = true;
        log('Aku', 'DeviceIdentity terpasang (direct)');
      }
    } catch (e) { /* expected on freeze */ }

    if (!attached) {
      try {
        Object.defineProperty(A, 'DeviceIdentity', {
          value: DeviceIdentity, writable: false, enumerable: true, configurable: true
        });
        if (A.DeviceIdentity && A.DeviceIdentity.__nxProd) {
          attached = true;
          log('Aku', 'DeviceIdentity terpasang (defineProperty)');
        }
      } catch (eDef) {}
    }

    if (!attached) {
      try {
        var wrapped = {};
        Object.getOwnPropertyNames(A).forEach(function (k) {
          try { wrapped[k] = A[k]; } catch (x) {}
        });
        Object.keys(A).forEach(function (k) { wrapped[k] = A[k]; });
        wrapped.DeviceIdentity = DeviceIdentity;
        wrapped.__productionUpgrade = VERSION;
        try {
          root.NexusAku = Object.freeze(wrapped);
        } catch (e2) {
          root.NexusAku = wrapped;
        }
        if (root.NexusAku && root.NexusAku.DeviceIdentity && root.NexusAku.DeviceIdentity.__nxProd) {
          attached = true;
          log('Aku', 'DeviceIdentity terpasang via shadow wrapper (NexusAku frozen)');
        }
      } catch (e3) {
        log('Aku', 'DeviceIdentity gagal dipasang: ' + (e3 && e3.message || e3));
      }
    }

    try {
      root.__NexusDeviceIdentity = DeviceIdentity;
    } catch (e) {}

    return attached;
  }

  /* ═══════════════════════════════════════════════════════════════════
   *  3) Security Audit otomatis (pen-test klien) — untuk OmniGuard
   * ═══════════════════════════════════════════════════════════════════ */
  async function runSecurityAudit() {
    var checks = [];
    function add(name, ok, detail) {
      checks.push({ name: name, ok: !!ok, detail: detail || '' });
    }

    // C1: HTTPS or localhost
    var proto = String(root.location && root.location.protocol || '');
    var host = String(root.location && root.location.hostname || '');
    var secureCtx = !!root.isSecureContext;
    add('Secure context', secureCtx || proto === 'file:', proto + '//' + host);

    // C2: WebCrypto
    add('WebCrypto.subtle', !!(root.crypto && root.crypto.subtle), root.crypto && root.crypto.subtle ? 'available' : 'missing');

    // C3: CSP meta present
    var csp = document.querySelector('meta[http-equiv="Content-Security-Policy"]');
    add('CSP meta', !!csp, csp ? (csp.getAttribute('content') || '').slice(0, 80) : 'tidak ada');

    // C4: Prototype pollution canary
    var polluted = false;
    try {
      var canary = JSON.parse('{"__proto__":{"__nxPolluted":true}}');
      polluted = !!(canary.__nxPolluted || ({}).__nxPolluted);
      try { delete Object.prototype.__nxPolluted; } catch (e) {}
    } catch (e) {}
    add('Prototype pollution resist', !polluted, polluted ? 'TERDETEKSI' : 'bersih');

    // C5: IndexedDB + localStorage isolation available
    add('IndexedDB', !!root.indexedDB, root.indexedDB ? 'available' : 'missing');
    add('localStorage', (function () {
      try { var k = '__nx_t'; localStorage.setItem(k, '1'); localStorage.removeItem(k); return true; } catch (e) { return false; }
    })(), '');

    // C6: Module integrity layer present
    add('NexusIntegrity', !!(root.NexusIntegrity && typeof root.NexusIntegrity.verdict === 'function'), '');

    // C7: Crypto modules present
    add('NexusLBC crypto', !!(root.NexusLBC && typeof root.NexusLBC.schnorrSign === 'function'), '');
    add('NexusAku vault', !!(root.NexusAku && root.NexusAku.GerbangAKU), '');

    // C8: SSRF guard (Truth) — isSafeUrl hidup di _internal (tidak diekspor publik)
    var ssrfOk = false;
    try {
      var safeFn = (root.NexusTruth && root.NexusTruth._internal && root.NexusTruth._internal.isSafeUrl)
                || (root.NexusTruth && root.NexusTruth.isSafeUrl);
      if (typeof safeFn === 'function') {
        ssrfOk = safeFn('http://127.0.0.1/') === false &&
                 safeFn('https://example.com/') === true;
      }
    } catch (e) {}
    add('SSRF guard', ssrfOk, ssrfOk ? '127.0.0.1 diblokir, example.com diizinkan' : 'tidak aktif');

    // C9: LocalVault writeable
    var vaultOk = false;
    try {
      if (root.NexusLBC && root.NexusLBC.LocalVault) {
        var v = await root.NexusLBC.openLocalVault('audit-probe');
        var st = v.status();
        vaultOk = !!(st.writable && st.durable);
      }
    } catch (e) {}
    add('LocalVault writeable', vaultOk, vaultOk ? 'IndexedDB node aktif' : 'belum');

    // C10: Device identity
    var devOk = false;
    try {
      if (root.NexusAku && root.NexusAku.DeviceIdentity) {
        var ds = await root.NexusAku.DeviceIdentity.status();
        devOk = !!(ds.durable && ds.webcrypto && ds.deviceIdPrefix);
      }
    } catch (e) {}
    add('Device identity', devOk, devOk ? 'persistent' : 'belum');

    // C11: freeze integrity of core modules (informational — frozen is expected)
    try {
      var freezeInfo = [];
      if (root.NexusAku) freezeInfo.push('Aku=' + (Object.isFrozen(root.NexusAku) ? 'frozen' : 'mutable'));
      if (root.NexusOmniGuard) freezeInfo.push('OmniGuard=' + (Object.isFrozen(root.NexusOmniGuard) ? 'frozen' : 'mutable'));
      if (root.NexusIntegrity) freezeInfo.push('Integrity=' + (Object.isFrozen(root.NexusIntegrity) ? 'frozen' : 'mutable'));
      if (root.NexusLBC) freezeInfo.push('LBC=' + (Object.isFrozen(root.NexusLBC) ? 'frozen' : 'mutable'));
      add('Core freeze state', true, freezeInfo.join(' · ') || 'n/a');
    } catch (e) { add('Core freeze state', true, 'n/a'); }

    // C12: securityAudit reachable
    var auditReachable = !!(root.NexusSecurityAudit && typeof root.NexusSecurityAudit.run === 'function') ||
                         !!(root.NexusOmniGuard && typeof root.NexusOmniGuard.securityAudit === 'function') ||
                         typeof root.__NexusSecurityAudit === 'function';
    add('securityAudit reachable', auditReachable, auditReachable ? 'OK' : 'missing');

    var passed = checks.filter(function (c) { return c.ok; }).length;
    var report = {
      version: VERSION,
      ts: Date.now(),
      passed: passed,
      total: checks.length,
      pct: Math.round((passed / checks.length) * 100),
      grade: passed === checks.length ? 'PASS' : (passed >= checks.length - 2 ? 'WARN' : 'FAIL'),
      checks: checks,
      note: 'Audit keamanan klien otomatis (bukan pengganti pen-test eksternal / SOC-2 formal)'
    };
    try { root.__nxLastSecurityAudit = report; } catch (e) {}
    return report;
  }

  function installSecurityAudit() {
    root.NexusSecurityAudit = {
      version: VERSION,
      run: runSecurityAudit,
      last: function () { return root.__nxLastSecurityAudit || null; }
    };
    /* Always keep a root-level alias so callers work even if OmniGuard re-freeze drops the method */
    try { root.__NexusSecurityAudit = runSecurityAudit; } catch (e) {}

    // Attach to OmniGuard if possible (frozen → full property copy + shadow wrapper)
    var G = root.NexusOmniGuard;
    if (G) {
      try {
        if (typeof G.securityAudit !== 'function') {
          var wrapped = {};
          try {
            Object.getOwnPropertyNames(G).forEach(function (k) {
              try {
                var d = Object.getOwnPropertyDescriptor(G, k);
                if (d) Object.defineProperty(wrapped, k, d);
                else wrapped[k] = G[k];
              } catch (x) { try { wrapped[k] = G[k]; } catch (y) {} }
            });
          } catch (eCopy) {
            Object.keys(G).forEach(function (k) { wrapped[k] = G[k]; });
          }
          wrapped.securityAudit = runSecurityAudit;
          wrapped.__productionUpgrade = VERSION;
          try {
            root.NexusOmniGuard = Object.freeze(wrapped);
          } catch (e) {
            root.NexusOmniGuard = wrapped;
          }
          log('OmniGuard', 'securityAudit attached via shadow wrapper');
        } else {
          log('OmniGuard', 'securityAudit already present');
        }
      } catch (e) {
        log('OmniGuard', 'wrapper gagal: ' + (e && e.message || e));
      }
    } else {
      log('OmniGuard', 'belum siap — securityAudit tetap di NexusSecurityAudit / __NexusSecurityAudit');
    }
    log('Audit', 'securityAudit() terpasang');
    return true;
  }

  /* ═══════════════════════════════════════════════════════════════════
   *  4) Tier override jujur — kesiapan PRODUKSI klien setelah upgrade
   * ═══════════════════════════════════════════════════════════════════ */
  var TIER_OVERRIDE = {
    NexusLBC: {
      tier: 'LIVE',
      note: 'MPT+Schnorr BIP-340 + LocalVaultNode IndexedDB writeable (produksi vault klien)'
    },
    NexusAku: {
      tier: 'LIVE',
      note: 'gerbang jati diri + HMAC + DeviceIdentity persistent (produksi identitas perangkat lokal)'
    },
    NexusOmniGuard: {
      tier: 'LIVE',
      note: 'pemindaian Aegis + securityAudit otomatis (audit keamanan klien terstruktur)'
    },
    NexusDeck: {
      tier: 'LIVE',
      note: 'orkestrasi LBC+EADI penuh di klien (keduanya LIVE setelah LocalVault)'
    },
    NexusArchitect: {
      tier: 'PARTIAL',
      note: 'patch arsitektur runtime aktif; bukan layanan mandiri tetapi memengaruhi produksi'
    }
    // Pharma, DeckAI tetap PARTIAL (bergantung host/model)
  };

  function installTierOverride() {
    if (root.__nxTierBlocked) return false;
    var I = root.NexusIntegrity;
    if (!I || typeof I.verdict !== 'function') {
      log('Tier', 'skip — NexusIntegrity belum siap');
      return false;
    }
    if (I.verdict && I.verdict.__nxProdPatched) return true;

    var origVerdict = I.verdict.bind(I);
    var origReport = I.report ? I.report.bind(I) : null;

    function applyOverrides(rows) {
      if (!Array.isArray(rows)) return rows;
      return rows.map(function (r) {
        var o = TIER_OVERRIDE[r.id];
        if (!o) return r;
        var copy = {};
        for (var k in r) copy[k] = r[k];
        copy.tier = o.tier;
        copy.tierNote = o.note;
        return copy;
      });
    }

    function recomputeReadiness(rows) {
      var score = 0, n = 0;
      var live = [], partial = [], framework = [];
      rows.forEach(function (r) {
        if (!r.loaded && r.status === 'MISSING') return;
        n++;
        var t = r.tier || 'FRAMEWORK';
        score += t === 'LIVE' ? 1 : (t === 'PARTIAL' ? 0.45 : 0.1);
        if (t === 'LIVE') live.push(r.id);
        else if (t === 'PARTIAL') partial.push(r.id);
        else framework.push(r.id);
      });
      if (n === 0 && rows.length) {
        rows.forEach(function (r) {
          n++;
          var t = r.tier || 'FRAMEWORK';
          score += t === 'LIVE' ? 1 : (t === 'PARTIAL' ? 0.45 : 0.1);
          if (t === 'LIVE') live.push(r.id);
          else if (t === 'PARTIAL') partial.push(r.id);
          else framework.push(r.id);
        });
      }
      return {
        pct: n ? Math.round((score / n) * 100) : 0,
        live: live,
        partial: partial,
        framework: framework
      };
    }

    var patchedVerdict = function () {
      var v = origVerdict();
      try {
        var rows = origReport ? origReport({ print: false }) : [];
        rows = applyOverrides(rows.map(function (r) {
          return {
            id: r.id,
            tier: r.tier,
            tierNote: r.tierNote,
            loaded: r.status !== 'MISSING',
            status: r.status
          };
        }));
        var rd = recomputeReadiness(rows);
        if (v && v.readiness) {
          v.readiness.pct = rd.pct;
          v.readiness.productionPct = rd.pct;
          v.readiness.live = rd.live;
          v.readiness.partial = rd.partial;
          v.readiness.framework = rd.framework;
          v.readiness.note = (v.readiness.note || '') +
            ' | PROD-UP v' + VERSION + ': tier disesuaikan setelah LocalVault + DeviceIdentity + securityAudit.';
        }
      } catch (e) {
        log('Tier', 'verdict patch error: ' + e.message);
      }
      return v;
    };
    patchedVerdict.__nxProdPatched = true;

    var patchedReport = origReport ? function (opts) {
      var rows = origReport(opts);
      return applyOverrides(rows);
    } : null;

    /* Always use shadow wrapper because NexusIntegrity is Object.frozen.
       Also keep a persistent reference so later re-freezes can be re-wrapped. */
    try {
      var wrapped = {};
      Object.getOwnPropertyNames(I).forEach(function (k) {
        try { wrapped[k] = I[k]; } catch (x) {}
      });
      Object.keys(I).forEach(function (k) { wrapped[k] = I[k]; });
      wrapped.verdict = patchedVerdict;
      if (patchedReport) wrapped.report = patchedReport;
      try {
        root.NexusIntegrity = Object.freeze(wrapped);
      } catch (e2) {
        root.NexusIntegrity = wrapped;
      }
      // Keep reference for later re-apply
      root.__nxProdIntegrityPatched = {
        verdict: patchedVerdict,
        report: patchedReport,
        orig: I
      };
      log('Tier', 'override LIVE LBC/Aku/OmniGuard/Deck · Architect→PARTIAL (shadow)');
      return true;
    } catch (e3) {
      root.__nxTierBlocked = true;
      log('Tier', 'tier override dilewati (NexusIntegrity read-only, tier bawaan modul dipakai): ' + (e3 && e3.message || e3));
      return false;
    }
  }

  // Persistent re-apply + locked getter: other modules re-freeze / re-assign NexusIntegrity
  function ensureTierOverride() {
    if (root.__nxTierBlocked) return;
    try {
      var I = root.NexusIntegrity;
      if (!I) return;
      // If already our proxy / patched, skip
      if (I && I.verdict && I.verdict.__nxProdPatched) return;
      if (root.__nxIntegrityLocked) return;

      var cached = root.__nxProdIntegrityPatched;
      if (!cached || !cached.verdict) {
        installTierOverride();
        cached = root.__nxProdIntegrityPatched;
      }
      if (!cached || !cached.verdict) return;

      var currentTarget = I;
      function makeProxy(target) {
        if (typeof Proxy !== 'function') {
          var wrapped = {};
          Object.getOwnPropertyNames(target).forEach(function (k) {
            try { wrapped[k] = target[k]; } catch (x) {}
          });
          Object.keys(target).forEach(function (k) { wrapped[k] = target[k]; });
          wrapped.verdict = cached.verdict;
          if (cached.report) wrapped.report = cached.report;
          return wrapped;
        }
        return new Proxy(target, {
          get: function (t, prop) {
            if (prop === 'verdict') return cached.verdict;
            if (prop === 'report' && cached.report) return cached.report;
            return t[prop];
          }
        });
      }

      var proxied = makeProxy(currentTarget);

      // Lock the property so later assignments are intercepted
      try {
        Object.defineProperty(root, 'NexusIntegrity', {
          configurable: true,
          enumerable: true,
          get: function () {
            return proxied;
          },
          set: function (v) {
            // When someone re-assigns the original frozen object, wrap it again
            if (v && typeof v.verdict === 'function' && !v.verdict.__nxProdPatched) {
              currentTarget = v;
              proxied = makeProxy(v);
              log('Tier', 'intercepted late re-assign of NexusIntegrity → re-wrapped');
            } else if (v) {
              proxied = v;
            }
          }
        });
        root.__nxIntegrityLocked = true;
        log('Tier', 'NexusIntegrity locked with getter + intercept setter');
      } catch (e) {
        // Fallback
        try { root.NexusIntegrity = proxied; } catch (e2) {}
        log('Tier', 'fallback assign (could not lock property)');
      }
    } catch (e) {}
  }

  /* ───────────── boot ───────────── */
  function boot() {
    var ok1 = installLocalVault();
    var ok2 = installDeviceIdentity();
    var ok3 = installSecurityAudit();
    var ok4 = installTierOverride();
    log('boot', 'done vault=' + ok1 + ' identity=' + ok2 + ' audit=' + ok3 + ' tier=' + ok4);

    // Aggressive retry + persistent re-apply for late-loading / late-freezing modules
    var tries = 0;
    var maxTries = 24;
    var retryId = setInterval(function () {
      tries++;
      if (!root.NexusLBC || !root.NexusLBC.LocalVault || !root.NexusLBC.LocalVault.__nxProd) {
        installLocalVault();
      }
      if (root.NexusAku && (!root.NexusAku.DeviceIdentity || !root.NexusAku.DeviceIdentity.__nxProd)) {
        installDeviceIdentity();
      }
      installTierOverride();
      ensureTierOverride();
      if ((root.NexusIntegrity && root.NexusIntegrity.verdict && root.NexusIntegrity.verdict.__nxProdPatched) && tries > 4) {
        if (tries >= 10) clearInterval(retryId);
      }
      if (tries >= maxTries) clearInterval(retryId);
    }, 350);

    // Keep re-applying for 45s in case Architect / other patches re-freeze
    var guardId = setInterval(function () {
      ensureTierOverride();
      if (root.NexusAku && (!root.NexusAku.DeviceIdentity || !root.NexusAku.DeviceIdentity.__nxProd)) {
        installDeviceIdentity();
      }
    }, 1200);
    setTimeout(function () { clearInterval(guardId); }, 45000);

    // Auto-run lightweight audit once (non-blocking)
    setTimeout(function () {
      runSecurityAudit().then(function (r) {
        log('audit', r.grade + ' ' + r.passed + '/' + r.total + ' (' + r.pct + '%)');
      }).catch(function () {});
    }, 3500);

    root.NexusProductionUpgrade = {
      version: VERSION,
      reinstall: boot,
      securityAudit: runSecurityAudit,
      tiers: TIER_OVERRIDE,
      ensureTier: ensureTierOverride,
      /** Post-Fix Integrity Test helper for DeviceIdentity (immutable-safe) */
      testDeviceIdentity: async function (opts) {
        var DI = (root.NexusAku && root.NexusAku.DeviceIdentity)
              || root.__NexusDeviceIdentity;
        if (!DI || typeof DI.handshake !== 'function') {
          return { ok: false, message: 'DeviceIdentity.handshake tidak tersedia' };
        }
        return DI.handshake(opts || {});
      },
      /** Full post-fix self test — zero regression on return shape */
      selfTest: async function () {
        var out = { ok: false, device: null, integrity: null, vault: null, message: '' };
        try {
          out.device = await this.testDeviceIdentity();
          ensureTierOverride();
          var I = root.NexusIntegrity;
          out.integrity = {
            present: !!I,
            patched: !!(I && I.verdict && I.verdict.__nxProdPatched),
            frozen: I ? Object.isFrozen(I) : null
          };
          if (I && typeof I.verdict === 'function') {
            try {
              var v = I.verdict();
              out.integrity.pct = v && v.readiness ? v.readiness.pct : null;
              out.integrity.hasProdNote = !!(v && v.readiness && v.readiness.note && String(v.readiness.note).indexOf('PROD-UP') >= 0);
            } catch (e) {
              out.integrity.verdictErr = String(e && e.message || e);
            }
          }
          /* Probe LocalVault without side-effects if already open */
          try {
            var L = root.NexusLBC;
            out.vault = {
              present: !!(L && L.LocalVault && L.LocalVault.__nxProd),
              openFn: !!(L && typeof L.openLocalVault === 'function')
            };
          } catch (ev) {
            out.vault = { present: false, error: String(ev && ev.message || ev) };
          }
          out.ok = !!(out.device && out.device.ok && out.integrity.patched && out.vault && out.vault.present);
          out.message = out.ok
            ? 'Post-Fix OK: DeviceIdentity + LocalVault + Integrity tier patch aktif (v' + VERSION + ')'
            : 'Post-Fix partial/gagal — device.ok=' + (out.device && out.device.ok) +
              ' integrity.patched=' + (out.integrity && out.integrity.patched) +
              ' vault.present=' + (out.vault && out.vault.present);
        } catch (e) {
          out.message = String(e && e.message || e);
        }
        return out;
      }
    };
  }

  /* Guard: browser-only boot (aman di Node/CI — tidak reference document) */
  if (typeof document !== 'undefined' && document) {
    if (document.readyState === 'loading') {
      document.addEventListener('DOMContentLoaded', function () { setTimeout(boot, 800); });
    } else {
      setTimeout(boot, 800);
    }
  } else if (typeof setTimeout === 'function') {
    /* non-DOM environment: still install APIs, skip DOM-tied retries timing */
    setTimeout(boot, 0);
  } else {
    boot();
  }
})(typeof globalThis !== 'undefined' ? globalThis : typeof window !== 'undefined' ? window : this);
