/**
 * WonyAutoExtension · 서비스워커
 *
 * - 예약(chrome.alarms, 1분 주기) 또는 [지금 실행] 으로 작업을 실행한다.
 * - 이미 열려 있는 탭(로그인 세션 유지)에서 그대로 실행하고, 없으면 현재 창에 탭을 연다.
 * - 북마클릿/JS 코드는 페이지 CSP 를 우회하는 경로(userScripts → MAIN 주입)로 넣는다.
 * - 클릭·입력 녹화/재생은 iframe 까지 allFrames 로 처리한다.
 */
import {
  DEFAULT_SETTINGS,
  buildExport,
  iso,
  normalizeTask,
  parseImport,
  statusLabel,
  summarizeRun,
  toInt,
} from './lib/model.js';
import { dueSlot, nextRun } from './lib/schedule.js';
import { isHttpUrl, sameSiteHost, tabMatches } from './lib/url.js';
import { downloadPath } from './lib/downloads.js';
import {
  bookmarkletCode,
  flattenBookmarks,
  flattenSearchResults,
  pickBookmark,
  searchBookmarks,
} from './lib/bookmarks.js';
import { bridgeBase, makeResult, normalizeBridge, validateCommand } from './lib/bridge.js';
import { evalFailure, firstInjectionError } from './lib/inject.js';

const TICK_ALARM = 'wat:tick';
const BRIDGE_ALARM = 'wat:bridge';
const REC_SCRIPT_ID = 'wat-recorder';
const OFFSCREEN_URL = 'offscreen.html';
const BRIDGE_DEFAULT_PORT = 17891;

const store = chrome.storage.local;

let running = null;          // {taskId, taskName, trigger, startedAt}
let stopRequested = false;
let lastActivity = Date.now();
let downloadTaskName = '';   // 다운로드 하위 폴더 제안용
let bridgeJob = null;        // {id, lines} — PC 프로그램이 보낸 명령 실행 중
let downloadWatch = null;    // {pending:Set, files:[]} — 명령 실행 중 내려받은 파일

/* ------------------------------------------------------------------ storage */

async function getKey(key, fallback) {
  const data = await store.get(key);
  return data[key] === undefined ? fallback : data[key];
}

async function setKey(key, value) {
  await store.set({ [key]: value });
  lastActivity = Date.now();
}

async function getTasks() {
  const raw = await getKey('tasks', []);
  return (Array.isArray(raw) ? raw : []).map((t) => normalizeTask(t, { touch: false }));
}

async function saveTasks(tasks) {
  await setKey('tasks', tasks);
  await broadcast({ type: 'wat:tasksChanged' });
}

async function getSettings() {
  const raw = await getKey('settings', {});
  const merged = { ...DEFAULT_SETTINGS, ...(raw && typeof raw === 'object' ? raw : {}) };
  const bridge = normalizeBridge(merged);
  merged.bridgeEnabled = bridge.enabled;
  merged.bridgePort = bridge.port;
  return merged;
}

async function getLogs() {
  const raw = await getKey('logs', []);
  return Array.isArray(raw) ? raw : [];
}

async function pushLog(entry) {
  const settings = await getSettings();
  const logs = await getLogs();
  logs.unshift(entry);
  const capped = logs.slice(0, Math.max(20, toInt(settings.keepLogs, 500, 20, 5000)));
  await setKey('logs', capped);
  await broadcast({ type: 'wat:logAdded', entry });
}

async function broadcast(message) {
  try {
    await chrome.runtime.sendMessage(message);
  } catch {
    /* 열려 있는 확장 페이지가 없으면 무시 */
  }
}

