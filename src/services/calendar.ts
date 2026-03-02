import dayjs from "dayjs";
import utc from "dayjs/plugin/utc.js";
import timezone from "dayjs/plugin/timezone.js";
import { getCalendarClient } from "../lib/google-auth.js";
import type { BusyData, BusyPeriod } from "../types/index.js";

dayjs.extend(utc);
dayjs.extend(timezone);

const KST = "Asia/Seoul";
export const DEFAULT_CALENDAR_ID = process.env.GOOGLE_CALENDAR_ID || "primary";

/**
 * FreeBusy API로 참석자/회의실의 busy 시간대 조회
 */
export async function checkAvailability(
  emails: string[],
  roomCalendarIds: string[],
  dateStart: string, // YYYY-MM-DD
  dateEnd: string    // YYYY-MM-DD
): Promise<BusyData> {
  const calendar = getCalendarClient();

  const allIds = [...emails, ...roomCalendarIds];
  const items = allIds.map((id) => ({ id }));

  // dateEnd는 exclusive이므로 하루 더함
  const timeMin = dayjs.tz(dateStart, KST).startOf("day").format();
  const timeMax = dayjs.tz(dateEnd, KST).add(1, "day").startOf("day").format();

  const response = await calendar.freebusy.query({
    requestBody: {
      timeMin,
      timeMax,
      timeZone: KST,
      items,
    },
  });

  const busyData: BusyData = {};
  const calendars = response.data.calendars ?? {};

  for (const id of allIds) {
    const calData = calendars[id];
    busyData[id] = (calData?.busy ?? []).map((period) => ({
      start: period.start ?? "",
      end: period.end ?? "",
    })) as BusyPeriod[];
  }

  return busyData;
}

/**
 * Google Calendar에 이벤트 생성
 */
export async function bookMeeting(params: {
  summary: string;
  start: string;       // ISO 8601 with timezone
  end: string;         // ISO 8601 with timezone
  roomCalendarId: string;
  roomName: string;
  attendeeEmails: string[];
}): Promise<{ event_id: string; calendar_id: string }> {
  const calendar = getCalendarClient();

  const attendees = [
    ...params.attendeeEmails.map((email) => ({ email })),
    { email: params.roomCalendarId, resource: true },
  ];

  const response = await calendar.events.insert({
    calendarId: DEFAULT_CALENDAR_ID,
    requestBody: {
      summary: params.summary,
      start: {
        dateTime: params.start,
        timeZone: "Asia/Seoul",
      },
      end: {
        dateTime: params.end,
        timeZone: "Asia/Seoul",
      },
      attendees,
      location: params.roomName,
    },
  });

  const eventId = response.data.id;
  if (!eventId) {
    throw new Error("Failed to create calendar event: no event ID returned");
  }

  return { event_id: eventId, calendar_id: DEFAULT_CALENDAR_ID };
}

/**
 * 기존 이벤트 수정
 */
export async function updateMeeting(params: {
  eventId: string;
  calendarId: string;
  changes: {
    summary?: string;
    start?: string;
    end?: string;
    attendeeEmails?: string[];
    roomCalendarId?: string;
    roomName?: string;
  };
}): Promise<void> {
  const calendar = getCalendarClient();

  // 기존 이벤트 조회
  const existing = await calendar.events.get({
    calendarId: params.calendarId,
    eventId: params.eventId,
  });

  const existingData = existing.data;
  const patch: Record<string, unknown> = {};

  if (params.changes.summary) {
    patch.summary = params.changes.summary;
  }
  if (params.changes.start) {
    patch.start = { dateTime: params.changes.start, timeZone: "Asia/Seoul" };
  }
  if (params.changes.end) {
    patch.end = { dateTime: params.changes.end, timeZone: "Asia/Seoul" };
  }
  if (params.changes.attendeeEmails) {
    // 기존 resource attendee 유지 + 새 참석자
    const existingResources = (existingData.attendees ?? []).filter(
      (a) => a.resource === true
    );
    const newAttendees = params.changes.attendeeEmails.map((email) => ({ email }));

    // 새 회의실이 있으면 교체
    if (params.changes.roomCalendarId) {
      patch.attendees = [
        ...newAttendees,
        { email: params.changes.roomCalendarId, resource: true },
      ];
    } else {
      patch.attendees = [...newAttendees, ...existingResources];
    }

    if (params.changes.roomName) {
      patch.location = params.changes.roomName;
    }
  }

  await calendar.events.patch({
    calendarId: params.calendarId,
    eventId: params.eventId,
    requestBody: patch,
  });
}

/**
 * 이벤트 삭제
 */
export async function cancelMeeting(eventId: string, calendarId: string): Promise<void> {
  const calendar = getCalendarClient();

  await calendar.events.delete({
    calendarId,
    eventId,
  });
}
