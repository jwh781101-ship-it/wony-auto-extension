/**
 * 북마크 찾기 · 순수 로직 (chrome API 를 쓰지 않는다).
 * 서비스워커·옵션/팝업 화면·Node 테스트가 함께 사용한다.
 *
 * 북마클릿은 주소가 `javascript:` 로 시작하는 북마크다.
 * 사용자는 "북마크 이름"만 알고 있으므로, 이름으로 찾아 가장 알맞은 것을 고른다.
 */

/** chrome.bookmarks.BookmarkTreeNode 트리를 평평한 목록으로 만든다. */
export function flattenBookmarks(tree, folder = '') {
  const out = [];
  const walk = (nodes, path) => {
    for (const node of Array.isArray(nodes) ? nodes : []) {
      if (!node) continue;
      const title = String(node.title || '').trim();
      if (node.url) {
        out.push({
          id: String(node.id || ''),
          title,
          url: String(node.url || ''),
          folder: path,
          bookmarklet: isBookmarklet(node.url),
          dateAdded: Number(node.dateAdded || 0),
        });
      } else if (Array.isArray(node.children)) {
        // 루트(제목 없음)는 폴더 경로에 넣지 않는다.
        const next = title ? (path ? `${path}/${title}` : title) : path;
        walk(node.children, next);
      }
    }
  };
  walk(tree, folder);
  return out;
}

/** `javascript:` 북마클릿인가. */
export function isBookmarklet(url) {
  return /^\s*javascript:/i.test(String(url || ''));
}

/**
 * 실행 가능한 코드로 만든다(javascript: 접두사 제거 + 퍼센트 인코딩 디코딩).
 *
 * `chrome.bookmarks` 는 북마클릿 주소를 그대로 돌려주지 않고 퍼센트 인코딩해 저장한다.
 * - 한글 등 비ASCII: 항상 인코딩된다(`alert(이름)` → `alert(%EC%9D%B4%EB%A6%84)`).
 * - 공백·중괄호·따옴표 등: 북마크 관리자/주소 붙여넣기로 저장하면 `%20` `%7B` `%22` 로 들어간다.
 * 브라우저가 북마크를 직접 클릭할 때는 Chrome 이 디코딩해서 실행하지만,
 * 우리는 API 로 받은 주소를 그대로 주입하므로 여기서 같은 일을 해 줘야 한다.
 * (`const%20TARGET=...` 를 그대로 넣으면 SyntaxError 로 아무 일도 일어나지 않는다.)
 *
 * 이미 디코딩된 코드 안의 `'%20'` 같은 문자열 리터럴을 건드리지 않도록,
 * 북마클릿 인코딩 흔적이 실제로 있을 때만 디코딩한다.
 */
export function bookmarkletCode(url) {
  const code = String(url || '').replace(/^\s*javascript:/i, '').trim();
  if (!code || !/%[0-9A-Fa-f]{2}/.test(code)) return code;
  return looksPercentEncoded(code) ? decodePercentRuns(code).trim() : code;
}

/** 퍼센트 시퀀스 한 덩어리(`%20`, `%ED%95%9C`, `%20%7B` …). */
const PCT_RUN = /(?:%[0-9A-Fa-f]{2})+/g;

/**
 * 인코딩된 북마클릿으로 보이는 흔적.
 * - 멀티바이트(한글 등)는 Chrome 이 주소에 넣을 때 반드시 인코딩한다.
 * - `%7B` `%7D` `%22` `%5B` `%3C` `%60` `%7C` `%5C` `%5E` 는 코드에서 흔하고,
 *   문자열 리터럴로 쓰일 일은 거의 없다.
 * - `const%20` 처럼 키워드 바로 뒤에 붙은 `%20` 은 코드를 통째로 인코딩한 형태다.
 * - 그 밖에 `%20` 이 두 번 이상이고 코드에 실제 공백이 하나도 없으면 인코딩본으로 본다
 *   (`%20` 한 번짜리 URL 문자열(`?q=a%20b`)은 그대로 둔다).
 */