/* ------------------------------------------------------------------ utils */

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function hhmmss(ms = Date.now()) {
  const d = new Date(ms);
  const p = (n) => String(n).padStart(2, '0');
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

function safeName(name) {
  return String(name || '작업').replace(/[\\/:*?"<>|]+/g, '_').slice(0, 40) || '작업';
}

/** 로그·오류 메시지에 넣을 코드 앞부분. */
function clip(text, limit = 160) {
  const s = String(text || '').replace(/\s+/g, ' ').trim();
  return s.length > limit ? s.slice(0, limit) + '…' : s;
}

/* ------------------------------------------------------------------ 페이지 주입 코드
 * executeScript({func}) 는 함수를 문자열로 직렬화해 주입하므로,
 * 아래 함수들은 바깥 변수를 참조하면 안 된다(모두 args 로 받는다).
 */

/** 페이지에 공통 도우미(로그 수집·alert 자동 처리)를 심는다. */
function pagePrelude() {
  try {
    const W = window;
    if (W.__WONY__ && W.__WONY__.v === 1) {
      // 같은 탭에서 다시 실행할 때: 이전 실행의 결과·로그가 남아 false-positive 가 되지 않도록 초기화
      const S0 = W.__WONY__;
      S0.logs = [];
      S0.seq = 0;
      S0.alerts = [];
      S0.jsonp = [];
      S0.errors = [];
      S0.bmRuns = 0;
      S0.bmError = '';
      S0.startedAt = Date.now();
      W._AUTO_RUNNER_DONE = false;
      try {
        delete W._KAKAO_BACKUP_RESULT;
        delete W._WONY_RESULT;
      } catch {
        /* noop */
      }
      return true;
    }
    const S = (W.__WONY__ = {
      v: 1,
      seq: 0,
      logs: [],
      alerts: [],
      jsonp: [],
      errors: [],
      bmRuns: 0,
      bmError: '',
      startedAt: Date.now(),
    });
    const fmt = (v) => {
      if (v instanceof Error) return v.message;
      try {
        return typeof v === 'string' ? v : JSON.stringify(v);
      } catch {
        return String(v);
      }
    };
    S.push = (kind, text) => {
      try {
        S.seq += 1;
        S.logs.push({ i: S.seq, text: String(text).slice(0, 500), kind });
        if (S.logs.length > 800) S.logs.shift();
      } catch {
        /* noop */
      }
    };
    const join = (args) => Array.prototype.map.call(args, fmt).join(' ').slice(0, 500);
    const wrap = (orig, kind) => function patched(...args) {
      S.push(kind, join(args));
      try {
        return orig.apply(console, args);
      } catch {
        return undefined;
      }
    };
    try {
      console.log = wrap(console.log, 'log');
      console.info = wrap(console.info, 'log');
      console.warn = wrap(console.warn, 'warn');
      console.error = wrap(console.error, 'error');
    } catch {
      /* noop */
    }
    try {
      W.alert = (m) => {
        S.alerts.push(String(m).slice(0, 300));
        S.push('warn', '[alert] ' + m);
      };
      W.confirm = (m) => {
        S.alerts.push('[confirm] ' + m);
        S.push('warn', '[confirm 자동확인] ' + m);
        return true;
      };
      W.prompt = (m, d) => {
        S.alerts.push('[prompt] ' + m);
        S.push('warn', '[prompt 자동취소] ' + m);
        return d === undefined ? '' : d;
      };
    } catch {
      /* noop */
    }
    if (W._AUTO_RUNNER_DONE === undefined) W._AUTO_RUNNER_DONE = false;
    // 잡히지 않은 예외(북마클릿이 비동기로 던진 오류 등)를 모아 둔다. 한 번만 등록한다.
    try {
      if (!W.__WONY_ERR_HOOK__) {
        W.__WONY_ERR_HOOK__ = true;
        W.addEventListener(
          'error',
          (e) => {
            try {
              const S2 = W.__WONY__;
              if (!S2) return;
              const msg = String((e && (e.message || (e.error && e.error.message))) || '알 수 없는 오류');
              S2.errors.push('[페이지 오류] ' + msg.slice(0, 300));
              if (S2.errors.length > 50) S2.errors.shift();
              if (S2.push) S2.push('error', '[페이지 오류] ' + msg);
            } catch {
              /* noop */
            }
          },
          true,
        );
      }
    } catch {
      /* noop */
    }
    // 동적으로 붙는 <script src> 를 기록해 둔다(로딩 실패 진단용).
    try {
      const origAppend = Element.prototype.appendChild;
      Element.prototype.appendChild = function appendChildPatched(node) {
        try {
          if (node && node.tagName === 'SCRIPT' && node.src) {
            S.jsonp.push(String(node.src).slice(0, 400));
          }
        } catch {
          /* noop */
        }
        return origAppend.call(this, node);
      };
    } catch {
      /* noop */
    }
    return true;
  } catch (e) {
    return String(e);
  }
}

/** 문자열 코드를 그 세계(world)에서 평가한다. CSP 로 막히면 csp:true 를 돌려준다. */
function evalRunner(src) {
  try {
    (0, eval)(src);
    return { ok: true };
  } catch (e) {
    const msg = String((e && e.message) || e);
    const csp = /unsafe-eval|Content Security Policy|Refused to evaluate/i.test(msg);
    return { ok: false, csp, message: msg };
  }
}

/** 실행 상태 읽기(결과·진행 UI·로그·동적 스크립트). */
function probeRunner() {
  const out = { url: location.href, ready: document.readyState };
  const W = window;
  const S = W.__WONY__ || { seq: 0, logs: [] };
  try {
    const safe = (v) => JSON.parse(JSON.stringify(v));
    if (W._KAKAO_BACKUP_RESULT) out.result = safe(W._KAKAO_BACKUP_RESULT);
    if (W._WONY_RESULT) out.result = safe(W._WONY_RESULT);
  } catch {
    /* noop */
  }
  out.autoDone = W._AUTO_RUNNER_DONE === true || W._AUTO_RUNNER_DONE === 'true';
  try {
    const st = document.querySelector('#kakao_backup_progress_ui #kb_state');
    if (st) out.uiState = (st.textContent || '').trim();
    const lt = document.querySelector('#kakao_backup_progress_ui #kb_latest');
    if (lt) out.uiLatest = (lt.textContent || '').trim();
  } catch {
    /* noop */
  }
  out.seq = S.seq || 0;
  out.logs = (S.logs || []).slice(-30).map((l) => ({ i: l.i, text: l.text, kind: l.kind }));
  out.alerts = (S.alerts || []).slice(-5);
  out.jsonp = (S.jsonp || []).slice(-5);
  out.errors = (S.errors || []).slice(-10).map((x) => String(x));
  out.bmRuns = Number(S.bmRuns || 0);
  out.bmError = String(S.bmError || '');
  out.hasWony = Boolean(W.__WONY__);
  return out;
}

/**
 * 북마클릿 코드를 주입용 소스로 감싼다.
 * - `try { … } catch` 로 실행 중 예외를 로그·`bmError` 에 남긴다.
 * - 맨 끝에서 `bmRuns` 를 올린다. 코드에 문법 오류가 있으면 컴파일에 실패해
 *   try/catch 도 이 표식도 실행되지 않으므로, "아무 일 없이 성공"을 구분할 수 있다.
 */
function bookmarkletSource(code) {
  return [
    '(' + pagePrelude.toString() + ')();',
    'try {',
    code,
    '} catch (__wonyErr) {',
    '  (function (e) {',
    '    try {',
    '      var S = window.__WONY__;',
    '      var m = String((e && e.message) || e);',
    '      if (S) { S.bmError = m.slice(0, 300); S.push("error", "[북마클릿 오류] " + m); }',
    '    } catch (_) {}',
    '  })(__wonyErr);',
    '}',
    '(function () { try { var S = window.__WONY__; if (S) S.bmRuns = (S.bmRuns || 0) + 1; } catch (_) {} })();',
  ].join('\n');
}

/** 로그인 배너 표시(+ ‘로그인 완료’ 버튼). */
function showBanner(message) {
  let host = document.getElementById('__wony_login_banner__');
  if (!host) {
    host = document.createElement('div');
    host.id = '__wony_login_banner__';
    host.style.cssText =
      'position:fixed;top:0;left:0;right:0;z-index:2147483647;background:#f59e0b;color:#111;' +
      'padding:10px 16px;font:600 14px/1.5 "Malgun Gothic",system-ui,sans-serif;text-align:center;' +
      'box-shadow:0 2px 12px rgba(0,0,0,.25);display:flex;gap:10px;align-items:center;justify-content:center;flex-wrap:wrap';
    const text = document.createElement('span');
    text.id = '__wony_login_text__';
    const okBtn = document.createElement('button');
    okBtn.textContent = '로그인 완료 · 계속';
    okBtn.style.cssText = 'cursor:pointer;border:0;border-radius:8px;padding:6px 12px;font-weight:700;background:#111827;color:#fff;font:inherit';
    okBtn.onclick = () => {
      host.dataset.done = '1';
      text.textContent = '확인했습니다. 이어서 진행합니다…';
    };
    const cancelBtn = document.createElement('button');
    cancelBtn.textContent = '취소';
    cancelBtn.style.cssText = 'cursor:pointer;border:0;border-radius:8px;padding:6px 12px;font-weight:700;background:#e5e7eb;color:#111;font:inherit';
    cancelBtn.onclick = () => {
      host.dataset.cancel = '1';
    };
    host.append(text, okBtn, cancelBtn);
    (document.body || document.documentElement).appendChild(host);
  }
  document.getElementById('__wony_login_text__').textContent = message;
  host.dataset.done = '';
  host.dataset.cancel = '';
  return true;
}

function hideBanner() {
  const host = document.getElementById('__wony_login_banner__');
  if (host) host.remove();
  return true;
}

/** 로그인 완료 여부 확인: 버튼 → 완료 선택자 → 주소 변화 순. */
function loginStateRunner(selector) {
  const host = document.getElementById('__wony_login_banner__');
  const out = { forced: false, cancel: false, found: false, url: location.href };
  if (host) {
    out.forced = host.dataset.done === '1';
    out.cancel = host.dataset.cancel === '1';
  }
  if (selector) {
    try {
      out.found = Boolean(document.querySelector(selector));
    } catch {
      out.found = false;
    }
  }
  return out;
}

/** 한 단계(클릭·입력·선택 등)를 이 프레임에서 수행한다. */
function stepRunner(step) {
  const out = { ok: false, reason: '', tag: '' };
  const highlight = (el) => {
    try {
      const rect = el.getBoundingClientRect();
      const box = document.createElement('div');
      box.style.cssText =
        `position:fixed;left:${Math.max(0, rect.left - 3)}px;top:${Math.max(0, rect.top - 3)}px;` +
        `width:${rect.width + 6}px;height:${rect.height + 6}px;border:2px solid #2563eb;` +
        'border-radius:6px;background:rgba(37,99,235,.12);z-index:2147483646;pointer-events:none;transition:opacity .3s';
      document.documentElement.appendChild(box);
      setTimeout(() => box.remove(), 700);
    } catch {
      /* noop */
    }
  };
  const findByText = (text) => {
    const needle = text.toLowerCase();
    let best = null;
    let bestLen = Infinity;
    const all = document.querySelectorAll('button, a, [role="button"], [role="tab"], [role="menuitem"], span, div, li, td, label');
    for (const el of all) {
      const t = (el.innerText || el.textContent || '').trim().toLowerCase();
      if (!t || !t.includes(needle)) continue;
      if (t.length < bestLen) {
        best = el;
        bestLen = t.length;
      }
    }
    return best;
  };
  const find = (sel) => {
    if (!sel) return null;
    if (sel.startsWith('text=')) return findByText(sel.slice(5));
    try {
      return document.querySelector(sel);
    } catch {
      return null;
    }
  };
  const scrollTo = (el) => {
    try {
      el.scrollIntoView({ block: 'center', inline: 'center' });
    } catch {
      /* noop */
    }
  };
  const fire = (el, type, extra = {}) => {
    try {
      const rect = el.getBoundingClientRect();
      const init = {
        bubbles: true,
        cancelable: true,
        composed: true,
        view: window,
        clientX: rect.left + rect.width / 2,
        clientY: rect.top + rect.height / 2,
        button: 0,
        buttons: type.endsWith('down') ? 1 : 0,
        ...extra,
      };
      if (type.startsWith('pointer')) {
        const Ctor = window.PointerEvent || window.MouseEvent;
        el.dispatchEvent(new Ctor(type, { ...init, pointerId: 1, isPrimary: true, pointerType: 'mouse' }));
      } else {
        el.dispatchEvent(new MouseEvent(type, init));
      }
    } catch {
      /* noop */
    }
  };

  try {
    if (step.type === 'click') {
      const el = find(step.selector);
      if (!el) return { ok: false, reason: '요소를 찾지 못함: ' + step.selector };
      out.tag = (el.tagName || '').toLowerCase();
      scrollTo(el);
      highlight(el);
      try {
        el.focus({ preventScroll: true });
      } catch {
        /* noop */
      }
      fire(el, 'pointerdown');
      fire(el, 'mousedown');
      fire(el, 'pointerup');
      fire(el, 'mouseup');
      if (typeof el.click === 'function') el.click();
      return { ...out, ok: true };
    }

    if (step.type === 'fill') {
      const el = find(step.selector);
      if (!el) return { ok: false, reason: '요소를 찾지 못함: ' + step.selector };
      out.tag = (el.tagName || '').toLowerCase();
      scrollTo(el);
      highlight(el);
      try {
        el.focus({ preventScroll: true });
      } catch {
        /* noop */
      }
      const value = step.value == null ? '' : String(step.value);
      if (el.isContentEditable) {
        el.textContent = value;
      } else {
        let proto = null;
        if (window.HTMLTextAreaElement && el instanceof HTMLTextAreaElement) proto = HTMLTextAreaElement.prototype;
        else if (window.HTMLInputElement && el instanceof HTMLInputElement) proto = HTMLInputElement.prototype;
        else if (el.constructor && el.constructor.prototype) proto = el.constructor.prototype;
        const desc = proto ? Object.getOwnPropertyDescriptor(proto, 'value') : null;
        if (desc && typeof desc.set === 'function') desc.set.call(el, value);
        else el.value = value;
      }
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      el.dispatchEvent(new KeyboardEvent('keyup', { bubbles: true, key: 'End' }));
      return { ...out, ok: true };
    }

    if (step.type === 'select') {
      const el = find(step.selector);
      if (!el) return { ok: false, reason: '요소를 찾지 못함: ' + step.selector };
      out.tag = (el.tagName || '').toLowerCase();
      scrollTo(el);
      highlight(el);
      const value = step.value == null ? '' : String(step.value);
      if ('value' in el) {
        el.value = value;
        if (el.value !== value && el.options) {
          const opt = Array.from(el.options).find((o) => o.text.trim() === value || o.value === value);
          if (opt) el.value = opt.value;
        }
      } else if (el.tagName === 'LI' || el.tagName === 'DIV') {
        const target = findByText(value);
        if (target) target.click();
      }
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ...out, ok: true };
    }

    if (step.type === 'press') {
      const el = find(step.selector) || document.activeElement || document.body;
      if (!el) return { ok: false, reason: '대상 없음' };
      const key = step.key || 'Enter';
      const init = { key, code: key, keyCode: key === 'Enter' ? 13 : key === 'Tab' ? 9 : 0, bubbles: true, cancelable: true, composed: true };
      el.dispatchEvent(new KeyboardEvent('keydown', init));
      el.dispatchEvent(new KeyboardEvent('keypress', init));
      el.dispatchEvent(new KeyboardEvent('keyup', init));
      if (key === 'Enter' && el.form && typeof el.form.requestSubmit === 'function' && el.tagName !== 'TEXTAREA') {
        try {
          el.form.requestSubmit();
        } catch {
          /* noop */
        }
      }
      return { ok: true, reason: '', tag: (el.tagName || '').toLowerCase() };
    }

    if (step.type === 'scroll') {
      window.scrollBy(0, Number(step.amount) || 600);
      return { ok: true };
    }

    return { ok: false, reason: '지원하지 않는 단계: ' + step.type };
  } catch (e) {
    return { ok: false, reason: String((e && e.message) || e) };
  }
}

/** 요소가 나타날 때까지 프레임 안에서 기다린다(단계 재생용). */
function waitRunner(query) {
  const deadline = Date.now() + Math.max(1000, Number(query.waitMs) || 10000);
  const sel = query.selector || '';
  const check = () => {
    if (!sel) return true;
    if (sel.startsWith('text=')) {
      const needle = sel.slice(5).toLowerCase();
      return Array.from(document.querySelectorAll('button, a, [role="button"], span, div, li, td, label'))
        .some((el) => (el.innerText || '').trim().toLowerCase().includes(needle));
    }
    try {
      return Boolean(document.querySelector(sel));
    } catch {
      return false;
    }
  };
  const exists = check();
  if (exists) return { ok: true, url: location.href };
  return new Promise((resolve) => {
    const tick = () => {
      if (check()) resolve({ ok: true, url: location.href });
      else if (Date.now() > deadline) resolve({ ok: false, reason: '기다렸지만 나타나지 않음: ' + sel });
      else setTimeout(tick, 300);
    };
    setTimeout(tick, 300);
  });
}

/* ------------------------------------------------------------------ 실행기 */

async function userScriptsReady() {
  try {
    if (!chrome.userScripts || typeof chrome.userScripts.execute !== 'function') return false;
    await chrome.userScripts.getScripts();
    return true;
  } catch {
    return false;
  }
}

function worldToUserScript(world) {
  return world === 'user' ? 'USER_SCRIPT' : 'MAIN';
}

/**
 * 문자열 코드를 탭에 주입한다.
 * 1) userScripts(있으면) — 코드 문자열을 브라우저가 직접 컴파일하므로 CSP 영향 없음
 * 2) scripting.executeScript(MAIN) + eval — 페이지 CSP 가 eval 을 막으면 실패
 * 성공하면 {ok:true, world, method} 를, 코드가 실행되지 않았으면 {ok:false, …, error} 를 돌려준다.
 * 어느 경로로도 주입 자체가 안 되면 오류를 던진다.
 */
async function injectCode(tabId, code) {
  const errors = [];
  const reason = (e) => String((e && e.message) || e);

  if (await userScriptsReady()) {
    let results = null;
    try {
      results = await chrome.userScripts.execute({
        target: { tabId },
        world: 'MAIN',
        js: [{ code }],
      });
    } catch (e) {
      errors.push('userScripts(MAIN): ' + reason(e));
    }
    if (results) {
      // 실행 중 오류가 결과에 실려 오면 다른 세계에서 또 실행하지 않는다
      // (다운로드처럼 되돌릴 수 없는 동작이 두 번 일어날 수 있다).
      const reported = firstInjectionError(results);
      if (reported) return { ok: false, world: 'main', method: 'userScripts(MAIN)', error: reported };
      return { ok: true, world: 'main', method: 'userScripts(MAIN)' };
    }
  }

  let evaluated = null;
  try {
    evaluated = await chrome.scripting.executeScript({
      target: { tabId },
      world: 'MAIN',
      func: evalRunner,
      args: [code],
    });
  } catch (e) {
    errors.push('scripting(MAIN): ' + reason(e));
  }
  if (evaluated) {
    const failure = evalFailure(evaluated);
    if (failure && !failure.csp) {
      // 문법 오류·실행 중 예외: 원인 메시지를 그대로 전한다.
      return { ok: false, world: 'main', method: 'scripting(MAIN)', error: failure.message };
    }
    if (!failure) return { ok: true, world: 'main', method: 'scripting(MAIN)' };
    errors.push('scripting(MAIN): CSP_EVAL: ' + failure.message);
  }

  // 마지막 시도: USER_SCRIPT 세계(페이지 전역은 못 쓰지만 CSP 는 자유롭다)
  if (await userScriptsReady()) {
    let results = null;
    try {
      await chrome.userScripts.configureWorld({ worldId: 'wony', csp: "script-src 'self' 'unsafe-eval'" }).catch(() => {});
      results = await chrome.userScripts.execute({
        target: { tabId },
        world: 'USER_SCRIPT',
        js: [{ code }],
      });
    } catch (e) {
      errors.push('userScripts(USER_SCRIPT): ' + reason(e));
    }
    if (results) {
      const reported = firstInjectionError(results);
      if (reported) return { ok: false, world: 'user', method: 'userScripts(USER_SCRIPT)', error: reported };
      return { ok: true, world: 'user', method: 'userScripts(USER_SCRIPT)' };
    }
  }
  throw new Error(
    '스크립트를 넣지 못했습니다(페이지 보안 정책 CSP) — ' + errors.join(' / ') +
      ' → 확장 세부정보에서 “Allow User Scripts”를 켜면 해결됩니다.',
  );
}

/** 실행 표식을 0 으로 되돌린다(같은 탭에서 다시 실행할 때 이전 값이 남지 않도록). */
function resetRunMarker() {
  const W = window;
  try {
    if (W.__WONY__) {
      W.__WONY__.bmRuns = 0;
      W.__WONY__.bmError = '';
      W.__WONY__.errors = [];
    }
  } catch {
    /* noop */
  }
  return true;
}

/** 실행 전후 페이지 상태 비교용 지문(주소·준비 상태·DOM 길이). */
function pagePrint() {
  try {
    return {
      url: location.href,
      ready: document.readyState,
      len: document.documentElement ? document.documentElement.innerHTML.length : -1,
    };
  } catch {
    return { url: location.href, ready: '', len: -1 };
  }
}

/**
 * 북마클릿이 실제로 실행됐는지 확인한다.
 * 1) 마지막에 남기는 실행 표식(`bmRuns`)
 * 2) 주소 이동 (실행 직후 페이지가 넘어가면 표식을 읽을 수 없다)
 * 3) 문서 재작성(document.write)·리다이렉트로 페이지가 새로 그려진 경우
 * 어느 것도 아니면 "코드가 실행되지 않았다"로 본다(문법 오류 등).
 */
async function verifyBookmarklet(tabId, world, before, beforePrint) {
  let state = null;
  for (let i = 0; i < 3 && !(state && Number(state.bmRuns) > 0); i += 1) {
    if (i) await sleep(250);
    state = await readState(tabId, world).catch(() => null);
  }
  if (state && Number(state.bmRuns) > 0) return { ok: true, state };

  const now = await chrome.tabs.get(tabId).catch(() => null);
  const beforeUrl = (before && before.url) || '';
  const nowUrl = (now && now.url) || '';
  if (nowUrl && beforeUrl && nowUrl !== beforeUrl) return { ok: true, navigated: true, state };

  const afterPrint = await chrome.scripting
    .executeScript({ target: { tabId }, world: 'MAIN', func: pagePrint })
    .then((r) => (r && r[0] && r[0].result) || null)
    .catch(() => null);
  if (
    beforePrint &&
    afterPrint &&
    (afterPrint.len !== beforePrint.len || afterPrint.ready !== beforePrint.ready || afterPrint.url !== beforePrint.url)
  ) {
    return { ok: true, rebuilt: true, state };
  }
  return { ok: false, state };
}

async function readState(tabId, world = 'main') {
  if (world === 'user') {
    const results = await chrome.userScripts.execute({
      target: { tabId },
      world: 'USER_SCRIPT',
      js: [{ code: '(' + probeRunner.toString() + ')()' }],
    });
    return (results && results[0] && results[0].result) || {};
  }
  const results = await chrome.scripting.executeScript({
    target: { tabId },
    world: 'MAIN',
    func: probeRunner,
  });
  return (results && results[0] && results[0].result) || {};
}

async function runInAllFrames(tabId, func, args) {
  const results = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func,
    args,
  });
  return results || [];
}

