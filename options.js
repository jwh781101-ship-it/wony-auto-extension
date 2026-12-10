import { describeSchedule, normalizeSchedule, statusLabel, WEEKDAYS } from './lib/model.js';

const $ = (sel) => document.querySelector(sel);
const $$ = (sel) => Array.from(document.querySelectorAll(sel));

let state = { tasks: [], settings: {}, logs: [], env: {}, recording: null };
let selectedId = null;
let draft = null;
let masked = false;

/* ------------------------------------------------------------------ utils */

function send(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (res) => {
      void chrome.runtime.lastError;
      resolve(res || { ok: false, error: '응답 없음' });
    });
  });
}

function el(tag, props = {}, children = []) {
  const node = document.createElement(tag);
  Object.assign(node, props);
  for (const child of [].concat(children)) {
    if (child) node.append(child);
  }
  return node;
}

function fmtWhen(isoText) {
  if (!isoText) return '';
  const d = new Date(isoText);
  if (Number.isNaN(d.getTime())) return String(isoText);
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function statusClass(status) {
  if (status === 'success') return 'badge-ok';
  if (status === 'warning') return 'badge-warn';
  if (status === 'error' || status === 'timeout') return 'badge-bad';
  if (status === 'stopped') return 'badge-muted';
  return 'badge-muted';
}

/* ------------------------------------------------------------------ tabs */

function showTab(name) {
  $$('.nav-item').forEach((b) => b.classList.toggle('active', b.dataset.tab === name));
  $$('.tab').forEach((s) => s.classList.toggle('active', s.id === 'tab-' + name));
  if (name === 'logs') renderLogs();
  if (name === 'settings') fillSettings();
}

$$('.nav-item').forEach((btn) => btn.addEventListener('click', () => {
  showTab(btn.dataset.tab);
  history.replaceState(null, '', '#' + btn.dataset.tab);
}));

/* ------------------------------------------------------------------ state */

async function loadState() {
  const res = await send({ type: 'wat:getState' });
  if (!res || !res.ok) {
    alert('확장 상태를 읽지 못했습니다. chrome://extensions 에서 새로고침해 주세요.');
    return;
  }
  state = res;
  renderEnv();
  renderTasks();
  if (selectedId && !state.tasks.some((t) => t.id === selectedId)) {
    selectedId = null;
    draft = null;
  }
}

function renderEnv() {
  const env = state.env || {};
  const box = $('#env-box');
  box.innerHTML = '';
  const us = env.userScripts
    ? '✅ 고급 실행 준비됨'
    : '⚪ 기본 실행 모드';
  box.textContent = us;
  $('#version-line').textContent = `v${env.version || '1.0.0'} · Chrome ${env.chromeVersion || '?'}`;
  const usBox = $('#us-status');
  if (usBox) {
    usBox.className = 'note-box ' + (env.userScripts ? 'info' : '');
    usBox.innerHTML = env.userScripts
      ? '<b>켜져 있습니다.</b> 코드 문자열을 브라우저가 직접 컴파일해 넣으므로, 보안 정책(CSP)이 강한 페이지에서도 북마클릿이 실행됩니다.'
      : '<b>꺼져 있습니다(기본값).</b> 대부분의 사이트에서는 그대로 실행되지만, 보안 정책(CSP)이 강한 페이지에서는 코드 실행이 막힐 수 있습니다.';
  }
  const diag = $('#diag');
  if (diag) {
    diag.textContent = [
      `확장 ID: ${env.id || '-'}`,
      `버전: ${env.version || '-'}`,
      `Chrome: ${env.chromeVersion || '?'}`,
      `고급 실행(userScripts): ${env.userScripts ? '사용 가능' : '사용 안 함'}`,
      `작업 수: ${(state.tasks || []).length}`,
      `기록 수: ${(state.logs || []).length}`,
    ].join('\n');
  }
}

/* ------------------------------------------------------------------ task list */

function renderTasks() {
  const list = $('#tasks');
  list.innerHTML = '';
  const tasks = state.tasks || [];
  $('#tasks-empty').classList.toggle('hidden', tasks.length > 0);

  for (const task of tasks) {
    const li = el('li', { className: (task.id === selectedId ? 'active ' : '') + (task.enabled ? '' : 'off') });
    const name = el('div', { className: 'ti-name' });
    name.append(el('span', { className: 'dots', textContent: task.name }));
    if (task.mode === 'steps') name.append(el('span', { className: 'badge badge-muted', textContent: '녹화' }));
    const meta = el('div', { className: 'ti-meta' });
    meta.append(el('span', { textContent: describeSchedule(task.schedule) }));
    if (task.lastRun && task.lastRun.status) {
      meta.append(el('span', { className: 'sep', textContent: '·' }));
      meta.append(el('span', { className: 'badge ' + statusClass(task.lastRun.status), textContent: statusLabel(task.lastRun.status) }));
    }
    li.append(name, meta);
    li.addEventListener('click', () => selectTask(task.id));
    list.append(li);
  }
}

function readForm() {
  if (!draft) return null;
  draft.name = $('#f-name').value.trim();
  draft.note = $('#f-note').value.trim();
  draft.startUrl = $('#f-startUrl').value.trim();
  draft.enabled = $('#f-enabled').checked;
  draft.script = $('#f-script').value;
  draft.timeoutSeconds = Number($('#f-timeoutSeconds').value) || 600;
  draft.settleSeconds = Number($('#f-settleSeconds').value) || 0;
  draft.waitFor = $('#f-waitFor').value.trim();
  draft.waitForLogin = $('#f-waitForLogin').checked;
  draft.loginUrl = $('#f-loginUrl').value.trim();
  draft.loginSelector = $('#f-loginSelector').value.trim();
  draft.loginTimeoutMin = Number($('#f-loginTimeoutMin').value) || 10;
  draft.useActiveTab = $('#f-useActiveTab').checked;
  draft.windowMode = $('#f-background').checked ? 'background' : 'visible';
  draft.closeAfterRun = $('#f-closeAfterRun').checked;
  draft.keepCurrentPage = $('#f-keepCurrentPage').checked;
  const time = $('#f-time').value || '09:00';
  if (draft.schedule.type === 'weekly') {
    draft.schedule.days = $$('#day-boxes input:checked').map((i) => Number(i.value));
    if (!draft.schedule.days.length) draft.schedule.days = [0];
  }
  if (draft.schedule.type === 'monthly') draft.schedule.day = Number($('#f-day').value) || 1;
  draft.schedule.time = time;
  return draft;
}

function selectTask(id, { force = false } = {}) {
  if (!force && draft && selectedId && draft.id === selectedId) {
    readForm();
  }
  const task = (state.tasks || []).find((t) => t.id === id);
  if (!task) return;
  selectedId = id;
  draft = JSON.parse(JSON.stringify(task));
  fillForm();
  renderTasks();
}

/* ------------------------------------------------------------------ editor */

function fillForm() {
  if (!draft) return;
  $('#editor-empty').classList.add('hidden');
  $('#editor-form').classList.remove('hidden');
  $('#f-name').value = draft.name || '';
  $('#f-note').value = draft.note || '';
  $('#f-startUrl').value = draft.startUrl || '';
  $('#f-enabled').checked = draft.enabled !== false;
  $('#f-script').value = draft.script || '';
  updateScriptLength();
  $('#f-timeoutSeconds').value = draft.timeoutSeconds ?? 600;
  $('#f-settleSeconds').value = draft.settleSeconds ?? 0;
  $('#f-waitFor').value = draft.waitFor || '';
  $('#f-waitForLogin').checked = Boolean(draft.waitForLogin);
  $('#f-loginUrl').value = draft.loginUrl || '';
  $('#f-loginSelector').value = draft.loginSelector || '';
  $('#f-loginTimeoutMin').value = draft.loginTimeoutMin ?? 10;
  $('#f-useActiveTab').checked = Boolean(draft.useActiveTab);
  $('#f-background').checked = draft.windowMode === 'background';
  $('#f-closeAfterRun').checked = Boolean(draft.closeAfterRun);
  $('#f-keepCurrentPage').checked = Boolean(draft.keepCurrentPage);
  $('#login-panel').classList.toggle('hidden', !draft.waitForLogin);

  setMode(draft.mode === 'steps' ? 'steps' : 'script');
  renderSteps();
  fillSchedule(draft.schedule || { type: 'manual', time: '09:00' });
  $('#save-status').textContent = '';
}

function setMode(mode) {
  if (!draft) return;
  draft.mode = mode;
  $$('.seg-btn[data-mode]').forEach((b) => b.classList.toggle('active', b.dataset.mode === mode));
  $('#mode-script').classList.toggle('hidden', mode !== 'script');
  $('#mode-steps').classList.toggle('hidden', mode !== 'steps');
}

function updateScriptLength() {
  const len = ($('#f-script').value || '').length;
  $('#script-length').textContent = len ? `${len.toLocaleString()}자` : '';
}

function renderSteps() {
  const body = $('#steps-body');
  body.innerHTML = '';
  const steps = (draft && draft.steps) || [];
  $('#steps-empty').classList.toggle('hidden', steps.length > 0);
  steps.forEach((step, index) => {
    const tr = el('tr');
    tr.append(el('td', { textContent: String(index + 1) }));
    const typeCell = el('td');
    typeCell.append(el('span', { className: 'step-type', textContent: step.type }));
    tr.append(typeCell);
    tr.append(el('td', { className: 'sel', textContent: step.description || step.selector || step.url || '' }));
    tr.append(el('td', { className: 'sel', textContent: step.secret ? '••••••' : (step.value || step.key || (step.ms ? step.ms + 'ms' : '')) }));
    const actions = el('td');
    const wrap = el('div', { className: 'step-actions' });
    const up = el('button', { type: 'button', className: 'btn tiny', textContent: '↑', title: '위로' });
    up.addEventListener('click', () => moveStep(index, -1));
    const down = el('button', { type: 'button', className: 'btn tiny', textContent: '↓', title: '아래로' });
    down.addEventListener('click', () => moveStep(index, 1));
    const del = el('button', { type: 'button', className: 'btn tiny btn-danger', textContent: '✕', title: '삭제' });
    del.addEventListener('click', () => {
      draft.steps.splice(index, 1);
      renderSteps();
    });
    wrap.append(up, down, del);
    actions.append(wrap);
    tr.append(actions);
    body.append(tr);
  });
}

function moveStep(index, dir) {
  if (!draft) return;
  const next = index + dir;
  if (next < 0 || next >= draft.steps.length) return;
  [draft.steps[index], draft.steps[next]] = [draft.steps[next], draft.steps[index]];
  renderSteps();
}

function fillSchedule(schedule) {
  const s = normalizeSchedule(schedule);
  draft.schedule = s;
  $$('.seg-btn[data-sched]').forEach((b) => b.classList.toggle('active', b.dataset.sched === s.type));
  $('#f-time').value = s.time || '09:00';
  const dayBoxes = $('#day-boxes');
  dayBoxes.innerHTML = '';
  WEEKDAYS.forEach((label, idx) => {
    const wrap = el('label');
    const input = el('input', { type: 'checkbox', value: String(idx) });
    input.checked = (s.days || []).includes(idx);
    input.addEventListener('change', () => {
      readForm();
      updateScheduleHint();
    });
    wrap.append(input, document.createTextNode(label));
    dayBoxes.append(wrap);
  });
  $('#weekly-panel').classList.toggle('hidden', s.type !== 'weekly');
  $('#monthly-panel').classList.toggle('hidden', s.type !== 'monthly');
  $('#f-day').value = s.day || 1;
  updateScheduleHint();
}

function updateScheduleHint() {
  const s = draft ? draft.schedule : { type: 'manual', time: '09:00' };
  const hint = $('#schedule-hint');
  if (s.type === 'manual') hint.textContent = '수동 실행만 합니다(팝업의 ▶ 또는 [지금 실행]).';
  else hint.textContent = `${describeSchedule(s)} 자동 실행 · 브라우저가 켜져 있어야 합니다.`;
}

$$('.seg-btn[data-mode]').forEach((btn) => btn.addEventListener('click', () => setMode(btn.dataset.mode)));
$$('.seg-btn[data-sched]').forEach((btn) => btn.addEventListener('click', () => {
  readForm();
  draft.schedule = { ...draft.schedule, type: btn.dataset.sched };
  fillSchedule(draft.schedule);
}));
$('#f-time').addEventListener('change', () => {
  readForm();
  updateScheduleHint();
});
$('#f-waitForLogin').addEventListener('change', () => {
  $('#login-panel').classList.toggle('hidden', !$('#f-waitForLogin').checked);
});
$('#f-script').addEventListener('input', updateScriptLength);
$('#f-mask-script').addEventListener('change', () => {
  masked = $('#f-mask-script').checked;
  $('#f-script').classList.toggle('masked', masked);
});

/* ------------------------------------------------------------------ save / run */

async function persist({ silent = false } = {}) {
  readForm();
  if (!draft) return null;
  if (!draft.name) draft.name = '이름 없는 작업';
  const res = await send({ type: 'wat:saveTask', task: draft });
  if (!res || !res.ok) {
    if (!silent) alert(res.error || '저장하지 못했습니다');
    return null;
  }
  if (!draft.id) draft.id = res.task.id;
  await loadState();
  selectedId = res.task.id;
  draft = JSON.parse(JSON.stringify(res.task));
  if (!silent) {
    $('#save-status').textContent = '저장했습니다 · ' + new Date().toLocaleTimeString('ko-KR');
    setTimeout(() => { $('#save-status').textContent = ''; }, 3000);
  }
  return res.task;
}

$('#editor-form').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  await persist();
});

