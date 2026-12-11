import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  buildExport,
  describeSchedule,
  exportTask,
  normalizeSchedule,
  normalizeSteps,
  normalizeTask,
  parseImport,
  parseHHMM,
} from '../lib/model.js';
import { dueSlot, latestOccurrence, nextRun } from '../lib/schedule.js';
import { isHttpUrl, looksLikeLoginPage, registrableHost, sameSiteHost, tabMatches } from '../lib/url.js';

const fixture = JSON.parse(readFileSync(new URL('./fixtures/preset-sample.json', import.meta.url), 'utf8'));

/* ---------------------------------------------------------------- model */

test('작업 정규화: 기본값과 필드 유지', () => {
  const t = normalizeTask({ name: '  테스트  ', startUrl: 'https://a.com/x', script: 'javascript:alert(1)' });
  assert.equal(t.name, '테스트');
  assert.equal(t.mode, 'script');
  assert.equal(t.script, 'alert(1)');
  assert.equal(t.timeoutSeconds, 600);
  assert.equal(t.settleSeconds, 20);
  assert.equal(t.enabled, true);
  assert.equal(t.schedule.type, 'manual');
  assert.ok(t.id.startsWith('t'));
  assert.ok(t.createdAt);
});

test('작업 정규화: 이름 없는/잘못된 값 보정', () => {
  const t = normalizeTask({ name: '', mode: 'weird', timeoutSeconds: 999999, settleSeconds: -5, steps: 'nope' });
  assert.equal(t.name, '이름 없는 작업');
  assert.equal(t.mode, 'script');
  assert.equal(t.timeoutSeconds, 7200);
  assert.equal(t.settleSeconds, 0);
  assert.deepEqual(t.steps, []);
});

test('예약 정규화: 요일·일자·시각', () => {
  assert.deepEqual(normalizeSchedule({ type: 'weekly', time: '6:5', days: [6, 1, 1, 9] }), {
    type: 'weekly',
    time: '06:05',
    days: [1, 6],
  });
  assert.deepEqual(normalizeSchedule({ type: 'monthly', time: '23:59', day: 99 }), {
    type: 'monthly',
    time: '23:59',
    day: 31,
  });
  assert.equal(normalizeSchedule({ type: 'daily' }).time, '09:00');
  assert.equal(normalizeSchedule(null).type, 'manual');
  assert.equal(describeSchedule({ type: 'weekly', time: '07:30', days: [0, 2] }), '매주 월·수 07:30');
  assert.equal(describeSchedule({ type: 'monthly', time: '08:00', day: 15 }), '매월 15일 08:00');
  assert.deepEqual(parseHHMM('25:00'), [9, 0]);
});

test('단계 정규화: 종류별 필드', () => {
  const steps = normalizeSteps([
    { type: 'click', selector: '#a', description: '로그인' },
    { action: 'fill', selector: '#id', value: 'hong', secret: true },
    { type: 'wait', ms: 2000 },
    { type: 'goto', url: 'https://b.com' },
    { type: 'unsupported' },
    null,
  ]);
  assert.equal(steps.length, 4);
  assert.equal(steps[0].type, 'click');
  assert.equal(steps[1].type, 'fill');
  assert.equal(steps[1].secret, true);
  assert.equal(steps[2].ms, 2000);
  assert.equal(steps[3].url, 'https://b.com');
});

/* ---------------------------------------------------------------- import / export */

test('작업 정규화: keepCurrentPage 기본값과 보존', () => {
  assert.equal(normalizeTask({ name: 'A' }).keepCurrentPage, false, '기본값은 false');
  assert.equal(normalizeTask({ name: 'A', keepCurrentPage: true }).keepCurrentPage, true);
  assert.equal(normalizeTask({ name: 'A', keepCurrentPage: 'false' }).keepCurrentPage, true, '문자열도 boolean 으로');
  assert.equal(normalizeTask({ name: 'A', keepCurrentPage: 0 }).keepCurrentPage, false);
});