async function showLoginBanner(tabId, message) {
  await chrome.scripting.executeScript({ target: { tabId }, func: showBanner, args: [message] }).catch(() => {});
}

async function hideLoginBanner(tabId) {
  await chrome.scripting.executeScript({ target: { tabId }, func: hideBanner }).catch(() => {});
}

async function readLoginState(tabId, task) {
  const frames = await chrome.scripting.executeScript({
    target: { tabId, allFrames: true },
    func: loginStateRunner,
    args: [task.loginSelector || ''],
  }).catch(() => []);
  const list = (frames || []).map((f) => f.result).filter(Boolean);
  const top = list[0] || {};
  const cancel = list.some((x) => x.cancel);
  const forced = list.some((x) => x.forced);
  const found = list.some((x) => x.found);
  return { cancel, forced, found, url: top.url || '', frames: list.length };
}

/* ------------------------------------------------------------------ 탭 */

function isLikelyLoginUrl(url, loginUrl) {
  if (!url) return false;
  if (loginUrl) return tabMatches(url, loginUrl) || url.includes(loginUrl);
  return /login|signin|sign-in|auth\.|nid\.naver|cert\.|sso\./i.test(url);
}

async function ensureTab(task) {
  const activate = task.windowMode !== 'background';
  const keep = Boolean(task.keepCurrentPage);

  const focusTab = async (tab) => {
    if (activate) {
      await chrome.windows.update(tab.windowId, { focused: true }).catch(() => {});
      await chrome.tabs.update(tab.id, { active: true }).catch(() => {});
    }
  };

  // 세션 유지 + 시작 주소 없음(PC 프로그램이 지금 보고 있는 화면에서 실행): 활성 탭을 그대로 쓴다.
  if (keep && !isHttpUrl(task.startUrl)) {
    const [current] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (current && current.id && isHttpUrl(current.url || '')) {
      return { tabId: current.id, created: false, reused: true, navigated: false, url: current.url || '' };
    }
  }

  if (task.useActiveTab) {
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (active && active.id) {
      if (keep) {
        // 세션 유지 모드: 지금 보고 있는 http(s) 탭을 주소 이동 없이 그대로 쓴다.
        if (isHttpUrl(active.url || '')) {
          return { tabId: active.id, created: false, reused: true, navigated: false, url: active.url || '' };
        }
      } else if (!tabMatches(active.url || '', task.startUrl)) {
        await chrome.tabs.update(active.id, { url: task.startUrl });
        return { tabId: active.id, created: false, reused: true, navigated: true, url: task.startUrl };
      } else {
        return { tabId: active.id, created: false, reused: true, navigated: false, url: active.url || '' };
      }
    }
  }

  const tabs = await chrome.tabs.query({});
  const match = keep
    ? pickSameSiteTab(tabs, task.startUrl)
    : tabs.find((t) => t.id && tabMatches(t.url || '', task.startUrl));
  if (match) {
    await focusTab(match);
    return { tabId: match.id, created: false, reused: true, navigated: false, url: match.url || '' };
  }

  const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
  const tab = await chrome.tabs.create({
    url: task.startUrl,
    active: activate,
    ...(win && win.id ? { windowId: win.id } : {}),
  });
  return { tabId: tab.id, created: true, reused: false, navigated: true, url: task.startUrl };
}

