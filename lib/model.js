/**
 * 작업(Task) 모델 · 순수 로직.
 * 확장프로그램 서비스워커와 Node 테스트가 함께 사용한다. chrome API 를 쓰지 않는다.
 *
 * 작업 JSON 형식은 기존 WonyAutoRunner(데스크톱판) 및
 * `downloads/kakao-backup-preset.json` 과 100% 호환을 목표로 한다.
 */

export const APP_NAME = 'WonyAutoRunner';
export const EXPORT_FORMAT = 'wony-auto-runner/tasks';
export const EXPORT_VERSION = 1;

export const STEP_TYPES = [
  'goto',
  'click',
  'fill',
  'press',
  'select',
  'wait',
  'waitFor',
  'scroll',
  'screenshot',
  'wait_for_login',
  // v2: 이름으로 북마크를 찾아 실행(북마클릿)하거나 그 주소로 이동한다.
  'run_bookmark',
];

export const TASK_KEYS = [
  'id', 'name', 'note', 'startUrl', 'mode', 'script', 'waitFor',
  'timeoutSeconds', 'settleSeconds', 'steps', 'windowMode', 'waitForLogin',
  'loginUrl', 'loginSelector', 'loginTimeoutMin', 'schedule', 'downloadDir',
  'enabled', 'createdAt', 'updatedAt', 'lastRun', 'lastSlot', 'order',
  // 확장프로그램 전용 옵션(기존 앱은 모르는 키라 무시하므로 형식 호환에 영향 없음)
  'useActiveTab', 'closeAfterRun', 'keepCurrentPage',
];

export const DEFAULT_SETTINGS = {
  graceMinutes: 15,
  notify: true,
  keepLogs: 500,
  closeTabAfterRun: false,
  defaultWorld: 'main',
  // v2: PC 프로그램(WonyAutoRunner.exe) 로컬 브리지
  bridgeEnabled: true,
  bridgePort: 17891,
};