$('#new-task').addEventListener('click', async () => {
  const res = await send({
    type: 'wat:saveTask',
    task: { name: '새 작업', startUrl: '', mode: 'script', schedule: { type: 'manual', time: '09:00' }, settleSeconds: 3 },
  });
  if (!res || !res.ok) return alert(res.error || '작업을 만들지 못했습니다');
  await loadState();
  selectTask(res.task.id, { force: true });
  $('#f-name').focus();
  $('#f-name').select();
});

$('#run-btn').addEventListener('click', async () => {
  const task = await persist({ silent: true });
  if (!task) return;
  const res = await send({ type: 'wat:runNow', id: task.id });
  if (!res || !res.ok) return alert(res.error || '실행을 시작하지 못했습니다');
  showTab('logs');
});

$('#dup-btn').addEventListener('click', async () => {
  readForm();
  if (!draft) return;
  const copy = { ...JSON.parse(JSON.stringify(draft)), id: '', name: draft.name + ' (복사)', steps: draft.steps };
  delete copy.id;
  const res = await send({ type: 'wat:saveTask', task: copy });
  if (!res || !res.ok) return alert(res.error || '복제하지 못했습니다');
  await loadState();
  selectTask(res.task.id, { force: true });
});

$('#delete-btn').addEventListener('click', async () => {
  if (!draft || !draft.id) return;
  if (!confirm(`'${draft.name}' 작업을 삭제할까요? 되돌릴 수 없습니다.`)) return;
  await send({ type: 'wat:deleteTask', id: draft.id });
  selectedId = null;
  draft = null;
  $('#editor-form').classList.add('hidden');
  $('#editor-empty').classList.remove('hidden');
  await loadState();
});