/**
 * 세션 유지 모드에서 쓸 탭 고르기: 같은 사이트(등록 도메인) 탭 중
 * 활성 탭 → 마지막으로 쓴 탭 순으로 고른다. 주소는 바꾸지 않는다.
 */
function pickSameSiteTab(tabs, startUrl) {
  const candidates = (tabs || []).filter((t) => t.id && isHttpUrl(t.url || '') && sameSiteHost(t.url, startUrl));
  if (!candidates.length) return null;
  const active = candidates.find((t) => t.active);
  if (active) return active;
  return candidates.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0];
}

async function waitForTabLoad(tabId, expectUrl, timeoutMs = 60000, { keepUrl = false } = {}) {
  const start = Date.now();
  let nudged = false;
  if (keepUrl) {
    // 세션 유지: 주소를 옮기지 않은 기존 탭은 이미 열려 있으면 바로 인정한다.
    const now = await chrome.tabs.get(tabId).catch(() => null);
    if (now && now.status === 'complete' && isHttpUrl(now.url || '')) return now;
  }
  while (Date.now() - start < timeoutMs) {
    const tab = await chrome.tabs.get(tabId).catch(() => null);
    if (!tab) throw new Error('탭이 닫혔습니다');
    const url = tab.url || '';
    // 탭이 about:blank 에 머무르면(생성 직후 이동이 누락된 경우) 주소를 한 번 다시 지정한다.
    if (!keepUrl && !nudged && expectUrl && (!url || url === 'about:blank') && Date.now() - start > 4000) {
      nudged = true;
      await chrome.tabs.update(tabId, { url: expectUrl }).catch(() => {});
    }
    const loaded = tab.status === 'complete' && Boolean(url) && url !== 'about:blank' && !url.startsWith('chrome://');
    // 같은 주소로 이동하면 그대로 진행, 로그인 등으로 리다이렉트되면 절반 시간 뒤부터 인정한다.
    // keepUrl 이면 주소가 시작 주소와 달라도(같은 사이트의 다른 경로 탭) 그대로 인정한다.
    const urlOk = keepUrl ? isHttpUrl(url) : (!expectUrl || tabMatches(url, expectUrl) || Date.now() - start > timeoutMs / 2);
    if (loaded && urlOk) return tab;
    await sleep(400);
  }
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (tab && tab.status === 'complete') return tab;
  throw new Error('페이지 로딩 대기 시간 초과');
}

/* ------------------------------------------------------------------ 실행 */

function mapStatus(state) {
  if (!state) return null;
  const result = state.result || {};
  const status = String(result.status || '').toLowerCase();
  if (['success', 'warning', 'error', 'stopped'].includes(status)) {
    return { status, message: String(result.message || '') };
  }
  const ui = String(state.uiState || '');
  if (ui.includes('완료')) return { status: 'success', message: String(state.uiLatest || '') };
  if (ui.includes('확인 필요')) return { status: 'warning', message: String(state.uiLatest || '') };
  if (ui.includes('오류')) return { status: 'error', message: String(state.uiLatest || '') };
  if (ui.includes('중지')) return { status: 'stopped', message: String(state.uiLatest || '') };
  if (state.autoDone) return { status: 'success', message: '페이지에서 완료 신호를 받았습니다' };
  return null;
}

async function runScriptMode(task, tabId, log) {
  const code = String(task.script || '').trim();
  if (!code) throw new Error('실행할 스크립트가 비어 있습니다');
  const src = '(' + pagePrelude.toString() + ')();\n;' + code;
  const injected = await injectCode(tabId, src);
  if (injected.ok) log(`스크립트 주입 완료 (${injected.method})`);
  else log(`스크립트가 실행되지 않았습니다 (${injected.method}): ${injected.error} — 페이지의 완료 신호를 계속 확인합니다`);

  const deadline = Date.now() + Math.max(10, task.timeoutSeconds) * 1000;
  let seenSeq = 0;
  let cspWarned = false;
  let state = null;

  while (Date.now() < deadline) {
    if (stopRequested) return { status: 'stopped', message: '사용자가 중지했습니다', state };
    await sleep(2000);
    try {
      state = await readState(tabId, injected.world);
    } catch (e) {
      log('페이지 상태를 읽지 못했습니다: ' + ((e && e.message) || e));
      continue;
    }
    for (const line of state.logs || []) {
      if (line.i > seenSeq) {
        seenSeq = line.i;
        log('· ' + line.text);
        if (!cspWarned && /unsafe-eval|Content Security Policy|Refused to evaluate/i.test(String(line.text))) {
          cspWarned = true;
          log('이 페이지의 CSP가 eval 을 막고 있습니다. 다른 실행 경로로 다시 시도합니다.');
        }
      }
    }
    const mapped = mapStatus(state);
    if (mapped) return { ...mapped, state };
  }

  const alerts = (state && state.alerts) || [];
  const jsonp = (state && state.jsonp) || [];
  let hint = '';
  if (jsonp.length) hint = ' (동적 스크립트 요청은 있었지만 결과가 오지 않았습니다: ' + jsonp[jsonp.length - 1] + ')';
  if (alerts.length) hint += ' 마지막 경고: ' + alerts[alerts.length - 1];
  return { status: 'timeout', message: '시간 초과(' + task.timeoutSeconds + '초) — 완료 신호 없음' + hint, state };
}

function describeStep(step) {
  if (step.description) return step.description;
  const map = {
    click: '클릭 ',
    fill: '입력 ',
    select: '선택 ',
    press: '키 입력 ',
    wait: '대기 ',
    waitFor: '기다리기 ',
    scroll: '스크롤 ',
    goto: '이동 ',
  };
  return (map[step.type] || step.type) + (step.selector || step.url || step.ms || '');
}

async function runStepsMode(task, tabId, log, { skipInitialGoto = false } = {}) {
  const steps = Array.isArray(task.steps) ? task.steps : [];
  if (!steps.length) throw new Error('재생할 단계가 없습니다');
  const deadline = Date.now() + Math.max(10, task.timeoutSeconds) * 1000;

  for (let i = 0; i < steps.length; i += 1) {
    const step = steps[i];
    const label = `[${i + 1}/${steps.length}] ${describeStep(step)}`;
    if (stopRequested) return { status: 'stopped', message: '사용자가 중지했습니다' };
    if (Date.now() > deadline) throw new Error('전체 시간 초과 — ' + label);

    if (step.type === 'wait') {
      log(label);
      await sleep(Math.max(0, Number(step.ms) || 0));
      continue;
    }
    if (step.type === 'goto' && step.url) {
      if (skipInitialGoto && i === 0) {
        // 세션 유지: 첫 이동을 실행하면 로그아웃될 수 있어 현재 화면에서 바로 시작한다.
        log('↷ ' + label + ' — 세션 유지 모드라 건너뜁니다 (지금 열린 화면에서 시작)');
        continue;
      }
      log(label);
      await chrome.tabs.update(tabId, { url: step.url });
      await waitForTabLoad(tabId, step.url, 45000);
      await sleep(800);
      continue;
    }
    if (step.type === 'waitFor') {
      const frames = await runInAllFrames(tabId, waitRunner, [{ selector: step.selector || '', waitMs: step.timeoutMs || 20000 }]);
      const ok = frames.some((f) => f.result && f.result.ok);
      if (!ok) throw new Error(label + ' — 시간 안에 나타나지 않았습니다');
      log('✔ ' + label);
      continue;
    }
    if (step.type === 'run_bookmark') {
      log(label);
      const outcome = await runBookmark({
        title: step.title,
        url: step.url,
        waitDoneMs: step.waitDoneMs,
        taskName: task.name,
      }, log);
      if (outcome.status === 'error' || outcome.status === 'stopped') {
        throw new Error(label + ' — ' + (outcome.message || '북마크를 실행하지 못했습니다'));
      }
      if (outcome.status === 'warning') log('⚠ ' + label + ' · ' + (outcome.message || ''));
      else log('✔ ' + label + ' · ' + (outcome.message || ''));
      continue;
    }
    if (step.type === 'screenshot') {
      log('(스크린샷 단계는 브라우저 확장에서 지원하지 않아 건너뜁니다)');
      continue;
    }

    const frames = await runInAllFrames(tabId, stepRunner, [step]);
    const ok = frames.some((f) => f.result && f.result.ok);
    if (!ok) {
      const reasons = frames.map((f) => f.result && f.result.reason).filter(Boolean);
      throw new Error(label + ' 실패 — ' + (reasons[0] || '요소를 찾지 못했습니다'));
    }
    log('✔ ' + label);
    if (step.pauseAfterMs) await sleep(step.pauseAfterMs);
    else await sleep(350);
  }
  return { status: 'success', message: steps.length + '단계를 모두 실행했습니다' };
}

async function waitForLogin(tabId, task, log, deadlineTotal) {
  const message = '🔐 로그인을 완료하면 자동으로 이어집니다 (창을 닫지 마세요)';
  await showLoginBanner(tabId, message);
  const startUrl = task.loginUrl || task.startUrl;
  const timeoutMs = Math.max(1, task.loginTimeoutMin) * 60000;
  const deadline = Math.min(deadlineTotal, Date.now() + timeoutMs);
  let announced = false;

  while (Date.now() < deadline) {
    const state = await readLoginState(tabId, task);
    if (state.cancel) {
      await hideLoginBanner(tabId);
      return { ok: false, cancel: true };
    }
    if (state.forced) {
      await hideLoginBanner(tabId);
      return { ok: true, how: '직접 확인' };
    }
    if (state.found) {
      await hideLoginBanner(tabId);
      return { ok: true, how: '완료 선택자 확인' };
    }
    const stillLogin = isLikelyLoginUrl(state.url, task.loginUrl);
    if (!stillLogin && state.url && state.url !== 'about:blank') {
      if (task.loginUrl ? !tabMatches(state.url, startUrl) : true) {
        await hideLoginBanner(tabId);
        return { ok: true, how: '로그인 화면 벗어남' };
      }
    }
    if (!announced) {
      log('로그인 화면에서 기다리는 중입니다 (완료되면 자동 진행)');
      announced = true;
    }
    await sleep(2000);
  }
  await hideLoginBanner(tabId);
  return { ok: false, timeout: true };
}

