/** 다운로드 저장 경로 계산 · 순수 로직. */

export function safeSegment(name, fallback = '작업') {
  const cleaned = String(name || '')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^\.+/, '')
    .slice(0, 60);
  return cleaned || fallback;
}

export function baseName(filename) {
  const parts = String(filename || 'download').split(/[\\/]/);
  const last = parts[parts.length - 1].replace(/^\.+/, '');
  return last || 'download';
}

/**
 * 실행 중 내려받는 파일을 `WonyAuto/{작업 이름}/{원래 파일명}` 으로 제안한다.
 * (브라우저 다운로드 폴더 기준 상대 경로)
 */
export function downloadPath(taskName, filename, root = 'WonyAuto') {
  return `${safeSegment(root, 'WonyAuto')}/${safeSegment(taskName)}/${baseName(filename)}`;
}
