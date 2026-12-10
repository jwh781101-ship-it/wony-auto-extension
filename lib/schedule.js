/**
 * 예약 계산 (수동 / 매일 / 매주 / 매월) · 순수 로직.
 * 시각 비교는 모두 "로컬 시간" 기준의 Date 객체로 다룬다.
 */
import { normalizeSchedule, parseHHMM } from './model.js';

function atTime(base, hour, minute) {
  const d = new Date(base.getTime());
  d.setHours(hour, minute, 0, 0);
  return d;
}

function daysInMonth(year, month /* 1-12 */) {
  return new Date(year, month, 0).getDate();
}

function slotKey(d) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 지금 이후 가장 가까운 예약 시각. 수동이면 null. */
export function nextRun(schedule, now = new Date()) {
  const s = normalizeSchedule(schedule);
  if (s.type === 'manual') return null;
  const [hour, minute] = parseHHMM(s.time);

  if (s.type === 'daily') {
    let candidate = atTime(now, hour, minute);
    if (candidate <= now) candidate = new Date(candidate.getTime() + 86400000);
    return candidate;
  }

  if (s.type === 'weekly') {
    const days = s.days || [0, 1, 2, 3, 4];
    for (let offset = 0; offset <= 7; offset += 1) {
      const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
      const weekday = (day.getDay() + 6) % 7; // 0=월 … 6=일
      if (!days.includes(weekday)) continue;
      const candidate = atTime(day, hour, minute);
      if (candidate > now) return candidate;
    }
    return null;
  }

  // monthly
  const dayNum = Math.min(s.day || 1, daysInMonth(now.getFullYear(), now.getMonth() + 1));
  let candidate = atTime(new Date(now.getFullYear(), now.getMonth(), dayNum), hour, minute);
  if (candidate > now) return candidate;
  const nextMonth = new Date(now.getFullYear(), now.getMonth() + 1, 1);
  const nextDayNum = Math.min(s.day || 1, daysInMonth(nextMonth.getFullYear(), nextMonth.getMonth() + 1));
  candidate = atTime(new Date(nextMonth.getFullYear(), nextMonth.getMonth(), nextDayNum), hour, minute);
  return candidate;
}

/** 지금 시각 기준으로 이미 지나간 가장 최근 예약 시각. */
export function latestOccurrence(schedule, now = new Date()) {
  const s = normalizeSchedule(schedule);
  if (s.type === 'manual') return null;
  const [hour, minute] = parseHHMM(s.time);

  if (s.type === 'daily') {
    const today = atTime(now, hour, minute);
    return today <= now ? today : new Date(today.getTime() - 86400000);
  }

  if (s.type === 'weekly') {
    const days = s.days || [0, 1, 2, 3, 4];
    for (let offset = 0; offset <= 8; offset += 1) {
      const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() - offset);
      const weekday = (day.getDay() + 6) % 7;
      if (!days.includes(weekday)) continue;
      const candidate = atTime(day, hour, minute);
      if (candidate <= now) return candidate;
    }
    return null;
  }

  const dayNum = Math.min(s.day || 1, daysInMonth(now.getFullYear(), now.getMonth() + 1));
  const candidate = atTime(new Date(now.getFullYear(), now.getMonth(), dayNum), hour, minute);
  if (candidate <= now) return candidate;
  const prev = new Date(now.getFullYear(), now.getMonth() - 1, 1);
  const prevDayNum = Math.min(s.day || 1, daysInMonth(prev.getFullYear(), prev.getMonth() + 1));
  return atTime(new Date(prev.getFullYear(), prev.getMonth(), prevDayNum), hour, minute);
}

/**
 * 지금 실행해야 하는 예약 슬롯이면 그 슬롯 키를, 아니면 null 을 돌려준다.
 * - 이미 실행한 슬롯(lastSlot)은 다시 실행하지 않는다.
 * - 놓친 예약은 허용 시간(graceMinutes) 안에서만 따라잡는다.
 */
export function dueSlot(task, now = new Date(), graceMinutes = 15) {
  if (!task || !task.enabled) return null;
  const s = normalizeSchedule(task.schedule);
  if (s.type === 'manual') return null;
  const slot = latestOccurrence(s, now);
  if (!slot) return null;
  const key = slotKey(slot);
  if (task.lastSlot === key) return null;
  const lateMs = now.getTime() - slot.getTime();
  if (lateMs < 0) return null;
  if (lateMs > Math.max(0, graceMinutes) * 60000 + 59000) return null;
  return key;
}

export { slotKey };
