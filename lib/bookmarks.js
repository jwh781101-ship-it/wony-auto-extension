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

/** 실행 가능한 코드로 만든다(javascript: 접두사 제거). */
export function bookmarkletCode(url) {
  return String(url || '').replace(/^\s*javascript:/i, '').trim();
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