test('가져오기: 카카오 프리셋(기존 앱 형식)을 그대로 읽는다', () => {
  const parsed = parseImport(JSON.stringify(fixture));
  assert.equal(parsed.tasks.length, 1);
  assert.equal(parsed.format, 'wony-auto-runner/tasks');
  const task = parsed.tasks[0];
  assert.equal(task.name, '카카오 상담 자동백업');
  assert.equal(task.startUrl, 'https://business.kakao.com/space/000000/channel/CHANNELKEY/chats');
  assert.ok(task.script.includes('GAS_URL='));
  assert.equal(task.script.startsWith('javascript:'), false, 'javascript: 접두사는 제거되어야 함');
  assert.equal(task.timeoutSeconds, 1800);
  assert.equal(task.settleSeconds, 30);
  assert.equal(task.windowMode, 'visible');
  assert.equal(task.waitForLogin, false);
  assert.deepEqual(task.schedule, { type: 'manual', time: '09:00' });
  assert.ok(task.id, '가져온 작업에는 새 id 가 붙는다');
});

test('가져오기: 배열·단일 작업·tasks 만 있는 형식도 허용', () => {
  const single = { name: '단일', startUrl: 'https://a.com', script: 'x()' };
  assert.equal(parseImport(JSON.stringify(single)).tasks.length, 1);
  assert.equal(parseImport(JSON.stringify([single, single])).tasks.length, 2);
  assert.equal(parseImport(JSON.stringify({ tasks: [single] })).tasks.length, 1);
});

test('가져오기: 잘못된 입력은 한국어 오류로 알려준다', () => {
  assert.throws(() => parseImport('not json'), /JSON 형식이 아닙니다/);
  assert.throws(() => parseImport('{"foo":1}'), /가져올 작업을 찾지 못했습니다/);
  assert.throws(() => parseImport('{"tasks":[]}'), /가져올 작업을 찾지 못했습니다/);
});

test('내보내기: 기존 앱이 읽을 수 있는 형식을 유지한다', () => {
  const [task] = parseImport(JSON.stringify(fixture)).tasks;
  const out = buildExport([task]);
  assert.equal(out.app, 'WonyAutoRunner');
  assert.equal(out.format, 'wony-auto-runner/tasks');
  assert.equal(out.version, 1);
  const t = out.tasks[0];
  for (const key of [
    'name', 'note', 'startUrl', 'mode', 'script', 'waitFor', 'timeoutSeconds', 'settleSeconds',
    'steps', 'windowMode', 'waitForLogin', 'loginUrl', 'loginSelector', 'loginTimeoutMin',
    'schedule', 'downloadDir', 'enabled',
  ]) {
    assert.ok(key in t, '누락된 키: ' + key);
  }
  assert.equal(t.keepCurrentPage, false, '세션 유지 옵션도 내보내기에 포함');
  const keepTask = normalizeTask({ ...task, keepCurrentPage: true });
  assert.equal(exportTask(keepTask).keepCurrentPage, true);
  // 다시 가져와도 스크립트·예약이 그대로여야 한다(라운드트립)
  const back = parseImport(JSON.stringify(out)).tasks[0];
  assert.equal(back.script, task.script);
  assert.deepEqual(back.schedule, task.schedule);
  assert.equal(back.timeoutSeconds, task.timeoutSeconds);
});

/* ---------------------------------------------------------------- schedule */

const at = (y, m, d, hh, mm) => new Date(y, m - 1, d, hh, mm, 0, 0);

test('다음 예약: 매일/매주/매월', () => {
  const now = at(2026, 12, 10, 17, 33); // 목요일
  assert.equal(nextRun({ type: 'daily', time: '18:00' }, now).getTime(), at(2026, 12, 10, 18, 0).getTime());
  assert.equal(nextRun({ type: 'daily', time: '06:00' }, now).getTime(), at(2026, 12, 11, 6, 0).getTime());
  // 2026-12-10 은 목요일(주 인덱스 3)
  assert.equal(nextRun({ type: 'weekly', time: '07:00', days: [3] }, now).getTime(), at(2026, 12, 17, 7, 0).getTime());
  assert.equal(nextRun({ type: 'weekly', time: '07:00', days: [4] }, now).getTime(), at(2026, 12, 11, 7, 0).getTime());
  assert.equal(nextRun({ type: 'monthly', time: '09:00', day: 31 }, now).getTime(), at(2026, 12, 31, 9, 0).getTime());
  assert.equal(nextRun({ type: 'monthly', time: '09:00', day: 1 }, now).getTime(), at(2027, 1, 1, 9, 0).getTime());
  assert.equal(nextRun({ type: 'manual' }, now), null);
});

