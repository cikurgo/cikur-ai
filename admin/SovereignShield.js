/**
 * SovereignShield.js  (hardened revision r2)
 * ─────────────────────────────────────────────────────────────────────────────
 * Zero-Trust execution boundary in ONE file.
 *
 * Architecture:
 *   Caller → execute() → strict envelope → Worker (isolated thread/realm)
 *          → JSON canonicalization → byte-exact validation → verdict envelope
 *          → host re-validation → Promise resolve/reject.
 *
 * Invariants:
 *   - No eval(), no new Function(), no dynamic code paths anywhere.
 *   - Envelope schema is an exact allowlist: { action: string, payload: any }.
 *   - Payload ceiling is byte-exact (UTF-8, via TextEncoder) — 65536 bytes.
 *   - The Worker posts EXACTLY ONE response per received message (success or
 *     failure), which lets the host correlate responses by FIFO order without
 *     polluting the envelope with request IDs (schema stays exactly 2 keys).
 *   - Any protocol anomaly ⇒ fail closed: drain queue, terminate, respawn.
 *   - Circuit breaker: a worker that keeps faulting right after respawn is NOT
 *     respawned forever — after N consecutive faults the shield latches DEAD
 *     and fails closed permanently instead of hot-looping thread creation.
 *
 * Runtime: browser (Blob + Worker). CSP must permit `worker-src blob:`.
 */

'use strict';

/* ─── Boundary policy constants (single source of truth, injected into Worker) ─ */

const MAX_PAYLOAD_BYTES = 65536;  // exactly 64 KiB — byte-exact ceiling (audited)
const MAX_ACTION_BYTES  = 256;    // defense-in-depth: sanity cap on action names
const STATUS_VERIFIED   = '[VERIFIED]';
const STATUS_DENIED     = '[CAPABILITY_DENIED]';
const HOST_ENCODER      = new TextEncoder(); // main-thread mirror of the Worker check

/* [HARDENING] setTimeout() stores its delay as a SIGNED 32-bit integer.
 * A delay above 2^31-1 wraps to a NEGATIVE value and fires almost immediately,
 * which would kill every in-flight request. Clamp instead of overflowing.   */
const MAX_TIMER_DELAY_MS = 2147483647;

/* [HARDENING] Circuit-breaker default: after this many consecutive Worker
 * faults (each followed by a respawn that faults again), the shield stops
 * respawning and latches into a permanent fail-closed DEAD state.           */
const DEFAULT_MAX_CONSECUTIVE_FAULTS = 3;

/* ─── Shared structural helpers (mirrored inside the Worker) ─────────────────── */

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(object, expectedKeys) {
  const keys = Object.keys(object);
  return keys.length === expectedKeys.length &&
         expectedKeys.every((key) => keys.includes(key));
}

/* ─── Typed rejection surface ────────────────────────────────────────────────── */

class SovereignShieldError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'SovereignShieldError';
    this.code = code; // 'CAPABILITY_DENIED' | 'PROTOCOL_VIOLATION' | 'TIMEOUT' | 'TERMINATED'
  }
}

/* ─── SovereignShield ────────────────────────────────────────────────────────── */

class SovereignShield {
  /** Byte-exact ceiling enforced inside the Worker. Exposed for caller tests. */
  static MAX_PAYLOAD_BYTES = MAX_PAYLOAD_BYTES;
  static MAX_ACTION_BYTES  = MAX_ACTION_BYTES;

  #blobUrl = null;
  #worker = null;     // PRIVATE: a public handle let host code overwrite
                      // onmessage/terminate() and silently break the FIFO
                      // correlation invariant. Public API is unchanged.
  #queue = [];        // FIFO of in-flight requests (Worker answers strictly in order)
  #timeoutMs = 10000;
  #allowedActions = null;
  #destroyed = false;
  #dead = false;                    // circuit-breaker latch
  #consecutiveFaults = 0;
  #maxConsecutiveFaults = DEFAULT_MAX_CONSECUTIVE_FAULTS;

