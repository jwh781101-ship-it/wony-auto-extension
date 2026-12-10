/* WonyAutoExtension – 클릭·입력 기록기 (content script, allFrame)
 * 녹화 중에만 등록된다. 기록한 단계는 background 로 보내고, 화면에는 작은 안내판을 띄운다.
 */
(function () {
  if (window.__WONY_REC_INSTALLED__) return;
  window.__WONY_REC_INSTALLED__ = true;

  const IS_TOP = window.top === window.self;
  const HOST_ID = '__wony_rec_host__';
  let count = 0;
  let lastClickKey = '';
  let lastClickAt = 0;
  let finished = false;

  function send(message) {
    try {
      chrome.runtime.sendMessage(message, () => void chrome.runtime.lastError);
    } catch {
      /* 확장이 다시 로드된 경우 */
    }
  }

  function cssEscape(value) {
    if (window.CSS && window.CSS.escape) return window.CSS.escape(value);
    return String(value).replace(/[^a-zA-Z0-9_-]/g, (ch) => '\\' + ch);
  }

  function isUnique(selector) {
    try {
      return document.querySelectorAll(selector).length === 1;
    } catch {
      return false;
    }
  }

  function selectorFor(el) {
    if (!el || el.nodeType !== 1) return null;
    if (el.id && isUnique('#' + cssEscape(el.id))) return '#' + cssEscape(el.id);
    const attrs = ['data-testid', 'data-test-id', 'data-qa', 'data-cy', 'name', 'aria-label', 'placeholder'];
    for (const attr of attrs) {
      const val = el.getAttribute && el.getAttribute(attr);
      if (val && val.length < 120) {
        const sel = el.tagName.toLowerCase() + '[' + attr + '="' + String(val).replace(/"/g, '\\"') + '"]';
        if (isUnique(sel)) return sel;
      }
    }
    const parts = [];
    let node = el;
    let depth = 0;
    while (node && node.nodeType === 1 && depth < 8) {
      let part = node.tagName.toLowerCase();
      const parent = node.parentElement;
      if (parent) {
        const same = Array.from(parent.children).filter((c) => c.tagName === node.tagName);
        if (same.length > 1) part += ':nth-of-type(' + (same.indexOf(node) + 1) + ')';
      }
      parts.unshift(part);
      const candidate = parts.join(' > ');
      if (isUnique(candidate)) return candidate;
      node = parent;
      depth += 1;
    }
    return parts.join(' > ');
  }

  function describe(el) {
    if (!el) return '';
    let text = (el.innerText || el.value || (el.getAttribute && el.getAttribute('aria-label')) || '').trim();
    text = text.replace(/\s+/g, ' ').slice(0, 60);
    const tag = (el.tagName || '').toLowerCase();
    return text ? tag + ' · ' + text : tag;
  }

  function frameInfo() {
    const info = {};
    if (IS_TOP) return info;
    try {
      info.frameUrl = location.href;
    } catch {
      /* noop */
    }
    try {
      if (window.frameElement) {
        const fs = selectorFor(window.frameElement);
        if (fs) info.frameSelector = fs;
      }
    } catch {
      /* 교차 출처 iframe 이면 접근 불가 → frameUrl 사용 */
    }
    return info;
  }

  function bump(step) {
    count += 1;
    if (!IS_TOP) return;
    const host = document.getElementById(HOST_ID);
    if (!host || !host.shadowRoot) return;
    const counter = host.shadowRoot.getElementById('wony-count');
    if (counter) counter.textContent = count + '단계 기록됨';
    const last = host.shadowRoot.getElementById('wony-last');
    if (last && step) last.textContent = '최근: ' + (step.description || step.type);
  }

  function pushStep(step) {
    if (finished) return;
    Object.assign(step, frameInfo());
    step.ts = Date.now();
    send({ type: 'wat:recordStep', step });
    bump(step);
  }

  function inOurUi(el) {
    let node = el;
    while (node) {
      if (node.id === HOST_ID) return true;
      node = node.parentElement || (node.getRootNode && node.getRootNode().host);
    }
    return false;
  }

  // ---- 클릭
  document.addEventListener(
    'click',
    (ev) => {
      const el = ev.target;
      if (!el || inOurUi(el)) return;
      const tag = (el.tagName || '').toLowerCase();
      if (tag === 'html' || tag === 'body') return;
      const selector = selectorFor(el);
      if (!selector) return;
      const key = selector + '|' + (el.innerText || '').slice(0, 30);
      const now = Date.now();
      if (key === lastClickKey && now - lastClickAt < 700) return;
      lastClickKey = key;
      lastClickAt = now;
      pushStep({ type: 'click', selector, description: describe(el) });
    },
    true,
  );

  // ---- 입력/선택
  // 'change' 는 blur 때만 오는 경우가 많아서(버튼 클릭 등) 'input' 입력에도 잠시 뒤 기록한다.
  const pendingFill = new Map();

  function typeableInput(el) {
    const tag = (el.tagName || '').toLowerCase();
    if (tag !== 'input' && tag !== 'textarea') return false;
    const type = (el.getAttribute('type') || 'text').toLowerCase();
    return !['checkbox', 'radio', 'file', 'submit', 'button', 'image', 'reset'].includes(type);
  }

  function flushFill(el, selector) {
    if (!el || !selector || !typeableInput(el)) return;
    if (el.value === undefined) return;
    const secret = (el.getAttribute('type') || '').toLowerCase() === 'password';
    pushStep({
      type: 'fill',
      selector,
      value: el.value,
      secret,
      description: (secret ? '비밀번호 입력' : describe(el)) + (el.value ? '' : ' (비움)'),
    });
  }

  function scheduleFill(el) {
    const selector = selectorFor(el);
    if (!selector) return;
    const prev = pendingFill.get(selector);
    if (prev) clearTimeout(prev);
    const timer = setTimeout(() => {
      pendingFill.delete(selector);
      flushFill(el, selector);
    }, 650);
    pendingFill.set(selector, timer);
  }

  document.addEventListener(
    'input',
    (ev) => {
      const el = ev.target;
      if (!el || inOurUi(el)) return;
      scheduleFill(el);
    },
    true,
  );

  document.addEventListener(
    'change',
    (ev) => {
      const el = ev.target;
      if (!el || inOurUi(el)) return;
      const tag = (el.tagName || '').toLowerCase();
      const selector = selectorFor(el);
      if (!selector) return;
      if (tag === 'select') {
        pushStep({ type: 'select', selector, value: el.value, description: describe(el) });
        return;
      }
      if (typeableInput(el)) {
        const timer = pendingFill.get(selector);
        if (timer) {
          clearTimeout(timer);
          pendingFill.delete(selector);
        }
        flushFill(el, selector);
      }
    },
    true,
  );

  // ---- Enter
  document.addEventListener(
    'keydown',
    (ev) => {
      if (ev.key !== 'Enter' || ev.isComposing) return;
      const el = ev.target;
      if (!el || inOurUi(el)) return;
      const tag = (el.tagName || '').toLowerCase();
      if (tag !== 'input' && tag !== 'textarea') return;
      pushStep({ type: 'press', selector: selectorFor(el), key: 'Enter', description: 'Enter 키' });
    },
    true,
  );

  // ---- 화면 안내판 (shadow DOM 으로 페이지 스타일과 분리)
  function buildUi() {
    if (!IS_TOP || document.getElementById(HOST_ID)) return;
    if (!document.body) return;
    const host = document.createElement('div');
    host.id = HOST_ID;
    host.style.cssText = 'position:fixed;left:16px;bottom:16px;z-index:2147483647;';
    const root = host.attachShadow({ mode: 'open' });
    root.innerHTML =
      '<style>' +
      ".panel{font-family:'Malgun Gothic',system-ui,sans-serif;background:#111827;color:#f9fafb;border-radius:14px;" +
      'box-shadow:0 10px 30px rgba(0,0,0,.35);padding:14px 16px;min-width:250px;font-size:13px;line-height:1.5}' +
      '.title{font-weight:700;font-size:14px;display:flex;align-items:center;gap:8px}' +
      '.dot{width:9px;height:9px;border-radius:50%;background:#ef4444;animation:pulse 1.2s infinite}' +
      '@keyframes pulse{0%,100%{opacity:1}50%{opacity:.25}}' +
      '.hint{color:#9ca3af;margin:6px 0 8px;font-size:12px}' +
      '.last{color:#93c5fd;font-size:12px;margin-bottom:10px;word-break:break-all}' +
      '.row{display:flex;gap:8px;justify-content:flex-end}' +
      'button{cursor:pointer;border:0;border-radius:8px;padding:7px 12px;font-size:12px;font-weight:700;font-family:inherit}' +
      '.save{background:#2563eb;color:#fff}.cancel{background:#374151;color:#e5e7eb}' +
      '</style>' +
      '<div class="panel"><div class="title"><span class="dot"></span>동작 녹화 중</div>' +
      '<div class="hint">평소처럼 클릭하고 입력하세요. 다 하셨으면 <b>저장</b>을 누르세요.</div>' +
      '<div id="wony-count" style="font-weight:700;margin-bottom:4px">0단계 기록됨</div>' +
      '<div class="last" id="wony-last"></div>' +
      '<div class="row"><button class="cancel" id="wony-cancel">취소</button>' +
      '<button class="save" id="wony-save">저장</button></div></div>';
    document.body.appendChild(host);
    root.getElementById('wony-save').addEventListener('click', () => {
      finished = true;
      send({ type: 'wat:recordAction', action: 'save' });
      host.remove();
    });
    root.getElementById('wony-cancel').addEventListener('click', () => {
      finished = true;
      send({ type: 'wat:recordAction', action: 'cancel' });
      host.remove();
    });
  }

  if (IS_TOP) {
    send({ type: 'wat:recordNav', url: location.href });
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', buildUi, { once: true });
  } else {
    buildUi();
  }
  window.addEventListener('load', buildUi, { once: true });
})();