async function executeTask(task, trigger) {
  const lines = [];
  const log = (msg) => {
    lines.push(`[${hhmmss()}] ${msg}`);
    lastActivity = Date.now();
    broadcast({ type: 'wat:runProgress', taskId: task.id, line: `[${hhmmss()}] ${msg}` }).catch(() => {});
    if (bridgeJob) bridgeLog(msg);
  };
  const startedAt = Date.now();
  let status = 'error';
  let message = '';
  let tabId = null;
  let created = false;
  let keptPage = false;

  try {
    const blankOk = Boolean(task.useActiveTab || (task.keepCurrentPage && !task.startUrl));
    if (!isHttpUrl(task.startUrl) && !blankOk) {
      throw new Error('시작 URL이 http/https 주소가 아닙니다: ' + (task.startUrl || '(비어 있음)'));
    }

    const tab = await ensureTab(task);
    tabId = tab.tabId;
    created = tab.created;
    // 같은 탭을 주소 이동 없이 그대로 쓰는 경우(세션 유지)
    keptPage = Boolean(task.keepCurrentPage) && !tab.created && tab.navigated === false;
    if (tab.created) log(`새 탭에서 시작합니다: ${task.startUrl}`);
    else if (keptPage) log(`이미 열린 탭을 주소 이동 없이 그대로 사용합니다: ${tab.url || task.startUrl}`);
    else log(`이미 열린 탭에서 실행합니다: ${task.startUrl}`);

    await waitForTabLoad(tabId, task.startUrl, 60000, { keepUrl: keptPage });
    log(keptPage ? '페이지가 열려 있는 상태 그대로 이어갑니다' : '페이지 로딩 완료');

    if (task.settleSeconds > 0) {
      log(`화면이 안정될 때까지 ${task.settleSeconds}초 기다립니다`);
      await sleep(task.settleSeconds * 1000);
    }

    const totalDeadline = startedAt + (task.timeoutSeconds + task.loginTimeoutMin * 60) * 1000 + 120000;

    if (task.waitForLogin) {
      const login = await waitForLogin(tabId, task, log, totalDeadline);
      if (login.cancel) {
        status = 'stopped';
        message = '로그인 대기를 취소했습니다';
        throw Object.assign(new Error(message), { final: true });
      }
      if (!login.ok) {
        status = 'error';
        message = '로그인 대기 시간 초과(' + task.loginTimeoutMin + '분)';
        throw Object.assign(new Error(message), { final: true });
      }
      log('로그인 확인 완료 (' + login.how + ')');
      if (task.keepCurrentPage) {
        // 세션 유지: 로그인 후 시작 주소로 다시 이동시키지 않고 지금 화면에서 이어간다.
        const now = await chrome.tabs.get(tabId).catch(() => null);
        const nowUrl = (now && now.url) || '';
        if (nowUrl && isHttpUrl(nowUrl) && !tabMatches(nowUrl, task.startUrl)) {
          log('세션 유지 모드 — 시작 주소로 다시 이동하지 않고 지금 로그인된 화면에서 이어갑니다: ' + nowUrl);
        } else {
          log('세션 유지 모드 — 지금 화면에서 그대로 이어갑니다');
        }
      }
    }

    let result;
    if (task.mode === 'steps') {
      if (!task.steps.length) throw new Error('실행 방식이 "단계 재생"인데 단계가 없습니다. [🎬 녹화하기]로 먼저 기록하세요.');
      result = await runStepsMode(task, tabId, log, { skipInitialGoto: keptPage });
    } else {
      result = await runScriptMode(task, tabId, log);
    }

    status = result.status;
    message = result.message || '';

    if (task.waitFor) {
      log('마지막 확인: ' + task.waitFor);
      const frames = await runInAllFrames(tabId, waitRunner, [{ selector: task.waitFor, waitMs: 30000 }]);
      const ok = frames.some((f) => f.result && f.result.ok);
      if (!ok && status === 'success') {
        status = 'warning';
        message += ' / 확인 요소를 찾지 못했습니다: ' + task.waitFor;
      }
    }
  } catch (e) {
    const err = String((e && e.message) || e);
    message = message || err;
    if (status !== 'stopped') status = 'error';
    log('중단: ' + err);
  } finally {
    const closeAfter = task.closeAfterRun || (await getSettings()).closeTabAfterRun;
    // 세션 유지로 빌려 쓴 탭은 작업에서 '실행 후 탭 닫기'를 켜 두었을 때만 닫는다.
    const mayClose = keptPage ? Boolean(task.closeAfterRun) : (created || task.useActiveTab || task.closeAfterRun);
    if (tabId && closeAfter && mayClose) {
      await sleep(1200);
      await chrome.tabs.remove(tabId).catch(() => {});
      log('탭을 닫았습니다');
    }
    const durationSec = Math.round((Date.now() - startedAt) / 1000);
    const entry = {
      id: 'r' + Date.now().toString(36),
      at: iso(),
      taskId: task.id,
      taskName: task.name,
      trigger,
      status,
      message: String(message).slice(0, 500),
      durationSec,
      lines: lines.slice(-200),
    };
    await pushLog(entry);

    const tasks = await getTasks();
    const idx = tasks.findIndex((t) => t.id === task.id);
    if (idx >= 0) {
      tasks[idx] = {
        ...tasks[idx],
        lastRun: {
          at: entry.at,
          status,
          message: entry.message,
          durationSec,
          trigger,
        },
      };
      await saveTasks(tasks);
    }
    await notify(status, task.name, message, durationSec);
    broadcast({ type: 'wat:runFinished', entry }).catch(() => {});
  }

  return { status, message, durationSec: Math.round((Date.now() - startedAt) / 1000) };
}

async function runTask(taskId, trigger = 'manual') {
  if (running) return { ok: false, error: '이미 다른 작업이 실행 중입니다: ' + running.taskName };
  const tasks = await getTasks();
  const task = tasks.find((t) => t.id === taskId);
  if (!task) return { ok: false, error: '작업을 찾을 수 없습니다' };

  running = { taskId: task.id, taskName: task.name, trigger, startedAt: Date.now() };
  stopRequested = false;
  downloadTaskName = safeName(task.name);
  await setKey('runState', running);
  await chrome.action.setBadgeBackgroundColor({ color: '#2563eb' }).catch(() => {});
  await chrome.action.setBadgeText({ text: '▶' }).catch(() => {});
  broadcast({ type: 'wat:runStarted', run: running }).catch(() => {});
  try {
    const result = await executeTask(task, trigger);
    return { ok: true, ...result };
  } finally {
    running = null;
    downloadTaskName = '';
    await setKey('runState', null);
    await chrome.action.setBadgeText({ text: '' }).catch(() => {});
    broadcast({ type: 'wat:runEnded' }).catch(() => {});
    // 서비스워커가 잠들지 않도록 마지막 활동 기록
    lastActivity = Date.now();
  }
}

async function notify(status, taskName, message, durationSec) {
  const settings = await getSettings();
  if (!settings.notify) return;
  const titles = { success: '✅ 완료', warning: '⚠️ 확인 필요', error: '❌ 오류', stopped: '🛑 중지', timeout: '⏰ 시간 초과' };
  chrome.notifications.create(
    'wat-' + Date.now(),
    {
      type: 'basic',
      iconUrl: 'icons/128.png',
      title: `${titles[status] || '실행'} · ${taskName}`,
      message: `${String(message || statusLabel(status)).slice(0, 160)} (${durationSec}초)`,
      priority: status === 'error' ? 2 : 1,
    },
    () => void chrome.runtime.lastError,
  );
}

/* ------------------------------------------------------------------ 예약 */

async function ensureAlarm() {
  const alarm = await chrome.alarms.get(TICK_ALARM);
  if (!alarm) {
    chrome.alarms.create(TICK_ALARM, { delayInMinutes: 0.2, periodInMinutes: 1 });
  }
  const bridgeAlarm = await chrome.alarms.get(BRIDGE_ALARM);
  if (!bridgeAlarm) {
    chrome.alarms.create(BRIDGE_ALARM, { delayInMinutes: 0.5, periodInMinutes: 1 });
  }
}

async function tick() {
  lastActivity = Date.now();
  if (running) return;
  const tasks = await getTasks();
  const settings = await getSettings();
  const now = new Date();
  for (const task of tasks) {
    const slot = dueSlot(task, now, settings.graceMinutes);
    if (!slot) continue;
    // 슬롯을 먼저 소모해 같은 슬롯을 두 번 실행하지 않는다.
    task.lastSlot = slot;
    const all = tasks.map((t) => (t.id === task.id ? task : t));
    await setKey('tasks', all);
    await runTask(task.id, 'schedule:' + slot);
    return;
  }
}

/* ------------------------------------------------------------------ 녹화 */

async function startRecording({ taskId, startUrl }) {
  const tasks = await getTasks();
  const task = tasks.find((t) => t.id === taskId);
  if (!task) throw new Error('작업을 먼저 저장해 주세요');
  const url = String(startUrl || task.startUrl || '').trim();
  if (!isHttpUrl(url)) throw new Error('시작 URL이 올바르지 않습니다');

  await stopRecording({ save: false, silent: true });

  const tab = await ensureTab({ ...task, startUrl: url, windowMode: 'visible' });
  const recording = {
    active: true,
    taskId,
    taskName: task.name,
    startUrl: url,
    tabId: tab.tabId,
    steps: [],
    startedAt: iso(),
  };
  await setKey('recording', recording);

  await chrome.scripting.unregisterContentScripts({ ids: [REC_SCRIPT_ID] }).catch(() => {});
  await chrome.scripting.registerContentScripts([
    {
      id: REC_SCRIPT_ID,
      matches: ['<all_urls>'],
      js: ['content/recorder.js'],
      allFrames: true,
      runAt: 'document_idle',
      persistAcrossSessions: false,
      world: 'ISOLATED',
    },
  ]);
  await chrome.scripting
    .executeScript({ target: { tabId: tab.tabId, allFrames: true }, files: ['content/recorder.js'] })
    .catch(() => {});
  broadcast({ type: 'wat:recordingChanged', recording }).catch(() => {});
  return recording;
}