test('지난 예약 시각 계산', () => {
  const now = at(2026, 12, 10, 17, 33);
  assert.equal(latestOccurrence({ type: 'daily', time: '09:00' }, now).getTime(), at(2026, 12, 10, 9, 0).getTime());
  assert.equal(latestOccurrence({ type: 'daily', time: '18:00' }, now).getTime(), at(2026, 12, 9, 18, 0).getTime());
  assert.equal(latestOccurrence({ type: 'manual' }, now), null);
});

test('실행 여부 판단: 허용 시간·중복 실행 방지', () => {
  const task = { enabled: true, schedule: { type: 'daily', time: '09:00' }, lastSlot: '' };
  assert.equal(dueSlot(task, at(2026, 12, 10, 9, 0), 15), '2026-12-10T09:00');
  assert.equal(dueSlot(task, at(2026, 12, 10, 9, 14), 15), '2026-12-10T09:00', '허용 시간 안이면 실행');
  assert.equal(dueSlot(task, at(2026, 12, 10, 9, 40), 15), null, '허용 시간을 넘기면 건너뛴다');
  assert.equal(dueSlot(task, at(2026, 12, 10, 8, 59), 15), null, '예약 전에는 실행하지 않는다');
  assert.equal(dueSlot({ ...task, lastSlot: '2026-12-10T09:00' }, at(2026, 12, 10, 9, 5), 15), null, '같은 슬롯 재실행 금지');
  assert.equal(dueSlot({ ...task, enabled: false }, at(2026, 12, 10, 9, 5), 15), null, '꺼진 작업은 실행하지 않는다');
  assert.equal(dueSlot({ ...task, schedule: { type: 'manual', time: '09:00' } }, at(2026, 12, 10, 9, 5), 15), null);
});

test('매주 예약: 지정 요일에만 실행', () => {
  const task = { enabled: true, schedule: { type: 'weekly', time: '07:00', days: [4] }, lastSlot: '' };
  assert.equal(dueSlot(task, at(2026, 12, 11, 7, 3), 15), '2026-12-11T07:00');
  assert.equal(dueSlot(task, at(2026, 12, 10, 7, 3), 15), null);
});

/* ---------------------------------------------------------------- url */

test('탭 매칭: 같은 사이트의 하위 경로·쿼리 무시', () => {
  const start = 'https://business.kakao.com/space/000000/channel/CHANNELKEY/chats';
  assert.equal(tabMatches('https://business.kakao.com/space/000000/channel/CHANNELKEY/chats?x=1#top', start), true);
  assert.equal(tabMatches('https://business.kakao.com/space/000000/channel/CHANNELKEY/chats/123', start), true);
  assert.equal(tabMatches('https://business.kakao.com/space/1/channel/x/chats', start), false);
  assert.equal(tabMatches('http://business.kakao.com/space/000000/channel/CHANNELKEY/chats', start), false);
  assert.equal(tabMatches('https://www.kakao.com/', start), false);
  assert.equal(tabMatches('https://bank.example.com/main', 'https://bank.example.com/'), true);
  assert.equal(tabMatches('', start), false);
});

test('URL 검증', () => {
  assert.equal(isHttpUrl('https://a.com'), true);
  assert.equal(isHttpUrl('javascript:alert(1)'), false);
  assert.equal(isHttpUrl('chrome://extensions'), false);
  assert.equal(isHttpUrl(''), false);
});

test('로그인 화면 판별', () => {
  assert.equal(looksLikeLoginPage('https://bank.example.com/login?x=1'), true);
  assert.equal(looksLikeLoginPage('https://bank.example.com/main'), false);
  assert.equal(looksLikeLoginPage('https://bank.example.com/main', '세션이 만료되었습니다. 다시 로그인'), true);
});

/* ---------------------------------------------------------------- sameSiteHost */

