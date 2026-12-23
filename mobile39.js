(function () {
  'use strict';

  if (window.RTT39Mobile && String(window.RTT39Mobile.version || '').startsWith('mobile40-')) {
    return;
  }

  const state = {
    callback: null,
    fields: [],
    privateCallback: null,
    privateFields: [],
    active: null,
    input: null,
    composing: false,
    pendingFinish: null,
    closing: false,
    blockGesture: false,
    openingGesture: null,
    suppressResizeResetUntil: 0,
    nextEditId: 0
  };
  const DRAG_CANCEL_PX = 12;
  const diagnostics = {
    opens: 0,
    commits: 0,
    cancels: 0,
    dismissals: 0,
    resets: 0,
    touchEvents: 0,
    callbackErrors: 0,
    invalidFieldPayloads: 0,
    compositionStarts: 0,
    compositionEnds: 0
  };

  let root = null;
  let label = null;
  let inputHost = null;
  let confirmButton = null;
  let cancelButton = null;
  let resizeTimer = 0;
  let lastOrientationReset = 0;
  const PRIVATE_KINDS = {
    email: true,
    login: true,
    username: true,
    password: true,
    new_password: true,
    confirm_password: true,
    otp: true
  };

  function canvasElement() {
    return document.getElementById('canvas');
  }

  function canNativeEdit() {
    const coarse = typeof window.matchMedia === 'function'
      && window.matchMedia('(pointer: coarse)').matches;
    const touchPoints = (navigator.maxTouchPoints || 0) > 0 || 'ontouchstart' in window;
    return !!canvasElement() && coarse && touchPoints;
  }

  function sendTo(channel, event) {
    const callback = channel === 'private' ? state.privateCallback : state.callback;
    if (typeof callback !== 'function') {
      return false;
    }
    try {
      callback(JSON.stringify(event));
      return true;
    } catch (_) {
      diagnostics.callbackErrors++;
      return false;
    }
  }

  function send(event) {
    return sendTo('normal', event);
  }

  function hasCallback() {
    return typeof state.callback === 'function' || typeof state.privateCallback === 'function';
  }

  function sendTouch(phase, count) {
    diagnostics.touchEvents++;
    send({ kind: 'touch', phase: phase, count: count });
  }

  function sendReset() {
    diagnostics.resets++;
    send({ kind: 'reset' });
  }

  function limitValue(value, limit) {
    if (!limit || limit <= 0) {
      return value;
    }
    const characters = Array.from(value);
    return characters.length > limit ? characters.slice(0, limit).join('') : value;
  }

  function ensureStyle() {
    if (document.getElementById('rtt39-mobile-style')) {
      return;
    }
    const style = document.createElement('style');
    style.id = 'rtt39-mobile-style';
    style.textContent = [
      '#rtt39-mobile-editor{position:fixed;z-index:2147483000;box-sizing:border-box;display:none;color:#fff0cb;background:#123e3aeF;border:2px solid #ffbd58;border-radius:12px;padding:10px;box-shadow:0 8px 30px #0009;font:600 15px/1.3 system-ui,sans-serif;touch-action:manipulation;-webkit-user-select:none;user-select:none}',
      '#rtt39-mobile-editor.rtt39-open{display:block}',
      '#rtt39-mobile-editor .rtt39-label{display:block;margin:0 0 6px;overflow-wrap:anywhere}',
      '#rtt39-mobile-editor input,#rtt39-mobile-editor textarea{display:block;box-sizing:border-box;width:100%;min-height:46px;margin:0;padding:9px 11px;border:2px solid #ffbd58;border-radius:7px;background:#fffbe9;color:#142f2d;font:500 16px/1.35 system-ui,sans-serif;outline:none;touch-action:manipulation;-webkit-user-select:text;user-select:text}',
      '#rtt39-mobile-editor textarea{min-height:92px;resize:none}',
      '#rtt39-mobile-editor input:focus,#rtt39-mobile-editor textarea:focus{border-color:#fff0cb;box-shadow:0 0 0 3px #ffbd5866}',
      '#rtt39-mobile-editor .rtt39-actions{display:flex;gap:8px;justify-content:flex-end;margin-top:8px}',
      '#rtt39-mobile-editor button{min-width:92px;min-height:44px;padding:8px 16px;border:0;border-radius:7px;font:700 16px system-ui,sans-serif;touch-action:manipulation}',
      '#rtt39-mobile-editor .rtt39-confirm{background:#ffbd58;color:#17312e}',
      '#rtt39-mobile-editor .rtt39-cancel{background:#376b65;color:#fff0cb}',
      '#rtt39-mobile-editor{overflow:auto;overscroll-behavior:contain}',
      '#rtt39-mobile-editor.rtt39-compact{padding:4px 7px}',
      '#rtt39-mobile-editor.rtt39-compact textarea{min-height:46px;height:48px}',
      '#rtt39-mobile-editor.rtt39-compact .rtt39-label{margin-bottom:3px}',
      '#rtt39-mobile-editor.rtt39-compact .rtt39-actions{margin-top:3px}',
      '#rtt39-mobile-editor.rtt39-open.rtt39-row{display:grid!important;grid-template-columns:minmax(0,1fr) auto;align-items:center;column-gap:10px}',
      '#rtt39-mobile-editor.rtt39-row .rtt39-label{grid-column:1/-1}',
      '#rtt39-mobile-editor.rtt39-row .rtt39-actions{margin-top:0}'
    ].join('');
    document.head.appendChild(style);
  }

  function ensureUi() {
    if (root) {
      return;
    }
    ensureStyle();
    root = document.createElement('div');
    root.id = 'rtt39-mobile-editor';
    root.setAttribute('role', 'dialog');
    root.setAttribute('aria-modal', 'false');
    root.setAttribute('aria-hidden', 'true');
    root.setAttribute('data-rtt-ui', '');

    label = document.createElement('label');
    label.className = 'rtt39-label';
    label.htmlFor = 'rtt39-mobile-native-field';

    inputHost = document.createElement('div');
    inputHost.className = 'rtt39-field-host';

    const actions = document.createElement('div');
    actions.className = 'rtt39-actions';
    cancelButton = document.createElement('button');
    cancelButton.type = 'button';
    cancelButton.className = 'rtt39-cancel';
    cancelButton.textContent = '取消';
    confirmButton = document.createElement('button');
    confirmButton.type = 'button';
    confirmButton.className = 'rtt39-confirm';
    confirmButton.textContent = '完成';

    function controlPointerDown(result, event) {
      if (!state.active) {
        return;
      }
      event.preventDefault();
      if (result === 'commit') {
        requestFinish('commit');
      } else {
        finishEditor('cancel');
      }
    }
    confirmButton.addEventListener('pointerdown', (event) => controlPointerDown('commit', event));
    cancelButton.addEventListener('pointerdown', (event) => controlPointerDown('cancel', event));
    confirmButton.addEventListener('click', () => requestFinish('commit'));
    cancelButton.addEventListener('click', () => finishEditor('cancel'));

    actions.appendChild(cancelButton);
    actions.appendChild(confirmButton);
    root.appendChild(label);
    root.appendChild(inputHost);
    root.appendChild(actions);
    document.body.appendChild(root);
  }

  function disposeInput() {
    const current = state.input;
    state.input = null;
    if (current) {
      current.value = '';
      current.remove();
    }
    if (inputHost) {
      while (inputHost.firstChild) {
        inputHost.removeChild(inputHost.firstChild);
      }
    }
  }

  function hideEditor(restoreFocus) {
    state.pendingFinish = null;
    state.composing = false;
    state.openingGesture = null;
    state.active = null;
    disposeInput();
    if (root) {
      root.classList.remove('rtt39-open');
      root.setAttribute('aria-hidden', 'true');
      root.style.display = 'none';
    }
    if (restoreFocus) {
      focusCanvas();
    }
  }

  function closeWithoutCallback(restoreFocus) {
    if (!state.active && !state.input) {
      return;
    }
    diagnostics.dismissals++;
    hideEditor(restoreFocus);
  }

  function cancelForReset() {
    state.blockGesture = false;
    if (!state.active) {
      hideEditor(false);
      return;
    }
    const active = state.active;
    diagnostics.cancels++;
    hideEditor(false);
    sendTo(active.channel, { kind: 'cancel', id: active.id, editId: active.editId });
  }

  function focusCanvas() {
    const canvas = canvasElement();
    if (!canvas) {
      return;
    }
    try {
      canvas.focus({ preventScroll: true });
    } catch (_) {
      try {
        canvas.focus();
      } catch (_) {}
    }
  }

  function positionEditor() {
    if (!state.active || !root) {
      return;
    }
    const viewport = window.visualViewport;
    const left = viewport ? viewport.offsetLeft : 0;
    const top = viewport ? viewport.offsetTop : 0;
    const width = viewport ? viewport.width : window.innerWidth;
    const height = viewport ? viewport.height : window.innerHeight;
    // iOS can expose little more than one row above a landscape keyboard.
    const compact = height < 190;
    const gap = compact ? 4 : 8;
    root.classList.toggle('rtt39-compact', compact);
    root.classList.toggle('rtt39-row', compact && width >= 488);
    root.style.maxHeight = Math.max(1, Math.floor(height - gap * 2)) + 'px';
    const panelWidth = Math.max(1, Math.min(compact ? 736 : 520, width - gap * 2));
    root.style.width = panelWidth + 'px';
    root.style.left = Math.round(left + Math.max(gap, (width - panelWidth) / 2)) + 'px';
    const panelHeight = root.offsetHeight;
    const panelTop = Math.max(top + gap, top + height - panelHeight - gap);
    root.style.top = Math.round(panelTop) + 'px';
  }

  function normalizeDomValue() {
    const input = state.input;
    if (!input || !state.active) {
      return;
    }
    const original = input.value;
    // Never transform a longer code, Unicode digits or punctuation into
    // another valid-looking code. Check the exact value at confirmation.
    if (state.active.kind === 'otp') {
      if (input.hasAttribute('aria-invalid')) {
        input.removeAttribute('aria-invalid');
        label.textContent = state.active.title || '驗證碼';
      }
      return;
    }
    const limited = limitValue(original, state.active.limit);
    if (limited !== original) {
      const start = input.selectionStart == null ? limited.length : input.selectionStart;
      input.value = limited;
      const position = Math.min(start, limited.length);
      try {
        input.setSelectionRange(position, position);
      } catch (_) {}
    }
  }

  function codeProblem(input) {
    input.setAttribute('aria-invalid', 'true');
    label.setAttribute('aria-live', 'polite');
    label.textContent = root.lang === 'en'
      ? 'Enter exactly six digits with no spaces.' : '請輸入完整六位數字，不要加空格。';
    positionEditor();
    try { input.focus({preventScroll:true}); input.select(); } catch (_) {}
  }

  function bindInputEvents(input) {
    // A password field would otherwise remove line endings on paste.
    input.addEventListener('paste', event => {
      if (state.input !== input || !event.clipboardData) return;
      // A single-line input normally removes line breaks on paste. That
      // could turn two pasted amounts into one, or retain an earlier bid.
      // Forward punctuation intact to the game's one integer HKD parser.
      if (state.active?.offerHKD) {
        const value = event.clipboardData.getData('text/plain');
        if (value.length > 32 || /[\r\n\t\u2028\u2029]/.test(value)) {
          event.preventDefault();
          input.value = '';
        }
        return;
      }
      if (state.active?.kind !== 'otp') return;
      const part = event.clipboardData.getData('text/plain');
      if (part.length > 6 || /[^0-9]/.test(part)) {
        event.preventDefault();
        input.value = '';
        codeProblem(input);
      }
    });
    input.addEventListener('compositionstart', () => {
      if (state.input !== input) {
        return;
      }
      diagnostics.compositionStarts++;
      state.composing = true;
    });
    input.addEventListener('compositionend', () => {
      if (state.input !== input) {
        return;
      }
      diagnostics.compositionEnds++;
      state.composing = false;
      normalizeDomValue();
      if (state.pendingFinish === 'commit') {
        state.pendingFinish = null;
        finishEditor('commit');
      }
    });
    input.addEventListener('input', (event) => {
      if (state.input !== input || state.composing || event.isComposing) {
        return;
      }
      normalizeDomValue();
    });
    input.addEventListener('keydown', (event) => {
      if (state.input !== input || event.isComposing || state.composing) {
        return;
      }
      if (event.key === 'Enter' && state.active.kind !== 'multiline') {
        event.preventDefault();
        requestFinish('commit');
      } else if (event.key === 'Escape') {
        event.preventDefault();
        finishEditor('cancel');
      }
    });
    input.addEventListener('blur', () => {
      if (state.input !== input || state.closing || !state.active) {
        return;
      }
      queueMicrotask(() => {
        if (state.input === input && !state.closing && state.active && document.activeElement !== input) {
          if (state.active.channel === 'private') {
            finishEditor('cancel');
          } else {
            requestFinish('commit');
          }
        }
      });
    });
  }

  function createInput(field) {
    const multiline = field.kind === 'multiline';
    const privateField = field.channel === 'private';
    const input = document.createElement(multiline ? 'textarea' : 'input');
    if (!multiline) {
      input.type = privateField && (field.kind === 'password' || field.kind === 'new_password'
        || field.kind === 'confirm_password' || field.kind === 'otp') ? 'password'
        : (privateField && field.kind === 'email' ? 'email' : 'text');
    }
    input.id = 'rtt39-mobile-native-field';
    input.autocomplete = 'off';
    input.autocapitalize = 'off';
    input.autocorrect = 'off';
    input.spellcheck = false;
    input.setAttribute('autocomplete', 'off');
    input.setAttribute('autocapitalize', 'off');
    input.setAttribute('autocorrect', 'off');
    input.setAttribute('spellcheck', 'false');
    input.setAttribute('enterkeyhint', multiline ? 'enter' : 'done');
    if (field.kind === 'number') {
      input.setAttribute('inputmode', 'numeric');
    } else if (field.kind === 'decimal') {
      input.setAttribute('inputmode', 'decimal');
    } else if (field.kind === 'email') {
      input.setAttribute('inputmode', 'email');
    } else if (field.kind === 'otp') {
      input.setAttribute('inputmode', 'numeric');
    } else {
      input.setAttribute('inputmode', 'text');
    }
    if (multiline) {
      input.rows = 3;
    }
    input.value = privateField ? '' : limitValue(field.value, field.limit);
    bindInputEvents(input);
    return input;
  }

  function openEditor(field, channel) {
    ensureUi();
    if (state.active) {
      return false;
    }
    state.active = Object.assign({ channel: channel, editId: ++state.nextEditId }, field);
    state.composing = false;
    state.pendingFinish = null;
    state.closing = false;
    state.blockGesture = true;
    const english = field.lang ? field.lang === 'en' : /[a-zA-Z]/.test(field.title || '');
    root.lang = english ? 'en' : 'zh-HK';
    label.textContent = field.title || (english ? 'Input' : '請輸入');
    confirmButton.textContent = english ? 'Done' : '完成';
    cancelButton.textContent = english ? 'Cancel' : '取消';
    const input = createInput(state.active);
    state.input = input;
    inputHost.replaceChildren(input);
    root.classList.add('rtt39-open');
    root.setAttribute('aria-hidden', 'false');
    root.style.display = 'block';
    positionEditor();
    try {
      input.focus({ preventScroll: true });
    } catch (_) {
      input.focus();
    }
    const end = input.value.length;
    try {
      input.setSelectionRange(end, end);
    } catch (_) {}
    diagnostics.opens++;
    sendTo(channel, { kind: 'open', id: field.id, editId: state.active.editId });
    return true;
  }

  function requestFinish(result) {
    if (!state.active || state.closing) {
      return;
    }
    if (result === 'commit' && state.composing && state.input) {
      state.pendingFinish = 'commit';
      return;
    }
    finishEditor(result);
  }

  function finishEditor(result) {
    if (!state.active || state.closing) {
      return;
    }
    const active = state.active;
    const input = state.input;
    if (result === 'commit' && active.kind === 'otp' && input &&
        (input.value.length !== 6 || /[^0-9]/.test(input.value))) {
      codeProblem(input);
      return;
    }
    const value = !input || result !== 'commit' ? '' :
      active.kind === 'otp' ? input.value : limitValue(input.value, active.limit);
    state.closing = true;
    hideEditor(true);
    state.closing = false;
    if (result === 'commit') {
      diagnostics.commits++;
      sendTo(active.channel, { kind: 'commit', id: active.id, value: value, editId: active.editId });
    } else {
      diagnostics.cancels++;
      sendTo(active.channel, { kind: 'cancel', id: active.id, editId: active.editId });
    }
  }

  function sanitizeFields(raw) {
    if (!Array.isArray(raw)) {
      return null;
    }
    const clean = [];
    const kinds = { text: true, number: true, decimal: true, multiline: true };
    for (const item of raw) {
      if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id) {
        continue;
      }
      const x = Number(item.x);
      const y = Number(item.y);
      const w = Number(item.w);
      const h = Number(item.h);
      if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) {
        continue;
      }
      const kind = typeof item.kind === 'string' && kinds[item.kind] ? item.kind : 'text';
      const numericLimit = Number(item.limit);
      const limit = Number.isFinite(numericLimit) ? Math.max(0, Math.floor(numericLimit)) : 0;
      clean.push({
        id: item.id,
        offerHKD: kind === 'decimal' && item.offerHKD === true,
        x: x,
        y: y,
        w: w,
        h: h,
        kind: kind,
        limit: limit,
        lang: item.lang === 'en' ? 'en' : (item.lang === 'zh-HK' ? 'zh-HK' : ''),
        title: typeof item.title === 'string' ? item.title : '',
        value: typeof item.value === 'string' ? item.value : ''
      });
    }
    return clean;
  }

  function sanitizePrivateFields(raw) {
    if (!Array.isArray(raw)) {
      return null;
    }
    const clean = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object' || typeof item.id !== 'string' || !item.id) {
        continue;
      }
      const x = Number(item.x);
      const y = Number(item.y);
      const w = Number(item.w);
      const h = Number(item.h);
      if (![x, y, w, h].every(Number.isFinite) || w <= 0 || h <= 0) {
        continue;
      }
      if (typeof item.kind !== 'string' || !PRIVATE_KINDS[item.kind]) {
        continue;
      }
      const numericLimit = Number(item.limit);
      let limit = Number.isFinite(numericLimit) ? Math.max(0, Math.floor(numericLimit)) : 0;
      if (item.kind === 'otp') limit = 0;
      // Deliberately ignore value and any other caller fields.
      clean.push({
        id: item.id,
        x: x,
        y: y,
        w: w,
        h: h,
        kind: item.kind,
        limit: limit,
        lang: item.lang === 'en' ? 'en' : (item.lang === 'zh-HK' ? 'zh-HK' : ''),
        title: typeof item.title === 'string' ? item.title : ''
      });
    }
    return clean;
  }

  function fields(json) {
    let raw;
    try {
      raw = typeof json === 'string' ? JSON.parse(json) : null;
    } catch (_) {
      diagnostics.invalidFieldPayloads++;
      return false;
    }
    const clean = sanitizeFields(raw);
    if (!clean) {
      diagnostics.invalidFieldPayloads++;
      return false;
    }
    state.fields = clean;
    if (!state.active || state.active.channel !== 'normal') {
      return true;
    }
    const current = clean.find((item) => item.id === state.active.id);
    if (!current) {
      closeWithoutCallback(true);
      return true;
    }
    state.active.x = current.x;
    state.active.y = current.y;
    state.active.w = current.w;
    state.active.h = current.h;
    state.active.limit = current.limit;
    if (!state.composing && label && !state.input?.hasAttribute('aria-invalid')) {
      label.textContent = current.title || '請輸入';
    }
    positionEditor();
    return true;
  }

  function privateFields(json) {
    let raw;
    try {
      raw = typeof json === 'string' ? JSON.parse(json) : null;
    } catch (_) {
      diagnostics.invalidFieldPayloads++;
      return false;
    }
    const clean = sanitizePrivateFields(raw);
    if (!clean) {
      diagnostics.invalidFieldPayloads++;
      return false;
    }
    state.privateFields = clean;
    if (!state.active || state.active.channel !== 'private') {
      return true;
    }
    const current = clean.find((item) => item.id === state.active.id);
    if (!current) {
      closeWithoutCallback(true);
      return true;
    }
    state.active.x = current.x;
    state.active.y = current.y;
    state.active.w = current.w;
    state.active.h = current.h;
    state.active.limit = current.limit;
    if (!state.composing && label && !state.input?.hasAttribute('aria-invalid')) {
      label.textContent = current.title || '請輸入';
    }
    positionEditor();
    return true;
  }

  function dismiss(id) {
    if (state.active && typeof id === 'string' && state.active.id === id) {
      closeWithoutCallback(true);
    }
  }

  function bind(callback) {
    if (callback == null) {
      state.callback = null;
      state.privateCallback = null;
      state.fields = [];
      state.privateFields = [];
      closeWithoutCallback(true);
      state.blockGesture = false;
      return false;
    }
    if (typeof callback !== 'function') {
      return false;
    }
    state.callback = callback;
    return canNativeEdit();
  }

  function bindPrivate(callback) {
    if (callback == null) {
      state.privateCallback = null;
      state.privateFields = [];
      state.fields = [];
      closeWithoutCallback(true);
      state.blockGesture = false;
      return false;
    }
    if (typeof callback !== 'function') {
      return false;
    }
    state.privateCallback = callback;
    return canNativeEdit();
  }

  function hitField(touch) {
    const canvas = canvasElement();
    if (!canvas || !touch) {
      return null;
    }
    const rect = canvas.getBoundingClientRect();
    if (!rect.width || !rect.height) {
      return null;
    }
    const u = (touch.clientX - rect.left) / rect.width;
    const v = (touch.clientY - rect.top) / rect.height;
    const channels = [
      { channel: 'private', fields: state.privateFields },
      { channel: 'normal', fields: state.fields }
    ];
    for (const source of channels) {
      for (let index = source.fields.length - 1; index >= 0; index--) {
        const field = source.fields[index];
        if (u >= field.x && u <= field.x + field.w && v >= field.y && v <= field.y + field.h) {
          return { field: field, channel: source.channel };
        }
      }
    }
    return null;
  }

  function blockCanvasEvent(event) {
    if (event.cancelable) {
      event.preventDefault();
    }
    event.stopImmediatePropagation();
  }

  function isHostUiTarget(target) {
    return !!(target && typeof target.closest === 'function' && target.closest('[data-rtt-ui]'));
  }

  function onTouchStart(event) {
    if (!event.isTrusted) {
      return;
    }
    if (isHostUiTarget(event.target)) {
      return;
    }
    const count = event.touches.length;
    sendTouch('start', count);
    const canvas = canvasElement();
    if (!canvas || event.target !== canvas || !hasCallback()) {
      return;
    }
    // A fresh, independent start also terminates a swallowed gesture whose
    // release was lost while the previous editor was closing.
    if (!state.active && count === 1) {
      state.openingGesture = null;
      state.blockGesture = false;
    }
    if (state.active) {
      blockCanvasEvent(event);
      state.blockGesture = true;
      if (count > 1 || state.active.channel === 'private') {
        finishEditor('cancel');
      } else if (count === 1 && event.changedTouches && event.changedTouches.length === 1) {
        requestFinish('commit');
      }
      return;
    }
    if (count !== 1 || !event.changedTouches || event.changedTouches.length !== 1 || !canNativeEdit()) {
      return;
    }
    const hit = hitField(event.changedTouches[0]);
    if (!hit) {
      return;
    }
    blockCanvasEvent(event);
    state.blockGesture = true;
    openEditor(hit.field, hit.channel);
    const openingTouch = event.changedTouches[0];
    state.openingGesture = {
      id: openingTouch.identifier,
      x: openingTouch.clientX,
      y: openingTouch.clientY
    };
  }

  function onTouchMove(event) {
    if (!event.isTrusted || !state.blockGesture) {
      return;
    }
    if (isHostUiTarget(event.target)) {
      return;
    }
    const opening = state.openingGesture;
    if (opening && state.active) {
      const touches = Array.from(event.touches || []);
      const touch = touches.find((item) => item.identifier === opening.id);
      if (touch) {
        const dx = touch.clientX - opening.x;
        const dy = touch.clientY - opening.y;
        if (dx * dx + dy * dy >= DRAG_CANCEL_PX * DRAG_CANCEL_PX) {
          finishEditor('cancel');
        }
      }
    }
    if (event.target === canvasElement()) {
      blockCanvasEvent(event);
    }
  }

  function onTouchEndOrCancel(phase, event) {
    if (!event.isTrusted) {
      return;
    }
    if (isHostUiTarget(event.target)) {
      return;
    }
    sendTouch(phase, event.touches.length);
    const opening = state.openingGesture;
    const openingCancelled = phase === 'cancel' && state.active && opening
      && Array.from(event.changedTouches || []).some((touch) => touch.identifier === opening.id);
    if (state.blockGesture && event.target === canvasElement()) {
      blockCanvasEvent(event);
    }
    if (openingCancelled) {
      state.blockGesture = false;
      finishEditor('cancel');
    }
    if (event.touches.length === 0) {
      state.openingGesture = null;
      state.blockGesture = false;
    }
  }

  function abortForReset(restoreFocus) {
    cancelForReset();
    if (restoreFocus) {
      focusCanvas();
    }
  }

  function orientationReset() {
    const now = Date.now();
    if (now - lastOrientationReset < 250) {
      return;
    }
    lastOrientationReset = now;
    state.suppressResizeResetUntil = now + 600;
    if (state.active && !document.hidden) {
      // A rotation is not a dismissal. Keep the same native field, private
      // draft and composition, but release any pre-rotation canvas contact.
      state.openingGesture = null;
      state.blockGesture = false;
      sendTouch('cancel', 0);
      positionEditor();
      return;
    }
    abortForReset(false);
    sendReset();
  }

  window.addEventListener('touchstart', onTouchStart, { capture: true, passive: false });
  window.addEventListener('touchmove', onTouchMove, { capture: true, passive: false });
  window.addEventListener('touchend', (event) => onTouchEndOrCancel('end', event), { capture: true, passive: false });
  window.addEventListener('touchcancel', (event) => onTouchEndOrCancel('cancel', event), { capture: true, passive: false });

  window.addEventListener('blur', () => {
    if (!hasCallback()) {
      return;
    }
    abortForReset(false);
    sendReset();
  });
  window.addEventListener('focus', () => {
    if (hasCallback() && !state.active) sendReset();
  });
  // A cached document can be suspended without a reliable final touchend
  // or visibility callback. Never keep a private field across page restores.
  window.addEventListener('pagehide', () => {
    clearTimeout(resizeTimer);
    abortForReset(false);
    if (hasCallback()) sendReset();
  });
  window.addEventListener('pageshow', (event) => {
    if (event.persisted && hasCallback()) {
      abortForReset(false);
      sendReset();
    }
  });
  document.addEventListener('visibilitychange', () => {
    if (!hasCallback()) {
      return;
    }
    if (document.hidden) {
      abortForReset(false);
      sendReset();
    } else {
      sendReset();
    }
  });
  window.addEventListener('orientationchange', orientationReset);
  if (window.screen && screen.orientation && typeof screen.orientation.addEventListener === 'function') {
    screen.orientation.addEventListener('change', orientationReset);
  }
  window.addEventListener('resize', () => {
    positionEditor();
    if (state.active) {
      return;
    }
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      if (!state.active && hasCallback()
          && Date.now() >= state.suppressResizeResetUntil) {
        sendReset();
      }
    }, 150);
  });
  if (window.visualViewport) {
    window.visualViewport.addEventListener('resize', positionEditor);
    window.visualViewport.addEventListener('scroll', positionEditor);
  }
  window.addEventListener('scroll', positionEditor, { passive: true });

  window.RTT39Mobile = {
    version: 'mobile40-dom-3',
    exactCode: true,
    bind: bind,
    bindPrivate: bindPrivate,
    fields: fields,
    privateFields: privateFields,
    dismiss: dismiss,
    getState: function () {
      return {
        bound: typeof state.callback === 'function',
        boundPrivate: typeof state.privateCallback === 'function',
        nativeCapable: canNativeEdit(),
        editing: !!state.active,
        id: state.active ? state.active.id : null,
        editId: state.active ? state.active.editId : null,
        kind: state.active ? state.active.kind : null,
        composing: state.composing,
        fields: state.fields.length,
        diagnostics: Object.assign({}, diagnostics)
      };
    }
  };
})();