/* ------------------------------------------------------------------ recording */

function setRecordingUi(recording) {
  const active = Boolean(recording && recording.active);
  $('#record-btn').classList.toggle('hidden', active);
  $('#record-stop-btn').classList.toggle('hidden', !active);
  if (active) {
    $('#record-status').textContent = `녹화 중 · ${(recording.steps || []).length}단계 — 브라우저 화면에서 클릭·입력하세요`;
  } else {
    $('#record-status').textContent = '';
  }
}

$('#record-btn').addEventListener('click', async () => {
  if (!draft) return;
  const task = await persist({ silent: true });
  if (!task) return;
  if (!task.startUrl) return alert('시작 URL을 먼저 입력해 주세요.');
  const res = await send({ type: 'wat:startRecording', taskId: task.id, startUrl: task.startUrl });
  if (!res || !res.ok) return alert(res.error || '녹화를 시작하지 못했습니다');
  setRecordingUi(res.recording);
});

$('#record-stop-btn').addEventListener('click', async () => {
  const res = await send({ type: 'wat:stopRecording', save: true });
  setRecordingUi(null);
  await loadState();
  if (draft && res.steps) {
    draft.steps = res.steps;
    renderSteps();
  }
  if (!res.steps || !res.steps.length) $('#record-status').textContent = '기록된 단계가 없습니다.';
});