  constructor({
    timeoutMs = 10000,
    allowedActions = null,
    maxConsecutiveFaults = DEFAULT_MAX_CONSECUTIVE_FAULTS,
  } = {}) {
    if (typeof Blob === 'undefined' || typeof Worker === 'undefined' ||
        typeof URL?.createObjectURL !== 'function') {
      throw new Error('SovereignShield requires a browser runtime (Blob, URL.createObjectURL, Worker).');
    }
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      throw new TypeError('timeoutMs must be a positive number.');
    }
    /* [HARDENING r2 / B1] A sub-millisecond or sub-1 value (e.g. 0.5) passes
     * the `> 0` guard, but Math.floor(0.5) === 0 and setTimeout(..., 0) fires
     * on the next tick — quarantining every request instantly. Clamp the
     * LOWER bound to 1 ms so the semantic "positive number" is preserved. */
    this.#timeoutMs = Math.max(1, Math.min(Math.floor(timeoutMs), MAX_TIMER_DELAY_MS));
    if (!Number.isFinite(maxConsecutiveFaults) ||
        Math.floor(maxConsecutiveFaults) !== maxConsecutiveFaults ||
        maxConsecutiveFaults < 1) {
      throw new TypeError('maxConsecutiveFaults must be a positive integer.');
    }
    this.#maxConsecutiveFaults = maxConsecutiveFaults;
    if (allowedActions !== null &&
        (!Array.isArray(allowedActions) || !allowedActions.every((a) => typeof a === 'string'))) {
      throw new TypeError('allowedActions must be null or an array of strings.');
    }

    this.#allowedActions = allowedActions === null ? null : Object.freeze([...allowedActions]);

    /* ── Inline Web Worker via Blob ──────────────────────────────────────────
     * The Worker source is embedded in THIS file as a template string. A Blob
     * turns that string into a same-origin resource, and URL.createObjectURL
     * mints a URL the Worker constructor can execute. Result: a genuine
     * isolated thread + realm with zero external files and zero eval-style
     * code paths. The object URL is retained so the Worker can be respawned
     * after a fault; it is revoked in destroy() (revoking immediately after
     * construction can race the script fetch in some engines).             */
    const workerScript = `
'use strict';

/* SovereignShield Worker — untrusted-message gatekeeper.
 * Invariants:
 *   1. Exactly ONE response is posted per received message (success OR any
 *      failure) so the host can correlate responses by FIFO order.
 *   2. No eval / new Function / dynamic code. No DOM. No network. No storage. */

const MAX_PAYLOAD_BYTES = ${MAX_PAYLOAD_BYTES};   // exactly 64 KiB (65536 bytes)
const MAX_ACTION_BYTES  = ${MAX_ACTION_BYTES};    // defense-in-depth cap
const ALLOWED_ACTIONS   = ${JSON.stringify(this.#allowedActions)}; // null => allow all well-formed actions
const STATUS_VERIFIED   = '${STATUS_VERIFIED}';
const STATUS_DENIED     = '${STATUS_DENIED}';
const ENCODER           = new TextEncoder();

function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasExactKeys(object, expectedKeys) {
  const keys = Object.keys(object);
  return keys.length === expectedKeys.length &&
         expectedKeys.every((key) => keys.includes(key));
}

function denied(reason) {
  return Object.freeze({ status: STATUS_DENIED, reason: String(reason) });
}

function handleMessage(raw) {
  /* Layer 1 — STRICT SCHEMA ALLOWLIST on the raw structured clone:
   * a JSON object with EXACTLY "action" (string) and "payload" (any). */
  if (!isPlainObject(raw)) {
    return denied('Schema violation: message must be a JSON object.');
  }
  if (!hasExactKeys(raw, ['action', 'payload'])) {
    return denied('Schema violation: message must contain exactly the properties "action" and "payload".');
  }
  if (typeof raw.action !== 'string') {
    return denied('Schema violation: "action" must be a string.');
  }

  /* Layer 2 — JSON canonicalization (this IS the sanitizer).
   * postMessage uses the structured-clone algorithm, which is looser than
   * JSON (undefined members, BigInt, Map/Set/Date objects, ...). Round-tripping
   * through JSON.stringify -> JSON.parse forces every message into pure JSON:
   *   - undefined / function / symbol members are stripped
   *   - BigInt throws and is rejected outright
   *   - NaN / Infinity become null; Date becomes an ISO string
   * Because the canonical object is never merged into other objects, this also
   * neutralizes prototype-pollution style keys ("__proto__", "constructor"). */
  let canonical;
  try {
    canonical = JSON.parse(JSON.stringify(raw));
  } catch (_) {
    return denied('Validation failure: payload is not JSON-serializable.');
  }
  if (!isPlainObject(canonical) || !hasExactKeys(canonical, ['action', 'payload'])) {
    return denied('Schema violation: required properties did not survive JSON canonicalization.');
  }

  /* Layer 3 — BYTE-SIZE VALIDATION (authoritative check).
   * String.prototype.length counts UTF-16 code units and is WRONG for byte
   * semantics ('𝕏'.length === 2, but it is 4 UTF-8 bytes; conversely, BMP
   * chars count 1 unit but 3 bytes). new TextEncoder().encode(s).length gives
   * the EXACT UTF-8 byte count — the unit the 64 KiB ceiling is defined in.
   * The payload is measured in its canonical JSON serialization, the only
   * form this boundary ever transports. */
  const actionBytes = ENCODER.encode(canonical.action).length;
  if (actionBytes > MAX_ACTION_BYTES) {
    return denied('Policy violation: "action" is ' + actionBytes + ' bytes; cap is ' + MAX_ACTION_BYTES + '.');
  }

  const payloadJson = JSON.stringify(canonical.payload); // cannot be undefined here (key survived canonicalization)
  const payloadBytes = ENCODER.encode(payloadJson).length;
  if (payloadBytes > MAX_PAYLOAD_BYTES) {
    return denied('Policy violation: payload is ' + payloadBytes + ' bytes; limit is exactly ' + MAX_PAYLOAD_BYTES + ' bytes (64 KiB).');
  }

  /* Layer 4 — optional capability allowlist.
   * Configured => default-deny any unregistered action (Zero Trust).
   * null (default) => permissive pass-through of well-formed envelopes. */
  if (ALLOWED_ACTIONS !== null && !ALLOWED_ACTIONS.includes(canonical.action)) {
    return denied('Capability denied: action "' + canonical.action + '" is not registered.');
  }

  /* sanitizedPayload = canonicalized, byte-validated, allowlist-checked data. */
  return Object.freeze({ status: STATUS_VERIFIED, data: canonical.payload });
}

self.onmessage = (event) => {
  let response;
  try {
    response = handleMessage(event.data);
  } catch (err) {
    /* Last resort: a request must NEVER go unanswered, or the host's FIFO
     * correlation would desynchronize. */
    response = denied('Internal boundary fault: ' + ((err && err.message) || 'unknown'));
  }
  try {
    self.postMessage(response);
  } catch (_) {
    /* Unreachable in practice (responses are JSON-canonical by construction);
     * post a minimal denial anyway to preserve one-response-per-message. */
    self.postMessage(denied('Internal boundary fault: response serialization failed.'));
  }
};
`;

