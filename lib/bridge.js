/**
 * PC 프로그램(WonyAutoRunner.exe) 로컬 브리지 프로토콜 · 순수 로직.
 *
 * 흐름
 *  1) 오프스크린 문서가 `http://127.0.0.1:<포트>/api/bridge/next` 를 길게 기다리며 묻는다(폴링).
 *  2) PC 쪽이 명령(`command`)을 내려보내면 확장이 현재 탭에서 실행한다.
 *  3) 결과를 `/api/bridge/result` 로 돌려보낸다(다운로드 완료 파일 포함).
 *
 * 이 파일은 fetch 만 쓰고 chrome API 는 쓰지 않는다(Node 테스트용).
 */

export const BRIDGE_DEFAULT_PORT = 17891;
export const BRIDGE_ACTIONS = [
  'ping',
  'open_url_current_browser',
  'run_bookmark',
  'run_web_steps',
  'wait_for_login',
  'list_bookmarks',
  'get_status',
];

/** 설정에서 브리지 값만 안전하게 꺼낸다. */
export function normalizeBridge(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const enabledRaw = src.bridgeEnabled !== undefined ? src.bridgeEnabled : src.enabled;
  const enabled = enabledRaw === undefined ? true : Boolean(enabledRaw);
  const portNumber = Number.parseInt(String(src.bridgePort ?? src.port ?? BRIDGE_DEFAULT_PORT), 10);
  const port = Number.isFinite(portNumber) && portNumber >= 1024 && portNumber <= 65535 ? portNumber : BRIDGE_DEFAULT_PORT;
  return { enabled, port };
}

export function bridgeBase(port) {
  const value = Number.parseInt(String(port || BRIDGE_DEFAULT_PORT), 10);
  const safe = Number.isFinite(value) && value > 0 ? value : BRIDGE_DEFAULT_PORT;
  return `http://127.0.0.1:${safe}`;
}

/** 명령 한 건이 우리가 아는 모양인지 확인한다. */
export function validateCommand(command) {
  if (!command || typeof command !== 'object') return { ok: false, error: '명령이 비어 있습니다' };
  const action = String(command.action || '').trim();
  if (!BRIDGE_ACTIONS.includes(action)) return { ok: false, error: '알 수 없는 명령: ' + action };
  if (!command.id) return { ok: false, error: '명령 id 가 없습니다' };
  if (action === 'open_url_current_browser') {
    const url = String((command.params || {}).url || '');
    if (!/^https?:\/\//i.test(url)) return { ok: false, error: 'http/https 주소가 아닙니다: ' + url };
  }
  if (action === 'run_bookmark') {
    const p = command.params || {};
    if (!String(p.title || p.id || '').trim()) return { ok: false, error: '북마크 이름이 없습니다' };
  }
  if (action === 'run_web_steps') {
    const p = command.params || {};
    if (!Array.isArray(p.steps) || !p.steps.length) return { ok: false, error: '실행할 웹 단계가 없습니다' };
  }
  return { ok: true, action };
}

/** 결과를 브리지가 읽는 모양으로 맞춘다. */
export function makeResult(commandId, input) {
  const src = input && typeof input === 'object' ? input : {};
  const status = ['success', 'warning', 'error', 'stopped', 'timeout'].includes(String(src.status))
    ? String(src.status)
    : src.ok === false
      ? 'error'
      : 'success';
  return {
    id: String(commandId || src.id || ''),
    status,
    message: String(src.message || ''),
    detail: String(src.detail || '').slice(0, 6000),
    url: String(src.url || ''),
    downloads: Array.isArray(src.downloads) ? src.downloads.map(String).slice(0, 50) : [],
    data: src.data && typeof src.data === 'object' ? src.data : {},
    at: new Date().toISOString(),
  };
}

async function request(base, path, { method = 'GET', body, timeoutMs = 30000 } = {}) {
  const controller = typeof AbortController === 'function' ? new AbortController() : null;
  const timer = controller ? setTimeout(() => controller.abort(), timeoutMs) : null;
  try {
    const init = { method, cache: 'no-store' };
    if (body !== undefined) {
      init.headers = { 'Content-Type': 'application/json' };
      init.body = JSON.stringify(body);
    }
    if (controller) init.signal = controller.signal;
    const res = await fetch(base + path, init);
    let data = null;
    try {
      data = await res.json();
    } catch {
      data = null;
    }
    if (!res.ok) {
      return { ...(data || {}), ok: false, error: (data && (data.message || data.error)) || 'HTTP ' + res.status };
    }
    return data || { ok: true };
  } catch (error) {
    return { ok: false, error: String((error && error.message) || error) };
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** 오프스크린 문서가 쓰는 함수들. */
export function makeBridgeClient(base) {
  return {
    base,
    hello(meta) {
      return request(base, '/api/bridge/hello', { method: 'POST', body: meta, timeoutMs: 8000 });
    },
    next(waitSeconds = 25) {
      return request(base, `/api/bridge/next?wait=${Math.max(1, Math.min(60, waitSeconds))}`, {
        timeoutMs: (Math.max(1, Math.min(60, waitSeconds)) + 15) * 1000,
      });
    },
    result(payload) {
      return request(base, '/api/bridge/result', { method: 'POST', body: payload, timeoutMs: 10000 });
    },
    log(payload) {
      return request(base, '/api/bridge/log', { method: 'POST', body: payload, timeoutMs: 8000 });
    },
    ping() {
      return request(base, '/api/bridge/ping', { timeoutMs: 5000 });
    },
  };
}

/** 폴링 실패 시 쉬는 시간(점점 길게, 최대 20초). */
export function backoffDelay(failures) {
  const n = Math.max(0, Number(failures) || 0);
  return Math.min(20000, 3000 + n * 2000);
}
