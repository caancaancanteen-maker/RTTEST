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
    diagKey: 'rtt40.reload-diagnostics.v1',
    diagMaxSessions: 8,
    diagMaxEvents: 48,
    diagMaxMotionEvents: 48,
    diagMaxPackEvents: 64,
    diagActivityGapMs: 30000,
    prefetchConcurrency: 6,
    prefetchRetainMs: 1500,
    materializeConcurrency: 2,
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
    loader: 'web40-loader-public40-arrival-1',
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

  const diag = {
    store: null,
    session: null,
    startedMs: 0,
    activityTimer: 0,
    lastEventMs: 0,
    uiBound: false,
    returnFocus: null,
    motionPersistScheduled: false
  };

  function diagSafeToken(value, fallback) {
    const token = String(value || '').replace(/[^A-Za-z0-9_.-]/g, '-').replace(/-+/g, '-').slice(0, 48);
    return token || fallback;
  }

  const DIAG_MOTION_STAGES = new Set([
    'first_order', 'payment', 'threat_begin', 'threat_end', 'threat_viral',
    'departure', 'clear_start', 'clear_done', 'street', 'admitted',
    'prefetch', 'need', 'hold', 'resume',
    'mount_begin', 'mount_end', 'mount_fail',
    'decode_begin', 'decode_end', 'decode_fail',
    'upload_begin', 'upload_end'
  ]);
  const DIAG_MOTION_PACK = /^(?:guest\.(?:lane|table)\.\d{2}|cast\.(?:crossing|dining|service|umbrella\.\d+|welcome)|staff\.(?:cook|other|rest\.(?:cook|server)|server)|queue\.\d{2}|rain\.\d{2}|crew\.\d{2})$/;
  const DIAG_STORE_NAMES = new Set(['opfs', 'cache', 'network']);
  const DIAG_ERROR_CLASSES = new Set([
    'Error', 'TypeError', 'RangeError', 'ReferenceError', 'SyntaxError', 'EvalError',
    'URIError', 'AbortError', 'QuotaExceededError', 'NotFoundError', 'SecurityError',
    'NotAllowedError', 'InvalidStateError', 'NetworkError', 'TimeoutError', 'Unknown'
  ]);

  function diagEmptyMotion() {
    return { total: 0, counts: {}, active: [], recent: [], last: null };
  }

  function diagEmptyPackLifecycle() {
    return { total: 0, counts: {}, active: [], recent: [], last: null };
  }

  function diagSchedulePersist(refresh) {
    if (diag.motionPersistScheduled) {
      return;
    }
    diag.motionPersistScheduled = true;
    Promise.resolve().then(() => {
      diag.motionPersistScheduled = false;
      diagPersist();
      if (refresh) {
        diagRefreshIfOpen();
      }
    });
  }

  function diagErrorClass(value) {
    try {
      const name = value && typeof value.name === 'string' ? value.name : 'Unknown';
      return DIAG_ERROR_CLASSES.has(name) ? name : 'Unknown';
    } catch (_) {
      return 'Unknown';
    }
  }

  function diagMotion(stage, pack, minute) {
    const session = diag.session;
    if (!session) {
      return;
    }
    const safeStage = String(stage || '');
    if (!DIAG_MOTION_STAGES.has(safeStage)) {
      return;
    }
    let safePack = '';
    if (pack !== undefined && pack !== null && String(pack) !== '') {
      const candidate = String(pack);
      if (!DIAG_MOTION_PACK.test(candidate) || !activeManifest || !activeManifest.packs[candidate]) {
        return;
      }
      safePack = candidate;
    }
    const safeMinute = Number.isInteger(minute) && minute >= 0 && minute <= 1440 ? minute : null;
    const motion = session.motion || (session.motion = diagEmptyMotion());
    const event = {
      stage: safeStage,
      elapsedMs: Math.max(0, Math.round(nowMs() - diag.startedMs))
    };
    if (safePack) {
      event.pack = safePack;
    }
    if (safeMinute !== null) {
      event.minute = safeMinute;
    }
    motion.total++;
    motion.counts[safeStage] = (motion.counts[safeStage] || 0) + 1;
    motion.recent.push(event);
    if (motion.recent.length > CFG.diagMaxMotionEvents) {
      motion.recent.splice(0, motion.recent.length - CFG.diagMaxMotionEvents);
    }
    motion.last = event;

    const removeOne = (stage, allowUnpackedFallback) => {
      for (let pass = 0; pass < (allowUnpackedFallback && safePack ? 2 : 1); pass++) {
        for (let i = motion.active.length - 1; i >= 0; i--) {
          const item = motion.active[i];
          if (item.stage !== stage) {
            continue;
          }
          if (!safePack || item.pack === safePack || (pass === 1 && !item.pack)) {
            motion.active.splice(i, 1);
            return true;
          }
        }
      }
      return false;
    };
    if (safeStage === 'hold' || safeStage === 'need' || safeStage === 'mount_begin'
        || safeStage === 'decode_begin' || safeStage === 'upload_begin') {
      motion.active.push({ stage: safeStage, ...(safePack ? { pack: safePack } : {}) });
      if (motion.active.length > 12) {
        motion.active.splice(0, motion.active.length - 12);
      }
    } else if (safeStage === 'resume') {
      removeOne('hold', true);
    } else if (safeStage === 'mount_end' || safeStage === 'mount_fail') {
      removeOne('mount_begin', true);
      removeOne('need', true);
    } else if (safeStage === 'decode_end' || safeStage === 'decode_fail') {
      removeOne('decode_begin', true);
    } else if (safeStage === 'upload_end') {
      removeOne('upload_begin', true);
    }

    diagSchedulePersist(true);
  }

  function diagPackEvent(stage, pack, extra) {
    const session = diag.session;
    if (!session || !activeManifest || !activeManifest.packs[pack]) {
      return;
    }
    const safeStage = diagSafeToken(stage, 'event');
    const info = extra || {};
    const lifecycle = session.packLifecycle || (session.packLifecycle = diagEmptyPackLifecycle());
    const event = {
      stage: safeStage,
      pack,
      elapsedMs: Math.max(0, Math.round(nowMs() - diag.startedMs))
    };
    if (info.from && DIAG_STORE_NAMES.has(info.from)) {
      event.from = info.from;
    }
    if (Number.isInteger(info.attempt) && info.attempt >= 1 && info.attempt <= 16) {
      event.attempt = info.attempt;
    }
    if (Number.isFinite(info.bytes) && info.bytes >= 0) {
      event.bytes = Math.round(info.bytes);
    }
    if (Number.isFinite(info.ms) && info.ms >= 0) {
      event.ms = Math.round(info.ms);
    }
    if (info.code) {
      event.code = diagSafeToken(info.code, 'error');
    }
    if (info.store && DIAG_STORE_NAMES.has(info.store)) {
      event.store = info.store;
    }
    lifecycle.total++;
    lifecycle.counts[safeStage] = (lifecycle.counts[safeStage] || 0) + 1;
    lifecycle.recent.push(event);
    if (lifecycle.recent.length > CFG.diagMaxPackEvents) {
      lifecycle.recent.splice(0, lifecycle.recent.length - CFG.diagMaxPackEvents);
    }
    lifecycle.last = event;
    diagSchedulePersist(true);
  }

  function diagPackActive(pack, stage) {
    const session = diag.session;
    if (!session || !activeManifest || !activeManifest.packs[pack]) {
      return;
    }
    const lifecycle = session.packLifecycle || (session.packLifecycle = diagEmptyPackLifecycle());
    lifecycle.active = lifecycle.active.filter((item) => item.pack !== pack);
    if (stage) {
      lifecycle.active.push({ pack, stage: diagSafeToken(stage, 'active') });
      if (lifecycle.active.length > 12) {
        lifecycle.active.splice(0, lifecycle.active.length - 12);
      }
    }
    diagSchedulePersist(false);
  }

  function diagPackDone(pack) {
    diagPackActive(pack, '');
  }

  function diagReadStore() {
    try {
      const raw = localStorage.getItem(CFG.diagKey);
      if (!raw) {
        return { schema: 1, sessions: [] };
      }
      const parsed = JSON.parse(raw);
      if (!parsed || parsed.schema !== 1 || !Array.isArray(parsed.sessions)) {
        return { schema: 1, sessions: [] };
      }
      return {
        schema: 1,
        sessions: parsed.sessions.filter((item) => item && typeof item === 'object').slice(0, CFG.diagMaxSessions)
      };
    } catch (_) {
      return { schema: 1, sessions: [] };
    }
  }

  function diagPersist() {
    if (!diag.session || !diag.store) {
      return false;
    }
    try {
      localStorage.setItem(CFG.diagKey, JSON.stringify(diag.store));
      return true;
    } catch (_) {
      return false;
    }
  }

  function diagAddEvent(type, code, phase) {
    const session = diag.session;
    if (!session) {
      return;
    }
    const event = {
      at: new Date().toISOString(),
      type: diagSafeToken(type, 'event')
    };
    if (code) {
      event.code = diagSafeToken(code, 'unknown');
    }
    if (phase) {
      event.phase = diagSafeToken(phase, 'unknown');
    }
    session.events.push(event);
    if (session.events.length > CFG.diagMaxEvents) {
      session.events.splice(0, session.events.length - CFG.diagMaxEvents);
    }
  }

  function diagRefreshIfOpen() {
    const panel = $('diagnostics-panel');
    if (panel && !panel.hidden) {
      diagRender();
    }
  }

  function diagNavigationInfo() {
    try {
      const entry = performance.getEntriesByType('navigation')[0];
      if (entry && typeof entry.type === 'string') {
        return {
          type: diagSafeToken(entry.type, 'navigate'),
          sameTabReload: entry.type === 'reload'
        };
      }
    } catch (_) {}
    return { type: 'unknown', sameTabReload: null };
  }

  function diagRecordStage(name) {
    const session = diag.session;
    if (!session) {
      return;
    }
    const stage = diagSafeToken(name, 'unknown');
    session.phase = stage;
    if (stage === 'running' && session.outcome !== 'failed') {
      session.outcome = 'running';
    }
    session.stages.push({
      name: stage,
      elapsedMs: Math.max(0, Math.round(nowMs() - diag.startedMs))
    });
    if (session.stages.length > CFG.diagMaxEvents) {
      session.stages.splice(0, session.stages.length - CFG.diagMaxEvents);
    }
    diagAddEvent('stage', stage);
    diagPersist();
    diagRefreshIfOpen();
  }

  function diagRecordMark(name) {
    if (!diag.session) {
      return;
    }
    diagAddEvent('mark', diagSafeToken(name, 'unknown'));
    diagPersist();
  }

  function diagRetry(code) {
    if (!diag.session) {
      return;
    }
    const safeCode = diagSafeToken(code, 'network');
    diag.session.retryCount++;
    diag.session.retryCodes[safeCode] = (diag.session.retryCodes[safeCode] || 0) + 1;
    diagAddEvent('retry', safeCode);
    diagPersist();
    diagRefreshIfOpen();
  }

  function diagFallback(fromReleaseId) {
    if (!diag.session) {
      return;
    }
    diag.session.fallbackUsed = true;
    diag.session.fallbackFrom = diagSafeToken(fromReleaseId, 'unknown');
    diagAddEvent('fallback', 'release-fallback');
    diagPersist();
    diagRefreshIfOpen();
  }

  function diagBindRelease(manifest) {
    if (!diag.session || !manifest) {
      return;
    }
    diag.session.releaseId = diagSafeToken(manifest.releaseId, 'unknown');
    diag.session.gameVersion = diagSafeToken(manifest.gameVersion, 'unknown');
    diagPersist();
  }

  function diagError(kind, phase, errorClass) {
    const session = diag.session;
    if (!session) {
      return;
    }
    const safeKind = diagSafeToken(kind, 'error');
    if (safeKind === 'script') {
      session.scriptErrors++;
    } else if (safeKind === 'rejection') {
      session.unhandledRejections++;
    } else if (safeKind === 'loader') {
      session.loaderErrors++;
    }
    const event = { at: new Date().toISOString(), type: 'error', code: safeKind };
    if (phase) {
      event.phase = diagSafeToken(phase, 'unknown');
    }
    if (errorClass) {
      const category = DIAG_ERROR_CLASSES.has(errorClass) ? errorClass : 'Unknown';
      event.errorClass = category;
      session.errorClasses[category] = (session.errorClasses[category] || 0) + 1;
    }
    session.events.push(event);
    if (session.events.length > CFG.diagMaxEvents) {
      session.events.splice(0, session.events.length - CFG.diagMaxEvents);
    }
    diagPersist();
  }

  function diagFail(err, bootPhase) {
    const session = diag.session;
    if (!session || session.outcome === 'failed') {
      return;
    }
    let failure = (err && typeof err.phase === 'string' && err.phase)
      || bootPhase || 'boot';
    if (failure === 'manifest-failed') {
      failure = 'manifest-fetch';
    }
    session.outcome = 'failed';
    session.failedAt = new Date().toISOString();
    session.failedPhase = diagSafeToken(failure, 'boot');
    session.failedCode = diagSafeToken((err && err.code) || 'error', 'error');
    diagAddEvent('failure', session.failedPhase);
    diagPersist();
    diagRefreshIfOpen();
  }

  function diagWebgl(kind) {
    if (!diag.session) {
      return;
    }
    if (kind === 'lost') {
      diag.session.webglContextLost++;
    } else {
      diag.session.webglContextRestored++;
    }
    diagAddEvent('webgl', kind);
    diagPersist();
  }

  function diagVisibility(hidden) {
    if (!diag.session) {
      return;
    }
    diag.session.visibilityChanges++;
    diagAddEvent('visibility', hidden ? 'hidden' : 'visible');
    diagPersist();
  }

  function diagFreeze() {
    if (!diag.session) {
      return;
    }
    diagAddEvent('lifecycle', 'freeze');
    diagPersist();
  }

  function diagActivity(kind) {
    if (!diag.session) {
      return;
    }
    const now = Date.now();
    diag.session.lastActivity = {
      at: new Date(now).toISOString(),
      kind: diagSafeToken(kind, 'activity')
    };
    if (!diag.lastEventMs || now - diag.lastEventMs >= CFG.diagActivityGapMs) {
      diag.lastEventMs = now;
      diagAddEvent('activity', diag.session.lastActivity.kind);
    }
    if (!diag.activityTimer) {
      diag.activityTimer = setTimeout(() => {
        diag.activityTimer = 0;
        diagPersist();
      }, 2000);
    }
  }

  function diagEnd(reason) {
    if (!diag.session || diag.session.endedAt) {
      return;
    }
    diag.session.endedAt = new Date().toISOString();
    diag.session.endReason = diagSafeToken(reason, 'pagehide');
    diagPersist();
  }

  function diagStartSession() {
    diag.store = diagReadStore();
    diag.startedMs = nowMs();
    const navigationInfo = diagNavigationInfo();
    const session = {
      id: Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 9),
      startedAt: new Date().toISOString(),
      releaseId: null,
      gameVersion: null,
      navigation: navigationInfo,
      phase: 'script-init',
      outcome: 'loading',
      failedAt: null,
      failedPhase: null,
      failedCode: null,
      stages: [],
      retryCount: 0,
      retryCodes: {},
      fallbackUsed: false,
      fallbackFrom: null,
      visibilityChanges: 0,
      webglContextLost: 0,
      webglContextRestored: 0,
      scriptErrors: 0,
      unhandledRejections: 0,
      loaderErrors: 0,
      errorClasses: {},
      motion: diagEmptyMotion(),
      packLifecycle: diagEmptyPackLifecycle(),
      lastActivity: null,
      events: [],
      endedAt: null,
      endReason: null
    };
    diag.session = session;
    diag.store.sessions.unshift(session);
    diag.store.sessions = diag.store.sessions.slice(0, CFG.diagMaxSessions);
    diagRecordStage('script-init');
    setTimeout(() => {
      const ua = navigator.userActivation;
      if (ua) {
        session.userActivation = {
          hasBeenActive: !!ua.hasBeenActive,
          isActive: !!ua.isActive
        };
        diagPersist();
      }
    }, 0);
  }

  function diagDescribe(session, current) {
    const stages = Array.isArray(session.stages) ? session.stages.slice(-CFG.diagMaxEvents) : [];
    const motion = session.motion && typeof session.motion === 'object' ? session.motion : diagEmptyMotion();
    const lifecycle = session.packLifecycle && typeof session.packLifecycle === 'object'
      ? session.packLifecycle : diagEmptyPackLifecycle();
    const motionCounts = {};
    for (const [key, value] of Object.entries(motion.counts || {})) {
      if (DIAG_MOTION_STAGES.has(key) && Number.isFinite(value)) {
        motionCounts[key] = Math.max(0, Math.min(1000000, Math.round(value)));
      }
    }
    const motionEvents = Array.isArray(motion.recent) ? motion.recent : [];
    const packEvents = Array.isArray(lifecycle.recent) ? lifecycle.recent : [];
    const copyMotionEvent = (item) => {
      if (!item || typeof item !== 'object' || !DIAG_MOTION_STAGES.has(item.stage)) {
        return null;
      }
      const out = { stage: item.stage, elapsedMs: Math.max(0, Math.round(Number(item.elapsedMs) || 0)) };
      if (typeof item.pack === 'string' && DIAG_MOTION_PACK.test(item.pack)) {
        out.pack = item.pack;
      }
      if (Number.isInteger(item.minute) && item.minute >= 0 && item.minute <= 1440) {
        out.minute = item.minute;
      }
      return out;
    };
    const copyPackEvent = (item) => {
      if (!item || typeof item !== 'object') {
        return null;
      }
      const out = {
        stage: diagSafeToken(item.stage, 'event'),
        pack: diagSafeToken(item.pack, 'unknown'),
        elapsedMs: Math.max(0, Math.round(Number(item.elapsedMs) || 0))
      };
      if (item.from && DIAG_STORE_NAMES.has(item.from)) {
        out.from = item.from;
      }
      if (Number.isInteger(item.attempt)) {
        out.attempt = item.attempt;
      }
      if (Number.isFinite(item.bytes)) {
        out.bytes = Math.max(0, Math.round(item.bytes));
      }
      if (Number.isFinite(item.ms)) {
        out.ms = Math.max(0, Math.round(item.ms));
      }
      if (item.code) {
        out.code = diagSafeToken(item.code, 'error');
      }
      if (item.store && DIAG_STORE_NAMES.has(item.store)) {
        out.store = item.store;
      }
      return out;
    };
    const errorClasses = {};
    for (const [key, value] of Object.entries(session.errorClasses || {})) {
      if (DIAG_ERROR_CLASSES.has(key) && Number.isFinite(value)) {
        errorClasses[key] = Math.max(0, Math.min(1000000, Math.round(value)));
      }
    }
    return {
      current: current,
      state: session.endedAt ? 'ended' : (current ? 'current' : 'no-end-record'),
      startedAt: session.startedAt || null,
      endedAt: session.endedAt || null,
      endReason: session.endReason || null,
      releaseId: session.releaseId || null,
      gameVersion: session.gameVersion || null,
      navigationType: session.navigation && session.navigation.type ? session.navigation.type : 'unknown',
      sameTabReload: session.navigation && typeof session.navigation.sameTabReload === 'boolean'
        ? session.navigation.sameTabReload : null,
      phase: session.phase || null,
      outcome: session.outcome || (session.phase === 'running' ? 'running' : 'loading'),
      failedAt: session.failedAt || null,
      failedPhase: session.failedPhase || null,
      failedCode: session.failedCode || null,
      stages: stages.map((item) => ({ name: item.name, elapsedMs: item.elapsedMs })),
      retryCount: Number(session.retryCount) || 0,
      retryCodes: session.retryCodes && typeof session.retryCodes === 'object' ? session.retryCodes : {},
      fallbackUsed: !!session.fallbackUsed,
      fallbackFrom: session.fallbackFrom || null,
      visibilityChanges: Number(session.visibilityChanges) || 0,
      webglContextLost: Number(session.webglContextLost) || 0,
      webglContextRestored: Number(session.webglContextRestored) || 0,
      scriptErrors: Number(session.scriptErrors) || 0,
      unhandledRejections: Number(session.unhandledRejections) || 0,
      loaderErrors: Number(session.loaderErrors) || 0,
      errorClasses,
      motion: {
        total: Math.max(0, Math.round(Number(motion.total) || 0)),
        counts: motionCounts,
        active: (Array.isArray(motion.active) ? motion.active : []).map(copyMotionEvent)
          .filter(Boolean).slice(-12),
        recent: motionEvents.map(copyMotionEvent).filter(Boolean).slice(-CFG.diagMaxMotionEvents),
        last: copyMotionEvent(motion.last)
      },
      packLifecycle: {
        total: Math.max(0, Math.round(Number(lifecycle.total) || 0)),
        counts: lifecycle.counts && typeof lifecycle.counts === 'object' ? lifecycle.counts : {},
        active: (Array.isArray(lifecycle.active) ? lifecycle.active : []).map((item) => ({
          pack: diagSafeToken(item && item.pack, 'unknown'),
          stage: diagSafeToken(item && item.stage, 'active')
        })).slice(-12),
        recent: packEvents.map(copyPackEvent).filter(Boolean).slice(-CFG.diagMaxPackEvents),
        last: copyPackEvent(lifecycle.last)
      },
      lastActivity: session.lastActivity || null,
      events: Array.isArray(session.events) ? session.events.slice(-CFG.diagMaxEvents) : []
    };
  }

  function diagPreviousText(previous, current) {
    if (!previous) {
      return '沒有上一次載入紀錄。';
    }
    const parts = [];
    const endReason = diagSafeToken(previous.endReason || 'pagehide', 'pagehide');
    if (!previous.endedAt) {
      parts.push('上一次沒有正常結束紀錄，原因未明');
    } else if (endReason === 'retry-button') {
      parts.push('上一次由頁面的「重新載入」按鈕主動重載');
    } else if (endReason === 'rollback-reload') {
      parts.push('上一次由版本回退動作主動重載');
    } else {
      parts.push('上一次有頁面離開紀錄（' + endReason + '）');
    }
    const nav = current && current.navigation
      ? diagSafeToken(current.navigation.type, 'unknown') : 'unknown';
    if (nav === 'reload') {
      parts.push('本次是同一分頁重新載入');
    } else if (nav !== 'unknown') {
      parts.push('本次導覽類型為 ' + nav);
    }
    const motion = previous.motion && typeof previous.motion === 'object' ? previous.motion : null;
    if (motion) {
      if (motion.last && motion.last.stage) {
        parts.push('上次最後動作階段 ' + diagSafeToken(motion.last.stage, 'unknown')
          + (motion.last.pack ? '／' + diagSafeToken(motion.last.pack, 'unknown') : '')
          + (Number.isInteger(motion.last.minute) ? '（營業 ' + motion.last.minute + ' 分）' : ''));
      }
      if (Array.isArray(motion.active) && motion.active.length) {
        parts.push('未完成 ' + motion.active.map((item) => diagSafeToken(item.stage, 'unknown')
          + (item.pack ? '／' + diagSafeToken(item.pack, 'unknown') : '')).join('、'));
      }
    }
    const lifecycle = previous.packLifecycle;
    if (lifecycle && Array.isArray(lifecycle.active) && lifecycle.active.length) {
      parts.push('未完成資源 ' + lifecycle.active.map((item) => diagSafeToken(item.stage, 'unknown')
        + '／' + diagSafeToken(item.pack, 'unknown')).join('、'));
    } else if (lifecycle && lifecycle.last && lifecycle.last.pack) {
      parts.push('上次最後資源階段 ' + diagSafeToken(lifecycle.last.stage, 'unknown')
        + '／' + diagSafeToken(lifecycle.last.pack, 'unknown'));
    }
    if (previous.webglContextLost || previous.webglContextRestored) {
      parts.push('WebGL 失去 ' + (Number(previous.webglContextLost) || 0)
        + '／復原 ' + (Number(previous.webglContextRestored) || 0));
    }
    const classes = previous.errorClasses && typeof previous.errorClasses === 'object'
      ? Object.keys(previous.errorClasses).filter((key) => DIAG_ERROR_CLASSES.has(key)) : [];
    if (classes.length) {
      parts.push('例外類別 ' + classes.join('、'));
    }
    return parts.join('；') + '。';
  }

  function diagSummary() {
    const current = diag.session;
    const previous = diag.store && current
      ? diag.store.sessions.find((item) => item && item.id !== current.id) || null
      : null;
    const previousText = diagPreviousText(previous, current);
    return {
      schema: 1,
      generatedAt: new Date().toISOString(),
      storage: 'local-only-bounded-no-upload',
      previousText: previousText,
      current: current ? diagDescribe(current, true) : null,
      previous: previous ? diagDescribe(previous, false) : null,
      note: '只保留最近有限次載入；不記錄輸入文字、帳密、票據或存檔正文，不會自動上傳。'
    };
  }

  const DIAG_STAGE_LABELS = Object.freeze({
    'script-init': '啟動指令碼',
    'storage-init': '準備本機儲存',
    'manifest-fetch': '檢查版本清單',
    'asset-fetch': '下載引擎或首包',
    manifestSelected: '選定版本',
    bootAssetsReady: '引擎及首包已驗證',
    engineInitStart: '初始化引擎',
    engineInitDone: '引擎初始化完成',
    coreCopied: '首包交給引擎',
    engineStartDone: '引擎啟動完成',
    running: '遊戲可操作',
    home: '主畫面就緒'
  });

  function diagClock(iso) {
    const date = new Date(iso);
    if (!Number.isFinite(date.getTime())) {
      return '時間未明';
    }
    try {
      return date.toLocaleTimeString('zh-HK', { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' });
    } catch (_) {
      return date.toISOString().slice(11, 19);
    }
  }

  function diagSeconds(ms) {
    return (Math.max(0, Number(ms) || 0) / 1000).toFixed(2) + ' 秒';
  }

  function diagReadable(summary) {
    const current = summary.current;
    if (!current) {
      return '本次尚未有載入紀錄。\n' + summary.previousText;
    }
    const stages = current.stages || [];
    const elapsedMs = Date.parse(summary.generatedAt) - Date.parse(current.startedAt);
    const isFailed = current.outcome === 'failed';
    const isRunning = current.outcome === 'running';
    const lines = [];
    if (isFailed) {
      const failedLabel = DIAG_STAGE_LABELS[current.failedPhase] || current.failedPhase || '未明';
      lines.push('本次狀態：載入失敗（' + failedLabel + '）');
      lines.push('失敗階段：' + failedLabel + '（' + (current.failedPhase || 'unknown') + '）');
      lines.push('重新載入：請檢查網絡連線，然後按畫面「重新載入」按鈕或重新整理此頁。');
    } else {
      const phaseLabel = DIAG_STAGE_LABELS[current.phase] || current.phase;
      lines.push('本次狀態：' + (isRunning ? '已可操作' : '載入中') + '（' + phaseLabel + '）');
    }
    lines.push('開始時間：' + diagClock(current.startedAt)
      + (Number.isFinite(elapsedMs) ? ' · 至今 ' + diagSeconds(elapsedMs) : ''));
    if (current.releaseId) {
      lines.push('版本：' + (current.gameVersion || '未明') + ' · ' + current.releaseId);
    }
    if (stages.length) {
      const shown = stages.slice(-8);
      lines.push('階段：' + (stages.length > shown.length ? '… → ' : '')
        + shown.map((item) => (DIAG_STAGE_LABELS[item.name] || item.name) + ' ' + diagSeconds(item.elapsedMs)).join(' → '));
      const last = stages[stages.length - 1];
      lines.push('最近階段：' + (DIAG_STAGE_LABELS[last.name] || last.name) + ' · 載入後 ' + diagSeconds(last.elapsedMs));
    }
    const issues = [];
    if (current.retryCount) {
      issues.push('重試 ' + current.retryCount + ' 次');
    }
    if (current.fallbackUsed) {
      issues.push('曾改用備用版本');
    }
    if (current.scriptErrors || current.unhandledRejections || current.loaderErrors) {
      issues.push('指令碼 ' + current.scriptErrors + ' · 未處理承諾 ' + current.unhandledRejections + ' · 載入 ' + current.loaderErrors);
    }
    if (current.webglContextLost || current.webglContextRestored) {
      issues.push('WebGL 失去 ' + current.webglContextLost + '／復原 ' + current.webglContextRestored);
    }
    lines.push('異常：' + (issues.length ? issues.join('；') : '未記錄重試、回退、WebGL 或指令碼異常'));
    if (current.lastActivity && current.lastActivity.at) {
      lines.push('最後活動：' + diagClock(current.lastActivity.at) + ' · ' + current.lastActivity.kind);
    }
    if (current.motion && current.motion.last) {
      const last = current.motion.last;
      lines.push('最近動作階段：' + last.stage + (last.pack ? ' · ' + last.pack : '')
        + (Number.isInteger(last.minute) ? ' · 營業 ' + last.minute + ' 分' : ''));
      if (current.motion.active && current.motion.active.length) {
        lines.push('未完成動作階段：' + current.motion.active.map((item) => item.stage
          + (item.pack ? '／' + item.pack : '')).join('、'));
      }
    }
    if (current.packLifecycle && current.packLifecycle.active && current.packLifecycle.active.length) {
      lines.push('未完成資源階段：' + current.packLifecycle.active.map((item) => item.stage + '／' + item.pack).join('、'));
    }
    const classNames = current.errorClasses ? Object.keys(current.errorClasses) : [];
    if (classNames.length) {
      lines.push('例外類別：' + classNames.map((name) => name + ' × ' + current.errorClasses[name]).join('、'));
    }
    lines.push(summary.previousText);
    return lines.join('\n');
  }

  function diagSetEntryVisible(visible) {
    const button = $('diagnostics-open');
    if (!button) {
      return;
    }
    button.hidden = !visible;
    button.disabled = !visible;
    if (!visible) {
      button.setAttribute('aria-expanded', 'false');
    }
  }

  function diagClose() {
    const panel = $('diagnostics-panel');
    const button = $('diagnostics-open');
    const restore = diag.returnFocus;
    diag.returnFocus = null;
    if (panel) {
      panel.hidden = true;
    }
    if (button) {
      button.setAttribute('aria-expanded', 'false');
    }
    let target = restore;
    if (!target || !target.isConnected || target.disabled || typeof target.focus !== 'function') {
      target = (button && !button.hidden && !button.disabled) ? button : $('canvas');
    }
    if (target) {
      try { target.focus({ preventScroll: true }); } catch (_) {}
    }
  }

  function diagRender() {
    const output = $('diagnostics-summary');
    const overview = $('diagnostics-overview');
    const summary = diagSummary();
    if (overview) {
      overview.textContent = diagReadable(summary);
    }
    if (output) {
      output.textContent = JSON.stringify(summary, null, 2);
    }
    return summary;
  }

  function diagOpen(invoker) {
    const panel = $('diagnostics-panel');
    const button = $('diagnostics-open');
    if (!panel) {
      return null;
    }
    const wasHidden = panel.hidden;
    if (wasHidden) {
      let opener = invoker && invoker.currentTarget && invoker.currentTarget !== panel
        ? invoker.currentTarget : null;
      if (!opener) {
        const active = document.activeElement;
        opener = active && active !== document.body && active !== document.documentElement && !panel.contains(active)
          ? active : ($('canvas') || (button && !button.hidden ? button : null));
      }
      diag.returnFocus = opener && opener !== panel && typeof opener.focus === 'function' ? opener : null;
      const tech = $('diagnostics-tech');
      if (tech) {
        tech.open = false;
      }
    }
    diagRender();
    panel.hidden = false;
    if (button) {
      button.setAttribute('aria-expanded', 'true');
    }
    const close = $('diagnostics-close');
    if (close) {
      try { close.focus({ preventScroll: true }); } catch (_) {}
    }
    return diagSummary();
  }

  function diagClear() {
    if (!diag.session || !diag.store) {
      return false;
    }
    diag.session.events.length = 0;
    diag.session.stages.length = 0;
    diag.session.retryCount = 0;
    diag.session.retryCodes = {};
    diag.session.fallbackUsed = false;
    diag.session.fallbackFrom = null;
    diag.session.visibilityChanges = 0;
    diag.session.webglContextLost = 0;
    diag.session.webglContextRestored = 0;
    diag.session.scriptErrors = 0;
    diag.session.unhandledRejections = 0;
    diag.session.loaderErrors = 0;
    diag.session.errorClasses = {};
    diag.session.motion = diagEmptyMotion();
    diag.session.packLifecycle = diagEmptyPackLifecycle();
    diag.session.lastActivity = null;
    diag.store.sessions = [diag.session];
    diagPersist();
    diagRender();
    return true;
  }

  function initDiagnostics() {
    if (diag.session) {
      return;
    }
    diagStartSession();
    document.addEventListener('visibilitychange', () => diagVisibility(document.hidden));
    document.addEventListener('freeze', diagFreeze);
    window.addEventListener('pagehide', (event) => {
      if (event && event.persisted) {
        diagAddEvent('lifecycle', 'pagehide-bfcache');
        diagPersist();
      } else {
        diagEnd('pagehide');
      }
    });
    if ('PointerEvent' in window) {
      window.addEventListener('pointerdown', (event) => {
        if (event && event.isTrusted) {
          diagActivity('pointer');
        }
      }, { capture: true, passive: true });
    } else {
      window.addEventListener('touchstart', (event) => {
        if (event && event.isTrusted) {
          diagActivity('touch');
        }
      }, { capture: true, passive: true });
    }
    window.addEventListener('keydown', (event) => {
      if (event && event.isTrusted) {
        diagActivity('key');
      }
    }, { capture: true, passive: true });
    const canvas = $('canvas');
    if (canvas) {
      canvas.addEventListener('webglcontextlost', () => diagWebgl('lost'));
      canvas.addEventListener('webglcontextrestored', () => diagWebgl('restored'));
    }
    const button = $('diagnostics-open');
    const close = $('diagnostics-close');
    const clear = $('diagnostics-clear');
    const panel = $('diagnostics-panel');
    if (button) {
      button.addEventListener('click', diagOpen);
      button.setAttribute('aria-expanded', 'false');
    }
    if (close) {
      close.addEventListener('click', diagClose);
    }
    if (clear) {
      clear.addEventListener('click', diagClear);
    }
    if (panel) {
      panel.addEventListener('click', (event) => {
        if (event.target === panel) {
          diagClose();
        }
      });
    }
    // Registered before Godot starts, so a focused DOM dialog owns keyboard
    // events. Escape closes only this dialog and never the paused game settings.
    window.addEventListener('keydown', (event) => {
      const currentPanel = $('diagnostics-panel');
      if (!currentPanel || currentPanel.hidden) {
        return;
      }
      event.stopImmediatePropagation();
      if (event.key === 'Escape') {
        event.preventDefault();
        diagClose();
        return;
      }
      if (event.key === 'Tab') {
        const focusables = Array.from(currentPanel.querySelectorAll('summary, button:not([disabled])'))
          .filter((item) => !item.hidden && item.getClientRects().length > 0);
        event.preventDefault();
        if (!focusables.length) {
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement;
        const index = focusables.indexOf(active);
        let next;
        if (index < 0) {
          next = event.shiftKey ? last : first;
        } else {
          next = focusables[(index + (event.shiftKey ? -1 : 1) + focusables.length) % focusables.length];
        }
        next.focus({ preventScroll: true });
        return;
      }
      if ((event.key === 'Enter' || event.key === ' ') && !event.repeat) {
        const target = event.target;
        const control = target && target.closest ? target.closest('button') : null;
        if (control && currentPanel.contains(control) && !control.disabled) {
          event.preventDefault();
          control.click();
          return;
        }
        const summary = target && target.closest ? target.closest('#diagnostics-tech > summary') : null;
        if (summary && currentPanel.contains(summary)) {
          event.preventDefault();
          summary.parentElement.open = !summary.parentElement.open;
        }
      }
    }, { capture: true });
    window.addEventListener('keyup', (event) => {
      const currentPanel = $('diagnostics-panel');
      if (!currentPanel || currentPanel.hidden) {
        return;
      }
      event.stopImmediatePropagation();
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault();
      }
    }, { capture: true });
    document.addEventListener('focusin', (event) => {
      const currentPanel = $('diagnostics-panel');
      if (!currentPanel || currentPanel.hidden || currentPanel.contains(event.target)) {
        return;
      }
      const closeButton = $('diagnostics-close');
      if (closeButton) {
        try { closeButton.focus({ preventScroll: true }); } catch (_) {}
      }
    });
    diag.uiBound = true;
  }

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
    diagSetEntryVisible(false);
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
    el.textContent = (manifest.gameVersion || '1.0.0.40') + ' · 公開試玩版';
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
    diagFail(err, state.phase);
    diagError('loader', (err && (err.code || err.phase)) || 'boot');
    uiSetBoot(true);
    diagSetEntryVisible(true);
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
  const materializeSem = new Semaphore(Math.max(1, Math.min(4, Number(CFG.materializeConcurrency) || 2)));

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
        const preallocated = expected > 0 ? new Uint8Array(expected) : null;
        const chunks = preallocated ? null : [];
        let loaded = 0;
        try {
          while (true) {
            const item = await reader.read();
            if (item.done) {
              break;
            }
            if (item.value && item.value.byteLength) {
              const incoming = item.value.byteLength;
              if (preallocated) {
                if (loaded + incoming > preallocated.byteLength) {
                  try { await reader.cancel(); } catch (_) {}
                  throw Object.assign(new Error('下載大小超出預期'), { code: 'size', retryable: true });
                }
                preallocated.set(item.value, loaded);
              } else {
                chunks.push(item.value);
              }
              loaded += incoming;
              if (typeof options.onProgress === 'function') {
                options.onProgress(loaded, total);
              }
            }
          }
        } finally {
          try { reader.releaseLock(); } catch (_) {}
        }
        if (preallocated) {
          if (loaded !== preallocated.byteLength) {
            throw Object.assign(new Error('下載大小不符：' + loaded + ' ≠ ' + preallocated.byteLength), {
              code: 'size',
              retryable: true
            });
          }
          buffer = preallocated.buffer;
        } else {
          const merged = new Uint8Array(loaded);
          let offset = 0;
          for (const chunk of chunks) {
            merged.set(chunk, offset);
            offset += chunk.byteLength;
          }
          chunks.length = 0;
          buffer = merged.buffer;
        }
      } else {
        buffer = await response.arrayBuffer();
        if (typeof options.onProgress === 'function') {
          options.onProgress(buffer.byteLength, total || buffer.byteLength);
        }
      }
      if (!options.deferMetrics) {
        metrics.networkRequests++;
        metrics.networkBytes += buffer.byteLength;
      }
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
          diagRetry((err && err.code) || 'network');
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
  const assetConsumers = new Map();
  const prefetchedAssets = new Map();
  const prefetchQueue = [];
  const prefetchQueued = new Map();
  let prefetchScanPromise = null;
  let markedNames = new Set();
  const firstMarkMs = new Map();
  let prefetchStopped = false;
  let prefetchSettleChain = Promise.resolve();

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

  function prefetchLimit() {
    return Math.max(1, Math.min(8, Number(CFG.prefetchConcurrency) || 2));
  }

  function startStartupPrefetch(job) {
    const { id, asset, url } = job;
    const started = nowMs();
    metrics.prefetch.armed.push({ id, sha256: asset.sha256, size: asset.size, at: Math.round(started) });
    // One bounded look-ahead window. A slot is held until the foreground
    // consumes the prefetched bytes, so completed-but-unused buffers cannot
    // accumulate for every startup pack at once.
    const request = fetchBufferOnce(url, {
      expectedSize: asset.size,
      timeoutMs: CFG.requestTimeoutMs,
      fetchInit: { cache: 'default' },
      deferMetrics: true
    }).then((res) => {
      metrics.prefetch.completed.push({ id, size: asset.size, ms: Math.round(nowMs() - started) });
      return res;
    }).catch((err) => {
      if (err && err.code === 'timeout') {
        err.message = '預取逾時';
      } else if (err && err.code === 'network') {
        err.message = '預取連線失敗';
      }
      metrics.prefetch.failed.push({ id, code: (err && err.code) || 'network' });
      prefetchedAssets.delete(asset.sha256);
      throw err;
    });
    request.then(pumpStartupPrefetch, pumpStartupPrefetch);
    prefetchedAssets.set(asset.sha256, { id, size: asset.size, started, promise: request });
  }

  function pumpStartupPrefetch() {
    if (prefetchStopped) {
      return;
    }
    while (prefetchedAssets.size < prefetchLimit() && prefetchQueue.length) {
      const job = prefetchQueue.shift();
      if (prefetchQueued.get(job.sha256) !== job) {
        continue;
      }
      prefetchQueued.delete(job.sha256);
      if (assetPromises.has(job.sha256) || prefetchedAssets.has(job.sha256)) {
        continue;
      }
      startStartupPrefetch(job);
    }
  }

  function armStartupPrefetch(manifest, alreadyCached) {
    if (CFG.forceNetwork || CFG.disablePrefetch === true || !manifest) {
      return;
    }
    for (const id of startupPrefetchIds(manifest)) {
      const asset = manifest.packs[id];
      if (assetPromises.has(asset.sha256) || prefetchedAssets.has(asset.sha256)
          || prefetchQueued.has(asset.sha256)
          || (alreadyCached && alreadyCached.has(asset.sha256))) {
        continue;
      }
      let url;
      try {
        url = resolveSiteUrl(asset.url);
      } catch (_) {
        continue;
      }
      const job = { id, sha256: asset.sha256, asset, url };
      prefetchQueued.set(asset.sha256, job);
      prefetchQueue.push(job);
    }
    pumpStartupPrefetch();
  }

  async function settlePrefetchedEntry(pack, entry) {
    const sha256 = pack.sha256;
    const current = prefetchedAssets.get(sha256);
    if (!current || current.promise !== entry.promise) {
      return;
    }
    const warmPromise = ensureAsset(pack, { id: entry.id });
    try {
      await warmPromise;
    } catch (_) {
      return;
    }
    if (!assetConsumers.has(sha256)) {
      releaseAssetMemory(sha256);
    }
  }

  function warmArmedPrefetch() {
    // Once the game is running, keep at most the already-armed look-ahead.
    // Verify/persist it serially, then drain remaining startup hints one at a
    // time so completed speculative buffers and writes cannot pile up.
    prefetchStopped = true;
    const initial = Array.from(prefetchedAssets.entries());
    for (const [sha256, entry] of initial) {
      const pack = activeManifest && activeManifest.packs[entry.id];
      if (!pack || pack.sha256 !== sha256) {
        continue;
      }
      prefetchSettleChain = prefetchSettleChain
        .then(() => settlePrefetchedEntry(pack, entry))
        .catch(() => {});
    }
    prefetchSettleChain = prefetchSettleChain.then(async () => {
      while (prefetchQueue.length && activeManifest) {
        const job = prefetchQueue.shift();
        if (prefetchQueued.get(job.sha256) !== job) {
          continue;
        }
        prefetchQueued.delete(job.sha256);
        if (assetPromises.has(job.sha256) || prefetchedAssets.has(job.sha256)) {
          continue;
        }
        startStartupPrefetch(job);
        const entry = prefetchedAssets.get(job.sha256);
        if (entry) {
          await settlePrefetchedEntry(job.asset, entry);
        }
      }
    }).catch(() => {});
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
    if (prefetchQueued.has(key)) {
      prefetchQueued.delete(key);
    }
    if (assetPromises.has(key)) {
      return assetPromises.get(key);
    }
    const info = meta || {};
    const assetStarted = nowMs();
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
        if (prefetchedAssets.delete(key)) {
          pumpStartupPrefetch();
        }
        diagPackEvent('cache-hit', info.id, {
          from: cached.from,
          bytes: asset.size,
          ms: nowMs() - assetStarted
        });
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
          pumpStartupPrefetch();
          metrics.prefetch.consumed++;
          try {
            diagPackEvent('download-prefetched', info.id, { attempt: 1, bytes: asset.size });
            publishAsset(key, { phase: 'download', loaded: 0, total: asset.size, attempt: 1, id: info.id || '', prefetched: true });
            const res = await prefetched.promise;
            publishAsset(key, { phase: 'verify', loaded: asset.size, total: asset.size, attempt: 1, id: info.id || '', prefetched: true });
            if (res.buffer.byteLength !== asset.size) {
              throw Object.assign(new Error('預取檔案大小不符'), { code: 'size', retryable: true });
            }
            diagPackEvent('verify-begin', info.id, { attempt: 1, bytes: asset.size });
            if (await sha256Hex(res.buffer) !== asset.sha256) {
              throw Object.assign(new Error('預取 SHA-256 校驗失敗'), { code: 'checksum', retryable: true });
            }
            diagPackEvent('verified', info.id, { attempt: 1, bytes: asset.size });
            diagPackEvent('persist-begin', info.id, { attempt: 1, bytes: asset.size });
            const persistStarted = nowMs();
            const store = await writeCache(asset, res.buffer);
            diagPackEvent('persist-end', info.id, {
              attempt: 1,
              bytes: asset.size,
              ms: nowMs() - persistStarted,
              store
            });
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
            diagPackEvent('download-begin', info.id, { attempt, bytes: asset.size });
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
            diagPackEvent('download-end', info.id, {
              attempt,
              bytes: res.buffer.byteLength,
              ms: nowMs() - started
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
            diagPackEvent('verify-begin', info.id, { attempt, bytes: asset.size });
            const hash = await sha256Hex(res.buffer);
            if (hash !== asset.sha256) {
              throw Object.assign(new Error('SHA-256 校驗失敗'), {
                code: 'checksum',
                retryable: true
              });
            }
            diagPackEvent('verified', info.id, { attempt, bytes: asset.size });
            diagPackEvent('persist-begin', info.id, { attempt, bytes: asset.size });
            const persistStarted = nowMs();
            const store = await writeCache(asset, res.buffer);
            diagPackEvent('persist-end', info.id, {
              attempt,
              bytes: asset.size,
              ms: nowMs() - persistStarted,
              store
            });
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
              diagRetry((err && err.code) || 'network');
              diagPackEvent('retry', info.id, {
                attempt: attempt + 1,
                code: (err && err.code) || 'network'
              });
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
        diagPackEvent('asset-fail', info.id, {
          attempt: lastErr && lastErr.attempt ? lastErr.attempt : undefined,
          code: (lastErr && lastErr.code) || 'network'
        });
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
    diagError('loader', code);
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
    const missingShas = new Set(missing.map((pack) => pack.sha256));
    missingShas.forEach((sha) => retainAssetMemory(sha));
    const releasedPacks = new Set();
    for (const pack of missing) {
      diagPackEvent('request', pack.id, { bytes: pack.size });
      diagPackActive(pack.id, 'request');
    }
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
      await Promise.all(missing.map((pack) => (async () => {
        await materializeSem.run(async () => {
          let res;
          diagPackActive(pack.id, 'download');
          try {
            res = await ensureAsset(pack, { id: pack.id });
          } catch (err) {
            err.assetId = pack.id;
            throw err;
          }
          diagPackEvent('handoff', pack.id, { bytes: pack.size, from: res.from });
          diagPackActive(pack.id, 'handoff');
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
          diagPackActive(pack.id, 'copy');
          const copyStarted = nowMs();
          diagPackEvent('copy-begin', pack.id, { bytes: pack.size, from: res.from });
          try {
            engine.copyToFS(fsPath, res.buffer);
          } catch (err) {
            diagPackEvent('copy-fail', pack.id, { code: 'fs' });
            const fe = Object.assign(new Error('寫入遊戲檔案系統失敗: ' + err), {
              code: 'fs',
              retryable: true,
              assetId: pack.id
            });
            throw fe;
          }
          diagPackEvent('copy-end', pack.id, {
            bytes: pack.size,
            from: res.from,
            ms: nowMs() - copyStarted
          });
          state.packs.set(pack.id, {
            id: pack.id,
            sha256: pack.sha256,
            size: pack.size,
            path: fsPath,
            from: res.from,
            confirmed: false
          });
          diagPackActive(pack.id, 'await-confirm');
          releaseAssetConsumer(pack.sha256);
          releasedPacks.add(pack.id);
        });
      })().catch((err) => {
        diagPackEvent('fail', pack.id, { code: (err && err.code) || 'error' });
        diagPackActive(pack.id, '');
        throw err;
      }).finally(() => {
        if (!releasedPacks.has(pack.id)) {
          releaseAssetConsumer(pack.sha256);
        }
      })));
    } catch (err) {
      unsubs.forEach((fn) => fn());
      emitAssetError(err, targetId, requestId, err && err.assetId ? err.assetId : targetId);
      uiToast('場景資源載入失敗：' + targetId + '（可重試）', false);
      return;
    }
    unsubs.forEach((fn) => fn());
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

  function retainAssetMemory(sha) {
    assetConsumers.set(sha, (assetConsumers.get(sha) || 0) + 1);
  }

  function releaseAssetConsumer(sha) {
    const remaining = (assetConsumers.get(sha) || 1) - 1;
    if (remaining > 0) {
      assetConsumers.set(sha, remaining);
      return;
    }
    assetConsumers.delete(sha);
    releaseAssetMemory(sha);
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
      diagPackEvent('confirm', id, { bytes: rec.size, from: rec.from });
      diagPackActive(id, '');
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
    diagPackEvent('confirm-reject', id, { code: 'rejected' });
    diagPackActive(id, '');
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
    diagRecordMark(name);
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
    diagEnd('rollback-reload');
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
    let heldPrefetchBytes = 0;
    for (const entry of prefetchedAssets.values()) {
      heldPrefetchBytes += entry.size || 0;
    }
    let verifiedAssetBytes = 0;
    for (const key of assetPromises.keys()) {
      verifiedAssetBytes += assetSizes.get(key) || 0;
    }
    return JSON.parse(JSON.stringify({
      metrics,
      state: getState(),
      events: window.RTT39 && window.RTT39.eventLog ? window.RTT39.eventLog : [],
      runtimeMemory: {
        heldPrefetchEntries: prefetchedAssets.size,
        heldPrefetchBytes,
        queuedPrefetchEntries: prefetchQueue.length,
        verifiedAssetPromises: assetPromises.size,
        verifiedAssetBytes,
        materializeActive: materializeSem.active,
        maxMaterializeObserved: materializeSem.maxObserved,
        prefetchStopped
      }
    }));
  }

  function recordPhase(name) {
    metrics.timings[name] = Math.round(nowMs());
    diagRecordStage(name);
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
    diagBindRelease(manifest);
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
      if (!err.phase) {
        err.phase = 'asset-fetch';
      }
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
      // copyToFS has synchronously copied the core into the engine VFS.
      // Drop the JS copy now instead of retaining it throughout engine.start.
      coreRes = null;
      releaseAssetMemory(corePack.sha256);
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
    wasmRes = null;
    releaseAssetMemory(wasm.sha256);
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
    diagRecordStage('storage-init');
    const retryButton = $('boot-retry');
    if (retryButton) {
      retryButton.onclick = () => {
        diagEnd('retry-button');
        location.reload();
      };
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
      diagRecordStage('manifest-fetch');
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
          diagFallback('manifest-unavailable');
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
      diagFallback(latest.releaseId);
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
    version: 'web40-loader-public40-arrival-1',
    registerHandler,
    requestPack,
    retryPack,
    confirmPack,
    motion: diagMotion,
    mark,
    checkForUpdate,
    rollback,
    getState,
    getMetrics,
    getDiagnostics: diagSummary,
    openDiagnostics: diagOpen,
    clearDiagnostics: diagClear,
    eventLog,
    _test: {
      config: CFG,
      sha256Hex,
      isCloudRequest
    }
  };
  window.RTT39 = api;
  window.RTT40Diagnostics = Object.freeze({
    version: 'web40-local-diagnostics-p0-1',
    getSummary: diagSummary,
    open: diagOpen,
    close: diagClose,
    clear: diagClear
  });
  window.addEventListener('error', (event) => {
    state.errors.push({ at: new Date().toISOString(), message: 'window error: ' + (event.message || 'unknown') });
    diagError('script', event && event.filename ? 'window' : 'script', diagErrorClass(event && event.error));
  });
  window.addEventListener('unhandledrejection', (event) => {
    state.errors.push({ at: new Date().toISOString(), message: 'unhandled rejection: ' + (event.reason && event.reason.message ? event.reason.message : String(event.reason)) });
    diagError('rejection', 'promise', diagErrorClass(event && event.reason));
  });

  initDiagnostics();
  boot().catch((err) => {
    state.phase = 'boot-failed';
    metrics.boot.error = { phase: 'boot', message: err && err.message ? err.message : String(err) };
    uiError(err, '載入失敗');
    bootInProgress = false;
  });
})();