test('등록 도메인: 일반 도메인·한국 2단계 TLD', () => {
  assert.equal(registrableHost('https://obank.kbstar.com/quics?x=1'), 'kbstar.com');
  assert.equal(registrableHost('https://kbstar.com'), 'kbstar.com');
  assert.equal(registrableHost('https://www.kbstar.com/'), 'kbstar.com');
  assert.equal(registrableHost('https://www.example.co.kr/a'), 'example.co.kr');
  assert.equal(registrableHost('https://a.b.example.go.kr/'), 'example.go.kr');
  assert.equal(registrableHost('https://shop.example.co.jp/'), 'example.co.jp');
  assert.equal(registrableHost('https://www.example.ac.uk/'), 'example.ac.uk');
  assert.equal(registrableHost('http://localhost:8080/x'), 'localhost');
  assert.equal(registrableHost('http://127.0.0.1:8000/'), '127.0.0.1');
  assert.equal(registrableHost(''), '');
});

test('sameSiteHost: 같은 사이트·다른 사이트 판별', () => {
  const kbInquiry = 'https://obank.kbstar.com/quics?page=C021590&href=inquiry';
  // 서브도메인이 달라도 같은 등록 도메인이면 같은 사이트
  assert.equal(sameSiteHost('https://biz.kbstar.com', kbInquiry), true);
  assert.equal(sameSiteHost('https://kbstar.com/main', kbInquiry), true);
  assert.equal(sameSiteHost('https://OBANK.KBStar.com/other', kbInquiry), true, '대소문자 무시');
  // origin 이 같으면 당연히 같은 사이트
  assert.equal(sameSiteHost('https://obank.kbstar.com/다른경로', kbInquiry), true);
  // 다른 사이트는 false
  assert.equal(sameSiteHost('https://www.naver.com', kbInquiry), false);
  assert.equal(sameSiteHost('https://kbstarkb.com/', kbInquiry), false);
  assert.equal(sameSiteHost('https://a.co.kr/', 'https://b.co.kr/'), false, 'co.kr 은 등록 도메인이 아니므로 다른 사이트');
  assert.equal(sameSiteHost('https://a.example.co.kr/', 'https://b.example.co.kr/'), true, '같은 등록 도메인(example.co.kr)의 서브도메인');
  assert.equal(sameSiteHost('https://a.example.co.kr/', 'https://example.co.kr/'), true);
  // IP·localhost 는 포트까지 같아야 같은 사이트
  assert.equal(sameSiteHost('http://127.0.0.1:8000/x', 'http://127.0.0.1:8000/y'), true);
  assert.equal(sameSiteHost('http://127.0.0.1:8000/x', 'http://127.0.0.1:9000/y'), false);
  assert.equal(sameSiteHost('http://localhost:3000/a', 'http://localhost:3000/b'), true);
  assert.equal(sameSiteHost('http://localhost:3000/a', 'http://localhost:8080/b'), false);
  assert.equal(sameSiteHost('http://localhost:3000/a', 'http://127.0.0.1:3000/b'), false);
  // http/https 가 아니거나 잘못된 주소는 항상 false
  assert.equal(sameSiteHost('chrome://extensions', kbInquiry), false);
  assert.equal(sameSiteHost('about:blank', kbInquiry), false);
  assert.equal(sameSiteHost('', kbInquiry), false);
  assert.equal(sameSiteHost(kbInquiry, 'not a url'), false);
});

/* ---------------------------------------------------------------- downloads */

test('다운로드 저장 경로: WonyAuto/작업이름/원본파일명', async () => {
  const { downloadPath, safeSegment, baseName } = await import('../lib/downloads.js');
  assert.equal(downloadPath('E2E 다운로드', 'C:\\Users\\me\\Downloads\\report.csv'), 'WonyAuto/E2E 다운로드/report.csv');
  assert.equal(downloadPath('카카오/상담 백업', '/tmp/x.xlsx'), 'WonyAuto/카카오_상담 백업/x.xlsx');
  assert.equal(safeSegment('   '), '작업');
  assert.equal(safeSegment('a/b:c*d?e"f<g>h|i'), 'a_b_c_d_e_f_g_h_i');
  assert.equal(baseName(''), 'download');
});