async function stopRecording({ save = true, silent = false } = {}) {
  const recording = await getKey('recording', null);
  await chrome.scripting.unregisterContentScripts({ ids: [REC_SCRIPT_ID] }).catch(() => {});
  if (!recording || !recording.active) {
    return { ok: true, steps: [] };
  }
  if (recording.tabId) {
    await chrome.scripting
      .executeScript({ target: { tabId: recording.tabId, allFrames: true }, func: hideBanner })
      .catch(() => {});
    await chrome.scripting
      .executeScript({ target: { tabId: recording.tabId, allFrames: true }, func: removeRecorderUi })
      .catch(() => {});
  }
  const steps = recording.steps || [];
  if (save && steps.length) {
    const tasks = await getTasks();
    const idx = tasks.findIndex((t) => t.id === recording.taskId);
    if (idx >= 0) {
      tasks[idx] = { ...tasks[idx], steps, updatedAt: iso() };
      await saveTasks(tasks);
    }
  }
  await setKey('recording', { active: false, steps: [], taskId: '' });
  if (!silent) broadcast({ type: 'wat:recordingStopped', steps, saved: Boolean(save && steps.length) }).catch(() => {});
  return { ok: true, steps };
}

function removeRecorderUi() {
  const host = document.getElementById('__wony_rec_host__');
  if (host) host.remove();
  window.__WONY_REC_INSTALLED__ = false;
  return true;
}

async function addRecordedStep(step) {
  const recording = await getKey('recording', null);
  if (!recording || !recording.active || !step) return { ok: false };
  const steps = recording.steps || [];
  const last = steps[steps.length - 1];
  const sameTarget = last && last.type === step.type && last.selector === step.selector;
  const valueStep = step.type === 'fill' || step.type === 'select';
  // 입력은 'input' 과 'change' 가 겹칠 수 있어 값이 같으면 한 번만 남긴다.
  if (sameTarget && ((valueStep && last.value === step.value) || Math.abs((step.ts || 0) - (last.ts || 0)) < 400)) {
    return { ok: true, count: steps.length };
  }
  steps.push(step);
  await setKey('recording', { ...recording, steps });
  broadcast({ type: 'wat:recordingStep', count: steps.length, step }).catch(() => {});
  return { ok: true, count: steps.length };
}

/* ------------------------------------------------------------------ 북마크 */

async function allBookmarks() {
  try {
    const tree = await chrome.bookmarks.getTree();
    return flattenBookmarks(tree);
  } catch {
    return [];
  }
}

/** 이름(또는 id)으로 북마크를 찾는다. 이름이 겹치면 북마클릿을 먼저 고른다. */
async function findBookmark({ title, id } = {}) {
  if (id) {
    try {
      const nodes = await chrome.bookmarks.get(String(id));
      const list = flattenSearchResults(nodes);
      if (list.length) return list[0];
    } catch {
      /* id 로 못 찾으면 이름으로 계속 */
    }
  }
  let list = [];
  try {
    const nodes = await chrome.bookmarks.search({ title: String(title || '') });
    list = flattenSearchResults(nodes);
  } catch {
    list = [];
  }
  if (!list.length) list = await allBookmarks();
  return pickBookmark(list, title);
}

/** 이미 열려 있는 탭을 찾는다. sameSite=true 면 같은 사이트(등록 도메인) 탭까지 찾는다. */
async function findTabForUrl(url, sameSite = false) {
  const tabs = await chrome.tabs.query({});
  const pool = (tabs || []).filter(
    (t) => t.id && isHttpUrl(t.url || '') && (sameSite ? sameSiteHost(t.url, url) : tabMatches(t.url || '', url)),
  );
  if (!pool.length) return null;
  const exact = pool.find((t) => tabMatches(t.url || '', url));
  if (exact) return exact;
  return pool.sort((a, b) => (b.lastAccessed || 0) - (a.lastAccessed || 0))[0];
}

/** 현재 쓰는 브라우저 창에서 주소를 연다. 새 창·새 프로필을 쓰지 않는다. */
async function openUrlInCurrentBrowser(url, { reuse = true, newTab = true, sameSite = false } = {}) {
  if (!isHttpUrl(url)) throw new Error('http/https 주소가 아닙니다: ' + (url || '(비어 있음)'));
  if (reuse) {
    const existing = await findTabForUrl(url, sameSite);
    if (existing) {
      await chrome.windows.update(existing.windowId, { focused: true }).catch(() => {});
      await chrome.tabs.update(existing.id, { active: true }).catch(() => {});
      return { tabId: existing.id, url: existing.url || url, reused: true, navigated: false };
    }
  }
  if (!newTab) {
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (active && active.id) {
      await chrome.tabs.update(active.id, { url });
      await waitForTabLoad(active.id, url, 60000);
      return { tabId: active.id, url, reused: false, navigated: true };
    }
  }
  const win = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
  const tab = await chrome.tabs.create({ url, active: true, ...(win && win.id ? { windowId: win.id } : {}) });
  await waitForTabLoad(tab.id, url, 60000).catch(() => {});
  return { tabId: tab.id, url, reused: false, navigated: true };
}

/**
 * 북마크를 찾아 실행한다.
 * - 북마클릿(javascript:): 지금 로그인된 탭에서 CSP 우회 경로로 실행
 * - 일반 주소: 현재 창의 같은 탭 재사용 또는 새 탭으로 이동
 */
async function runBookmark({ title, id, url, waitDoneMs = 0, taskName = '' } = {}, log = () => {}) {
  const bookmark = await findBookmark({ title, id });
  if (!bookmark) throw new Error('북마크를 찾지 못했습니다: ' + (title || id || '(이름 없음)'));
  log(`북마크 선택: ${bookmark.title} · ${bookmark.bookmarklet ? '북마클릿' : bookmark.url}`);

  if (!bookmark.bookmarklet) {
    const opened = await openUrlInCurrentBrowser(bookmark.url, { reuse: true, newTab: true });    return {
      status: 'success',
      message: '북마크 페이지를 열었습니다: ' + bookmark.title,
      url: opened.url,
      data: { tabId: opened.tabId, title: bookmark.title, bookmarkId: bookmark.id },
    };
  }

  let tabId = null;
  if (url) {
    const opened = await openUrlInCurrentBrowser(url, { reuse: true, newTab: true });
    tabId = opened.tabId;
  } else {
    const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    if (active && active.id && isHttpUrl(active.url || '')) tabId = active.id;
  }
  if (!tabId) throw new Error('북마클릿을 실행할 페이지 탭이 없습니다. 작업에 페이지 주소를 넣어 주세요.');

  const before = await chrome.tabs.get(tabId).catch(() => null);
  const beforePrint = await chrome.scripting
    .executeScript({ target: { tabId }, world: 'MAIN', func: pagePrint })
    .then((r) => (r && r[0] && r[0].result) || null)
    .catch(() => null);
  await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func: resetRunMarker }).catch(() => {});
  const code = bookmarkletCode(bookmark.url);
  if (!code) throw new Error('북마클릿 코드가 비어 있습니다: ' + bookmark.title);
  const injected = await injectCode(tabId, bookmarkletSource(code));
  if (!injected.ok) {
    const cause = injected.error || '알 수 없는 이유';
    log('북마클릿이 실행되지 않았습니다: ' + cause);
    return {
      status: 'error',
      message: '북마클릿이 실행되지 않았습니다(' + cause + ') — 코드: ' + clip(code),
      url: (before && before.url) || '',
      data: { method: injected.method, bookmarkId: bookmark.id, decode: /%[0-9A-Fa-f]{2}/.test(bookmark.url) },
    };
  }
  log(`북마클릿을 실행했습니다 (${injected.method})`);

  // 주입만으로는 문법 오류를 알 수 없으므로(컴파일 실패는 오류도 남기지 않는다) 실행 표식을 확인한다.
  const check = await verifyBookmarklet(tabId, injected.world, before, beforePrint);
  const runError = String((check.state && check.state.bmError) || '');
  const pageErrors = (check.state && check.state.errors) || [];
  for (const line of pageErrors.slice(-3)) log('⚠ ' + line);
  if (!check.ok) {
    log('북마클릿 코드가 실행되지 않았습니다(문법 오류 가능)');
    return {
      status: 'error',
      message: '북마클릿이 실행되지 않았습니다 — 코드에 문법 오류가 있는지 확인해 주세요: ' + clip(code),
      url: (before && before.url) || '',
      data: { method: injected.method, bookmarkId: bookmark.id, reason: 'not-run' },
    };
  }
  if (check.navigated) log('실행 직후 페이지가 이동해 결과 표식은 확인하지 못했습니다');
  if (check.rebuilt) log('북마클릿이 페이지를 새로 그려 결과 표식은 확인하지 못했습니다');
  if (runError) log('⚠ 북마클릿이 오류를 내며 중단했습니다: ' + runError);

  const waitMs = Math.max(0, Number(waitDoneMs) || 0);
  if (!waitMs) {
    return {
      status: runError ? 'warning' : 'success',
      message: (runError ? '북마클릿 실행 중 오류: ' + runError : '북마클릿을 실행했습니다') + ': ' + bookmark.title,
      url: (before && before.url) || '',
      data: { method: injected.method, bookmarkId: bookmark.id },
    };
  }
  const deadline = Date.now() + Math.min(900000, waitMs);
  let state = null;
  while (Date.now() < deadline) {
    if (stopRequested) return { status: 'stopped', message: '사용자가 중지했습니다' };
    await sleep(1000);
    state = await readState(tabId, injected.world).catch(() => null);
    const mapped = mapStatus(state);
    if (mapped) return { ...mapped, url: (state && state.url) || '', data: { method: injected.method, bookmarkId: bookmark.id } };
  }
  return {
    status: 'warning',
    message:
      '북마클릿을 실행했지만 완료 신호를 확인하지 못했습니다. 화면을 확인해 주세요.' +
      (runError ? ' (실행 중 오류: ' + runError + ')' : ''),
    url: (state && state.url) || '',
    data: { method: injected.method, bookmarkId: bookmark.id },
  };
}

