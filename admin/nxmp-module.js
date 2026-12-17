/* ===== NXMP v1.1 · Multi-Provider Fallback & Health Check (aditif, zero-regresi) =====
   Urutan dasar (prior) + skor kesehatan (keberhasilan, latensi, kegagalan beruntun):
     1) Pollinations GEN   POST https://gen.pollinations.ai/v1/chat/completions  (keyless; Bearer key opsional bila user mengisi)
        model default community/CloudCompile/fusion-exp-free; katalog: GET /text/models?free=true
        (category=text, paid_only=false, health.status=healthy; urut success_rate; token bucket per_user_rpm)
     2) Pollinations Classic POST https://text.pollinations.ai/openai  (jeda minimum 45 dtk)
     3) AI Horde anonim     POST https://oai.aihorde.net/v1/chat/completions  (Bearer 0000000000, antrean prioritas terendah)
     4) OVHcloud AI Endpoints anonim (maks 2 permintaan / menit / IP / model, dibatasi di sisi klien)
   Mistral free API TIDAK dipakai (HTTP 402); nama model "mistral" selalu diurutkan paling akhir.
   Status: 401/403 auth · 402 billing/kuota · 429 rate limit (Retry-After) · 5xx · timeout 25 dtk → backoff eksponensial + cooldown per provider.
   Semua gagal → nxDegradedResponse() lama: [MODE-DEGRADASI · Command-Only] (alasan = status nyata, tanpa mengarang). */
