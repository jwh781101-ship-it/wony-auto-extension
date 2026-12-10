/** 시작 URL 매칭 · 순수 로직. */

export function safeUrl(value) {
  try {
    return new URL(String(value || ''));
  } catch {
    return null;
  }
}

export function originOf(value) {
  const u = safeUrl(value);
  return u ? u.origin : '';
}

function normPath(pathname) {
  let p = String(pathname || '/');
  if (p.length > 1 && p.endsWith('/')) p = p.slice(0, -1);
  return p;
}

/**
 * 작업의 startUrl 과 탭 주소가 같은 페이지인지 판단한다.
 * - 프로토콜·호스트·포트가 같아야 한다.
 * - 경로는 "시작 URL 경로로 시작"하면 같은 작업으로 본다(하위 경로 포함).
 * - 쿼리·해시는 무시한다. startUrl 에 `*` 가 있으면 와일드카드로 처리한다.
 */
export function tabMatches(tabUrl, startUrl) {
  const start = safeUrl(startUrl);
  const tab = safeUrl(tabUrl);
  if (!start || !tab) return false;
  if (start.origin !== tab.origin) return false;
  const startPath = normPath(start.pathname);
  const tabPath = normPath(tab.pathname);
  if (startUrl.includes('*')) {
    const pattern = `^${startPath.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')}$`;
    return new RegExp(pattern).test(tabPath);
  }
  if (startPath === '/' || startPath === '') return true;
  return tabPath === startPath || tabPath.startsWith(startPath + '/');
}

/** 로그인 화면으로 보이는가(알림 문구·주소 기반). */
const LOGIN_HINTS = ['로그인이 필요', '로그인 후 이용', '다시 로그인', '세션이 만료', '로그인해 주세요', '로그인 해주세요', 'Please sign in', 'Sign in to continue'];
const LOGIN_URL_HINTS = ['login', 'signin', 'sign-in', 'nid.naver.com', 'accounts.google', 'auth.', 'cert.', '공인인증', 'sso.'];

export function looksLikeLoginPage(url, text = '') {
  const u = String(url || '').toLowerCase();
  if (LOGIN_URL_HINTS.some((hint) => u.includes(hint))) return true;
  const body = String(text || '');
  return LOGIN_HINTS.some((hint) => body.includes(hint));
}

export function isHttpUrl(value) {
  const u = safeUrl(value);
  return Boolean(u && (u.protocol === 'http:' || u.protocol === 'https:'));
}

/**
 * 최상위 등록 도메인 계산에 쓰는 2단계 공공·금융 TLD 목록.
 * 예) `kbstar.co.kr` 의 등록 도메인은 `co.kr` 이 아니라 `kbstar.co.kr` 이다.
 */
const MULTI_LABEL_SUFFIX = new Set([
  // 한국
  'co.kr', 'or.kr', 'go.kr', 'ac.kr', 're.kr', 'pe.kr', 'ne.kr', 'hs.kr', 'ms.kr', 'es.kr',
  'sc.kr', 'kg.kr', 'mil.kr', 'co.kr', 'kr', 'korea.kr',
  // 일본
  'co.jp', 'ne.jp', 'or.jp', 'ac.jp', 'go.jp', 'ad.jp', 'ed.jp', 'gr.jp', 'lg.jp',
  // 영국
  'co.uk', 'org.uk', 'ac.uk', 'gov.uk', 'me.uk', 'net.uk', 'ltd.uk', 'plc.uk',
  // 오세아니아·아시아
  'com.au', 'net.au', 'org.au', 'edu.au', 'gov.au', 'id.au',
  'co.nz', 'net.nz', 'org.nz', 'govt.nz',
  'co.in', 'net.in', 'org.in', 'gen.in', 'firm.in', 'ind.in', 'nic.in', 'ac.in', 'edu.in', 'gov.in', 'res.in',
  'com.cn', 'net.cn', 'org.cn', 'gov.cn', 'edu.cn', 'ac.cn',
  'com.tw', 'org.tw', 'net.tw', 'idv.tw', 'com.hk', 'org.hk', 'net.hk', 'edu.hk', 'gov.hk',
  'com.sg', 'net.sg', 'org.sg', 'edu.sg', 'gov.sg', 'com.my', 'net.my', 'org.my',
  'com.vn', 'com.ph', 'com.pk', 'com.bd', 'com.np', 'com.lk',
  // 미주·중동·아프리카
  'com.br', 'net.br', 'org.br', 'gov.br', 'com.mx', 'com.ar', 'com.co', 'com.pe', 'com.cl',
  'com.ve', 'com.ec', 'com.uy', 'com.py', 'com.bo', 'co.il', 'org.il', 'ac.il',
  'com.tr', 'com.sa', 'com.ae', 'co.za', 'org.za', 'com.eg', 'com.ng', 'co.ke',
]);

/** 호스트에서 등록 도메인(마지막 2~3단계)을 구한다. IP·단일 라벨 호스트는 그대로 쓴다. */
export function registrableHost(value) {
  const u = safeUrl(value);
  const host = u ? u.hostname : String(value || '').trim();
  const lower = host.toLowerCase().replace(/\.$/, '');
  if (!lower) return '';
  // IP 주소(IPv4·IPv6)·단일 라벨(localhost, 사내 호스트)은 단계를 묶지 않는다.
  if (lower.includes(':') || /^\d{1,3}(\.\d{1,3}){3}$/.test(lower)) return lower;
  const parts = lower.split('.');
  if (parts.length <= 2) return lower;
  const lastTwo = parts.slice(-2).join('.');
  if (MULTI_LABEL_SUFFIX.has(lastTwo)) return parts.slice(-3).join('.');
  return lastTwo;
}

/** IP 주소·단일 라벨 호스트(localhost 등)인지. 이 경우 포트까지 같아야 같은 사이트로 본다. */
function isBareHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/\.$/, '');
  return !h.includes('.') || h.includes(':') || /^\d{1,3}(\.\d{1,3}){3}$/.test(h);
}

/**
 * 두 주소가 같은 사이트인지 판단한다(세션 유지용).
 * - origin(프로토콜·호스트·포트)이 같으면 같은 사이트.
 * - 그렇지 않아도 최상위 등록 도메인이 같으면 같은 사이트로 본다.
 *   예) `obank.kbstar.com` ↔ `biz.kbstar.com` ↔ `kbstar.com`, `a.example.co.kr` ↔ `example.co.kr`
 * - `a.co.kr` 와 `b.co.kr` 처럼 등록 도메인이 다른 경우는 다른 사이트.
 * - IP·localhost 는 포트가 다르면 다른 사이트(로컬 개발 서버 구분).
 * - http/https 주소가 아니면 항상 false.
 */
export function sameSiteHost(tabUrl, startUrl) {
  const tab = safeUrl(tabUrl);
  const start = safeUrl(startUrl);
  if (!tab || !start) return false;
  if (!isHttpUrl(tabUrl) || !isHttpUrl(startUrl)) return false;
  if (tab.origin === start.origin) return true;
  if (isBareHost(tab.hostname) || isBareHost(start.hostname)) return false;
  const a = registrableHost(tabUrl);
  const b = registrableHost(startUrl);
  return Boolean(a && b && a === b);
}
