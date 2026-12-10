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