/* ------------------------------------------------------------------ logs */

function renderLogs() {
  const box = $('#logs');
  box.innerHTML = '';
  const logs = state.logs || [];
  $('#logs-empty').classList.toggle('hidden', logs.length > 0);
  for (const entry of logs) {
    const item = el('div', { className: 'log-item' });
    const head = el('div', { className: 'log-head' });
    head.append(el('span', { className: 'log-when', textContent: String(entry.at || '').replace('T', ' ').slice(5, 16) }));
    head.append(el('span', { className: 'badge ' + statusClass(entry.status), textContent: statusLabel(entry.status) }));
    head.append(el('span', { className: 'log-name', textContent: entry.taskName || '' }));
    head.append(el('span', { className: 'log-msg', textContent: entry.message || '' }));
    head.append(el('span', { className: 'muted', textContent: entry.durationSec ? entry.durationSec + '초' : '' }));
    const lines = el('div', { className: 'log-lines hidden', textContent: (entry.lines || []).join('\n') || '(로그 본문 없음)' });
    head.addEventListener('click', () => lines.classList.toggle('hidden'));
    item.append(head, lines);
    box.append(item);
  }
}

$('#refresh-logs').addEventListener('click', async () => {
  await loadState();
  renderLogs();
});
$('#clear-logs').addEventListener('click', async () => {
  if (!confirm('실행 기록을 모두 지울까요?')) return;
  await send({ type: 'wat:clearLogs' });
  await loadState();
  renderLogs();
});