/* ------------------------------------------------------------------ PC 프로그램 브리지
 * PC(WonyAutoRunner.exe)가 127.0.0.1:<포트> 에 띄우는 로컬 서버를 오프스크린 문서가 폴링한다.
 * 여기서는 명령을 실제로 실행하고 결과만 돌려준다(HTTP 는 offscreen.js 담당).
 */

async function hasOffscreen() {
  try {
    if (!chrome.offscreen || typeof chrome.offscreen.hasDocument !== 'function') return false;
    return await chrome.offscreen.hasDocument();
  } catch {
    return false;
  }
}

/** 브리지가 켜져 있으면 오프스크린 폴링 문서를 띄운다. */
async function ensureOffscreen() {
  if (!chrome.offscreen || typeof chrome.offscreen.createDocument !== 'function') return false;
  const settings = await getSettings();
  if (!settings.bridgeEnabled) {
    await closeOffscreen();
    return false;
  }
  if (await hasOffscreen()) return true;
  try {
    await chrome.offscreen.createDocument({
      url: OFFSCREEN_URL,
      reasons: ['BLOBS'],
      justification: 'PC 프로그램(WonyAutoRunner)과 127.0.0.1 로컬 브리지로 통신해 브라우저 작업을 실행합니다.',
    });
    return true;
  } catch (error) {
    const message = String((error && error.message) || error);
    if (/single offscreen|already/i.test(message) && (await hasOffscreen())) return true;
    await setKey('bridgeState', { ...(await getKey('bridgeState', {})), lastError: message, at: iso() });
    return false;
  }
}

async function closeOffscreen() {
  if (!(await hasOffscreen())) return;
  try {
    await chrome.offscreen.closeDocument();
  } catch {
    /* noop */
  }
}

async function bridgeStatus() {
  const settings = await getSettings();
  const state = await getKey('bridgeState', {});
  return {
    enabled: settings.bridgeEnabled,
    port: settings.bridgePort,
    address: bridgeBase(settings.bridgePort),
    offscreen: await hasOffscreen(),
    extensionId: chrome.runtime.id,
    version: chrome.runtime.getManifest().version,
    extensionConnected: Boolean(state && state.connectedAt),
    connectedAt: (state && state.connectedAt) || '',
    lastCommandAt: (state && state.lastCommandAt) || '',
    lastError: (state && state.lastError) || '',
    lastResult: (state && state.lastResult) || '',
  };
}

function bridgeLog(line) {
  if (!bridgeJob) return;
  bridgeJob.lines.push(`[${hhmmss()}] ${line}`);
  if (bridgeJob.lines.length >= 8) flushBridgeLog();
}

async function flushBridgeLog(force = false) {
  if (!bridgeJob) return;
  if (!force && !bridgeJob.lines.length) return;
  const lines = bridgeJob.lines.splice(0, bridgeJob.lines.length);
  if (!lines.length) return;
  try {
    await chrome.runtime.sendMessage({ type: 'wat:bridgeLog', id: bridgeJob.id, lines });
  } catch {
    /* 오프스크린이 없으면 무시 */
  }
}

function waitDownloads(timeoutMs) {
  return new Promise((resolve) => {
    const started = Date.now();
    const tick = () => {
      const watch = downloadWatch;
      if (!watch || !watch.pending.size || Date.now() - started >= timeoutMs) {
        // 파일명을 읽어 오는 시간을 조금 준다.
        setTimeout(resolve, watch && watch.pending.size ? 600 : 250);
        return;
      }
      setTimeout(tick, 300);
    };
    tick();
  });
}

/** PC 프로그램이 보낸 브라우저 명령 한 건을 실행한다. */
async function runBridgeCommand(command) {
  const checked = validateCommand(command);
  if (!checked.ok) return makeResult(command && command.id, { status: 'error', message: checked.error });
  const params = (command && command.params) || {};
  bridgeJob = { id: String(command.id), lines: [] };
  downloadWatch = { pending: new Set(), files: [] };
  downloadTaskName = safeName(params.taskName || 'PC 자동화');
  const startedAt = Date.now();
  try {
    let outcome;
    if (checked.action === 'ping') {
      outcome = {
        status: 'success',
        message: '확장이 연결되어 있습니다',
        data: { version: chrome.runtime.getManifest().version, id: chrome.runtime.id },
      };
    } else if (checked.action === 'get_status') {
      outcome = {
        status: 'success',
        data: {
          running: running ? { ...running } : null,
          bridge: await bridgeStatus(),
        },
      };
    } else if (checked.action === 'list_bookmarks') {
      const list = await allBookmarks();
      outcome = {
        status: 'success',
        data: { items: searchBookmarks(list, params.query || '', Number(params.limit) || 50) },
      };
    } else if (checked.action === 'open_url_current_browser') {
      const opened = await openUrlInCurrentBrowser(params.url, {
        reuse: params.reuseTab !== false,
        newTab: params.newTab !== false,
        sameSite: params.sameSite === true || params.keepCurrentPage === true,
      });
      outcome = {
        status: 'success',
        message: opened.reused ? '이미 열린 탭을 사용합니다' : '현재 브라우저 창에서 열었습니다',
        url: opened.url,
        data: opened,
      };
    } else if (checked.action === 'run_bookmark') {
      outcome = await runBookmark(
        {
          title: params.title,
          id: params.id,
          url: params.url,
          waitDoneMs: params.waitDoneMs,
          taskName: params.taskName,
        },
        (line) => bridgeLog(line),
      );
    } else if (checked.action === 'run_web_steps') {
      const task = normalizeTask(
        {
          id: 'bridge-' + Date.now().toString(36),
          name: params.taskName || 'PC 자동화 (브라우저 단계)',
          mode: 'steps',
          startUrl: params.startUrl || '',
          steps: params.steps,
          keepCurrentPage: params.keepCurrentPage !== false,
          waitForLogin: Boolean(params.waitForLogin),
          loginTimeoutMin: params.loginTimeoutMin || 10,
          loginUrl: params.loginUrl || '',
          loginSelector: params.loginSelector || '',
          windowMode: 'visible',
          useActiveTab: Boolean(params.useActiveTab),
          closeAfterRun: false,
          timeoutSeconds: params.timeoutSeconds || 600,
          settleSeconds: 0,
        },
        { keepId: true },
      );
      const result = await executeTask(task, 'bridge');
      outcome = {
        status: result.status,
        message: result.message,
        data: { durationSec: result.durationSec, taskName: task.name },
      };
    } else if (checked.action === 'wait_for_login') {
      const [active] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      let tabId = null;
      if (params.url) {
        const opened = await openUrlInCurrentBrowser(params.url, { reuse: true, newTab: true });
        tabId = opened.tabId;
      } else if (active && active.id && isHttpUrl(active.url || '')) {
        tabId = active.id;
      }
      if (!tabId) throw new Error('로그인을 기다릴 페이지 탭이 없습니다. 작업에서 주소를 열거나 브라우저에서 사이트를 열어 두세요.');
      const timeoutMin = toInt(params.timeoutMin ?? 10, 10, 1, 60);
      const task = normalizeTask({
        name: '로그인 대기',
        startUrl: params.url || '',
        loginUrl: params.loginUrl || '',
        loginSelector: params.selector || '',
        loginTimeoutMin: timeoutMin,
        keepCurrentPage: true,
      });
      const outcomeLogin = await waitForLogin(tabId, task, (line) => bridgeLog(line), Date.now() + timeoutMin * 60000 + 60000);
      if (outcomeLogin.cancel) outcome = { status: 'stopped', message: '로그인 대기를 취소했습니다' };
      else if (!outcomeLogin.ok) outcome = { status: 'error', message: `로그인 대기 시간 초과(${timeoutMin}분)` };
      else outcome = { status: 'success', message: '로그인 확인 완료 (' + outcomeLogin.how + ')' };
    } else {
      outcome = { status: 'error', message: '지원하지 않는 명령입니다: ' + checked.action };
    }

    await flushBridgeLog(true);
    const waitMs = toInt(params.waitDownloadsMs ?? 8000, 8000, 0, 30000);
    if (downloadWatch && downloadWatch.pending.size && waitMs) await waitDownloads(waitMs);
    const downloads = downloadWatch ? [...downloadWatch.files] : [];
    const result = makeResult(command.id, { ...outcome, downloads });
    await setKey('bridgeState', {
      ...(await getKey('bridgeState', {})),
      lastCommandAt: iso(),
      lastResult: `${checked.action} · ${result.status} · ${Date.now() - startedAt}ms`,
    });
    return result;
  } catch (error) {
    await flushBridgeLog(true);
    const message = String((error && error.message) || error);
    await setKey('bridgeState', { ...(await getKey('bridgeState', {})), lastCommandAt: iso(), lastError: message });
    return makeResult(command.id, { status: 'error', message });
  } finally {
    bridgeJob = null;
    downloadWatch = null;
    downloadTaskName = '';
  }
}

/* ------------------------------------------------------------------ 메시지 */

async function getState() {
  const [tasks, settings, logs, recording, runState] = await Promise.all([
    getTasks(),
    getSettings(),
    getLogs(),
    getKey('recording', null),
    getKey('runState', null),
  ]);
  const now = new Date();
  const withInfo = tasks
    .slice()
    .sort((a, b) => (a.order || 0) - (b.order || 0))
    .map((t) => {
      const next = nextRun(t.schedule, now);
      return {
        ...t,
        nextRunAt: next ? iso(next.getTime()) : '',
        lastRunSummary: summarizeRun(t.lastRun),
      };
    });
  let usReady = false;
  try {
    usReady = await userScriptsReady();
  } catch {
    usReady = false;
  }
  return {
    ok: true,
    tasks: withInfo,
    settings,
    logs: logs.slice(0, 60),
    recording,
    running: running || (runState && runState.taskId ? runState : null),
    env: {
      userScripts: usReady,
      chromeVersion: Number((navigator.userAgent.match(/Chrome\/(\d+)/) || [])[1] || 0),
      id: chrome.runtime.id,
      version: chrome.runtime.getManifest().version,
      bridge: await bridgeStatus(),
    },
  };
}

