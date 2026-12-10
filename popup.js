import { describeSchedule, statusLabel } from './lib/model.js';
import { flattenBookmarks, searchBookmarks } from './lib/bookmarks.js';

const $ = (sel) => document.querySelector(sel);
let state = null;
let clockTimer = null;

function send(message) {
  return new Promise((resolve) => {
    chrome.runtime.sendMessage(message, (res) => {
      void chrome.runtime.lastError;
      resolve(res || { ok: false });
    });
  });
}

function statusClass(status) {
  if (status === 'success') return 'badge-ok';
  if (status === 'warning') return 'badge-warn';
  if (status === 'error' || status === 'timeout') return 'badge-bad';
  if (status === 'running') return 'badge-run';
  return 'badge-muted';
}

function fmtNext(isoText) {
  if (!isoText) return '수동';
  const d = new Date(isoText);
  if (Number.isNaN(d.getTime())) return '수동';
  const today = new Date();
  const sameDay = d.toDateString() === today.toDateString();
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  if (sameDay) return `오늘 ${hh}:${mm}`;
  const tomorrow = new Date(today.getTime() + 86400000);
  if (d.toDateString() === tomorrow.toDateString()) return `내일 ${hh}:${mm}`;
  return `${d.getMonth() + 1}/${d.getDate()} ${hh}:${mm}`;
}

function renderEnv() {
  const badge = $('#env-badge');
  if (!state) return;
  if (state.env.userScripts) {
    badge.textContent = '고급 실행 준비됨';
    badge.className = 'badge badge-ok';
    badge.title = '페이지 CSP 와 무관하게 스크립트를 실행할 수 있습니다.';
  } else {
    badge.textContent = '기본 실행 모드';
    badge.className = 'badge badge-muted';
    badge.title = '[관리·설정]에서 “Allow User Scripts”를 켜면 CSP 가 강한 페이지에서도 실행됩니다.';
  }
}

function renderRunning() {
  const card = $('#running-card');
  const run = state && state.running;
  if (!run || !run.taskId) {
    card.classList.add('hidden');
    if (clockTimer) {
      clearInterval(clockTimer);
      clockTimer = null;
    }
    return;
  }
  card.classList.remove('hidden');
  $('#running-name').textContent = run.taskName || '실행 중';
  const tick = () => {
    const sec = Math.max(0, Math.round((Date.now() - (run.startedAt || Date.now())) / 1000));
    $('#running-clock').textContent = sec + '초';
  };
  tick();
  if (!clockTimer) clockTimer = setInterval(tick, 1000);
}

function renderTasks() {
  const list = $('#task-list');
  list.innerHTML = '';
  const tasks = (state && state.tasks) || [];
  $('#empty-hint').classList.toggle('hidden', tasks.length > 0);
  const running = Boolean(state && state.running && state.running.taskId);

  for (const task of tasks) {
    const li = document.createElement('li');
    if (!task.enabled) li.classList.add('off');

    const main = document.createElement('div');
    main.className = 'task-main';
    const name = document.createElement('div');
    name.className = 'task-name';
    name.textContent = task.name;
    const meta = document.createElement('div');
    meta.className = 'task-meta';
    const sched = document.createElement('span');
    sched.textContent = describeSchedule(task.schedule);
    meta.append(sched);
    if (task.nextRunAt) {
      const sep = document.createElement('span');
      sep.className = 'sep';
      sep.textContent = '·';
      const next = document.createElement('span');
      next.textContent = '다음 ' + fmtNext(task.nextRunAt);
      meta.append(sep, next);
    }
    if (task.lastRun && task.lastRun.status) {
      const sep2 = document.createElement('span');
      sep2.className = 'sep';
      sep2.textContent = '·';
      const badge = document.createElement('span');
      badge.className = 'badge ' + statusClass(task.lastRun.status);
      badge.textContent = statusLabel(task.lastRun.status);
      meta.append(sep2, badge);
    }
    main.append(name, meta);

    const play = document.createElement('button');
    play.className = 'play';
    play.textContent = '▶';
    play.title = '지금 실행';
    play.disabled = running || !task.enabled;
    play.addEventListener('click', async () => {
      play.disabled = true;
      play.textContent = '…';
      const res = await send({ type: 'wat:runNow', id: task.id });
      if (!res || !res.ok) {
        play.textContent = '▶';
        play.disabled = false;
        alert(res.error || '실행을 시작하지 못했습니다');
        return;
      }
      await refresh();
    });

    li.append(main, play);
    list.append(li);
  }
}