/* ---------------------------------------------------------------- v2: 북마크 */

import {
  bookmarkletCode,
  describeBookmark,
  flattenBookmarks,
  flattenSearchResults,
  isBookmarklet,
  pickBookmark,
  searchBookmarks,
} from '../lib/bookmarks.js';
import {
  BRIDGE_DEFAULT_PORT,
  backoffDelay,
  bridgeBase,
  makeResult,
  normalizeBridge,
  validateCommand,
} from '../lib/bridge.js';

const bookmarkTree = [
  {
    id: '0',
    title: '',
    children: [
      {
        id: '1',
        title: '북마크 바',
        children: [
          { id: '10', title: '카카오 상담 백업', url: 'javascript:(()=>{window._KAKAO_BACKUP_RESULT={status:"success"}})()', dateAdded: 100 },
          { id: '11', title: '국민은행', url: 'https://obank.kbstar.com/quics', dateAdded: 300 },
          { id: '12', title: '카카오 상담 백업(옛)', url: 'https://business.kakao.com/space/1', dateAdded: 200 },
        ],
      },
      {
        id: '2',
        title: '은행',
        children: [{ id: '20', title: '거래내역 조회', url: 'https://obank.kbstar.com/inquiry', dateAdded: 50 }],
      },
    ],
  },
];

test('북마크 트리 평탄화: 폴더 경로·북마클릿 표시', () => {
  const list = flattenBookmarks(bookmarkTree);
  assert.equal(list.length, 4);
  assert.equal(list[0].folder, '북마크 바');
  assert.equal(list[3].folder, '은행');
  // 중첩 폴더는 경로로 이어진다(루트는 경로에 넣지 않는다).
  const nested = flattenBookmarks([{ id: '0', title: '', children: [{ id: '1', title: 'A', children: [{ id: '2', title: 'B', children: [{ id: '3', title: 'x', url: 'https://x.com' }] }] }] }]);
  assert.equal(nested[0].folder, 'A/B');
  assert.equal(list[0].bookmarklet, true);
  assert.equal(list[1].bookmarklet, false);
  assert.equal(flattenBookmarks(null).length, 0);
});

test('북마크 이름으로 고르기: 정확한 이름 우선, 북마클릿 우선', () => {
  const list = flattenBookmarks(bookmarkTree);
  assert.equal(pickBookmark(list, '카카오 상담 백업').id, '10');
  assert.equal(pickBookmark(list, '카카오 상담').id, '10', '앞부분 일치도 찾는다');
  assert.equal(pickBookmark(list, '국민은행').id, '11');
  assert.equal(pickBookmark(list, '거래내역').id, '20');
  assert.equal(pickBookmark(list, '없는 북마크'), null);
  assert.equal(pickBookmark(list, '  '), null);
  assert.equal(pickBookmark([], 'x'), null);
});

test('북마크 검색 · 표시 문구 · 코드 추출', () => {
  const list = flattenBookmarks(bookmarkTree);
  assert.equal(searchBookmarks(list, '은행', 10).length, 1);
  assert.equal(searchBookmarks(list, 'kbstar', 10).length, 2);
  assert.equal(searchBookmarks(list, '', 2).length, 2, 'limit 적용');
  assert.equal(isBookmarklet(' JavaScript:alert(1)'), true);
  assert.equal(isBookmarklet('https://a.com'), false);
  assert.equal(bookmarkletCode('javascript:alert(1)'), 'alert(1)');
  assert.equal(describeBookmark(list[0]).startsWith('북마클릿'), true);
});

test('북마클릿 단계 정규화: 이름·주소·완료 대기', () => {
  const [step] = normalizeSteps([
    { type: 'run_bookmark', title: '  카카오 상담 백업 ', url: 'https://business.kakao.com/x', waitDoneMs: 45000 },
  ]);
  assert.equal(step.type, 'run_bookmark');
  assert.equal(step.title, '카카오 상담 백업');
  assert.equal(step.url, 'https://business.kakao.com/x');
  assert.equal(step.waitDoneMs, 45000);
  const [minimal] = normalizeSteps([{ type: 'run_bookmark', bookmarkTitle: '은행' }]);
  assert.equal(minimal.title, '은행');
  assert.equal(minimal.waitDoneMs, 0);
  assert.equal(normalizeSteps([{ type: 'run_bookmark' }])[0].title, '');
});

