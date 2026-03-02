import type { Tool } from "@anthropic-ai/sdk/resources/index.js";
import { z } from "zod";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc.js";
import timezone from "dayjs/plugin/timezone.js";
import { checkAvailability, bookMeeting, updateMeeting, /* cancelMeeting, */ DEFAULT_CALENDAR_ID } from "../services/calendar.js";
import { findSlots } from "../services/scheduler.js";
import { MEETING_ROOMS } from "../config/rooms.js";
import type { BusyData } from "../types/index.js";

dayjs.extend(utc);
dayjs.extend(timezone);

const KST = "Asia/Seoul";

/**
 * 어떤 날짜 형식이든 → KST 기준 "YYYY-MM-DD"
 */
function normalizeDate(input: string): string {
  if (/^\d{4}-\d{2}-\d{2}$/.test(input)) return input;
  const d = dayjs(input).tz(KST);
  if (!d.isValid()) throw new Error(`Invalid date: "${input}"`);
  return d.format("YYYY-MM-DD");
}

/**
 * 어떤 시간 형식이든 → KST 기준 "HH:mm"
 */
function normalizeTime(input: string): string {
  if (/^\d{2}:\d{2}$/.test(input)) return input;
  const d = dayjs(input).tz(KST);
  if (!d.isValid()) throw new Error(`Invalid time: "${input}"`);
  return d.format("HH:mm");
}

/**
 * LLM이 잘라낸 calendar ID를 MEETING_ROOMS 기준으로 복원
 * e.g. "c_188acm03qghfggdtn77u49jk1kgo6" → "c_188acm03qghfggdtn77u49jk1kgo6@resource.calendar.google.com"
 * e.g. "room-turing" (room.id) → full calendarId
 * 일치하는 룸이 없으면 원본 반환
 */
function resolveCalendarId(raw: string): string {
  // 1) 완전 일치
  const exact = MEETING_ROOMS.find((r) => r.calendarId === raw);
  if (exact) return exact.calendarId;

  // 2) room.id 일치 (e.g. "room-turing")
  const byId = MEETING_ROOMS.find((r) => r.id === raw);
  if (byId) return byId.calendarId;

  // 3) calendarId가 raw로 시작 (suffix 잘림 케이스)
  const byPrefix = MEETING_ROOMS.find((r) => r.calendarId.startsWith(raw));
  if (byPrefix) return byPrefix.calendarId;

  // 4) raw가 calendarId를 포함 (그 외 변형)
  const byIncludes = MEETING_ROOMS.find((r) => raw.includes(r.calendarId) || r.calendarId.includes(raw));
  if (byIncludes) return byIncludes.calendarId;

  return raw;
}

/**
 * Tool 실행 함수 — runner의 agent loop에서 호출
 */