    const blob = new Blob([workerScript], { type: 'application/javascript' });
    this.#blobUrl = URL.createObjectURL(blob);
    try {
      this.#worker = new Worker(this.#blobUrl);
    } catch (err) {
      /* If the Worker constructor rejects (e.g. CSP blocked `worker-src blob:`),
       * do not leak the object URL — revoke and rethrow. */
      URL.revokeObjectURL(this.#blobUrl);
      this.#blobUrl = null;
      throw err;
    }
    this.#attachHandlers(this.#worker);
  }

  /* ── Public API ──────────────────────────────────────────────────────────── */

  /**
   * Sends { action, payload } through the boundary.
   * @returns Promise resolving with the sanitized payload on [VERIFIED],
   *          rejecting with SovereignShieldError on [CAPABILITY_DENIED]
   *          or any transport/protocol fault.
   */
  execute(action, payload) {
    if (this.#destroyed) {
      return Promise.reject(new SovereignShieldError('TERMINATED', 'SovereignShield has been destroyed.'));
    }
    /* Circuit-breaker latch: fail fast instead of queueing a request against
     * a permanently dead boundary. */
    if (this.#dead) {
      return Promise.reject(new SovereignShieldError('TERMINATED',
        'SovereignShield is permanently quarantined after repeated worker faults.'));
    }
    /* [HARDENING r2 / B3] Defensive: `#worker` should always be non-null here
     * given the two guards above, but a future refactor or an unforeseen
     * state transition must not leak a raw TypeError to the caller. */
    if (!this.#worker) {
      return Promise.reject(new SovereignShieldError('TERMINATED',
        'SovereignShield has no active worker.'));
    }

    /* Host-side pre-flight: fail fast on obviously invalid input. The Worker
     * re-validates everything from scratch and remains the authoritative
     * enforcement point (trust nothing — not even the calling context). */
    if (typeof action !== 'string') {
      return Promise.reject(new SovereignShieldError('CAPABILITY_DENIED', 'Schema violation: "action" must be a string.'));
    }

    let payloadJson;
    try {
      payloadJson = JSON.stringify(payload);
    } catch (_) {
      return Promise.reject(new SovereignShieldError('CAPABILITY_DENIED', 'Validation failure: payload is not JSON-serializable.'));
    }
    if (typeof payloadJson !== 'string') {
      return Promise.reject(new SovereignShieldError('CAPABILITY_DENIED', 'Validation failure: payload must be JSON-serializable (got undefined).'));
    }

    const payloadBytes = HOST_ENCODER.encode(payloadJson).length;
    if (payloadBytes > MAX_PAYLOAD_BYTES) {
      return Promise.reject(new SovereignShieldError('CAPABILITY_DENIED',
        `Policy violation: payload is ${payloadBytes} bytes; limit is exactly ${MAX_PAYLOAD_BYTES} bytes (64 KiB).`));
    }
    const actionBytes = HOST_ENCODER.encode(action).length;
    if (actionBytes > MAX_ACTION_BYTES) {
      return Promise.reject(new SovereignShieldError('CAPABILITY_DENIED',
        `Policy violation: "action" exceeds ${MAX_ACTION_BYTES} bytes.`));
    }

    return new Promise((resolve, reject) => {
      const request = { resolve, reject, timer: null, settled: false };

      /* Watchdog: if the Worker never answers (hang / compromise), fail closed
       * — reject everything in flight, terminate the thread, respawn clean. */
      request.timer = setTimeout(() => {
        this.#quarantine('TIMEOUT', `Worker did not respond within ${this.#timeoutMs} ms — terminated and respawned.`);
      }, this.#timeoutMs);

      this.#queue.push(request);

      try {
        /* postMessage + handler attachment are synchronous with queue.push,
         * so FIFO order is preserved even if the message is dropped right
         * after a quarantine respawn. */
        this.#worker.postMessage({ action, payload });
      } catch (err) {
        const index = this.#queue.indexOf(request);
        if (index !== -1) this.#queue.splice(index, 1);
        clearTimeout(request.timer);
        if (!request.settled) {
          request.settled = true;
          reject(new SovereignShieldError('CAPABILITY_DENIED',
            'Transport failure: message could not be structured-cloned. ' + ((err && err.message) || '')));
        }
      }
    });
  }

  /** Terminates the Worker thread, revokes the Blob URL, rejects stragglers. */
  destroy() {
    this.#destroyed = true;
    /* [HARDENING r2 / B2] Detach handlers BEFORE terminate() so any message
     * already queued in the event loop cannot fire #onVerdict() against a
     * drained queue (which would be misreported as a protocol violation). */
    this.#detachHandlers(this.#worker);
    for (const request of this.#queue.splice(0)) {
      clearTimeout(request.timer);
      if (!request.settled) {
        request.settled = true;
        request.reject(new SovereignShieldError('TERMINATED', 'SovereignShield destroyed with requests in flight.'));
      }
    }
    if (this.#worker) {
      try { this.#worker.terminate(); } catch (_) { /* already dead */ }
      this.#worker = null;
    }
    if (this.#blobUrl) {
      try { URL.revokeObjectURL(this.#blobUrl); } catch (_) { /* ignore */ }
      this.#blobUrl = null;
    }
  }

  get inflight() {
    return this.#queue.length;
  }

  /** Liveness probe: false after destroy() or after the circuit breaker latched
   *  the boundary into its permanent fail-closed state. */
  get healthy() {
    return !this.#destroyed && !this.#dead;
  }

  /* ── Internals ───────────────────────────────────────────────────────────── */

  #attachHandlers(worker) {
    worker.onmessage = (event) => this.#onVerdict(event.data);
    worker.onerror = (event) =>
      this.#quarantine('PROTOCOL_VIOLATION', 'Worker fault: ' + ((event && event.message) || 'unknown'));
    worker.onmessageerror = () =>
      this.#quarantine('PROTOCOL_VIOLATION', 'Worker emitted an undeserializable message.');
  }

  /* [HARDENING r2 / B2] Explicit detach so a terminated worker can never
   * deliver a stale response into #onVerdict() after a respawn. */
  #detachHandlers(worker) {
    if (!worker) return;
    try { worker.onmessage = null; } catch (_) { /* ignore */ }
    try { worker.onerror = null; } catch (_) { /* ignore */ }
    try { worker.onmessageerror = null; } catch (_) { /* ignore */ }
  }

  #onVerdict(data) {
    const request = this.#queue[0];

    /* Zero-Trust: an unsolicited or malformed response means the Worker is
     * misbehaving — drain, quarantine, respawn. Never consume it blindly. */
    if (!request) {
      this.#quarantine('PROTOCOL_VIOLATION', 'Unsolicited response from Worker.');
      return;
    }

    const verdict = this.#parseVerdict(data);
    if (!verdict) {
      this.#quarantine('PROTOCOL_VIOLATION', 'Malformed response envelope from Worker.');
      return;
    }

    /* A well-formed verdict proves the (possibly respawned) Worker is healthy
     * again — reset the circuit-breaker counter. */
    this.#consecutiveFaults = 0;

    this.#queue.shift();
    clearTimeout(request.timer);

    if (request.settled) return; // defensive: timeout already drained the queue
    request.settled = true;

    if (verdict.status === STATUS_VERIFIED) {
      request.resolve(verdict.data);
    } else {
      request.reject(new SovereignShieldError('CAPABILITY_DENIED', verdict.reason));
    }
  }

  /* Strict response-envelope validation (defense-in-depth against a broken or
   * hostile Worker): the host accepts ONLY the two audited shapes. */
  #parseVerdict(data) {
    if (!isPlainObject(data)) return null;
    if (data.status === STATUS_VERIFIED && hasExactKeys(data, ['status', 'data'])) {
      return Object.freeze({ status: data.status, data: data.data });
    }
    if (data.status === STATUS_DENIED && hasExactKeys(data, ['status', 'reason']) &&
        typeof data.reason === 'string') {
      return Object.freeze({ status: data.status, reason: data.reason });
    }
    return null;
  }