/* ------------------------------------------------------------------ transfer */

$('#import-file').addEventListener('change', async (ev) => {
  const file = ev.target.files && ev.target.files[0];
  if (!file) return;
  const text = await file.text();
  $('#import-text').value = text;
  $('#import-result').classList.add('hidden');
});

$('#import-text-btn').addEventListener('click', async () => {
  const text = $('#import-text').value.trim();
  if (!text) return alert('가져올 JSON 을 넣어 주세요.');
  const res = await send({ type: 'wat:importTasks', text });
  const box = $('#import-result');
  box.classList.remove('hidden');
  if (!res || !res.ok) {
    box.className = 'note-box bad';
    box.textContent = res.error || '가져오지 못했습니다';
    return;
  }
  box.className = 'note-box info';
  box.textContent = `작업 ${res.added}개를 가져왔습니다: ${res.names.join(', ')}`;
  await loadState();
});

$('#export-btn').addEventListener('click', async () => {
  const res = await send({ type: 'wat:exportTasks' });
  if (!res || !res.ok) return alert(res.error || '내보내지 못했습니다');
  $('#export-text').value = res.text;
  $('#export-count').textContent = `${res.count}개 작업`;
});

$('#export-save').addEventListener('click', async () => {
  let text = $('#export-text').value;
  if (!text) {
    const res = await send({ type: 'wat:exportTasks' });
    if (!res || !res.ok) return alert(res.error || '내보내지 못했습니다');
    text = res.text;
    $('#export-text').value = text;
    $('#export-count').textContent = `${res.count}개 작업`;
  }
  const blob = new Blob([text], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `wony-auto-tasks-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 3000);
});

$('#export-copy').addEventListener('click', async () => {
  const text = $('#export-text').value;
  if (!text) return alert('[JSON 만들기]를 먼저 눌러 주세요.');
  await navigator.clipboard.writeText(text);
  $('#export-count').textContent = '클립보드에 복사했습니다';
});

/* ------------------------------------------------------------------ settings */

function fillSettings() {
  const s = state.settings || {};
  $('#s-notify').checked = s.notify !== false;
  $('#s-closeTab').checked = Boolean(s.closeTabAfterRun);
  $('#s-grace').value = s.graceMinutes ?? 15;
  $('#s-keep').value = s.keepLogs ?? 500;
  renderEnv();
}

$('#save-settings').addEventListener('click', async () => {
  const res = await send({
    type: 'wat:saveSettings',
    settings: {
      notify: $('#s-notify').checked,
      closeTabAfterRun: $('#s-closeTab').checked,
      graceMinutes: Number($('#s-grace').value) || 15,
      keepLogs: Number($('#s-keep').value) || 500,
    },
  });
  if (res && res.ok) {
    state.settings = res.settings;
    $('#settings-status').textContent = '저장했습니다';
    setTimeout(() => { $('#settings-status').textContent = ''; }, 2500);
  }
});

$('#open-ext-page').addEventListener('click', () => {
  chrome.tabs.create({ url: `chrome://extensions/?id=${chrome.runtime.id}` });
});
$('#us-help').addEventListener('click', () => $('#us-help-box').classList.toggle('hidden'));

/* ------------------------------------------------------------------ messages */

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg) return;
  if (msg.type === 'wat:recordingStep') {
    $('#record-status').textContent = `녹화 중 · ${msg.count}단계 — 브라우저 화면에서 클릭·입력하세요`;
  }
  if (msg.type === 'wat:recordingStopped') {
    setRecordingUi(null);
    if (msg.steps) {
      if (draft) draft.steps = msg.steps;
      renderSteps();
      if (msg.saved) $('#record-status').textContent = `${msg.steps.length}단계를 저장했습니다`;
    }
    loadState();
  }
  if (msg.type === 'wat:runFinished') {
    loadState().then(() => {
      if ($('#tab-logs').classList.contains('active')) renderLogs();
    });
  }
  if (msg.type === 'wat:runProgress' && draft && msg.taskId === draft.id) {
    $('#save-status').textContent = String(msg.line || '').slice(0, 60);
  }
  if (msg.type === 'wat:tasksChanged') loadState();
});

/* ------------------------------------------------------------------ boot */

(async function boot() {
  await loadState();
  const hash = (location.hash || '').replace('#', '');
  if (hash === 'import') showTab('transfer');
  else if (['tasks', 'logs', 'transfer', 'settings'].includes(hash)) showTab(hash);
  const rec = state.recording;
  if (rec && rec.active && rec.taskId) selectTask(rec.taskId, { force: true });
  setRecordingUi(rec);
  fillSettings();
})();