export async function executeTool(name: string, input: Record<string, unknown>): Promise<string> {
  switch (name) {
    case "check_availability": {
      const args = z.object({
        emails: z.array(z.string()),
        room_calendar_ids: z.array(z.string()),
        date_start: z.string(),
        date_end: z.string(),
      }).parse(input);

      const roomIds = args.room_calendar_ids.length > 0
        ? args.room_calendar_ids.map(resolveCalendarId)
        : MEETING_ROOMS.map((r) => r.calendarId);

      const busyData = await checkAvailability(
        args.emails,
        roomIds,
        normalizeDate(args.date_start),
        normalizeDate(args.date_end)
      );
      return JSON.stringify(busyData, null, 2);
    }

    case "get_room_availability": {
      const args = z.object({
        room_calendar_ids: z.array(z.string()).optional(),
        date_start: z.string(),
        date_end: z.string(),
      }).parse(input);

      const roomIds = args.room_calendar_ids && args.room_calendar_ids.length > 0
        ? args.room_calendar_ids.map(resolveCalendarId)
        : MEETING_ROOMS.map((r) => r.calendarId);

      const busyData = await checkAvailability(
        [],
        roomIds,
        normalizeDate(args.date_start),
        normalizeDate(args.date_end)
      );

      const result = MEETING_ROOMS
        .filter((room) => roomIds.includes(room.calendarId))
        .map((room) => ({
          room_id: room.id,
          room_name: room.name,
          calendar_id: room.calendarId,
          capacity: room.capacity,
          busy_periods: busyData[room.calendarId] ?? [],
        }));

      return JSON.stringify(result, null, 2);
    }

    case "check_time_conflict": {
      const args = z.object({
        room_calendar_id: z.string(),
        start: z.string(), // ISO 8601
        end: z.string(),   // ISO 8601
      }).parse(input);

      const resolvedRoomId = resolveCalendarId(args.room_calendar_id);
      const date = dayjs(args.start).tz(KST).format("YYYY-MM-DD");
      const busyData = await checkAvailability([], [resolvedRoomId], date, date);
      const periods = busyData[resolvedRoomId] ?? [];

      const reqStart = dayjs(args.start);
      const reqEnd = dayjs(args.end);

      const conflicting = periods.filter((p) => {
        const pStart = dayjs(p.start);
        const pEnd = dayjs(p.end);
        return reqStart.isBefore(pEnd) && reqEnd.isAfter(pStart);
      });

      return JSON.stringify({
        conflict: conflicting.length > 0,
        busy_periods: conflicting,
      });
    }

    case "find_slot": {
      const args = z.object({
        busy_data: z.record(z.string(), z.array(z.object({ start: z.string(), end: z.string() }))),
        attendee_emails: z.array(z.string()),
        duration_minutes: z.number().optional(),
        preferred_start: z.string().optional(),
        preferred_end: z.string().optional(),
        date_start: z.string(),
        date_end: z.string(),
      }).parse(input);

      const slots = findSlots({
        busyData: args.busy_data as BusyData,
        attendeeEmails: args.attendee_emails,
        durationMinutes: args.duration_minutes,
        preferredStart: args.preferred_start ? normalizeTime(args.preferred_start) : undefined,
        preferredEnd: args.preferred_end ? normalizeTime(args.preferred_end) : undefined,
        dateStart: normalizeDate(args.date_start),
        dateEnd: normalizeDate(args.date_end),
        limit: 5,
      });

      if (slots.length === 0) return JSON.stringify({ slots: [], message: "가능한 슬롯을 찾을 수 없습니다." });
      return JSON.stringify({ slots });
    }

    case "book_meeting": {
      const args = z.object({
        summary: z.string(),
        start: z.string(),
        end: z.string(),
        room_calendar_id: z.string(),
        room_name: z.string(),
        attendee_emails: z.array(z.string()),
      }).parse(input);

      const result = await bookMeeting({
        summary: args.summary,
        start: args.start,
        end: args.end,
        roomCalendarId: resolveCalendarId(args.room_calendar_id),
        roomName: args.room_name,
        attendeeEmails: args.attendee_emails,
      });
      return JSON.stringify(result);
    }

    case "update_meeting": {
      const args = z.object({
        event_id: z.string(),
        changes: z.object({
          summary: z.string().optional(),
          start: z.string().optional(),
          end: z.string().optional(),
          attendee_emails: z.array(z.string()).optional(),
          room_calendar_id: z.string().optional(),
          room_name: z.string().optional(),
        }),
      }).parse(input);

      await updateMeeting({
        eventId: args.event_id,
        calendarId: DEFAULT_CALENDAR_ID,
        changes: {
          summary: args.changes.summary,
          start: args.changes.start,
          end: args.changes.end,
          attendeeEmails: args.changes.attendee_emails,
          roomCalendarId: args.changes.room_calendar_id
            ? resolveCalendarId(args.changes.room_calendar_id)
            : undefined,
          roomName: args.changes.room_name,
        },
      });
      return JSON.stringify({ success: true });
    }

    // cancel_meeting: 비활성화 — 취소는 Google Calendar에서 직접 처리
    // case "cancel_meeting": {
    //   const args = z.object({
    //     event_id: z.string(),
    //   }).parse(input);
    //   await cancelMeeting(args.event_id, DEFAULT_CALENDAR_ID);
    //   return JSON.stringify({ success: true });
    // }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

/**
 * Anthropic Messages API tool definitions
 */
export const TOOL_DEFINITIONS: Tool[] = [
  {
    name: "check_availability",
    description: "Query busy times for both attendees and meeting rooms using the FreeBusy API. Use this when you need to find a slot that works for specific attendees AND a room simultaneously. Pass the result directly to find_slot.",
    input_schema: {
      type: "object",
      properties: {
        emails: { type: "array", items: { type: "string" }, description: "List of attendee email addresses" },
        room_calendar_ids: { type: "array", items: { type: "string" }, description: "List of room calendar IDs to check. Pass an empty array to check all rooms." },
        date_start: { type: "string", description: "Start date of the query range (YYYY-MM-DD)" },
        date_end: { type: "string", description: "End date of the query range (YYYY-MM-DD)" },
      },
      required: ["emails", "room_calendar_ids", "date_start", "date_end"],
    },
  },
  {
    name: "get_room_availability",
    description: "Query busy times for meeting rooms only, without any attendees. Use this when you need to check when a specific room is free, independent of any attendee schedules (e.g. 'when is Room A available?'). Do NOT use this for booking — use check_availability instead.",
    input_schema: {
      type: "object",
      properties: {
        room_calendar_ids: { type: "array", items: { type: "string" }, description: "List of room calendar IDs to check. Pass an empty array to check all rooms." },
        date_start: { type: "string", description: "Start date of the query range (YYYY-MM-DD)" },
        date_end: { type: "string", description: "End date of the query range (YYYY-MM-DD)" },
      },
      required: ["date_start", "date_end"],
    },
  },
  {
    name: "check_time_conflict",
    description: "Check whether a specific time slot is already booked in a given meeting room. Call this BEFORE modifying a booking whenever the user requests a specific new time or room. Returns conflict: true/false and the conflicting busy periods.",
    input_schema: {
      type: "object",
      properties: {
        room_calendar_id: { type: "string", description: "Calendar ID of the meeting room to check" },
        start: { type: "string", description: "Requested start time in ISO 8601 with timezone (e.g. 2026-03-03T15:00:00+09:00)" },
        end: { type: "string", description: "Requested end time in ISO 8601 with timezone" },
      },
      required: ["room_calendar_id", "start", "end"],
    },
  },
  {
    name: "find_slot",
    description: "Compute up to 5 available meeting slots from busy time data. Returns a slots array where slots[0] is the earliest available slot — use this for booking. slots[1] through slots[4] are alternatives to present to the user. Each slot contains: start (ISO 8601), end (ISO 8601), room_id, room_name, and room_calendar_id.",
    input_schema: {
      type: "object",
      properties: {
        busy_data: {
          type: "object",
          description: "Busy time map from check_availability. Keys are calendar IDs, values are arrays of {start, end} busy periods.",
          additionalProperties: {
            type: "array",
            items: {
              type: "object",
              properties: { start: { type: "string" }, end: { type: "string" } },
              required: ["start", "end"],
            },
          },
        },
        attendee_emails: { type: "array", items: { type: "string" }, description: "List of attendee email addresses" },
        duration_minutes: { type: "number", description: "Meeting duration in minutes. Defaults to 60." },
        preferred_start: { type: "string", description: "Preferred start time in HH:MM format (KST). Defaults to 13:00." },
        preferred_end: { type: "string", description: "Preferred end time in HH:MM format (KST). Defaults to 18:00." },
        date_start: { type: "string", description: "Start date of the search range (YYYY-MM-DD)" },
        date_end: { type: "string", description: "End date of the search range (YYYY-MM-DD)" },
      },
      required: ["busy_data", "attendee_emails", "date_start", "date_end"],
    },
  },
  {
    name: "book_meeting",
    description: "Create a Google Calendar event for a meeting. Use the slot data from find_slot (slots[0]) to populate start, end, room_calendar_id, and room_name.",
    input_schema: {
      type: "object",
      properties: {
        summary: { type: "string", description: "Meeting title" },
        start: { type: "string", description: "Start time in ISO 8601 with timezone (e.g. 2026-03-03T14:00:00+09:00)" },
        end: { type: "string", description: "End time in ISO 8601 with timezone" },
        room_calendar_id: { type: "string", description: "Calendar ID of the meeting room (from slots[0].room_calendar_id)" },
        room_name: { type: "string", description: "Display name of the meeting room (from slots[0].room_name)" },
        attendee_emails: { type: "array", items: { type: "string" }, description: "List of attendee email addresses" },
      },
      required: ["summary", "start", "end", "room_calendar_id", "room_name", "attendee_emails"],
    },
  },
  {
    name: "update_meeting",
    description: "Modify an existing Google Calendar event. Only include the fields that need to change in the changes object.",
    input_schema: {
      type: "object",
      properties: {
        event_id: { type: "string", description: "ID of the event to update" },
        changes: {
          type: "object",
          description: "Fields to update. Only include fields that are changing.",
          properties: {
            summary: { type: "string", description: "New meeting title" },
            start: { type: "string", description: "New start time (ISO 8601 with timezone)" },
            end: { type: "string", description: "New end time (ISO 8601 with timezone)" },
            attendee_emails: { type: "array", items: { type: "string" }, description: "Updated list of attendee email addresses" },
            room_calendar_id: { type: "string", description: "Calendar ID of the new meeting room" },
            room_name: { type: "string", description: "Display name of the new meeting room" },
          },
        },
      },
      required: ["event_id", "changes"],
    },
  },
  // cancel_meeting: 비활성화 — 취소는 Google Calendar에서 직접 처리
  // {
  //   name: "cancel_meeting",
  //   description: "Delete a Google Calendar event. Use the event_id from the existing booking in the request context.",
  //   input_schema: {
  //     type: "object",
  //     properties: {
  //       event_id: { type: "string", description: "ID of the event to cancel" },
  //     },
  //     required: ["event_id"],
  //   },
  // },
];