  /* Fail closed: reject every in-flight request, terminate the thread, and
   * respawn a clean Worker from the same immutable Blob URL — UNLESS the
   * circuit breaker has tripped, in which case the boundary latches DEAD
   * and stays fail-closed instead of hot-looping Worker creation. */
  #quarantine(code, message) {
    /* [HARDENING r2 / B2] Detach BEFORE terminate: prevents a straggler
     * message that is already sitting in the event loop from re-entering
     * #onVerdict() after we've drained the queue (would be a false protocol
     * violation and could trip the circuit breaker prematurely). */
    this.#detachHandlers(this.#worker);

    for (const request of this.#queue.splice(0)) {
      clearTimeout(request.timer);
      if (!request.settled) {
        request.settled = true;
        request.reject(new SovereignShieldError(code, message));
      }
    }
    this.#consecutiveFaults += 1;

    if (this.#destroyed || this.#dead || !this.#worker) return;

    if (this.#consecutiveFaults >= this.#maxConsecutiveFaults) {
      /* Circuit breaker OPEN — fail closed permanently. */
      this.#dead = true;
      try { this.#worker.terminate(); } catch (_) { /* already dead */ }
      this.#worker = null;
      /* [HARDENING r2 / H1] DEAD is permanent, so the blob URL will never be
       * fetched again. Revoke eagerly to avoid an object-URL leak on
       * long-running instances that never call destroy(). */
      if (this.#blobUrl) {
        try { URL.revokeObjectURL(this.#blobUrl); } catch (_) { /* ignore */ }
        this.#blobUrl = null;
      }
      return;
    }

    try { this.#worker.terminate(); } catch (_) { /* already dead */ }

    /* [HARDENING r2 / H2] If the blob URL was somehow lost, we cannot
     * legitimately respawn — latch DEAD instead of calling Worker(null). */
    if (!this.#blobUrl) {
      this.#dead = true;
      this.#worker = null;
      return;
    }

    try {
      this.#worker = new Worker(this.#blobUrl);
      this.#attachHandlers(this.#worker);
    } catch (_) {
      /* Respawn itself failed (URL revoked / CSP) — latch DEAD. */
      this.#dead = true;
      this.#worker = null;
      if (this.#blobUrl) {
        try { URL.revokeObjectURL(this.#blobUrl); } catch (__) { /* ignore */ }
        this.#blobUrl = null;
      }
    }
  }
}

/* ─── Environment wiring ───────────────────────────────────────────────────────
 * Loadable as a classic <script> (attaches globalThis.SovereignShield) or via
 * CommonJS. For an ESM pipeline, append: `export default SovereignShield;`    */
if (typeof module !== 'undefined' && typeof module.exports !== 'undefined') {
  module.exports = { SovereignShield, SovereignShieldError };
} else if (typeof globalThis !== 'undefined') {
  globalThis.SovereignShield = SovereignShield;
  globalThis.SovereignShieldError = SovereignShieldError;
}