async function handleMessage(msg, sender) {
  const type = msg && msg.type;

  if (type === 'wat:getState') return getState();

  if (type === 'wat:saveTask') {
    const tasks = await getTasks();
    const incoming = normalizeTask(msg.task || {}, { keepId: true });
    const idx = tasks.findIndex((t) => t.id === incoming.id);
    if (idx >= 0) tasks[idx] = { ...tasks[idx], ...incoming, id: tasks[idx].id, createdAt: tasks[idx].createdAt };
    else tasks.push({ ...incoming, order: tasks.length + 1 });
    await saveTasks(tasks);
    return { ok: true, task: tasks.find((t) => t.id === incoming.id) };
  }

  if (type === 'wat:deleteTask') {
    const tasks = (await getTasks()).filter((t) => t.id !== msg.id);
    await saveTasks(tasks);
    return { ok: true };
  }

  if (type === 'wat:reorderTask') {
    const tasks = (await getTasks()).sort((a, b) => (a.order || 0) - (b.order || 0));
    const idx = tasks.findIndex((t) => t.id === msg.id);
    const next = idx + (msg.dir === 'up' ? -1 : 1);
    if (idx < 0 || next < 0 || next >= tasks.length) return { ok: true };
    [tasks[idx], tasks[next]] = [tasks[next], tasks[idx]];
    tasks.forEach((t, i) => {
      t.order = i + 1;
    });
    await saveTasks(tasks);
    return { ok: true };
  }

  if (type === 'wat:runNow') {
    const tasks = await getTasks();
    const task = tasks.find((t) => t.id === msg.id);
    if (!task) return { ok: false, error: '작업을 찾을 수 없습니다' };
    runTask(task.id, 'manual').catch(() => {});
    return { ok: true, started: true };
  }

  if (type === 'wat:stopRun') {
    if (!running) return { ok: false, error: '실행 중인 작업이 없습니다' };
    stopRequested = true;
    return { ok: true };
  }

  if (type === 'wat:saveSettings') {
    const settings = { ...(await getSettings()), ...(msg.settings || {}) };
    settings.graceMinutes = toInt(settings.graceMinutes, 15, 0, 720);
    settings.keepLogs = toInt(settings.keepLogs, 500, 20, 5000);
    settings.notify = Boolean(settings.notify);
    settings.closeTabAfterRun = Boolean(settings.closeTabAfterRun);
    const bridge = normalizeBridge(settings);
    settings.bridgeEnabled = bridge.enabled;
    settings.bridgePort = bridge.port;
    await setKey('settings', settings);
    // 브리지를 꺼다/켜면 오프스크린 문서도 함께 정리한다.
    if (settings.bridgeEnabled) ensureOffscreen().catch(() => {});
    else closeOffscreen().catch(() => {});
    return { ok: true, settings };
  }

  if (type === 'wat:clearLogs') {
    await setKey('logs', []);
    return { ok: true };
  }

  if (type === 'wat:importTasks') {
    const parsed = parseImport(msg.text);
    const tasks = await getTasks();
    let added = 0;
    for (const task of parsed.tasks) {
      tasks.push({ ...task, order: tasks.length + 1 });
      added += 1;
    }
    await saveTasks(tasks);
    return { ok: true, added, names: parsed.tasks.map((t) => t.name) };
  }

  if (type === 'wat:exportTasks') {
    const tasks = await getTasks();
    const data = buildExport(tasks, { note: 'WonyAutoExtension 내보내기 (비밀 토큰 포함 가능 · 공유 주의)' });
    return { ok: true, text: JSON.stringify(data, null, 2), count: tasks.length };
  }

  if (type === 'wat:startRecording') return { ok: true, recording: await startRecording(msg) };
  if (type === 'wat:stopRecording') return { ok: true, ...(await stopRecording({ save: msg.save !== false })) };
  if (type === 'wat:getRecording') {
    const recording = await getKey('recording', null);
    return { ok: true, recording };
  }
  if (type === 'wat:recordStep') {
    const res = await addRecordedStep(msg.step);
    return res;
  }
  if (type === 'wat:recordAction') {
    const done = await stopRecording({ save: msg.action === 'save' });
    return { ok: true, ...done };
  }
  if (type === 'wat:recordNav') {
    const recording = await getKey('recording', null);
    if (!recording || !recording.active) return { ok: false };
    if (!sender || !sender.tab || sender.tab.id !== recording.tabId) return { ok: false };
    if (sender.frameId !== 0) return { ok: false };
    const url = String(msg.url || '');
    if (!isHttpUrl(url)) return { ok: false };
    const steps = recording.steps || [];
    const last = steps[steps.length - 1];
    if (last && last.type === 'goto' && last.url === url) return { ok: true };
    // 녹화를 시작한 페이지를 처음 여는 것은 '이동' 단계로 기록하지 않는다.
    if (!steps.length && tabMatches(url, recording.startUrl)) return { ok: true };
    steps.push({ type: 'goto', url, description: '페이지 이동' });
    await setKey('recording', { ...recording, steps });
    broadcast({ type: 'wat:recordingStep', count: steps.length, step: steps[steps.length - 1] }).catch(() => {});
    return { ok: true };
  }

  if (type === 'wat:ping') return { ok: true, time: Date.now() };

  if (type === 'wat:listBookmarks') {
    const list = await allBookmarks();
    return { ok: true, items: list, total: list.length };
  }

  if (type === 'wat:runBookmarkNow') {
    if (running) return { ok: false, error: '이미 작업이 실행 중입니다: ' + running.taskName };
    try {
      const outcome = await runBookmark(
        { title: msg.title, id: msg.id, url: msg.url, waitDoneMs: msg.waitDoneMs },
        (line) => broadcast({ type: 'wat:runProgress', taskId: '', line }),
      );
      return { ok: outcome.status !== 'error', ...outcome };
    } catch (error) {
      return { ok: false, error: String((error && error.message) || error) };
    }
  }

  if (type === 'wat:bridgeCommand') return { ok: true, result: await runBridgeCommand(msg.command) };
  if (type === 'wat:bridgeStatus') return { ok: true, bridge: await bridgeStatus() };
  if (type === 'wat:bridgeSettings') {
    const settings = await getSettings();
    return {
      ok: true,
      settings: { bridgeEnabled: settings.bridgeEnabled, bridgePort: settings.bridgePort },
      id: chrome.runtime.id,
      version: chrome.runtime.getManifest().version,
    };
  }
  if (type === 'wat:bridgeState') {
    const patch = msg.patch && typeof msg.patch === 'object' ? msg.patch : {};
    try {
      await setKey('bridgeState', { ...(await getKey('bridgeState', {})), ...patch });
      return { ok: true };
    } catch (error) {
      return { ok: false, error: String((error && error.message) || error) };
    }
  }
  if (type === 'wat:bridgeEnsure') {
    const ok = await ensureOffscreen();
    return { ok, bridge: await bridgeStatus() };
  }

  return { ok: false, error: '알 수 없는 요청: ' + type };
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  handleMessage(msg, sender)
    .then((res) => sendResponse(res))
    .catch((e) => sendResponse({ ok: false, error: String((e && e.message) || e) }));
  return true;
});

/* ------------------------------------------------------------------ 수명주기 */

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === TICK_ALARM) tick().catch(() => {});
  if (alarm.name === BRIDGE_ALARM) ensureOffscreen().catch(() => {});
});

chrome.runtime.onInstalled.addListener(async () => {
  await ensureAlarm();
  const settings = await getSettings();
  await setKey('settings', settings);
  await recoverStaleRun();
  await ensureOffscreen().catch(() => {});
});

chrome.runtime.onStartup.addListener(() => {
  ensureAlarm().catch(() => {});
  recoverStaleRun().catch(() => {});
  ensureOffscreen().catch(() => {});
});

// 오프스크린 문서가 살아 있는 동안 서비스워커도 깨어 있도록(긴 작업 대비) 포트를 받아 둔다.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'wat:bridge-keepalive') return;
  port.onMessage.addListener(() => {
    lastActivity = Date.now();
    try {
      port.postMessage({ ok: true });
    } catch {
      /* noop */
    }
  });
});

// 명령 실행 중 내려받은 파일을 모아 결과에 담는다.
chrome.downloads.onCreated.addListener((item) => {
  if (!downloadWatch || !item || item.id === undefined) return;
  downloadWatch.pending.add(item.id);
});

chrome.downloads.onChanged.addListener((delta) => {
  if (!downloadWatch || !delta || !delta.state) return;
  if (delta.state.current === 'complete') {
    downloadWatch.pending.delete(delta.id);
    try {
      chrome.downloads.search({ id: delta.id }, (items) => {
        const file = (items || [])[0];
        if (file && file.filename && downloadWatch) downloadWatch.files.push(file.filename);
      });
    } catch {
      /* noop */
    }
  } else if (delta.state.current === 'interrupted') {
    downloadWatch.pending.delete(delta.id);
  }
});

/**
 * 브라우저/서비스워커가 실행 도중 내려가면 완료 기록이 남지 않는다.
 * 다시 시작했을 때 오래된 '실행 중' 표시가 남아 있으면 중단된 것으로 정리하고 기록한다.
 */
async function recoverStaleRun() {
  const state = await getKey('runState', null);
  if (!state || !state.startedAt) return;
  const age = Date.now() - state.startedAt;
  const limit = (7200 + 3600 + 600) * 1000; // 최대 작업 시간 + 여유
  if (age < limit) return;
  await pushLog({
    id: 'r' + Date.now().toString(36),
    at: iso(),
    taskId: state.taskId || '',
    taskName: state.taskName || '작업',
    trigger: 'system',
    status: 'error',
    message: '브라우저나 확장이 다시 시작되어 실행이 중단되었습니다(결과 없음).',
    durationSec: Math.round(age / 1000),
    lines: ['[중단] 실행 중 브라우저 또는 확장이 종료되어 완료 신호를 받지 못했습니다.'],
  });
  await setKey('runState', null);
  await chrome.action.setBadgeText({ text: '' }).catch(() => {});
}

chrome.downloads.onDeterminingFilename.addListener((item, suggest) => {
  if (!downloadTaskName) {
    suggest();
    return;
  }
  try {
    suggest({ filename: downloadPath(downloadTaskName, item.filename), conflictAction: 'uniquify' });
  } catch {
    suggest();
  }
});

ensureAlarm().catch(() => {});
