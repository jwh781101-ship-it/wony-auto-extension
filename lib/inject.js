/**
 * 주입 결과 해석 (chrome API 를 쓰지 않는 순수 로직).
 *
 * `chrome.userScripts.execute` 와 `chrome.scripting.executeScript` 는 모두
 * 프레임별 결과 배열을 돌려주며, 주입/실행이 실패하면 각 항목의 `error` 에 이유가 담긴다.
 * 이 배열을 확인하지 않으면 코드가 실행되지 않아도 성공으로 기록되므로,
 * 서비스워커가 쓰기 전에 여기서 한 번에 뽑아 쓴다.
 */

/** error 필드를 사람이 읽을 문자열로 만든다(문자열·Error·직렬화 객체 모두 허용). */
export function errorText(value) {
  if (!value) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'object') {
    const message = value.message || value.reason || value.description;
    if (message) return String(message);
    try {
      return JSON.stringify(value);
    } catch {
      return String(value);
    }
  }
  return String(value);
}

/** 주입 결과 배열에서 첫 번째 오류 메시지(없으면 빈 문자열). */
export function firstInjectionError(results) {
  for (const item of Array.isArray(results) ? results : []) {
    if (!item) continue;
    const text = errorText(item.error);
    if (text) return text;
  }
  return '';
}

/** 결과 배열이 실제로 무언가를 돌려줬는지(프레임 결과 포함). */
export function injectionRan(results) {
  const list = Array.isArray(results) ? results.filter(Boolean) : [];
  if (!list.length) return false;
  return list.some((item) => 'result' in item || !item.error);
}

/** `{ok:false, message}` 형태(evalRunner)를 오류 문자열로 바꾼다. */
export function evalFailure(results) {
  const first = (Array.isArray(results) ? results : [])[0];
  const value = first && first.result;
  if (!value || value.ok !== false) return null;
  return { message: errorText(value.message) || '스크립트 실행 오류', csp: Boolean(value.csp) };
}