test('북마클릿 단계도 기존 앱 형식으로 내보내진다', () => {
  const task = normalizeTask({
    name: '북마크 실행',
    startUrl: 'https://business.kakao.com',
    mode: 'steps',
    steps: [{ type: 'run_bookmark', title: '카카오 상담 백업', waitDoneMs: 30000 }],
  });
  const out = exportTask(task);
  assert.equal(out.steps[0].type, 'run_bookmark');
  assert.equal(out.steps[0].title, '카카오 상담 백업');
  assert.equal(out.steps[0].waitDoneMs, 30000);
  const back = parseImport(JSON.stringify(buildExport([task]))).tasks[0];
  assert.equal(back.steps[0].title, '카카오 상담 백업');
});

/* ---------------------------------------------------------------- v2.0.2: 북마클릿 인코딩 */

test('북마클릿 코드: 퍼센트 인코딩(%20 · %7B)을 풀어 실행 코드로 만든다', () => {
  // 북마크 관리자·주소 붙여넣기로 저장된 형태
  assert.equal(
    bookmarkletCode('javascript:(()=>%7Bconst%20TARGET=1;window.__BM_OK=TARGET;%7D)()'),
    '(()=>{const TARGET=1;window.__BM_OK=TARGET;})()',
  );
  assert.equal(
    bookmarkletCode('javascript:void%20(function(){var%20a=1;alert(a)})()'),
    'void (function(){var a=1;alert(a)})()',
  );
  // 한글: Chrome 은 북마크 주소에 넣을 때 항상 UTF-8 퍼센트 인코딩으로 저장한다
  assert.equal(
    bookmarkletCode("javascript:(()=>{const %EC%9D%B4%EB%A6%84='%ED%95%9C%EA%B8%80';alert(%EC%9D%B4%EB%A6%84)})()"),
    "(()=>{const 이름='한글';alert(이름)})()",
  );
  // 디코딩 뒤에는 앞뒤 공백을 다시 정리한다
  assert.equal(bookmarkletCode('javascript:%20%20alert(1)%20%20'), 'alert(1)');
});

test('북마클릿 코드: 퍼센트 기호·%20 리터럴을 훼손하지 않는다', () => {
  // 홀로 있는 % ('100%') 는 그대로 두고 나머지 시퀀스만 푼다(전체 decodeURIComponent 였다면 URIError)
  assert.equal(
    bookmarkletCode("javascript:(()=>%7Bconst%20x='100%';window.__P=x;%7D)()"),
    "(()=>{const x='100%';window.__P=x;})()",
  );
  // 이미 디코딩된 코드 안의 '%20' 문자열은 건드리지 않는다
  const decoded = "(()=>{location.href='/q?a%20b'})()";
  assert.equal(bookmarkletCode('javascript:' + decoded), decoded);
  assert.equal(bookmarkletCode("javascript:alert('100%')"), "alert('100%')");
  // 인코딩 흔적이 없으면 그대로
  assert.equal(bookmarkletCode('javascript:alert(1)'), 'alert(1)');
  assert.equal(bookmarkletCode('javascript:'), '');
});

/* ---------------------------------------------------------------- v2.0.2: 주입 결과 */

import { evalFailure, firstInjectionError } from '../lib/inject.js';

test('주입 결과: results 의 error 를 놓치지 않는다', () => {
  assert.equal(firstInjectionError([{ frameId: 0, result: 42, error: null }]), '');
  assert.equal(firstInjectionError([{ frameId: 0, error: { message: 'SyntaxError: Unexpected token' } }]), 'SyntaxError: Unexpected token');
  assert.equal(firstInjectionError([{ frameId: 0 }, { frameId: 7, error: 'Cannot access chrome:// URL' }]), 'Cannot access chrome:// URL');
  assert.equal(firstInjectionError(null), '');
  assert.equal(firstInjectionError([]), '');
});