function looksPercentEncoded(code) {
  if (/%(?:C[2-9A-F]|D[0-9A-F]|E[0-9A-F]|F[0-4])/i.test(code)) return true;
  if (/%7B|%7D|%22|%5B|%5D|%3C|%3E|%5C|%60|%7C|%5E|%3B/i.test(code)) return true;
  if (
    /\b(?:const|let|var|return|function|if|else|for|while|switch|case|new|typeof|void|await|async|catch|try|throw|window|document|alert|console|location|setTimeout|setInterval|JSON|Math|Object|Array|String)%20/i.test(
      code,
    )
  ) {
    return true;
  }
  const spaces = (code.match(/%20/gi) || []).length;
  return spaces >= 2 && !/\s/.test(code);
}

/**
 * 퍼센트 시퀀스만 골라 디코딩한다.
 * `'100%'` 처럼 퍼센트 기호가 홀로 있는 코드에서도 `decodeURIComponent` 전체 실패(URIError)로
 * 코드가 망가지지 않도록, 시퀀스 덩어리마다 따로 시도한다.
 */
function decodePercentRuns(code) {
  return code.replace(PCT_RUN, (run) => {
    try {
      return decodeURIComponent(run);
    } catch {
      // UTF-8 조합이 깨진 덩어리: ASCII 바이트만 개별로 살리고 나머지는 그대로 둔다.
      return run.replace(/%([0-9A-Fa-f]{2})/g, (whole, hex) => {
        const byte = parseInt(hex, 16);
        return byte < 0x80 ? String.fromCharCode(byte) : whole;
      });
    }
  });
}

/**
 * 이름으로 북마크 고르기.
 * 1) 이름이 정확히 같은 것 → 2) 앞부분이 같은 것 → 3) 이름을 포함하는 것
 * 같은 순위 안에서는 북마클릿을 먼저, 그다음 최근에 추가한 것을 고른다.
 */
export function pickBookmark(list, title) {
  const needle = String(title || '').trim().toLowerCase();
  if (!needle) return null;
  const items = Array.isArray(list) ? list.filter((b) => b && b.url) : [];
  const rank = (b) => {
    const t = String(b.title || '').trim().toLowerCase();
    if (t === needle) return 0;
    if (t.startsWith(needle)) return 1;
    if (t.includes(needle)) return 2;
    return 9;
  };
  const scored = items
    .map((b) => ({ b, r: rank(b) }))
    .filter((x) => x.r < 9)
    .sort((a, b) => {
      if (a.r !== b.r) return a.r - b.r;
      const ab = a.b.bookmarklet ? 0 : 1;
      const bb = b.b.bookmarklet ? 0 : 1;
      if (ab !== bb) return ab - bb;
      return (b.b.dateAdded || 0) - (a.b.dateAdded || 0);
    });
  return scored.length ? scored[0].b : null;
}

/** 검색어로 목록 거르기(옵션·팝업 UI 용). */
export function searchBookmarks(list, query, limit = 20) {
  const needle = String(query || '').trim().toLowerCase();
  const items = Array.isArray(list) ? list : [];
  const matched = needle
    ? items.filter((b) => String(b.title || '').toLowerCase().includes(needle) || String(b.url || '').toLowerCase().includes(needle))
    : items;
  return matched.slice(0, Math.max(1, limit));
}

/** chrome.bookmarks.search 결과(트리 노드)를 평평한 목록으로 바꾼다. */
export function flattenSearchResults(nodes) {
  const out = [];
  for (const node of Array.isArray(nodes) ? nodes : []) {
    if (!node) continue;
    if (node.url) {
      out.push({
        id: String(node.id || ''),
        title: String(node.title || '').trim(),
        url: String(node.url || ''),
        folder: '',
        bookmarklet: isBookmarklet(node.url),
        dateAdded: Number(node.dateAdded || 0),
      });
    } else if (Array.isArray(node.children)) {
      out.push(...flattenBookmarks([node]));
    }
  }
  return out;
}

/** 작업 단계 설명에 쓸 짧은 문구. */
export function describeBookmark(bookmark) {
  if (!bookmark) return '북마크';
  const kind = bookmark.bookmarklet ? '북마클릿' : '페이지';
  return `${kind} · ${bookmark.title || bookmark.url}`;
}