function renderLastRun() {
  const box = $('#last-run');
  const entries = (state && state.logs) || [];
  const last = entries[0];
  if (!last) {
    box.textContent = '기록 없음';
    return;
  }
  const when = String(last.at || '').replace('T', ' ').slice(5, 16);
  box.innerHTML = '';
  const head = document.createElement('div');
  head.innerHTML = `<strong>${last.taskName || ''}</strong> · ${statusLabel(last.status)} · ${when}`;
  const body = document.createElement('div');
  body.textContent = last.message || '';
  box.append(head, body);
}

function renderProgress(entry) {
  if (!entry || !entry.lines) return;
  const line = entry.lines[entry.lines.length - 1] || '';
  $('#running-line').textContent = line;
}

async function refresh() {
  const res = await send({ type: 'wat:getState' });
  if (!res || !res.ok) {
    $('#env-badge').textContent = '확장 다시 열기 필요';
    return;
  }
  state = res;
  renderEnv();
  renderRunning();
  renderTasks();
  renderLastRun();
}

$('#open-options').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('#empty-open').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('#open-logs').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('options.html#logs') });
});
$('#import-shortcut').addEventListener('click', () => {
  chrome.tabs.create({ url: chrome.runtime.getURL('options.html#import') });
});
$('#stop-btn').addEventListener('click', async () => {
  await send({ type: 'wat:stopRun' });
  $('#running-line').textContent = '중지 요청을 보냈습니다…';
});

/* ------------------------------------------------------------------ 북마크 실행 */

let bookmarks = [];

async function loadBookmarks() {
  try {
    const tree = await chrome.bookmarks.getTree();
    bookmarks = flattenBookmarks(tree);
  } catch {
    bookmarks = [];
  }
  const list = $('#bm-options');
  list.innerHTML = '';
  for (const bm of bookmarks.slice(0, 400)) {
    const option = document.createElement('option');
    option.value = bm.title || bm.url;
    option.label = bm.bookmarklet ? '북마클릿 · ' + bm.title : bm.url;
    list.append(option);
  }
}

$('#reload-bookmarks').addEventListener('click', async () => {
  await loadBookmarks();
  $('#bm-status').textContent = `북마크 ${bookmarks.length}개를 불러왔습니다.`;
});

$('#bm-run').addEventListener('click', async () => {
  const title = $('#bm-title').value.trim();
  if (!title) {
    $('#bm-status').textContent = '북마크 이름을 입력해 주세요.';
    return;
  }
  const found = searchBookmarks(bookmarks, title, 1)[0];
  $('#bm-status').textContent = `실행 중… ${found ? found.title : title}`;
  const res = await send({ type: 'wat:runBookmarkNow', title });
  if (res && res.ok) {
    $('#bm-status').textContent = '✔ ' + (res.message || '실행했습니다');
    setTimeout(() => window.close(), 1200);
  } else {
    $('#bm-status').textContent = '✘ ' + ((res && (res.error || res.message)) || '실행하지 못했습니다');
  }
});

loadBookmarks();

chrome.runtime.onMessage.addListener((msg) => {
  if (!msg) return;
  if (msg.type === 'wat:runProgress') renderProgress(msg);
  if (msg.type === 'wat:runStarted' || msg.type === 'wat:runEnded' || msg.type === 'wat:tasksChanged') refresh();
  if (msg.type === 'wat:logAdded') {
    if (state) {
      state.logs = [msg.entry, ...(state.logs || [])].slice(0, 60);
      renderLastRun();
    }
  }
});

refresh();
setInterval(refresh, 5000);