test('주입 결과: eval 실패(문법 오류·CSP) 구분', () => {
  assert.equal(evalFailure([{ result: { ok: true } }]), null);
  assert.equal(evalFailure([{ result: null }]), null);
  const syntax = evalFailure([{ result: { ok: false, csp: false, message: 'Unexpected token %' } }]);
  assert.equal(syntax.message, 'Unexpected token %');
  assert.equal(syntax.csp, false);
  const csp = evalFailure([{ result: { ok: false, csp: true, message: 'Refused to evaluate' } }]);
  assert.equal(csp.csp, true);
});


test('브리지 설정 정규화: 기본값·포트 범위', () => {
  assert.deepEqual(normalizeBridge({}), { enabled: true, port: BRIDGE_DEFAULT_PORT });
  assert.deepEqual(normalizeBridge({ bridgeEnabled: false, bridgePort: 19000 }), { enabled: false, port: 19000 });
  assert.deepEqual(normalizeBridge({ enabled: false }), { enabled: false, port: BRIDGE_DEFAULT_PORT });
  assert.equal(normalizeBridge({ bridgePort: 80 }).port, BRIDGE_DEFAULT_PORT, '낮은 포트는 기본값');
  assert.equal(normalizeBridge({ bridgePort: 99999 }).port, BRIDGE_DEFAULT_PORT);
  assert.equal(normalizeBridge({ bridgePort: '18777' }).port, 18777);
  assert.equal(bridgeBase(17891), 'http://127.0.0.1:17891');
  assert.equal(bridgeBase(''), 'http://127.0.0.1:17891');
});

test('브리지 명령 검증: 아는 명령·필수 값', () => {
  assert.equal(validateCommand({ id: 'c1', action: 'ping' }).ok, true);
  assert.equal(validateCommand(null).ok, false);
  assert.equal(validateCommand({ id: 'c1', action: 'hack' }).ok, false);
  assert.equal(validateCommand({ action: 'ping' }).ok, false, 'id 필요');
  assert.equal(validateCommand({ id: 'c1', action: 'open_url_current_browser', params: { url: 'https://a.com' } }).ok, true);
  assert.equal(validateCommand({ id: 'c1', action: 'open_url_current_browser', params: { url: 'javascript:1' } }).ok, false);
  assert.equal(validateCommand({ id: 'c1', action: 'run_bookmark', params: {} }).ok, false);
  assert.equal(validateCommand({ id: 'c1', action: 'run_bookmark', params: { title: '카카오' } }).ok, true);
  assert.equal(validateCommand({ id: 'c1', action: 'run_web_steps', params: { steps: [] } }).ok, false);
  assert.equal(validateCommand({ id: 'c1', action: 'run_web_steps', params: { steps: [{ type: 'click' }] } }).ok, true);
});

test('브리지 결과 모양 · 재시도 간격', () => {
  const ok = makeResult('c1', { status: 'success', message: '완료', downloads: ['C:/a.xlsx'], data: { n: 1 } });
  assert.equal(ok.id, 'c1');
  assert.equal(ok.status, 'success');
  assert.deepEqual(ok.downloads, ['C:/a.xlsx']);
  assert.equal(ok.data.n, 1);
  const err = makeResult('c2', { ok: false, message: '실패' });
  assert.equal(err.status, 'error');
  assert.equal(makeResult('c3', { status: 'weird' }).status, 'success');
  assert.equal(makeResult('c4', null).status, 'success');
  assert.equal(backoffDelay(0), 3000);
  assert.equal(backoffDelay(2), 7000);
  assert.equal(backoffDelay(100), 20000);
});

test('검색 결과(트리 노드)도 같은 모양으로 변환', () => {
  const list = flattenSearchResults([
    { id: '10', title: '카카오 상담 백업', url: 'javascript:1()', dateAdded: 5 },
    { id: '1', title: '폴더', children: [{ id: '11', title: '국민은행', url: 'https://kbstar.com' }] },
  ]);
  assert.equal(list.length, 2);
  assert.equal(list[0].bookmarklet, true);
  assert.equal(list[1].title, '국민은행');
});