export function newId() {
  const bytes = new Uint8Array(4);
  if (globalThis.crypto && globalThis.crypto.getRandomValues) {
    globalThis.crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < 4; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  return 't' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function iso(ms = Date.now()) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

export function toInt(value, fallback, low, high) {
  const n = Number.parseInt(String(value ?? '').replace(/[^0-9-]/g, ''), 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(low, Math.min(high, n));
}

export function parseHHMM(value, fallback = [9, 0]) {
  if (typeof value !== 'string' || !value.includes(':')) return fallback;
  const [h, m] = value.split(':');
  const hour = Number.parseInt(h, 10);
  const minute = Number.parseInt(m, 10);
  if (!Number.isFinite(hour) || !Number.isFinite(minute)) return fallback;
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) return fallback;
  return [hour, minute];
}

export function normalizeSchedule(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  let type = String(src.type || 'manual');
  if (!['manual', 'daily', 'weekly', 'monthly'].includes(type)) type = 'manual';
  const [hour, minute] = parseHHMM(src.time, [9, 0]);
  const out = { type, time: `${String(hour).padStart(2, '0')}:${String(minute).padStart(2, '0')}` };
  if (type === 'weekly') {
    const rawDays = Array.isArray(src.days) ? src.days : [0, 1, 2, 3, 4];
    const days = [];
    for (const item of rawDays) {
      const n = Number(item);
      if (Number.isInteger(n) && n >= 0 && n <= 6 && !days.includes(n)) days.push(n);
    }
    out.days = days.length ? days.sort((a, b) => a - b) : [0, 1, 2, 3, 4];
  }
  if (type === 'monthly') {
    out.day = toInt(src.day ?? 1, 1, 1, 31);
  }
  return out;
}

export const WEEKDAYS = ['월', '화', '수', '목', '금', '토', '일'];

export function describeSchedule(raw) {
  const s = normalizeSchedule(raw);
  if (s.type === 'daily') return `매일 ${s.time}`;
  if (s.type === 'weekly') return `매주 ${s.days.map((d) => WEEKDAYS[d]).join('·')} ${s.time}`;
  if (s.type === 'monthly') return `매월 ${s.day}일 ${s.time}`;
  return '수동 실행';
}

export function normalizeStep(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const type = String(raw.type || raw.action || '').trim();
  if (!STEP_TYPES.includes(type)) return null;
  const step = { type, description: String(raw.description || '').slice(0, 200) };
  if (['click', 'fill', 'press', 'select', 'waitFor', 'scroll', 'wait_for_login'].includes(type)) {
    step.selector = String(raw.selector || '').trim();
  }
  if (type === 'goto' || type === 'wait_for_login') step.url = String(raw.url || '').trim();
  if (raw.frameUrl) step.frameUrl = String(raw.frameUrl).slice(0, 1000);
  if (raw.frameSelector) step.frameSelector = String(raw.frameSelector).slice(0, 500);
  if (type === 'wait_for_login') {
    step.timeoutMs = toInt(raw.timeoutMs ?? 600000, 600000, 30000, 3600000);
    step.message = String(raw.message || '').slice(0, 200);
  }
  if (type === 'fill' || type === 'select') {
    step.value = String(raw.value ?? '');
    if (raw.secret) step.secret = true;
  }
  if (type === 'run_bookmark') {
    // title: 북마크 이름, url: (선택) 실행/이동할 페이지 주소, waitDoneMs: 완료 신호를 기다릴 시간
    step.title = String(raw.title || raw.bookmarkTitle || '').trim().slice(0, 200);
    step.url = String(raw.url || '').trim();
    step.waitDoneMs = toInt(raw.waitDoneMs ?? 0, 0, 0, 900000);
  }
  if (type === 'press') step.key = String(raw.key || 'Enter');
  if (type === 'wait' || type === 'scroll') step.ms = toInt(raw.ms ?? 1000, 1000, 0, 600000);
  if (type === 'scroll') step.amount = toInt(raw.amount ?? 600, 600, -20000, 20000);
  if (raw.pauseAfterMs) step.pauseAfterMs = toInt(raw.pauseAfterMs, 0, 0, 60000);
  if (raw.timeoutMs && type !== 'wait_for_login') step.timeoutMs = toInt(raw.timeoutMs, 30000, 1000, 300000);
  if (raw.enabled === false) step.enabled = false;
  return step;
}

export function normalizeSteps(raw) {
  if (!Array.isArray(raw)) return [];
  const steps = [];
  for (const item of raw) {
    const step = normalizeStep(item);
    if (step) steps.push(step);
  }
  return steps;
}

export function blankTask() {
  return {
    id: '',
    name: '',
    note: '',
    startUrl: '',
    mode: 'script',
    script: '',
    waitFor: '',
    timeoutSeconds: 600,
    settleSeconds: 20,
    steps: [],
    windowMode: 'visible',
    waitForLogin: false,
    loginUrl: '',
    loginSelector: '',
    loginTimeoutMin: 10,
    schedule: { type: 'manual', time: '09:00' },
    downloadDir: '',
    enabled: true,
    createdAt: '',
    updatedAt: '',
    lastRun: null,
    lastSlot: '',
    order: 0,
    useActiveTab: false,
    closeAfterRun: false,
    keepCurrentPage: false,
  };
}

/** 원본(가져온 JSON·저장된 값)을 표준 작업 객체로 만든다. */
export function normalizeTask(raw, { keepId = true, touch = true } = {}) {
  const task = blankTask();
  const src = raw && typeof raw === 'object' ? raw : {};
  for (const key of TASK_KEYS) {
    if (src[key] !== undefined && key !== 'id') task[key] = src[key];
  }
  task.name = String(src.name || '').trim().slice(0, 80) || '이름 없는 작업';
  task.note = String(src.note || '').trim().slice(0, 500);
  task.startUrl = String(src.startUrl || '').trim();
  task.mode = src.mode === 'steps' ? 'steps' : 'script';
  task.script = String(src.script || '');
  if (task.script.trim().toLowerCase().startsWith('javascript:')) {
    task.script = task.script.trim().slice('javascript:'.length);
  }
  task.waitFor = String(src.waitFor || '').trim();
  task.timeoutSeconds = toInt(src.timeoutSeconds ?? 600, 600, 10, 7200);
  task.settleSeconds = toInt(src.settleSeconds ?? 20, 20, 0, 600);
  task.windowMode = src.windowMode === 'background' ? 'background' : 'visible';
  task.waitForLogin = Boolean(src.waitForLogin);
  task.loginUrl = String(src.loginUrl || '').trim();
  task.loginSelector = String(src.loginSelector || '').trim();
  task.loginTimeoutMin = toInt(src.loginTimeoutMin ?? 10, 10, 1, 60);
  task.downloadDir = String(src.downloadDir || '').trim();
  task.enabled = src.enabled === undefined ? true : Boolean(src.enabled);
  task.schedule = normalizeSchedule(src.schedule);
  task.steps = normalizeSteps(src.steps);
  task.order = toInt(src.order ?? 0, 0, 0, 100000);
  task.useActiveTab = Boolean(src.useActiveTab);
  task.closeAfterRun = Boolean(src.closeAfterRun);
  task.keepCurrentPage = Boolean(src.keepCurrentPage);
  task.id = keepId && src.id ? String(src.id) : newId();
  task.createdAt = src.createdAt ? String(src.createdAt) : iso();
  task.updatedAt = touch ? iso() : String(src.updatedAt || task.createdAt);
  task.lastRun = src.lastRun && typeof src.lastRun === 'object' ? src.lastRun : null;
  task.lastSlot = String(src.lastSlot || '');
  return task;
}

/** 내보내기: 기존 앱과 같은 모양으로 직렬화한다(불필요한 내부 필드는 빼고). */
export function exportTask(task) {
  const t = normalizeTask(task);
  return {
    name: t.name,
    note: t.note,
    startUrl: t.startUrl,
    mode: t.mode,
    script: t.script,
    waitFor: t.waitFor,
    timeoutSeconds: t.timeoutSeconds,
    settleSeconds: t.settleSeconds,
    steps: t.steps,
    windowMode: t.windowMode,
    waitForLogin: t.waitForLogin,
    loginUrl: t.loginUrl,
    loginSelector: t.loginSelector,
    loginTimeoutMin: t.loginTimeoutMin,
    schedule: t.schedule,
    downloadDir: t.downloadDir,
    enabled: t.enabled,
    useActiveTab: t.useActiveTab,
    closeAfterRun: t.closeAfterRun,
    keepCurrentPage: t.keepCurrentPage,
  };
}

export function buildExport(tasks, { note = 'WonyAutoExtension 내보내기' } = {}) {
  return {
    app: APP_NAME,
    format: EXPORT_FORMAT,
    version: EXPORT_VERSION,
    exportedAt: iso(),
    note,
    tasks: (tasks || []).map(exportTask),
  };
}

/**
 * 가져오기 텍스트 해석.
 * - { format, tasks:[...] }  (이 확장/기존 앱 내보내기)
 * - { tasks:[...] }          (format 없이)
 * - [ {...}, {...} ]         (배열)
 * - {...}                    (단일 작업)
 * @returns {{tasks: object[], note: string, format: string}} 
 */
export function parseImport(text) {
  let data;
  try {
    data = JSON.parse(String(text || '').trim());
  } catch (error) {
    throw new Error('JSON 형식이 아닙니다: ' + error.message);
  }
  let list = [];
  let note = '';
  let format = '';
  if (Array.isArray(data)) {
    list = data;
  } else if (data && typeof data === 'object') {
    format = String(data.format || '');
    note = String(data.note || '');
    if (Array.isArray(data.tasks)) list = data.tasks;
    else if (data.startUrl || data.script || data.steps) list = [data];
  }
  if (!Array.isArray(list) || list.length === 0) {
    throw new Error('가져올 작업을 찾지 못했습니다. tasks 배열 또는 단일 작업 JSON 이어야 합니다.');
  }
  const tasks = list.filter((item) => item && typeof item === 'object').map((item) => normalizeTask(item, { keepId: false }));
  if (!tasks.length) throw new Error('유효한 작업이 없습니다.');
  return { tasks, note, format };
}

export function summarizeRun(run) {
  if (!run) return '실행 기록 없음';
  const at = run.at ? String(run.at).replace('T', ' ').slice(0, 16) : '';
  return `${at} · ${statusLabel(run.status)}`;
}

export function statusLabel(status) {
  return {
    success: '완료',
    warning: '확인 필요',
    error: '오류',
    stopped: '중지',
    timeout: '시간 초과',
    running: '실행 중',
    skipped: '건너뜀',
  }[status] || '대기';
}