const NXMP = (function () {
    'use strict';
    const VERSION = '1.1.0';
    const TIMEOUT_MS = 25000;            /* batas tunggu respons pertama per percobaan */
    const TOTAL_BUDGET_MS = 70000;       /* batas total satu permintaan lintas provider */
    const NO_NEW_ATTEMPT_AFTER_MS = 60000;
    const HORDE_TIMEOUT_MS = 30000;      /* Horde = antrean relawan, lebih lambat dari jalur lain */
    const MODELS_TTL_MS = 6 * 3600 * 1000;
    const LS_MODELS = 'nx_mp_free_models_v2';
    const LS_OVH = 'nx_mp_ovh_models_v1';
    const URL_GEN = 'https://gen.pollinations.ai/v1/chat/completions';
    const URL_MODELS = 'https://gen.pollinations.ai/text/models?free=true';
    const URL_CLASSIC = 'https://text.pollinations.ai/openai';
    const URL_HORDE = 'https://oai.aihorde.net/v1/chat/completions';
    const URL_HORDE_MODELS = 'https://oai.aihorde.net/v1/models';
    const HORDE_ANON = '0000000000';     /* key anonim publik resmi AI Horde (bukan rahasia) */
    const LS_HORDE = 'nx_mp_horde_key_v1';
    function hordeKey() { try { const k = (localStorage.getItem(LS_HORDE) || '').trim(); if (/^[\w\-]{10,64}$/.test(k)) return k; } catch (e) {} return HORDE_ANON; }
    function setHordeKey(k) { try { k = String(k || '').trim(); if (!k) localStorage.removeItem(LS_HORDE); else if (/^[\w\-]{10,64}$/.test(k)) localStorage.setItem(LS_HORDE, k); else return false; if (H.horde) { H.horde.cool = 0; H.horde.fails = 0; } return true; } catch (e) { return false; } }
    const DEFAULT_MODEL = 'community/CloudCompile/fusion-exp-free';
    const DEFAULT_RPM = 10;
    const URL_OVH = 'https://oai.endpoints.kepler.ai.cloud.ovh.net/v1/chat/completions';
    const STATIC_FREE = [
        { id: DEFAULT_MODEL, rpm: 10, sr: 1 },
        { id: 'community/YoannDev90/vercel-nemotron-3.5-lightning:free', rpm: 10, sr: 0.9 },
        { id: 'community/Brybod123/bryllm-qwen35-08b', rpm: 10, sr: 0.8 }
    ];
    const LEGACY_MODELS = ['openai', 'openai-fast', 'openai-large', 'qwen-coder', 'qwen-coder-large', 'mistral', 'deepseek', 'grok', 'gemini-flash-lite-3.1', 'perplexity-fast', 'perplexity-reasoning', 'claude-hybridspace', 'claude-fast', 'claude-large', 'llamascout', 'phi'];
    const CLASSIC_MAX_CHARS = 15500;
    const CLASSIC_MODELS = ['openai-fast', 'gpt-oss', 'openai'];     /* 'openai' sendiri sering ditolak server (Invalid model or alias) */
    const COOL = { auth: 15 * 60000, billing: 30 * 60000, cap: 10 * 60000, retryAfterCap: 15 * 60000 };

    const H = {};                        /* id -> health */
    const M = { list: [], at: 0, pending: null, bad: {}, noStream: {}, good: null, classicGood: null };
    const HM = { list: ['koboldcpp/Qwen3-4B', 'koboldcpp/gemma-4-E4B-it'], at: 0, pending: null };
    const B = {};                        /* token bucket per model */
    const KEY = { k: '', until: 0 };     /* key yang ditolak (hanya di memori, tidak pernah disimpan/log) */
    let lastServed = '';

    function lg(level, msg) { try { if (typeof logEvent === 'function') logEvent(level, msg); } catch (e) {} }
    function toast(msg, ms, warn) { try { if (typeof showToast === 'function') showToast(msg, ms || 3000, !!warn); } catch (e) {} }
    function sleepMs(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
    function abortErr() { return new DOMException('Aborted by operator', 'AbortError'); }

    /* ---------- health & skor ---------- */
    function hl(id, label, prior, extra) {
        if (!H[id]) H[id] = Object.assign({ id: id, label: label, prior: prior, ok: 0, ko: 0, fails: 0, lat: 0, cool: 0, gapUntil: 0, sent: [], lastStatus: '', lastNote: '', lastOkAt: 0 }, extra || {});
        return H[id];
    }
    function score(p) {
        const sr = (p.ok + 1) / (p.ok + p.ko + 2);
        const lf = 1 / (1 + (p.lat || 3000) / 10000);
        const pen = 1 - 0.5 * Math.min(p.fails, 4) / 4;
        return p.prior * (0.7 * sr + 0.3 * lf) * pen;
    }
    function waitMs(p) {                 /* 0 = siap dipanggil */
        const n = Date.now();
        let w = Math.max(0, p.cool - n, p.gapUntil - n);
        if (p.kind === 'gen' && !p.keyed) w = Math.max(w, genBucketMin());
        if (p.maxPerMin) {
            p.sent = p.sent.filter(function (t) { return n - t < 60000; });
            if (p.sent.length >= p.maxPerMin) w = Math.max(w, p.sent[0] + 60000 - n);
        }
        return w;
    }
    function markOk(p, lat) {
        p.ok++; p.fails = 0; p.cool = 0; p.lastStatus = 'OK'; p.lastNote = ''; p.lastOkAt = Date.now();
        p.lat = p.lat ? Math.round(0.7 * p.lat + 0.3 * lat) : lat;
        if (p.ok + p.ko > 40) { p.ok *= 0.5; p.ko *= 0.5; }
    }
    function parseRetryAfter(v) {
        if (v == null || v === '') return 0;
        const s = parseFloat(v);
        if (!isNaN(s) && s >= 0) return s;
        const d = Date.parse(v);
        return isNaN(d) ? 0 : Math.max(0, (d - Date.now()) / 1000);
    }
    function classify(status) {
        if (status === 401 || status === 403) return 'auth';
        if (status === 402) return 'billing';
        if (status === 429) return 'rate';
        if (status >= 500) return 'server';
        if (status === 400 || status === 404 || status === 422) return 'badreq';
        return 'http';
    }
    const BASE_BACKOFF = { rate: 30000, server: 10000, timeout: 15000, network: 15000, empty: 20000, http: 15000 };
    function penalize(p, cls, raSec, note) {
        p.ko++; p.fails++; p.lastStatus = cls; p.lastNote = note || '';
        let w;
        if (cls === 'auth') w = COOL.auth;
        else if (cls === 'billing') w = COOL.billing;
        else if (raSec > 0) w = Math.min(raSec * 1000, p.kind === 'ovh' ? 120000 : (cls === 'server' ? 300000 : COOL.retryAfterCap));   /* OVH: limit per menit → cek ulang maks 2 mnt */
        else w = Math.min((BASE_BACKOFF[cls] || 15000) * Math.pow(2, Math.max(0, p.fails - 1)), COOL.cap) + Math.random() * 1000;
        p.cool = Math.max(p.cool, Date.now() + w);
        return w;
    }

    /* ---------- katalog model gratis ---------- */
    function num(v) { const n = parseFloat(v); return isNaN(n) ? null : n; }
    function parseModels(j) {
        let a = Array.isArray(j) ? j : (j && (j.data || j.models || j.result || j.items)) || [];
        if (!Array.isArray(a)) a = [];
        const out = [];
        a.forEach(function (x) {
            const o = (x && typeof x === 'object') ? x : null;
            const id = typeof x === 'string' ? x : (o && (o.name || o.id || o.model));
            if (!id || typeof id !== 'string' || !/^[\w.\-:\/]{1,100}$/.test(id)) return;
            let rpm = null, sr = null;
            if (o) {
                if (o.category !== undefined && o.category !== 'text') return;
                const om = o.output_modalities || o.outputModalities;
                if (Array.isArray(om) && om.length && om.indexOf('text') === -1) return;
                if (o.paid_only === true) return;
                const h = o.health;
                const hs = h && (typeof h === 'string' ? h : (h.status || h.state));
                if (hs !== undefined && hs !== null && String(hs).toLowerCase() !== 'healthy') return;
                rpm = num(o.per_user_rpm);
                if (rpm !== null && rpm <= 0) return;
                sr = num(o.success_rate !== undefined ? o.success_rate : (h && typeof h === 'object' ? h.success_rate : null));
            } else if (/image|video|audio|tts|whisper|embed|flux|dall|sora|veo/i.test(id)) return;
            if (sr !== null && sr > 1) sr = sr / 100;
            if (!out.some(function (e) { return e.id === id; })) out.push({ id: id, rpm: rpm > 0 ? rpm : DEFAULT_RPM, sr: sr === null ? 0.5 : sr });
        });
        out.sort(function (a, b) {
            const am = /mistral/i.test(a.id) ? 1 : 0, bm = /mistral/i.test(b.id) ? 1 : 0;       /* mistral selalu terakhir */
            if (am !== bm) return am - bm;
            return (b.sr - a.sr) || (b.rpm - a.rpm);
        });
        return out;
    }
    function freeList() { return M.list.length ? M.list : STATIC_FREE; }
    function rpmOf(id) { const e = freeList().filter(function (x) { return x.id === id; })[0]; return e ? e.rpm : DEFAULT_RPM; }
    function inCatalog(id) { return freeList().some(function (x) { return x.id === id; }); }
    function modelBad(m) { const t = M.bad[m]; if (!t) return false; if (Date.now() > t) { delete M.bad[m]; return false; } return true; }
    function modelCandidates(requested) {
        const ids = freeList().map(function (x) { return x.id; });
        const first = (requested && inCatalog(requested)) ? [requested] : [];       /* nama legacy (openai, dst.) di luar katalog diabaikan */
        return first.concat([DEFAULT_MODEL, M.good], ids).filter(function (m, i, a) { return m && inCatalog(m) && !modelBad(m) && a.indexOf(m) === i; });
    }
    /* token bucket: patuhi per_user_rpm (kapasitas 85% agar ada margin) */
    function bucketWait(id) {
        const cap = Math.max(1, Math.floor(rpmOf(id) * 0.85)), n = Date.now();
        const b = B[id] || (B[id] = { tok: cap, t: n });
        b.tok = Math.min(cap, b.tok + (n - b.t) * cap / 60000); b.t = n;
        return b.tok >= 1 ? 0 : Math.ceil((1 - b.tok) * 60000 / cap);
    }
    function bucketTake(id) { if (B[id]) B[id].tok -= 1; }
    function genBucketMin() {          /* detik tunggu terpendek untuk model keyless teratas */
        const c = modelCandidates('').slice(0, 3);
        if (!c.length) return 0;
        return Math.min.apply(null, c.map(bucketWait));
    }
    /* sinkron daftar model ke dropdown Pengaturan (aditif; tidak mengubah pilihan tersimpan) */
    function syncUI() {
        try {
            if (typeof PROVIDERS === 'undefined' || !PROVIDERS.pollinations) return;
            const P = PROVIDERS.pollinations, all = freeList().map(function (x) { return x.id; });
            const ids = all.indexOf(DEFAULT_MODEL) !== -1 ? [DEFAULT_MODEL].concat(all.filter(function (x) { return x !== DEFAULT_MODEL; })) : all;
            P.models = ids.concat(LEGACY_MODELS.filter(function (x) { return ids.indexOf(x) === -1; }));
            P.freeSafeModels = ids.concat((P.freeSafeModels || []).filter(function (x) { return ids.indexOf(x) === -1; }));
            if (typeof settings !== 'undefined' && settings && settings.provider === 'pollinations' && typeof refreshModelList === 'function') refreshModelList();
        } catch (e) {}
    }
    function loadModelCache() {
        try {
            const c = JSON.parse(localStorage.getItem(LS_MODELS) || 'null');
            if (c && Array.isArray(c.list) && c.list.length && c.list.every(function (x) { return x && typeof x.id === 'string'; })) { M.list = c.list; M.at = +c.at || 0; }
        } catch (e) {}
    }
    function discover(force) {
        if (M.pending) return M.pending;
        if (!force && M.list.length && Date.now() - M.at < MODELS_TTL_MS) return Promise.resolve(M.list);
        const p = hl('models', 'Katalog model gratis', 0);
        M.pending = (async function () {
            const ctl = new AbortController();
            const tm = setTimeout(function () { try { ctl.abort(); } catch (e) {} }, 8000);
            const t0 = Date.now();
            try {
                const r = await fetch(URL_MODELS, { method: 'GET', mode: 'cors', credentials: 'omit', cache: 'no-store', signal: ctl.signal });
                if (!r.ok) throw new Error('HTTP ' + r.status);
                const l = parseModels(await r.json());
                if (!l.length) throw new Error('tidak ada model healthy/gratis');
                M.list = l; M.at = Date.now();
                try { localStorage.setItem(LS_MODELS, JSON.stringify({ at: M.at, list: l })); } catch (e) {}
                markOk(p, Date.now() - t0);
                syncUI();
                lg('SYSTEM', '[NXMP] katalog: ' + l.length + ' model gratis healthy (teratas: ' + l.slice(0, 3).map(function (x) { return x.id; }).join(', ') + ')');
            } catch (e) {
                p.ko++; p.lastStatus = 'error'; p.lastNote = String((e && e.message) || e);
                lg('SYSTEM', '[NXMP] gagal memuat katalog model (' + p.lastNote + ') — memakai cache/daftar bawaan');
            } finally { clearTimeout(tm); M.pending = null; }
            return M.list;
        })();
        return M.pending;
    }
    async function hordeEnsureModels() {
        if (HM.at && Date.now() - HM.at < MODELS_TTL_MS) return;
        HM.at = Date.now();           /* sekali per 6 jam, berhasil atau tidak */
        const ctl = new AbortController();
        const tm = setTimeout(function () { try { ctl.abort(); } catch (e) {} }, 6000);
        try {
            const r = await fetch(URL_HORDE_MODELS, { method: 'GET', mode: 'cors', credentials: 'omit', cache: 'no-store', signal: ctl.signal });
            if (!r.ok) return;
            const j = await r.json();
            const a = (j && (j.data || j.models)) || (Array.isArray(j) ? j : []);
            const ids = a.map(function (x) { return typeof x === 'string' ? x : (x && (x.id || x.name)); })
                .filter(function (x) { return typeof x === 'string' && /^[\w.\-:\/]{1,100}$/.test(x) && !/embed|image|whisper|tts|flux/i.test(x); });
            if (ids.length) {
                const pref = HM.list.filter(function (x) { return ids.indexOf(x) !== -1; });
                HM.list = pref.concat(ids.filter(function (x) { return pref.indexOf(x) === -1; })).slice(0, 5);
            }
        } catch (e) {} finally { clearTimeout(tm); }
    }

    /* ---------- registri provider ---------- */
    function ovhEntries() {
        let custom = [];
        try { const c = JSON.parse(localStorage.getItem(LS_OVH) || 'null'); if (Array.isArray(c)) custom = c; } catch (e) {}
        const base = [
            { model: 'Qwen3.5-397B-A17B', url: URL_OVH, prior: 0.50 },
            { model: 'gpt-oss-120b', url: URL_OVH, prior: 0.48 },
            { model: 'Mistral-Small-3.2-24B-Instruct-2506', url: URL_OVH, prior: 0.25 }     /* diturunkan: keluarga Mistral */
        ];
        custom.forEach(function (c) {
            if (c && typeof c.model === 'string' && typeof c.url === 'string' && /^https:\/\//.test(c.url)) base.push({ model: c.model, url: c.url, prior: +c.prior || 0.6 });
        });
        return base;
    }
    function registry(hasKey) {
        const list = [];
        if (hasKey && !(KEY.until > Date.now())) list.push(hl('gen-key', 'Pollinations GEN (API key)', 1.2, { kind: 'gen', keyed: true }));
        list.push(hl('gen', 'Pollinations GEN (keyless)', 1.0, { kind: 'gen' }));
        list.push(hl('classic', 'Pollinations Classic', 0.8, { kind: 'classic', minGap: 45000 }));
        list.push(hl('horde', 'AI Horde (anonim)', 0.65, { kind: 'horde' }));
        ovhEntries().forEach(function (o) {
            list.push(hl('ovh:' + o.model, 'OVH ' + o.model, o.prior, { kind: 'ovh', model: o.model, url: o.url, maxPerMin: 2 }));
        });
        return list;
    }

    /* ---------- satu percobaan HTTP ---------- */
    function extractPlain(txt) {
        const t = String(txt || '').trim();
        if (!t || /^<!doctype|^<html/i.test(t)) return '';
        if (t.charAt(0) === '{' || t.charAt(0) === '[') {
            try {
                const j = JSON.parse(t);
                if (j && j.error) return '';
                const c = j && j.choices && j.choices[0];
                const v = c && ((c.message && c.message.content) || (c.delta && c.delta.content) || c.text);
                if (v) return String(v);
                if (j && typeof j.content === 'string') return j.content;
                if (j && typeof j.text === 'string') return j.text;
                return '';
            } catch (e) { /* bukan JSON → teks biasa */ }
        }
        return t;
    }
    function synthSSE(txt) {
        const sse = 'data: ' + JSON.stringify({ choices: [{ delta: { content: txt } }] }) + '\n\ndata: [DONE]\n\n';
        return new Response(sse, { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    async function send(url, headers, payload, sig, plain, timeoutMs) {
        const ctl = new AbortController();
        let timed = false, keep = false;
        const onAb = function () { try { ctl.abort(); } catch (e) {} };
        if (sig) { if (sig.aborted) throw abortErr(); sig.addEventListener('abort', onAb, { once: true }); }
        const lim = timeoutMs || TIMEOUT_MS;
        const tm = setTimeout(function () { timed = true; try { ctl.abort(); } catch (e) {} }, lim);
        const t0 = Date.now();
        try {
            const r = await fetch(url, { method: 'POST', mode: 'cors', credentials: 'omit', cache: 'no-store', signal: ctl.signal, headers: headers, body: JSON.stringify(payload) });
            if (!r.ok) {
                let txt = ''; try { txt = (await r.text()).slice(0, 160); } catch (e) {}
                return { ok: false, cls: classify(r.status), status: r.status, ra: parseRetryAfter(r.headers && r.headers.get && r.headers.get('retry-after')), note: 'HTTP ' + r.status + (txt ? ' ' + txt.replace(/\s+/g, ' ') : '') };
            }
            const ctype = String((r.headers && r.headers.get && r.headers.get('content-type')) || '').toLowerCase();
            if (plain || ctype.indexOf('application/json') !== -1) {      /* balasan non-stream → bungkus jadi SSE untuk pembaca utama */
                const content = extractPlain(await r.text());
                if (!content) return { ok: false, cls: 'empty', status: 200, note: 'HTTP 200 tetapi isi kosong/error' };
                keep = true;
                return { ok: true, res: synthSSE(content), lat: Date.now() - t0 };
            }
            const healthy = await nxPeekStream(r, Math.max(3000, lim - (Date.now() - t0)));
            if (!healthy) {
                try { if (r.body && r.body.cancel) r.body.cancel(); } catch (e) {}
                const slow = Date.now() - t0 >= lim - 600;
                return { ok: false, cls: slow ? 'timeout' : 'empty', status: 200, note: slow ? 'tidak ada data dalam ' + Math.round(lim / 1000) + ' dtk' : 'HTTP 200 tetapi respons kosong/error' };
            }
            keep = true;     /* listener abort sengaja dibiarkan agar tombol Stop memutus stream */
            return { ok: true, res: r, lat: Date.now() - t0 };
        } catch (e) {
            if (sig && sig.aborted) throw abortErr();
            return { ok: false, cls: timed ? 'timeout' : 'network', status: 0, note: timed ? 'timeout ' + Math.round(lim / 1000) + ' dtk' : String((e && e.message) || e) };
        } finally {
            clearTimeout(tm);
            if (!keep && sig) { try { sig.removeEventListener('abort', onAb); } catch (e) {} }
        }
    }

    /* ---------- coba satu provider (maks 2 model bila ditolak 400/404) ---------- */
    async function tryProvider(p, body, sig, key, reasons) {
        const msgsFull = body.messages;
        const extra = {};
        if (typeof body.temperature === 'number') extra.temperature = body.temperature;
        if (typeof body.max_tokens === 'number' && body.max_tokens > 0) extra.max_tokens = body.max_tokens;
        let r;

        if (p.kind === 'classic') {
            const msgs = nxFitPrompt(msgsFull, CLASSIC_MAX_CHARS);
            if (!msgs) { reasons.push(p.label + ': prompt melebihi batas 16.000 karakter jalur Classic (dilewati)'); return null; }
            p.gapUntil = Date.now() + p.minGap;
            const cm = [M.classicGood].concat(CLASSIC_MODELS).filter(function (x, i, a) { return x && a.indexOf(x) === i && !modelBad('classic:' + x); });
            for (let i = 0; i < cm.length; i++) {
                r = await send(URL_CLASSIC, { 'Content-Type': 'application/json', 'Accept': 'text/event-stream' }, { model: cm[i], messages: msgs, stream: true }, sig, false);
                if (!r.ok && r.cls === 'badreq') {            /* alias ditolak → alias berikutnya */
                    M.bad['classic:' + cm[i]] = Date.now() + 600000;
                    if (i < cm.length - 1) { lg('SYSTEM', '[NXMP] Classic: alias "' + cm[i] + '" ditolak (HTTP ' + r.status + ') → coba alias lain'); continue; }
                }
                if (r.ok) M.classicGood = cm[i];
                return finish(p, r, cm[i], reasons);
            }
            return null;
        }

        if (p.kind === 'horde') {
            const msgs = nxFitPrompt(msgsFull, 12000);
            if (!msgs) { reasons.push(p.label + ': prompt terlalu panjang untuk model Horde (dilewati)'); return null; }
            await hordeEnsureModels();
            const hm = HM.list.slice(0, 2);
            for (let i = 0; i < hm.length; i++) {
                r = await send(URL_HORDE, { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + hordeKey() },
                    { model: hm[i], messages: msgs, max_tokens: Math.min(extra.max_tokens || 1024, 1024), stream: false }, sig, true, HORDE_TIMEOUT_MS);
                if (!r.ok && r.cls === 'badreq' && i < hm.length - 1) { lg('SYSTEM', '[NXMP] Horde: model "' + hm[i] + '" ditolak (HTTP ' + r.status + ') → coba berikutnya'); continue; }
                return finish(p, r, hm[i], reasons);
            }
            return null;
        }

        if (p.kind === 'ovh') {
            p.sent.push(Date.now());
            const payload = { model: p.model, messages: msgsFull, stream: true, max_tokens: Math.min(extra.max_tokens || 4096, 8192), temperature: extra.temperature != null ? extra.temperature : 0.7 };
            r = await send(p.url, { 'Content-Type': 'application/json' }, payload, sig, false);
            return finish(p, r, p.model, reasons);
        }

        /* GEN (keyless / key opsional) */
        let cands;
        if (p.keyed) cands = [body.model].concat(modelCandidates(body.model)).filter(function (m, i, a) { return m && a.indexOf(m) === i && !modelBad(m); });
        else cands = modelCandidates(body.model);
        cands = cands.slice(0, 3);
        if (!cands.length) { reasons.push(p.label + ': tidak ada model gratis healthy di katalog'); return null; }
        let sentAny = false, waitNote = '';
        for (let i = 0; i < cands.length; i++) {
            const m = cands[i];
            if (!p.keyed) {                               /* antrean lokal: patuhi per_user_rpm */
                const bw = bucketWait(m);
                if (bw > 0) {
                    if (bw <= 4000) { await nxSleepAbortable(bw, sig); if (sig && sig.aborted) throw abortErr(); }
                    else { waitNote = 'token bucket ' + Math.ceil(bw / 1000) + ' dtk (' + rpmOf(m) + ' rpm)'; continue; }
                }
                bucketTake(m);
            }
            sentAny = true;
            const headers = { 'Content-Type': 'application/json', 'Accept': 'text/event-stream' };
            if (p.keyed) headers['Authorization'] = 'Bearer ' + key;
            const payload = Object.assign({ model: m, messages: msgsFull, max_tokens: extra.max_tokens || 4096, stream: !M.noStream[m] }, extra.temperature != null ? { temperature: extra.temperature } : {});
            r = await send(URL_GEN, headers, payload, sig, !!M.noStream[m]);
            if (!r.ok && r.cls === 'badreq' && payload.stream) {      /* sebagian model komunitas tak mendukung stream → ulang non-stream */
                M.noStream[m] = true; payload.stream = false;
                r = await send(URL_GEN, headers, payload, sig, true);
            }
            if (!r.ok && r.cls === 'badreq') {
                M.bad[m] = Date.now() + 600000;
                if (i < cands.length - 1) { lg('SYSTEM', '[NXMP] model "' + m + '" ditolak (HTTP ' + r.status + ') → coba model lain'); continue; }
            }
            return finish(p, r, m, reasons);
        }
        if (!sentAny) reasons.push(p.label + ': ' + (waitNote || 'semua model dibatasi'));
        return null;
    }
    function finish(p, r, model, reasons) {
        if (r.ok) {
            markOk(p, r.lat);
            if (p.kind === 'gen' && !p.keyed) M.good = model;
            lg('OK', '[NXMP] ' + p.label + ' aktif (model ' + model + ', ' + r.lat + ' ms)');
            if (lastServed !== p.id) {
                if (lastServed) toast('Jalur AI: ' + p.label, 2600, false);
                lastServed = p.id;
            }
            try { window.dispatchEvent(new CustomEvent('nexus:provider', { detail: { id: p.id, label: p.label, model: model, latency: r.lat } })); } catch (e) {}
            return r.res;
        }
        let w = 0;
        if (r.cls === 'badreq') { p.lastStatus = 'badreq'; p.lastNote = r.note; p.ko++; w = p.kind === 'classic' ? 600000 : 20000; p.cool = Math.max(p.cool, Date.now() + w); }
        else w = penalize(p, r.cls, r.ra, r.note);
        if (p.keyed && (r.cls === 'auth' || r.cls === 'billing')) {
            KEY.until = Date.now() + (r.cls === 'billing' ? COOL.billing : COOL.auth);
            toast('API key Pollinations ' + (r.cls === 'billing' ? 'kuota habis (402)' : 'ditolak (' + r.status + ')') + ' — beralih ke jalur keyless', 3800, true);
        }
        if (r.cls === 'network' && p.kind === 'ovh') {      /* satu host OVH tak terjangkau → semua model OVH percuma */
            Object.keys(H).forEach(function (k) { if (H[k].kind === 'ovh' && H[k].url === p.url) H[k].cool = Math.max(H[k].cool, p.cool); });
        }
        const label = { auth: 'auth (401/403)', billing: 'billing/kuota habis (402)', rate: 'rate limit (429)', server: 'server (5xx)', timeout: 'timeout', network: 'jaringan/CORS', empty: 'respons kosong', badreq: 'permintaan ditolak', http: 'HTTP' }[r.cls] || r.cls;
        lg('SYSTEM', '[NXMP] ' + p.label + ' gagal: ' + label + ' — ' + (r.note || '') + ' · jeda ' + Math.round(w / 1000) + ' dtk');
        let hint = '';
        if (p.id === 'gen' && r.cls === 'auth') hint = ' — GEN menolak akses tanpa key untuk model ini (isi key di Pengaturan bila perlu)';
        else if (p.kind === 'classic' && r.cls === 'badreq') hint = ' — endpoint Classic menolak format permintaan';
        else if (p.kind === 'horde' && r.cls === 'auth') hint = ' — Horde menolak key anonim; daftar gratis di aihorde.net/register lalu NexusMP.setHordeKey("key")';
        else if (p.kind === 'horde' && (r.cls === 'rate' || r.cls === 'timeout' || r.cls === 'server')) hint = ' — antrean relawan Horde (prioritas anonim terendah) sedang padat';
        else if (p.kind === 'ovh' && r.cls === 'rate') hint = ' — kuota anonim OVH hanya 2/menit/IP (IP seluler sering dipakai bersama)';
        let srv = String(r.note || '').replace(/^HTTP \d+\s*/, '');
        try { const j = JSON.parse(srv); const e = j && (j.error || j.message || j.detail); srv = typeof e === 'string' ? e : (e && (e.message || e.code)) || srv; } catch (e) {}
        srv = srv.replace(/[\r\n"{}]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 90);
        reasons.push(p.label + ': ' + label + (r.status ? ' [' + r.status + ']' : '') + (srv && r.status ? ' «' + srv + '»' : '') + ', jeda ' + Math.round(w / 1000) + ' dtk' + hint);
        return null;
    }

    /* ---------- rute utama ---------- */
    async function route(bodyStr, sig, key) {
        let body;
        try { body = JSON.parse(bodyStr); } catch (e) { body = null; }
        if (!body || !Array.isArray(body.messages) || !body.messages.length) throw new Error('NXMP: body permintaan tidak valid');
        key = (key || '').trim();
        if (key && KEY.k !== key) { KEY.k = key; KEY.until = 0; }      /* key diganti → coba lagi */
        if (!M.list.length) { await Promise.race([discover(false), sleepMs(3000)]); }
        else if (Date.now() - M.at >= MODELS_TTL_MS) { discover(false); }

        const t0 = Date.now();
        const reasons = [];
        const ready = registry(!!key).filter(function (p) {
            const w = waitMs(p);
            if (w > 0) {
                const why = p.gapUntil > Date.now() && p.cool <= Date.now() ? 'jeda minimum antar-permintaan' : (p.maxPerMin && p.sent.length >= p.maxPerMin && p.cool <= Date.now() ? 'batas 2 permintaan/menit' : 'cooldown ' + p.lastStatus);
                reasons.push(p.label + ': ' + why + ' ' + Math.ceil(w / 1000) + ' dtk');
                return false;
            }
            return true;
        }).sort(function (a, b) { if (!!a.keyed !== !!b.keyed) return a.keyed ? -1 : 1; return score(b) - score(a); });   /* key yang diisi user selalu dicoba dulu */
        if (key && KEY.until > Date.now()) reasons.unshift('API key Pollinations: ditolak/kuota habis — dilewati ' + Math.ceil((KEY.until - Date.now()) / 60000) + ' mnt');

        for (let i = 0; i < ready.length; i++) {
            if (sig && sig.aborted) throw abortErr();
            if (Date.now() - t0 > NO_NEW_ATTEMPT_AFTER_MS) { reasons.push('anggaran waktu permintaan habis'); break; }
            const res = await tryProvider(ready[i], body, sig, key, reasons);
            if (res) return res;
        }
        if (sig && sig.aborted) throw abortErr();

        /* semua gagal → mode degradasi (UI hidup, perintah lokal jalan, tanpa mengarang status) */
        let minWait = Infinity;
        registry(!!key).forEach(function (p) { const w = waitMs(p); if (w > 0 && w < minWait) minWait = w; });
        const secs = Math.min(Math.max(Math.ceil((isFinite(minWait) ? minWait : 15000) / 1000), 5), 120);
        return nxDegradedResponse(reasons, secs);
    }

    /* ---------- API publik ringan ---------- */
    function status() {
        return registry(!!KEY.k && KEY.until <= Date.now()).map(function (p) {
            const w = waitMs(p);
            return { id: p.id, label: p.label, state: w > 0 ? 'cooldown' : 'ready', waitSec: Math.ceil(w / 1000), score: +score(p).toFixed(3), ok: Math.round(p.ok), fail: Math.round(p.ko), latencyMs: p.lat, last: p.lastStatus || '-', note: p.lastNote };
        }).sort(function (a, b) { return b.score - a.score; });
    }
    async function ping() {
        const l = await discover(true);
        return { models: l.length, sample: l.slice(0, 6), status: status() };
    }
    function reset() { Object.keys(H).forEach(function (k) { if (k !== 'models') { H[k].cool = 0; H[k].gapUntil = 0; H[k].fails = 0; H[k].sent = []; } }); KEY.until = 0; M.bad = {}; }

    loadModelCache();
    syncUI();
    try {
        setTimeout(function () {
            try { if (navigator.onLine !== false && (!M.list.length || Date.now() - M.at >= MODELS_TTL_MS)) discover(false); } catch (e) {}
        }, 4000);
    } catch (e) {}

    return { VERSION: VERSION, DEFAULT_MODEL: DEFAULT_MODEL, route: route, status: status, ping: ping, reset: reset, refreshModels: function () { return discover(true); }, setHordeKey: setHordeKey };
})();
try { window.NexusMP = Object.freeze({ version: NXMP.VERSION, status: NXMP.status, ping: NXMP.ping, reset: NXMP.reset, refreshModels: NXMP.refreshModels, setHordeKey: NXMP.setHordeKey }); } catch (e) {}
