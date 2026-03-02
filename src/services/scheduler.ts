import dayjs from "dayjs";
import utc from "dayjs/plugin/utc.js";
import timezone from "dayjs/plugin/timezone.js";
import { MEETING_ROOMS } from "../config/rooms.js";
import { SCHEDULING_DEFAULTS } from "../config/env.js";
import type { BusyData, BusyPeriod, Slot } from "../types/index.js";

dayjs.extend(utc);
dayjs.extend(timezone);

const KST = "Asia/Seoul";

/**
 * 두 시간대가 겹치는지 확인
 */
function overlaps(
  aStart: Date,
  aEnd: Date,
  bStart: Date,
  bEnd: Date
): boolean {
  return aStart < bEnd && aEnd > bStart;
}

/**
 * 특정 슬롯이 busy 시간대와 겹치는지 확인
 */
function isBusy(slotStart: Date, slotEnd: Date, busyPeriods: BusyPeriod[]): boolean {
  return busyPeriods.some((period) => {
    const bStart = new Date(period.start);
    const bEnd = new Date(period.end);
    return overlaps(slotStart, slotEnd, bStart, bEnd);
  });
}

/**
 * 한국 시간대 기준으로 날짜 리스트 생성 (영업일만)
 * dateStart, dateEnd: YYYY-MM-DD
 */
function getBusinessDays(dateStart: string, dateEnd: string): string[] {
  const days: string[] = [];
  let current = dayjs.tz(dateStart, KST);
  const end = dayjs.tz(dateEnd, KST);

  while (current.isBefore(end) || current.isSame(end, "day")) {
    const dow = current.day(); // 0=일, 6=토
    if (dow !== 0 && dow !== 6) {
      days.push(current.format("YYYY-MM-DD"));
    }
    current = current.add(1, "day");
  }

  return days;
}

/**
 * 선호 시간대 내에서 슬롯 후보 목록 생성 (30분 단위)
 * preferredStart, preferredEnd: "HH:MM"
 */
function generateSlotCandidates(
  date: string,
  preferredStart: string,
  preferredEnd: string,
  durationMinutes: number
): Array<{ start: Date; end: Date }> {
  const candidates: Array<{ start: Date; end: Date }> = [];

  const dayStart = dayjs.tz(`${date} ${preferredStart}`, "YYYY-MM-DD HH:mm", KST);
  const dayEnd = dayjs.tz(`${date} ${preferredEnd}`, "YYYY-MM-DD HH:mm", KST);

  // 30분 단위로 슬롯 생성
  let current = dayStart;
  while (current.add(durationMinutes, "minute").valueOf() <= dayEnd.valueOf()) {
    candidates.push({
      start: current.toDate(),
      end: current.add(durationMinutes, "minute").toDate(),
    });
    current = current.add(30, "minute");
  }

  return candidates;
}

/**
 * busy 데이터를 받아 가능한 슬롯 목록 계산
 * 선호 시간대 우선, 빠른 순서로 최대 limit개 반환
 * 회의실도 함께 검색
 */
export function findSlots(params: {
  busyData: BusyData;
  attendeeEmails: string[];
  durationMinutes?: number;
  preferredStart?: string;
  preferredEnd?: string;
  dateStart: string;
  dateEnd: string;
  limit?: number;
}): Slot[] {
  const {
    busyData,
    attendeeEmails,
    durationMinutes = SCHEDULING_DEFAULTS.DURATION_MINUTES,
    preferredStart = SCHEDULING_DEFAULTS.PREFERRED_START,
    preferredEnd = SCHEDULING_DEFAULTS.PREFERRED_END,
    dateStart,
    dateEnd,
    limit = 3,
  } = params;

  const businessDays = getBusinessDays(dateStart, dateEnd);
  const results: Slot[] = [];

  // 날짜 순서대로 슬롯 탐색
  for (const date of businessDays) {
    if (results.length >= limit) break;

    const candidates = generateSlotCandidates(date, preferredStart, preferredEnd, durationMinutes);

    for (const { start, end } of candidates) {
      if (results.length >= limit) break;

      // 모든 참석자가 가능한지 확인
      const attendeesAvailable = attendeeEmails.every((email) => {
        const busy = busyData[email] ?? [];
        return !isBusy(start, end, busy);
      });

      if (!attendeesAvailable) continue;

      // 가용한 회의실 찾기
      const availableRoom = MEETING_ROOMS.find((room) => {
        const roomBusy = busyData[room.calendarId] ?? [];
        return !isBusy(start, end, roomBusy);
      });

      if (availableRoom) {
        results.push({
          start: formatKST(start),
          end: formatKST(end),
          room_id: availableRoom.id,
          room_name: availableRoom.name,
          room_calendar_id: availableRoom.calendarId,
        });
      }
    }
  }

  return results;
}

/**
 * Date를 KST ISO 8601 문자열로 변환
 * 예: "2026-03-03T14:00:00+09:00"
 */
function formatKST(date: Date): string {
  return dayjs(date).tz(KST).format("YYYY-MM-DDTHH:mm:ssZ");
}

/**
 * 오늘부터 N영업일 후 날짜 반환 (YYYY-MM-DD)
 */
export function getDateRange(businessDaysCount: number = SCHEDULING_DEFAULTS.SEARCH_DAYS): {
  dateStart: string;
  dateEnd: string;
} {
  const kstToday = dayjs().tz(KST);
  const dateStart = kstToday.format("YYYY-MM-DD");

  // N영업일 후 계산
  let endDate = kstToday;
  let counted = 0;
  while (counted < businessDaysCount) {
    endDate = endDate.add(1, "day");
    const dow = endDate.day();
    if (dow !== 0 && dow !== 6) {
      counted++;
    }
  }

  return { dateStart, dateEnd: endDate.format("YYYY-MM-DD") };
}
