(function () {
  'use strict';

  const TEST_CONFIG = {};
  const CFG = Object.assign({
    manifestUrl: 'manifest.json',
    concurrency: 4,
    retries: 3,
    retryBaseMs: 350,
    maxRetryDelayMs: 4000,
    requestTimeoutMs: 120000,
    manifestTimeoutMs: 20000,
    disableOPFS: false,
    disableCacheStorage: false,
    forceNetwork: false,
    fsPackDir: '/tmp/rtt39-packs',
    cacheName: 'rtt39-public39-2-assets-v1',
    metaKey: 'rtt39.public39-2.meta.v1',
    forceKey: 'rtt39.public39-2.force.v1',
    startupPrefetch: [],
    showToast: true
  }, TEST_CONFIG);

  const nativeFetch = window.fetch.bind(window);
  const $ = (id) => document.getElementById(id);
  const nowMs = () => performance.now();
  const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const HEX64 = /^[0-9a-f]{64}$/;
  const PACK_ID = /^[a-z0-9][a-z0-9_.-]{0,63}$/;
  const cloudConfig = Object.freeze({ enabled: false });
  window.RTT39Cloud = Object.freeze({
    version: 'public39-2-offline-1',
    getConfig: function () { return JSON.stringify(cloudConfig); }
  });

  function isCloudRequest() {
    return false;
  }

  const metrics = {
    loader: 'web39-loader-public39-2',
    startedAt: new Date().toISOString(),
    networkRequests: 0,
    networkBytes: 0,
    cacheHits: 0,
    cacheHitBytes: 0,
    cacheMisses: 0,
    cacheWrites: 0,
    cachePruned: 0,
    corruptCache: 0,
    retries: 0,
    errors: 0,
    storageBackend: 'detecting',
    storageWarnings: [],
    assetFetches: [],
    packRequests: [],
    prefetch: { armed: [], completed: [], consumed: 0, failed: [] },
    marks: [],
    boot: {},
    timings: {}
  };

  const state = {
    phase: 'idle',
    running: false,
    releaseId: null,
    gameVersion: null,
    storageBackend: 'detecting',
    engineSource: null,
    coreSource: null,
    handler: null,
    canRequestPacks: false,
    pendingGameEvents: [],
    seq: 0,
    packs: new Map(),
    errors: [],
    boot: {
      fallback: false,
      fallbackFrom: null,
      latestReleaseId: null,
      forced: false,
      revision: 0
    }
  };

  let activeManifest = null;
  let activeBaseUrl = new URL('./', document.baseURI).href;
  let engine = null;
  let engineWasmBytes = null;
  let engineWasmPath = null;
  let bootInProgress = false;
  let requestSeq = 0;
  let pendingPackRequests = new Map();
  let activeManifestName = '';

  function emitEvent(event) {
    const payload = Object.assign({
      seq: ++state.seq,
      releaseId: activeManifest ? activeManifest.releaseId : null,
      ts: Date.now()
    }, event);
    if (event.type === 'error') {
      metrics.errors++;
    }
    try {
      window.dispatchEvent(new CustomEvent('rtt39-pack-event', { detail: payload }));
    } catch (_) {}
    const encoded = JSON.stringify(payload);
    if (typeof state.handler === 'function') {
      try {
        state.handler(encoded);
      } catch (err) {
        state.errors.push({ at: new Date().toISOString(), message: 'game handler error: ' + err });
      }
    } else {
      state.pendingGameEvents.push(encoded);
      if (state.pendingGameEvents.length > 256) {
        state.pendingGameEvents.splice(0, state.pendingGameEvents.length - 256);
      }
    }
    return payload;
  }

  function registerHandler(fn) {
    if (typeof fn !== 'function') {
      return { ok: false, error: 'handler must be a function' };
    }
    state.handler = fn;
    const queued = state.pendingGameEvents.splice(0);
    for (const encoded of queued) {
      try {
        state.handler(encoded);
      } catch (err) {
        state.errors.push({ at: new Date().toISOString(), message: 'queued handler error: ' + err });
      }
    }
    return { ok: true };
  }

  function uiSetBoot(visible) {
    const boot = $('boot');
    if (boot) {
      boot.hidden = !visible;
    }
  }

  function uiMessage(text) {
    const el = $('boot-msg');
    if (el) {
      el.textContent = text;
    }
  }

  function uiVersion(manifest) {
    const el = $('boot-version');
    if (!el || !manifest) {
      return;
    }
    el.textContent = (manifest.gameVersion || '1.0.0.39') + ' · 公開試玩版';
  }

  function uiProgress(loaded, total, suffix) {
    const bar = $('boot-progress');
    if (bar) {
      const max = total > 0 ? total : 1;
      bar.max = max;
      bar.value = Math.max(0, Math.min(loaded, max));
    }
    if (total > 0) {
      const pct = Math.round((Math.min(loaded, total) / total) * 100);
      const detail = suffix ? ' · ' + suffix : '';
      uiMessage('載入引擎與首包 ' + pct + '% · ' + (loaded / 1e6).toFixed(1) + ' / ' + (total / 1e6).toFixed(1) + ' MB' + detail);
    }
  }

  function uiError(err, prefix) {
    const box = $('boot-error');
    const btn = $('boot-retry');
    uiSetBoot(true);
    if (box) {
      box.textContent = (prefix || '載入失敗') + ' · ' + (err && err.message ? err.message : String(err));
    }
    if (btn) {
      btn.hidden = false;
    }
  }

  let toastTimer = 0;
  function uiToast(text, sticky) {
    if (!CFG.showToast) {
      return;
    }
    const el = $('toast');
    if (!el) {
      return;
    }
    el.textContent = text;
    el.classList.add('show');
    clearTimeout(toastTimer);
    if (!sticky) {
      toastTimer = setTimeout(() => el.classList.remove('show'), 2400);
    }
  }

  function logPack(stage, id, detail) {
    try {
      console.info('[RTT39] pack ' + stage + ' ' + id + (detail ? ' ' + detail : ''));
    } catch (_) {}
  }

  function resolveSiteUrl(relative) {
    if (typeof relative !== 'string' || !relative || relative.startsWith('/') || relative.includes('://') || relative.split('/').includes('..')) {
      throw Object.assign(new Error('不安全或無效的相對 URL: ' + relative), { code: 'manifest', retryable: false });
    }
    return new URL(relative, activeBaseUrl).href;
  }

  function validateAssetRecord(record, label) {
    if (!record || typeof record !== 'object') {
      throw Object.assign(new Error(label + ' 缺少資產資料'), { code: 'manifest', retryable: false });
    }
    if (typeof record.url !== 'string' || !record.url) {
      throw Object.assign(new Error(label + ' 缺少 URL'), { code: 'manifest', retryable: false });
    }
    resolveSiteUrl(record.url);
    if (!Number.isSafeInteger(record.size) || record.size < 0) {
      throw Object.assign(new Error(label + ' size 無效'), { code: 'manifest', retryable: false });
    }
    if (typeof record.sha256 !== 'string' || !HEX64.test(record.sha256)) {
      throw Object.assign(new Error(label + ' sha256 無效'), { code: 'manifest', retryable: false });
    }
  }

  function validateManifest(manifest) {
    const bad = (msg) => {
      throw Object.assign(new Error('manifest: ' + msg), { code: 'manifest', retryable: false });
    };
    if (!manifest || typeof manifest !== 'object') {
      bad('不是物件');
    }
    if (manifest.schema !== 1) {
      bad('schema 不是 1');
    }
    if (typeof manifest.releaseId !== 'string' || !/^[A-Za-z0-9._-]{1,100}$/.test(manifest.releaseId)) {
      bad('releaseId 無效');
    }
    if (typeof manifest.gameVersion !== 'string' || !manifest.gameVersion) {
      bad('gameVersion 無效');
    }
    if (typeof manifest.core !== 'string' || !PACK_ID.test(manifest.core)) {
      bad('core 無效');
    }
    if (!manifest.engine || typeof manifest.engine !== 'object') {
      bad('engine 無效');
    }
    validateAssetRecord(manifest.engine.wasm, 'engine.wasm');
    validateAssetRecord(manifest.engine.js, 'engine.js');
    if (manifest.engine.worklets !== undefined) {
      if (!Array.isArray(manifest.engine.worklets)) {
        bad('engine.worklets 不是陣列');
      }
      manifest.engine.worklets.forEach((w, i) => validateAssetRecord(w, 'engine.worklets[' + i + ']'));
    }
    if (!manifest.packs || typeof manifest.packs !== 'object' || Array.isArray(manifest.packs)) {
      bad('packs 無效');
    }
    const ids = Object.keys(manifest.packs);
    for (const id of ids) {
      if (!PACK_ID.test(id)) {
        bad('pack ID 無效: ' + id);
      }
      const pack = manifest.packs[id];
      validateAssetRecord(pack, 'packs.' + id);
      if (!Array.isArray(pack.deps) || pack.deps.some((dep) => typeof dep !== 'string' || !PACK_ID.test(dep))) {
        bad('pack deps 無效: ' + id);
      }
      for (const dep of pack.deps) {
        if (!manifest.packs[dep]) {
          bad('pack ' + id + ' 缺少依賴 ' + dep);
        }
        if (dep === manifest.core && id !== manifest.core) {
          // core 已作為主 pack 啟動；容許顯式列出，但 topology 會略過 core。
        }
      }
    }
    if (!manifest.packs[manifest.core]) {
      bad('找不到 core pack: ' + manifest.core);
    }
    if (manifest.packs[manifest.core].deps.length) {
      bad('core pack 不應有 deps');
    }
    // 檢查循環及依賴圖完整。
    const visiting = new Set();
    const done = new Set();
    const visit = (id) => {
      if (done.has(id)) {
        return;
      }
      if (visiting.has(id)) {
        bad('pack 依賴循環: ' + id);
      }
      visiting.add(id);
      for (const dep of manifest.packs[id].deps) {
        visit(dep);
      }
      visiting.delete(id);
      done.add(id);
    };
    ids.forEach(visit);
    return manifest;
  }

  function topoPlan(manifest, targetId) {
    if (!manifest.packs[targetId]) {
      throw Object.assign(new Error('未知的邏輯包: ' + targetId), { code: 'unknown-pack', retryable: false });
    }
    const order = [];
    const visiting = new Set();
    const visited = new Set();
    const visit = (id) => {
      if (visited.has(id) || id === manifest.core) {
        return;
      }
      if (visiting.has(id)) {
        throw Object.assign(new Error('pack 依賴循環: ' + id), { code: 'manifest', retryable: false });
      }
      visiting.add(id);
      for (const dep of manifest.packs[id].deps) {
        visit(dep);
      }
      visiting.delete(id);
      visited.add(id);
      order.push(Object.assign({ id }, manifest.packs[id]));
    };
    visit(targetId);
    return order;
  }

  async function sha256Hex(buffer) {
    if (!window.crypto || !window.crypto.subtle) {
      throw Object.assign(new Error('此瀏覽器不支援 SHA-256 校驗'), { code: 'crypto', retryable: false });
    }
    const digest = await window.crypto.subtle.digest('SHA-256', buffer);
    let out = '';
    const bytes = new Uint8Array(digest);
    for (let i = 0; i < bytes.length; i++) {
      out += bytes[i].toString(16).padStart(2, '0');
    }
    return out;
  }

  class Semaphore {
    constructor(limit) {
      this.limit = Math.max(1, Number(limit) || 1);
      this.active = 0;
      this.maxObserved = 0;
      this.queue = [];
    }
    async run(fn) {
      if (this.active >= this.limit) {
        await new Promise((resolve) => this.queue.push(resolve));
      }
      this.active++;
      this.maxObserved = Math.max(this.maxObserved, this.active);
      try {
        return await fn();
      } finally {
        this.active--;
        const next = this.queue.shift();
        if (next) {
          next();
        }
      }
    }
  }

  const networkSem = new Semaphore(CFG.concurrency);

  const stores = {
    opfs: {
      id: 'opfs',
      available: false,
      dir: null,
      async init() {
        if (CFG.disableOPFS || !navigator.storage || typeof navigator.storage.getDirectory !== 'function') {
          return false;
        }
        try {
          const root = await navigator.storage.getDirectory();
          const scope = await root.getDirectoryHandle('rtt39', { create: true });
          this.dir = await scope.getDirectoryHandle('v1', { create: true });
          const probeName = '.probe-' + Date.now().toString(36) + '-' + Math.random().toString(36).slice(2);
          const probe = await this.dir.getFileHandle(probeName, { create: true });
          const writer = await probe.createWritable();
          try {
            await writer.write(new Uint8Array([1]));
            await writer.close();
          } catch (err) {
            try { await writer.abort(); } catch (_) {}
            throw err;
          }
          await this.dir.removeEntry(probeName);
          this.available = true;
          return true;
        } catch (err) {
          this.available = false;
          this.dir = null;
          metrics.storageWarnings.push('opfs-init: ' + (err && err.name ? err.name : 'error') + ': ' + (err && err.message ? err.message : String(err)));
          return false;
        }
      },
      async get(sha) {
        if (!this.dir) {
          return null;
        }
        try {
          const handle = await this.dir.getFileHandle(sha + '.bin');
          const file = await handle.getFile();
          return await file.arrayBuffer();
        } catch (err) {
          if (err && err.name === 'NotFoundError') {
            return null;
          }
          throw err;
        }
      },
      async put(sha, buffer) {
        if (!this.dir) {
          throw new Error('OPFS unavailable');
        }
        const handle = await this.dir.getFileHandle(sha + '.bin', { create: true });
        const writer = await handle.createWritable();
        try {
          await writer.write(new Uint8Array(buffer));
          await writer.close();
        } catch (err) {
          try { await writer.abort(); } catch (_) {}
          try { await this.dir.removeEntry(sha + '.bin'); } catch (_) {}
          throw err;
        }
      },
      async delete(sha) {
        if (!this.dir) {
          return;
        }
        try {
          await this.dir.removeEntry(sha + '.bin');
        } catch (err) {
          if (!err || err.name !== 'NotFoundError') {
            throw err;
          }
        }
      },
      async list() {
        if (!this.dir) {
          return [];
        }
        const names = [];
        for await (const [name, handle] of this.dir.entries()) {
          if (handle.kind === 'file' && name.endsWith('.bin')) {
            names.push(name.slice(0, -4));
          }
        }
        return names;
      }
    },
    cache: {
      id: 'cache',
      available: false,
      cache: null,
      async init() {
        if (CFG.disableCacheStorage || !('caches' in window)) {
          return false;
        }
        try {
          this.cache = await caches.open(CFG.cacheName);
          this.available = true;
          return true;
        } catch (err) {
          this.available = false;
          metrics.storageWarnings.push('cache-init: ' + (err && err.name ? err.name : 'error') + ': ' + (err && err.message ? err.message : String(err)));
          return false;
        }
      },
      key(sha) {
        return new URL('__rtt39_assets__/' + sha, document.baseURI).href;
      },
      async get(sha) {
        if (!this.cache) {
          return null;
        }
        const res = await this.cache.match(this.key(sha));
        if (!res || !res.ok) {
          return null;
        }
        return await res.arrayBuffer();
      },
      async put(sha, buffer) {
        if (!this.cache) {
          throw new Error('CacheStorage unavailable');
        }
        await this.cache.put(this.key(sha), new Response(buffer, {
          status: 200,
          headers: { 'Content-Type': 'application/octet-stream' }
        }));
      },
      async delete(sha) {
        if (this.cache) {
          await this.cache.delete(this.key(sha));
        }
      },
      async list() {
        if (!this.cache) {
          return [];
        }
        const keys = await this.cache.keys();
        return keys.map((request) => request.url.split('/').pop()).filter(Boolean);
      }
    }
  };

  let primaryStore = null;
  let cacheInitTried = false;

  async function ensureCacheStore() {
    if (stores.cache.available) {
      return true;
    }
    if (cacheInitTried) {
      return false;
    }
    cacheInitTried = true;
    return await stores.cache.init();
  }

  async function initStorage() {
    if (CFG.forceNetwork) {
      state.storageBackend = 'network';
      metrics.storageBackend = 'network';
      return;
    }
    const opfsOk = await stores.opfs.init();
    if (opfsOk) {
      primaryStore = stores.opfs;
      state.storageBackend = 'opfs';
      metrics.storageBackend = 'opfs';
      return;
    }
    const cacheOk = await ensureCacheStore();
    if (cacheOk) {
      primaryStore = stores.cache;
      state.storageBackend = 'cache';
      metrics.storageBackend = 'cache';
      return;
    }
    primaryStore = null;
    state.storageBackend = 'network';
    metrics.storageBackend = 'network';
  }

  async function tryReadStore(store, asset) {
    if (!store || !store.available) {
      return null;
    }
    let buf = null;
    try {
      buf = await store.get(asset.sha256);
    } catch (err) {
      metrics.storageWarnings.push(store.id + '-get: ' + (err && err.name ? err.name : 'error'));
      return null;
    }
    if (!buf) {
      return null;
    }
    if (buf.byteLength !== asset.size) {
      metrics.corruptCache++;
      metrics.storageWarnings.push(store.id + '-corrupt-size: ' + asset.sha256.slice(0, 12));
      try { await store.delete(asset.sha256); } catch (_) {}
      return null;
    }
    let hash = '';
    try {
      hash = await sha256Hex(buf);
    } catch (_) {
      return null;
    }
    if (hash !== asset.sha256) {
      metrics.corruptCache++;
      metrics.storageWarnings.push(store.id + '-corrupt-sha: ' + asset.sha256.slice(0, 12));
      try { await store.delete(asset.sha256); } catch (_) {}
      return null;
    }
    return { buffer: buf, from: store.id, sha256: asset.sha256, size: asset.size };
  }

  async function readCached(asset) {
    if (CFG.forceNetwork) {
      return null;
    }
    let found = await tryReadStore(primaryStore, asset);
    if (found) {
      return found;
    }
    if (primaryStore === stores.opfs && !CFG.disableCacheStorage) {
      if (await ensureCacheStore()) {
        found = await tryReadStore(stores.cache, asset);
        if (found) {
          return found;
        }
      }
    }
    return null;
  }

  async function writeCache(asset, buffer) {
    if (CFG.forceNetwork) {
      return null;
    }
    const candidates = [];
    if (primaryStore) {
      candidates.push(primaryStore);
    } else if (!CFG.disableCacheStorage && await ensureCacheStore()) {
      candidates.push(stores.cache);
    }
    if (primaryStore === stores.opfs && !CFG.disableCacheStorage) {
      if (await ensureCacheStore()) {
        candidates.push(stores.cache);
      }
    }
    for (const store of candidates) {
      try {
        await store.put(asset.sha256, buffer);
        metrics.cacheWrites++;
        if (primaryStore !== store) {
          primaryStore = store;
          state.storageBackend = store.id;
          metrics.storageBackend = store.id;
        }
        return store.id;
      } catch (err) {
        metrics.storageWarnings.push(store.id + '-put: ' + (err && err.name ? err.name : 'error') + ': ' + (err && err.message ? err.message : String(err)));
        if (store === stores.opfs) {
          stores.opfs.available = false;
          stores.opfs.dir = null;
        }
      }
    }
    return null;
  }

  async function pruneStaleAssets(meta) {
    if (CFG.forceNetwork) {
      return;
    }
    const keep = new Set();
    for (const manifest of [meta.lastGood, meta.rollback]) {
      if (!manifest || typeof manifest !== 'object') {
        continue;
      }
      const assets = [];
      if (manifest.engine && manifest.engine.wasm) {
        assets.push(manifest.engine.wasm);
      }
      if (manifest.packs) {
        assets.push(...Object.values(manifest.packs));
      }
      for (const asset of assets) {
        if (asset && typeof asset.sha256 === 'string') {
          keep.add(asset.sha256);
        }
      }
    }
    if (!keep.size) {
      return;
    }
    for (const store of [stores.opfs, stores.cache]) {
      if (!store.available) {
        continue;
      }
      try {
        const names = await store.list();
        for (const sha of names) {
          if (!keep.has(sha)) {
            await store.delete(sha);
            metrics.cachePruned++;
          }
        }
      } catch (err) {
        metrics.storageWarnings.push(store.id + '-prune: ' + (err && err.name ? err.name : 'error'));
      }
    }
  }

  function makeHttpError(status, url) {
    const err = new Error('HTTP ' + status + ' · ' + url);
    err.status = status;
    err.code = 'http-' + status;
    err.retryable = status === 408 || status === 425 || status === 429 || status >= 500;
    return err;
  }

  async function fetchBufferOnce(url, opts) {
    const options = opts || {};
    const controller = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, options.timeoutMs || CFG.requestTimeoutMs);
    try {
      let response;
      try {
        response = await nativeFetch(url, Object.assign({
          credentials: 'same-origin',
          signal: controller.signal
        }, options.fetchInit || {}));
      } catch (err) {
        const e = new Error(timedOut ? '下載逾時' : '網絡連線失敗');
        e.code = timedOut ? 'timeout' : 'network';
        e.retryable = true;
        e.cause = err;
        throw e;
      }
      if (!response.ok) {
        try { if (response.body) await response.body.cancel(); } catch (_) {}
        throw makeHttpError(response.status, url);
      }
      const encoding = (response.headers.get('content-encoding') || 'identity').toLowerCase();
      const headerLength = Number(response.headers.get('content-length')) || 0;
      const expected = options.expectedSize || 0;
      const total = (encoding === 'identity' && headerLength > 0) ? headerLength : (expected || headerLength || 0);
      let buffer;
      if (response.body && typeof response.body.getReader === 'function') {
        const reader = response.body.getReader();
        const chunks = [];
        let loaded = 0;
        while (true) {
          const item = await reader.read();
          if (item.done) {
            break;
          }
          if (item.value && item.value.byteLength) {
            chunks.push(item.value);
            loaded += item.value.byteLength;
            if (typeof options.onProgress === 'function') {
              options.onProgress(loaded, total);
            }
          }
        }
        const merged = new Uint8Array(loaded);
        let offset = 0;
        for (const chunk of chunks) {
          merged.set(chunk, offset);
          offset += chunk.byteLength;
        }
        buffer = merged.buffer;
      } else {
        buffer = await response.arrayBuffer();
        if (typeof options.onProgress === 'function') {
          options.onProgress(buffer.byteLength, total || buffer.byteLength);
        }
      }
      metrics.networkRequests++;
      metrics.networkBytes += buffer.byteLength;
      return {
        buffer,
        headers: {
          contentEncoding: encoding,
          contentLength: headerLength
        }
      };
    } finally {
      clearTimeout(timer);
    }
  }

  async function fetchManifest(url) {
    let lastErr = null;
    const attempts = 1 + (Number.isFinite(CFG.manifestRetries) ? CFG.manifestRetries : 2);
    for (let attempt = 1; attempt <= attempts; attempt++) {
      try {
        const res = await fetchBufferOnce(url, {
          expectedSize: 0,
          timeoutMs: CFG.manifestTimeoutMs,
          fetchInit: { cache: 'no-store' }
        });
        const text = new TextDecoder('utf-8').decode(res.buffer);
        return validateManifest(JSON.parse(text));
      } catch (err) {
        lastErr = err;
        if (attempt < attempts && err.retryable !== false) {
          metrics.retries++;
          await delay(Math.min(CFG.maxRetryDelayMs, CFG.retryBaseMs * Math.pow(2, attempt - 1)));
          continue;
        }
        break;
      }
    }
    throw lastErr || Object.assign(new Error('manifest 載入失敗'), { code: 'manifest', retryable: true });
  }

  const assetPromises = new Map();
  const assetLast = new Map();
  const assetSubs = new Map();
  const assetSizes = new Map();
  const prefetchedAssets = new Map();
  let prefetchScanPromise = null;
  let markedNames = new Set();
  const firstMarkMs = new Map();

  function startupPrefetchIds(manifest) {
    const requested = [];
    if (Array.isArray(CFG.startupPrefetch)) {
      requested.push(...CFG.startupPrefetch);
    }
    if (manifest && Array.isArray(manifest.startupPrefetch)) {
      requested.push(...manifest.startupPrefetch);
    }
    const seen = new Set();
    return requested.filter((id) => {
      if (typeof id !== 'string' || !manifest || !manifest.packs[id] || id === manifest.core || seen.has(id)) {
        return false;
      }
      seen.add(id);
      return true;
    });
  }

  async function scanPrefetchCache(manifest) {
    const cached = new Set();
    if (CFG.forceNetwork || CFG.disablePrefetch === true || !manifest || !primaryStore || !primaryStore.available) {
      return cached;
    }
    for (const id of startupPrefetchIds(manifest)) {
      const asset = manifest.packs[id];
      try {
        if (primaryStore === stores.opfs) {
          const handle = await primaryStore.dir.getFileHandle(asset.sha256 + '.bin');
          const file = await handle.getFile();
          if (file.size === asset.size) {
            cached.add(asset.sha256);
          }
        } else if (primaryStore === stores.cache && primaryStore.cache) {
          const response = await primaryStore.cache.match(primaryStore.key(asset.sha256));
          if (response && response.ok) {
            cached.add(asset.sha256);
          }
        }
      } catch (_) {
        // Missing/corrupt entries stay eligible for a cold prefetch.
      }
    }
    return cached;
  }

  function armStartupPrefetch(manifest, alreadyCached) {
    if (CFG.forceNetwork || CFG.disablePrefetch === true || !manifest) {
      return;
    }
    for (const id of startupPrefetchIds(manifest)) {
      const asset = manifest.packs[id];
      if (assetPromises.has(asset.sha256) || prefetchedAssets.has(asset.sha256)
          || (alreadyCached && alreadyCached.has(asset.sha256))) {
        continue;
      }
      let url;
      try {
        url = resolveSiteUrl(asset.url);
      } catch (_) {
        continue;
      }
      const started = nowMs();
      metrics.prefetch.armed.push({ id, sha256: asset.sha256, size: asset.size, at: Math.round(started) });
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, CFG.requestTimeoutMs);
      const request = nativeFetch(url, {
        credentials: 'same-origin',
        cache: 'default',
        signal: controller.signal
      }).then(async (response) => {
        try {
          if (!response.ok) {
            try { if (response.body) await response.body.cancel(); } catch (_) {}
            throw makeHttpError(response.status, url);
          }
          // Pull the body immediately. Browser network threads can finish this
          // while the main thread is inside engine.start(); JS continuations run
          // as soon as it yields.
          const buffer = await response.arrayBuffer();
          if (buffer.byteLength !== asset.size) {
            throw Object.assign(new Error('prefetch size mismatch'), { code: 'size' });
          }
          metrics.prefetch.completed.push({ id, size: asset.size, ms: Math.round(nowMs() - started) });
          return {
            buffer: buffer,
            headers: {
              contentEncoding: (response.headers.get('content-encoding') || 'identity').toLowerCase(),
              contentLength: Number(response.headers.get('content-length')) || 0
            }
          };
        } finally {
          clearTimeout(timer);
        }
      }, (err) => {
        clearTimeout(timer);
        if (timedOut) {
          throw Object.assign(new Error('預取逾時'), { code: 'timeout', cause: err });
        }
        throw Object.assign(new Error('預取連線失敗'), { code: 'network', cause: err });
      }).catch((err) => {
        metrics.prefetch.failed.push({ id, code: (err && err.code) || 'network' });
        prefetchedAssets.delete(asset.sha256);
        throw err;
      });
      // A failure is observed only when the asset is consumed; avoid an
      // unhandled rejection while the main thread is blocked.
      request.catch(() => {});
      prefetchedAssets.set(asset.sha256, { id, size: asset.size, started, promise: request });
    }
  }

  function warmArmedPrefetch() {
    for (const id of startupPrefetchIds(activeManifest)) {
      const pack = activeManifest.packs[id];
      if (!prefetchedAssets.has(pack.sha256)) {
        continue;
      }
      // Keep the verified buffer resolvable for the game's requestPack().
      ensureAsset(pack, { id }).catch(() => {});
    }
  }

  function subscribeAsset(sha, fn) {
    if (!assetSubs.has(sha)) {
      assetSubs.set(sha, new Set());
    }
    assetSubs.get(sha).add(fn);
    if (assetLast.has(sha)) {
      try { fn(assetLast.get(sha)); } catch (_) {}
    }
    return () => {
      const set = assetSubs.get(sha);
      if (set) {
        set.delete(fn);
        if (!set.size) {
          assetSubs.delete(sha);
        }
      }
    };
  }

  function publishAsset(sha, event) {
    assetLast.set(sha, event);
    const set = assetSubs.get(sha);
    if (set) {
      for (const fn of Array.from(set)) {
        try { fn(event); } catch (err) { state.errors.push({ at: new Date().toISOString(), message: 'asset subscriber error: ' + err }); }
      }
    }
  }

  function ensureAsset(asset, meta) {
    const key = asset.sha256;
    assetSizes.set(key, asset.size);
    if (assetPromises.has(key)) {
      return assetPromises.get(key);
    }
    const info = meta || {};
    const promise = (async () => {
      const url = resolveSiteUrl(asset.url);
      publishAsset(key, {
        phase: 'queued',
        loaded: 0,
        total: asset.size,
        id: info.id || ''
      });
      const cached = await readCached(asset);
      if (cached) {
        metrics.cacheHits++;
        metrics.cacheHitBytes += asset.size;
        publishAsset(key, {
          phase: 'cache-hit',
          loaded: asset.size,
          total: asset.size,
          from: cached.from,
          id: info.id || ''
        });
        metrics.assetFetches.push({
          id: info.id || '',
          sha256: asset.sha256,
          url,
          size: asset.size,
          attempt: 0,
          from: cached.from,
          ms: 0,
          contentEncoding: 'cache'
        });
        publishAsset(key, {
          phase: 'ready',
          loaded: asset.size,
          total: asset.size,
          from: cached.from,
          id: info.id || ''
        });
        return cached;
      }
      metrics.cacheMisses++;
      return networkSem.run(async () => {
        let lastErr = null;
        const prefetched = prefetchedAssets.get(key);
        if (prefetched) {
          prefetchedAssets.delete(key);
          metrics.prefetch.consumed++;
          try {
            publishAsset(key, { phase: 'download', loaded: 0, total: asset.size, attempt: 1, id: info.id || '', prefetched: true });
            const res = await prefetched.promise;
            publishAsset(key, { phase: 'verify', loaded: asset.size, total: asset.size, attempt: 1, id: info.id || '', prefetched: true });
            if (res.buffer.byteLength !== asset.size) {
              throw Object.assign(new Error('預取檔案大小不符'), { code: 'size', retryable: true });
            }
            if (await sha256Hex(res.buffer) !== asset.sha256) {
              throw Object.assign(new Error('預取 SHA-256 校驗失敗'), { code: 'checksum', retryable: true });
            }
            await writeCache(asset, res.buffer);
            const result = { buffer: res.buffer, from: 'network', sha256: asset.sha256, size: asset.size, url };
            publishAsset(key, { phase: 'ready', loaded: asset.size, total: asset.size, from: 'network', attempt: 1, id: info.id || '', prefetched: true });
            metrics.networkRequests++;
            metrics.networkBytes += res.buffer.byteLength;
            metrics.assetFetches.push({
              id: info.id || '',
              sha256: asset.sha256,
              url,
              size: asset.size,
              attempt: 1,
              from: 'network',
              prefetched: true,
              ms: Math.round(nowMs() - prefetched.started),
              contentEncoding: res.headers.contentEncoding,
              contentLength: res.headers.contentLength
            });
            return result;
          } catch (err) {
            lastErr = err;
          }
        }
        const maxAttempts = 1 + (Number.isFinite(CFG.retries) ? CFG.retries : 3);
        for (let attempt = 1; attempt <= maxAttempts; attempt++) {
          const started = nowMs();
          try {
            publishAsset(key, {
              phase: 'download',
              loaded: 0,
              total: asset.size,
              attempt,
              id: info.id || ''
            });
            const res = await fetchBufferOnce(url, {
              expectedSize: asset.size,
              timeoutMs: CFG.requestTimeoutMs,
              fetchInit: { cache: info.fetchCache || 'default' },
              onProgress: (loaded, total) => publishAsset(key, {
                phase: 'download',
                loaded,
                total: total || asset.size,
                attempt,
                id: info.id || ''
              })
            });
            publishAsset(key, {
              phase: 'verify',
              loaded: asset.size,
              total: asset.size,
              attempt,
              id: info.id || ''
            });
            if (res.buffer.byteLength !== asset.size) {
              throw Object.assign(new Error('檔案大小不符：' + res.buffer.byteLength + ' ≠ ' + asset.size), {
                code: 'size',
                retryable: true
              });
            }
            const hash = await sha256Hex(res.buffer);
            if (hash !== asset.sha256) {
              throw Object.assign(new Error('SHA-256 校驗失敗'), {
                code: 'checksum',
                retryable: true
              });
            }
            await writeCache(asset, res.buffer);
            // "from" describes where this request's bytes came from, not
            // where they were subsequently persisted for the next load.
            const from = 'network';
            const result = {
              buffer: res.buffer,
              from,
              sha256: asset.sha256,
              size: asset.size,
              url
            };
            publishAsset(key, {
              phase: 'ready',
              loaded: asset.size,
              total: asset.size,
              from,
              attempt,
              id: info.id || ''
            });
            metrics.assetFetches.push({
              id: info.id || '',
              sha256: asset.sha256,
              url,
              size: asset.size,
              attempt,
              from,
              ms: Math.round(nowMs() - started),
              contentEncoding: res.headers.contentEncoding,
              contentLength: res.headers.contentLength
            });
            return result;
          } catch (err) {
            lastErr = err;
            if (err && err.code === 'checksum') {
              try { await stores.opfs.delete(asset.sha256); } catch (_) {}
              try { await stores.cache.delete(asset.sha256); } catch (_) {}
            }
            const retryable = !err || err.retryable !== false;
            if (attempt < maxAttempts && retryable) {
              metrics.retries++;
              publishAsset(key, {
                phase: 'retry',
                loaded: 0,
                total: asset.size,
                attempt: attempt + 1,
                previousAttempt: attempt,
                code: (err && err.code) || 'network',
                message: (err && err.message) || String(err),
                id: info.id || ''
              });
              await delay(Math.min(CFG.maxRetryDelayMs, CFG.retryBaseMs * Math.pow(2, attempt - 1)));
              continue;
            }
            break;
          }
        }
        throw lastErr || Object.assign(new Error('下載失敗'), { code: 'network', retryable: true });
      });
    })().catch((err) => {
      assetPromises.delete(key);
      assetLast.delete(key);
      throw err;
    });
    assetPromises.set(key, promise);
    return promise;
  }

  function emitAssetError(err, targetId, requestId, packId) {
    const retryable = !err || err.retryable !== false;
    const code = (err && err.code) || (err && err.status ? 'http-' + err.status : 'network');
    const event = emitEvent({
      type: 'error',
      id: packId || targetId || 'engine',
      targetId: targetId || null,
      requestId: requestId || null,
      code,
      message: (err && err.message) || String(err),
      retryable
    });
    state.errors.push({ at: new Date().toISOString(), scope: 'pack', code, message: event.message, targetId: targetId || null });
    return event;
  }

  function packFsPath(pack) {
    return CFG.fsPackDir.replace(/\/$/, '') + '/' + pack.id + '.pck';
  }

  function existingPackRecord(pack) {
    return state.packs.get(pack.id) || null;
  }

  function batchTracker(plan, requestId, targetId) {
    const shas = Array.from(new Set(plan.map((p) => p.sha256)));
    const progress = new Map();
    let total = 0;
    for (const sha of shas) {
      const size = assetSizes.get(sha) || ((plan.find((p) => p.sha256 === sha) || {}).size || 0);
      progress.set(sha, { loaded: 0, total: size });
      total += size;
    }
    return {
      update(sha, loaded, size) {
        if (!progress.has(sha)) {
          return;
        }
        const t = size || progress.get(sha).total || 0;
        progress.set(sha, { loaded: Math.max(0, Math.min(loaded, t)), total: t });
      },
      overall() {
        let loaded = 0;
        for (const item of progress.values()) {
          loaded += item.loaded;
        }
        return {
          loaded,
          total,
          active: networkSem.active,
          remaining: Math.max(0, total - loaded)
        };
      }
    };
  }

  async function runPackRequest(targetId, requestId) {
    let plan;
    try {
      plan = topoPlan(activeManifest, targetId);
    } catch (err) {
      emitAssetError(err, targetId, requestId, targetId);
      return;
    }
    const tracker = batchTracker(plan, requestId, targetId);
    const missing = plan.filter((p) => !existingPackRecord(p));
    if (!missing.length) {
      emitReady(targetId, requestId, plan, tracker);
      return;
    }
    emitEvent({
      type: 'queued',
      id: targetId,
      targetId,
      requestId,
      deps: plan.slice(0, -1).map((p) => p.id),
      loadOrder: plan.map((p) => packFsPath(p)),
      overall: tracker.overall()
    });
    logPack('load', targetId);
    const packBySha = new Map();
    const unsubs = [];
    for (const pack of plan) {
      if (existingPackRecord(pack)) {
        tracker.update(pack.sha256, pack.size, pack.size);
        continue;
      }
      if (!packBySha.has(pack.sha256)) {
        packBySha.set(pack.sha256, pack.id);
      }
      const packId = packBySha.get(pack.sha256);
      unsubs.push(subscribeAsset(pack.sha256, (ev) => {
        tracker.update(pack.sha256, ev.loaded || 0, ev.total || pack.size);
        if (ev.phase === 'retry') {
          emitEvent({
            type: 'retry',
            id: packId,
            targetId,
            requestId,
            phase: 'download',
            attempt: ev.attempt,
            previousAttempt: ev.previousAttempt,
            code: ev.code || 'network',
            message: ev.message || '',
            retryable: true,
            overall: tracker.overall()
          });
          uiToast('連線不穩，重試 ' + targetId + '（第 ' + ev.attempt + ' 次）…', true);
        } else if (ev.phase === 'download' || ev.phase === 'verify' || ev.phase === 'queued' || ev.phase === 'cache-hit') {
          emitEvent({
            type: 'progress',
            id: packId,
            targetId,
            requestId,
            phase: ev.phase === 'cache-hit' ? 'cache' : ev.phase,
            loaded: ev.loaded || 0,
            total: ev.total || pack.size,
            attempt: ev.attempt || 0,
            from: ev.from || null,
            overall: tracker.overall()
          });
        } else if (ev.phase === 'ready') {
          tracker.update(pack.sha256, pack.size, pack.size);
        }
      }));
    }
    try {
      await Promise.all(missing.map(async (pack) => {
        let res;
        try {
          res = await ensureAsset(pack, { id: pack.id });
        } catch (err) {
          err.assetId = pack.id;
          throw err;
        }
        const fsPath = packFsPath(pack);
        emitEvent({
          type: 'progress',
          id: pack.id,
          targetId,
          requestId,
          phase: 'fs',
          loaded: pack.size,
          total: pack.size,
          from: res.from,
          overall: tracker.overall()
        });
        try {
          engine.copyToFS(fsPath, res.buffer);
        } catch (err) {
          const fe = Object.assign(new Error('寫入遊戲檔案系統失敗: ' + err), {
            code: 'fs',
            retryable: true,
            assetId: pack.id
          });
          throw fe;
        }
        state.packs.set(pack.id, {
          id: pack.id,
          sha256: pack.sha256,
          size: pack.size,
          path: fsPath,
          from: res.from,
          confirmed: false
        });
      }));
    } catch (err) {
      unsubs.forEach((fn) => fn());
      emitAssetError(err, targetId, requestId, err && err.assetId ? err.assetId : targetId);
      uiToast('場景資源載入失敗：' + targetId + '（可重試）', false);
      return;
    }
    unsubs.forEach((fn) => fn());
    for (const pack of plan) {
      releaseAssetMemory(pack.sha256);
    }
    emitReady(targetId, requestId, plan, tracker);
  }

  function emitReady(targetId, requestId, plan, tracker) {
    if (targetId === activeManifest.core) {
      const core = existingPackRecord({ id: activeManifest.core });
      emitEvent({
        type: 'ready',
        id: targetId,
        targetId,
        requestId,
        path: '/index.pck',
        sha256: activeManifest.packs[activeManifest.core].sha256,
        size: activeManifest.packs[activeManifest.core].size,
        from: core ? core.from : state.coreSource,
        deps: [],
        loadOrder: [],
        files: {}
      });
      return;
    }
    const files = {};
    const loadOrder = [];
    for (const pack of plan) {
      const rec = existingPackRecord(pack);
      if (!rec) {
        emitAssetError(Object.assign(new Error('包未就緒: ' + pack.id), { code: 'not-ready', retryable: true }), targetId, requestId, pack.id);
        return;
      }
      trackPackRequest(pack, rec, requestId);
      files[pack.id] = {
        path: rec.path,
        sha256: rec.sha256,
        size: rec.size,
        from: rec.from
      };
      loadOrder.push(rec.path);
    }
    const targetRec = existingPackRecord({ id: targetId });
    const event = emitEvent({
      type: 'ready',
      id: targetId,
      targetId,
      requestId,
      path: targetRec ? targetRec.path : null,
      sha256: targetRec ? targetRec.sha256 : null,
      size: targetRec ? targetRec.size : null,
      from: targetRec ? targetRec.from : null,
      deps: activeManifest.packs[targetId].deps.slice(),
      loadOrder,
      files,
      overall: tracker.overall()
    });
    logPack('ready', targetId, JSON.stringify({ files: Object.keys(files).length, from: targetRec ? targetRec.from : null }));
    window.RTT39.lastReady = event;
  }

  function trackPackRequest(pack, rec, requestId) {
    metrics.packRequests.push({
      id: pack.id,
      targetId: pack.id,
      sha256: pack.sha256,
      size: pack.size,
      from: rec.from,
      requestId,
      at: new Date().toISOString()
    });
    if (metrics.packRequests.length > 200) {
      metrics.packRequests.splice(0, metrics.packRequests.length - 200);
    }
  }

  function releaseAssetMemory(sha) {
    assetPromises.delete(sha);
    assetLast.delete(sha);
    assetSizes.delete(sha);
  }

  function requestPack(id, requestId) {
    if (!state.canRequestPacks || !activeManifest) {
      return { accepted: false, id: String(id), code: 'not-running', message: '遊戲尚未啟動' };
    }
    if (typeof id !== 'string' || !activeManifest.packs[id]) {
      const err = Object.assign(new Error('未知的邏輯包: ' + id), { code: 'unknown-pack', retryable: false });
      Promise.resolve().then(() => emitAssetError(err, String(id), requestId || null, String(id)));
      return { accepted: false, id: String(id), code: 'unknown-pack' };
    }
    const rid = requestId ? String(requestId) : ('auto-' + (++requestSeq));
    if (pendingPackRequests.has(id)) {
      const existing = pendingPackRequests.get(id);
      return { accepted: true, id, requestId: existing.requestId, state: 'pending' };
    }
    const promise = Promise.resolve().then(() => runPackRequest(id, rid));
    pendingPackRequests.set(id, { requestId: rid, promise });
    promise.finally(() => {
      const current = pendingPackRequests.get(id);
      if (current && current.promise === promise) {
        pendingPackRequests.delete(id);
      }
    });
    return { accepted: true, id, requestId: rid, state: 'pending' };
  }

  function retryPack(id, requestId) {
    return requestPack(id, requestId || ('retry-' + (++requestSeq)));
  }

  function confirmPack(id, ok, detail) {
    if (typeof id !== 'string' || !state.packs.has(id)) {
      emitEvent({
        type: 'error',
        id: String(id),
        targetId: String(id),
        code: 'not-ready',
        message: '未有待確認的包: ' + id,
        retryable: false
      });
      return { ok: false, id: String(id), code: 'not-ready' };
    }
    const rec = state.packs.get(id);
    if (ok) {
      rec.confirmed = true;
      emitEvent({
        type: 'confirmed',
        id,
        targetId: id,
        ok: true,
        path: rec.path,
        detail: detail === undefined || detail === null ? '' : String(detail)
      });
      return { ok: true, id, confirmed: true };
    }
    state.packs.delete(id);
    emitEvent({
      type: 'rejected',
      id,
      targetId: id,
      ok: false,
      path: rec.path,
      detail: detail === undefined || detail === null ? '' : String(detail)
    });
    return { ok: true, id, confirmed: false };
  }

  const MARKS = new Set(['engine_ready', 'home', 'menu_ready', 'scene_prepare', 'scene_ready', 'shop', 'open', 'first_order']);

  function mark(name, detailJSON) {
    if (typeof name !== 'string' || !MARKS.has(name)) {
      return { ok: false, code: 'unknown-mark', allowed: Array.from(MARKS) };
    }
    if (markedNames.has(name)) {
      return { ok: true, mark: name, duplicate: true, counted: false, ms: firstMarkMs.get(name) };
    }
    let detail = {};
    if (detailJSON !== undefined && detailJSON !== null && detailJSON !== '') {
      if (typeof detailJSON === 'string') {
        if (detailJSON.length > 4096) {
          return { ok: false, code: 'detail-too-large' };
        }
        try {
          detail = JSON.parse(detailJSON);
        } catch (_) {
          detail = { text: detailJSON };
        }
      } else if (typeof detailJSON === 'object') {
        try {
          const encoded = JSON.stringify(detailJSON);
          if (encoded.length > 4096) {
            return { ok: false, code: 'detail-too-large' };
          }
          detail = JSON.parse(encoded);
        } catch (_) {
          return { ok: false, code: 'invalid-detail' };
        }
      } else {
        detail = { value: detailJSON };
      }
    }
    const event = emitEvent({
      type: 'mark',
      id: name,
      mark: name,
      detail,
      markMs: Math.round(nowMs())
    });
    metrics.marks.push({
      mark: name,
      detail,
      at: new Date(event.ts).toISOString(),
      ms: event.markMs
    });
    markedNames.add(name);
    firstMarkMs.set(name, event.markMs);
    if (metrics.marks.length > 64) {
      metrics.marks.splice(0, metrics.marks.length - 64);
    }
    window.RTT39.lastMark = event;
    return { ok: true, mark: name, ms: event.markMs };
  }

  function readMeta() {
    try {
      const raw = localStorage.getItem(CFG.metaKey);
      if (!raw) {
        return {};
      }
      const data = JSON.parse(raw);
      return data && typeof data === 'object' ? data : {};
    } catch (_) {
      return {};
    }
  }

  function writeMeta(meta) {
    try {
      localStorage.setItem(CFG.metaKey, JSON.stringify(meta));
      return true;
    } catch (_) {
      return false;
    }
  }

  function takeForcedManifest() {
    try {
      const raw = localStorage.getItem(CFG.forceKey);
      if (!raw) {
        return null;
      }
      localStorage.removeItem(CFG.forceKey);
      return validateManifest(JSON.parse(raw));
    } catch (err) {
      metrics.storageWarnings.push('force-manifest-invalid: ' + (err && err.message ? err.message : String(err)));
      return null;
    }
  }

  async function checkForUpdate() {
    try {
      const latest = await fetchManifest(resolveSiteUrl(CFG.manifestUrl));
      const available = !!activeManifest && latest.releaseId !== activeManifest.releaseId;
      const changedPacks = [];
      const reusedPacks = [];
      let changedPackBytes = 0;
      if (activeManifest) {
        for (const id of Object.keys(latest.packs)) {
          const next = latest.packs[id];
          const current = activeManifest.packs[id];
          if (current && current.sha256 === next.sha256 && current.size === next.size) {
            reusedPacks.push(id);
          } else {
            changedPacks.push(id);
            changedPackBytes += next.size;
          }
        }
      }
      return {
        ok: true,
        available,
        activeReleaseId: activeManifest ? activeManifest.releaseId : null,
        latestReleaseId: latest.releaseId,
        latestGameVersion: latest.gameVersion,
        changedPacks,
        reusedPacks,
        changedPackBytes,
        latest
      };
    } catch (err) {
      return {
        ok: false,
        code: (err && err.code) || 'network',
        message: (err && err.message) || String(err)
      };
    }
  }

  function rollback() {
    const meta = readMeta();
    const target = meta.rollback;
    if (!target || typeof target.releaseId !== 'string') {
      return { ok: false, code: 'no-rollback', message: '沒有可退回的上一完整版本' };
    }
    try {
      validateManifest(target);
      localStorage.setItem(CFG.forceKey, JSON.stringify(target));
    } catch (err) {
      return { ok: false, code: 'storage', message: (err && err.message) || String(err) };
    }
    metrics.timings.rollbackRequestedAt = nowMs();
    setTimeout(() => location.reload(), 30);
    return { ok: true, releaseId: target.releaseId };
  }

  function getState() {
    return {
      phase: state.phase,
      running: state.running,
      releaseId: state.releaseId,
      gameVersion: state.gameVersion,
      storageBackend: state.storageBackend,
      engineSource: state.engineSource,
      coreSource: state.coreSource,
      boot: Object.assign({}, state.boot),
      packs: Array.from(state.packs.values()).map((p) => Object.assign({}, p)),
      lastError: state.errors.length ? state.errors[state.errors.length - 1] : null,
      pendingRequests: Array.from(pendingPackRequests.keys()),
      concurrencyLimit: CFG.concurrency,
      maxConcurrentDownloads: networkSem.maxObserved
    };
  }

  function getMetrics() {
    return JSON.parse(JSON.stringify({
      metrics,
      state: getState(),
      events: window.RTT39 && window.RTT39.eventLog ? window.RTT39.eventLog : []
    }));
  }

  function recordPhase(name) {
    metrics.timings[name] = Math.round(nowMs());
  }

  function uiSubscribeBoot(asset, label) {
    const bootProgress = new Map();
    const initialSize = asset.size || 0;
    bootProgress.set(asset.sha256, 0);
    const unsub = subscribeAsset(asset.sha256, (ev) => {
      bootProgress.set(asset.sha256, Math.min(ev.loaded || 0, initialSize || ev.total || 0));
      let loaded = 0;
      let total = 0;
      for (const item of bootProgress.values()) {
        loaded += item;
      }
      total = (engineWasmAsset ? engineWasmAsset.size : 0) + (coreAsset ? coreAsset.size : 0);
      const fromText = ev.phase === 'cache-hit' ? '快取' : (ev.phase === 'verify' ? '校驗中' : (ev.phase === 'retry' ? '重試中' : (ev.phase === 'download' ? '下載中' : '準備中')));
      uiProgress(loaded, total, label + ' · ' + fromText);
    });
    return unsub;
  }

  let engineWasmAsset = null;
  let coreAsset = null;

  function installEngineFetchInterceptor() {
    if (window.__rtt39FetchPatched) {
      return;
    }
    window.__rtt39FetchPatched = true;
    window.fetch = function (input, init) {
      try {
        const rawUrl = typeof input === 'string' ? input : (input && input.url ? input.url : String(input));
        const resolved = new URL(rawUrl, document.baseURI);
        if (isCloudRequest(resolved)) {
          // Account, authorisation, private saves and analytics never enter the
          // asset caches, and bypass HTTP cache, cookies and redirects.
          const privateInit = Object.assign({}, init || {}, {
            cache: 'no-store',
            redirect: 'error',
            credentials: 'omit'
          });
          return nativeFetch(input, privateInit);
        }
        const target = engineWasmPath ? new URL(engineWasmPath, document.baseURI) : null;
        if (engineWasmBytes && resolved.origin === location.origin &&
            ((target && resolved.pathname === target.pathname) || resolved.pathname.endsWith('/index.wasm'))) {
          return Promise.resolve(new Response(engineWasmBytes, {
            status: 200,
            headers: {
              'Content-Type': 'application/wasm',
              'Content-Length': String(engineWasmBytes.byteLength)
            }
          }));
        }
      } catch (_) {}
      return nativeFetch(input, init);
    };
  }

  async function startRelease(manifest, bootOpts) {
    const opts = bootOpts || {};
    state.boot.revision++;
    markedNames = new Set();
    firstMarkMs.clear();
    state.releaseId = manifest.releaseId;
    state.gameVersion = manifest.gameVersion;
    activeManifest = manifest;
    activeManifestName = manifest.releaseId;
    activeBaseUrl = new URL('./', document.baseURI).href;
    uiVersion(manifest);
    uiSetBoot(true);
    metrics.boot.activeReleaseId = manifest.releaseId;
    recordPhase('manifestSelected');
    prefetchScanPromise = scanPrefetchCache(manifest);
    const wasm = manifest.engine.wasm;
    const coreId = manifest.core;
    const corePack = manifest.packs[coreId];
    engineWasmAsset = wasm;
    coreAsset = corePack;
    state.engineSource = null;
    state.coreSource = null;
    state.canRequestPacks = false;
    state.phase = 'loading-boot-assets';
    uiProgress(0, wasm.size + corePack.size, '引擎＋首包');
    const unsubWasm = uiSubscribeBoot(wasm, '引擎');
    const unsubCore = uiSubscribeBoot(corePack, '首包');
    let wasmRes;
    let coreRes;
    try {
      [wasmRes, coreRes] = await Promise.all([
        ensureAsset(wasm, { id: 'engine', fetchCache: 'no-cache' }),
        ensureAsset(corePack, { id: coreId, fetchCache: 'default' })
      ]);
    } catch (err) {
      unsubWasm();
      unsubCore();
      state.phase = 'boot-assets-failed';
      err.releaseId = manifest.releaseId;
      throw err;
    }
    unsubWasm();
    unsubCore();
    state.engineSource = wasmRes.from;
    state.coreSource = coreRes.from;
    metrics.boot.engineFrom = wasmRes.from;
    metrics.boot.coreFrom = coreRes.from;
    recordPhase('bootAssetsReady');
    engineWasmBytes = wasmRes.buffer;
    engineWasmPath = resolveSiteUrl(wasm.url);
    coreRes.buffer = coreRes.buffer; // keep in local variable; never detach
    installEngineFetchInterceptor();
    uiProgress(wasm.size + corePack.size, wasm.size + corePack.size, '校驗完成');
    uiMessage('啟動引擎…');
    state.phase = 'engine-init';
    try {
      engine = new Engine({
        executable: manifest.engine.executable || 'index',
        canvasResizePolicy: 2,
        focusCanvas: true,
        experimentalVK: true,
        args: ['--main-pack', 'index.pck']
      });
      recordPhase('engineInitStart');
      await engine.init(manifest.engine.executable || 'index');
      recordPhase('engineInitDone');
    } catch (err) {
      state.phase = 'engine-init-failed';
      err.phase = 'engine-init';
      throw err;
    }
    state.phase = 'core-mount';
    uiMessage('載入首包…');
    try {
      engine.copyToFS('index.pck', coreRes.buffer);
      state.packs.set(coreId, {
        id: coreId,
        sha256: corePack.sha256,
        size: corePack.size,
        path: '/index.pck',
        from: coreRes.from,
        confirmed: true
      });
      state.canRequestPacks = true;
      recordPhase('coreCopied');
      armStartupPrefetch(activeManifest, await prefetchScanPromise);
    } catch (err) {
      state.phase = 'core-mount-failed';
      err.phase = 'core-mount';
      throw err;
    }
    state.phase = 'engine-start';
    uiMessage('啟動餐廳…');
    try {
      await engine.start();
      recordPhase('engineStartDone');
    } catch (err) {
      state.phase = 'engine-start-failed';
      err.phase = 'engine-start';
      throw err;
    }
    engineWasmBytes = null; // engine holds its own WASM memory; release JS ref
    releaseAssetMemory(wasm.sha256);
    releaseAssetMemory(corePack.sha256);
    coreRes = null;
    state.running = true;
    state.phase = 'running';
    recordPhase('running');
    metrics.boot.runningReleaseId = manifest.releaseId;
    metrics.boot.fallback = !!opts.fallbackFrom;
    metrics.boot.fallbackFrom = opts.fallbackFrom || null;
    uiSetBoot(false);
    warmArmedPrefetch();
    return manifest;
  }

  async function boot() {
    if (bootInProgress) {
      return;
    }
    bootInProgress = true;
    state.phase = 'storage-init';
    uiSetBoot(true);
    uiMessage('準備本機快取…');
    const retryButton = $('boot-retry');
    if (retryButton) {
      retryButton.onclick = () => location.reload();
    }
    await initStorage();
    const meta = readMeta();
    const forced = takeForcedManifest();
    let latest = null;
    let source = 'network';
    let manifestFetchError = null;
    if (forced) {
      latest = forced;
      source = 'forced';
      state.boot.forced = true;
    } else {
      state.phase = 'manifest';
      uiMessage('檢查版本清單…');
      try {
        latest = await fetchManifest(resolveSiteUrl(CFG.manifestUrl));
        state.boot.latestReleaseId = latest.releaseId;
      } catch (err) {
        manifestFetchError = err;
        if (meta.lastGood) {
          latest = meta.lastGood;
          source = 'offline-cache';
          state.boot.fallback = true;
          state.boot.fallbackFrom = 'manifest-unavailable';
          uiToast('未能連線更新；使用上次版本 ' + latest.releaseId, false);
        }
      }
    }
    if (!latest) {
      state.phase = 'manifest-failed';
      uiError(manifestFetchError || new Error('無法取得版本清單'), '版本清單載入失敗');
      bootInProgress = false;
      return;
    }
    let usedFallback = false;
    try {
      await startRelease(latest, { fallbackFrom: null });
    } catch (err) {
      if (err && err.phase && err.phase !== 'asset-fetch') {
        // Engine 已初始化或啟動失敗，同頁再換 Engine 不可靠；保留重試畫面。
        state.phase = 'boot-failed';
        metrics.boot.error = { phase: err.phase || 'boot', message: err.message || String(err) };
        uiError(err, '啟動失敗');
        bootInProgress = false;
        return;
      }
      const previous = meta.lastGood;
      const canFallback = source !== 'forced' && previous && previous.releaseId !== latest.releaseId;
      if (!canFallback) {
        state.phase = 'boot-failed';
        metrics.boot.error = { phase: 'asset-fetch', message: err.message || String(err) };
        uiError(err, '首包載入失敗');
        bootInProgress = false;
        return;
      }
      usedFallback = true;
      state.boot.fallback = true;
      state.boot.fallbackFrom = latest.releaseId;
      metrics.boot.fallbackFrom = latest.releaseId;
      metrics.storageWarnings.push('boot-fallback: ' + latest.releaseId + ' -> ' + previous.releaseId + ': ' + (err.message || String(err)));
      uiMessage('新版本載入失敗，改用上次完整版本 ' + previous.releaseId);
      try {
        await startRelease(previous, { fallbackFrom: latest.releaseId });
      } catch (err2) {
        state.phase = 'boot-failed';
        metrics.boot.error = { phase: err2.phase || 'fallback-asset', message: err2.message || String(err2) };
        uiError(err2, '新舊版本均載入失敗');
        bootInProgress = false;
        return;
      }
    }
    // 只有真正 running 才更新 lastGood。
    if (state.running) {
      const nextMeta = Object.assign({}, readMeta());
      const active = activeManifest;
      if (source === 'forced' || state.boot.fallback) {
        nextMeta.lastGood = active;
        if (source === 'forced') {
          nextMeta.rollback = null;
        }
      } else if (!nextMeta.lastGood || nextMeta.lastGood.releaseId !== active.releaseId) {
        if (nextMeta.lastGood) {
          nextMeta.rollback = nextMeta.lastGood;
        }
        nextMeta.lastGood = active;
      }
      nextMeta.lastGoodAt = new Date().toISOString();
      writeMeta(nextMeta);
      await pruneStaleAssets(nextMeta);
      metrics.boot.completed = true;
      metrics.boot.servedFromLastGood = usedFallback || source === 'offline-cache';
    }
    bootInProgress = false;
  }

  const eventLog = [];
  window.addEventListener('rtt39-pack-event', (event) => {
    eventLog.push(event.detail);
    if (eventLog.length > 256) {
      eventLog.splice(0, eventLog.length - 256);
    }
  });

  const api = {
    version: 'web39-loader-public39-2',
    registerHandler,
    requestPack,
    retryPack,
    confirmPack,
    mark,
    checkForUpdate,
    rollback,
    getState,
    getMetrics,
    eventLog,
    _test: {
      config: CFG,
      sha256Hex,
      isCloudRequest
    }
  };
  window.RTT39 = api;
  window.addEventListener('error', (event) => {
    state.errors.push({ at: new Date().toISOString(), message: 'window error: ' + (event.message || 'unknown') });
  });
  window.addEventListener('unhandledrejection', (event) => {
    state.errors.push({ at: new Date().toISOString(), message: 'unhandled rejection: ' + (event.reason && event.reason.message ? event.reason.message : String(event.reason)) });
  });

  boot().catch((err) => {
    state.phase = 'boot-failed';
    metrics.boot.error = { phase: 'boot', message: err && err.message ? err.message : String(err) };
    uiError(err, '載入失敗');
    bootInProgress = false;
  });
})();
