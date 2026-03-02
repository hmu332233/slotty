import type { Tool } from "@anthropic-ai/sdk/resources/index.js";
import { z } from "zod";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc.js";
import timezone from "dayjs/plugin/timezone.js";
import { checkAvailability, bookMeeting, updateMeeting, cancelMeeting } from "../services/calendar.js";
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
        ? args.room_calendar_ids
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
        ? args.room_calendar_ids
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
        limit: 3,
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
        roomCalendarId: args.room_calendar_id,
        roomName: args.room_name,
        attendeeEmails: args.attendee_emails,
      });
      return JSON.stringify(result);
    }

    case "update_meeting": {
      const args = z.object({
        event_id: z.string(),
        calendar_id: z.string(),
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
        calendarId: args.calendar_id,
        changes: {
          summary: args.changes.summary,
          start: args.changes.start,
          end: args.changes.end,
          attendeeEmails: args.changes.attendee_emails,
          roomCalendarId: args.changes.room_calendar_id,
          roomName: args.changes.room_name,
        },
      });
      return JSON.stringify({ success: true });
    }

    case "cancel_meeting": {
      const args = z.object({
        event_id: z.string(),
        calendar_id: z.string(),
      }).parse(input);

      await cancelMeeting(args.event_id, args.calendar_id);
      return JSON.stringify({ success: true });
    }

    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

/**
 * Anthropic Messages API tool 정의
 */
export const TOOL_DEFINITIONS: Tool[] = [
  {
    name: "check_availability",
    description: "참석자와 회의실의 busy 시간대를 조회합니다. FreeBusy API를 사용합니다.",
    input_schema: {
      type: "object",
      properties: {
        emails: { type: "array", items: { type: "string" }, description: "참석자 이메일 목록" },
        room_calendar_ids: { type: "array", items: { type: "string" }, description: "회의실 캘린더 ID 목록. 비어있으면 모든 회의실을 조회합니다." },
        date_start: { type: "string", description: "조회 시작 날짜 (YYYY-MM-DD)" },
        date_end: { type: "string", description: "조회 종료 날짜 (YYYY-MM-DD)" },
      },
      required: ["emails", "room_calendar_ids", "date_start", "date_end"],
    },
  },
  {
    name: "get_room_availability",
    description: "회의실의 busy 시간대를 조회합니다. 참석자 없이 순수하게 회의실 가용성만 확인할 때 사용합니다.",
    input_schema: {
      type: "object",
      properties: {
        room_calendar_ids: { type: "array", items: { type: "string" }, description: "조회할 회의실 캘린더 ID 목록. 비어있으면 모든 회의실 조회" },
        date_start: { type: "string", description: "조회 시작 날짜 (YYYY-MM-DD)" },
        date_end: { type: "string", description: "조회 종료 날짜 (YYYY-MM-DD)" },
      },
      required: ["date_start", "date_end"],
    },
  },
  {
    name: "find_slot",
    description: "busy 시간 데이터를 받아 참석자 모두가 가능한 슬롯 후보 목록(최대 3개)을 계산합니다. slots[0]이 가장 빠른 슬롯입니다.",
    input_schema: {
      type: "object",
      properties: {
        busy_data: {
          type: "object",
          description: "check_availability 결과. 캘린더 ID → busy 시간 배열",
          additionalProperties: {
            type: "array",
            items: {
              type: "object",
              properties: { start: { type: "string" }, end: { type: "string" } },
              required: ["start", "end"],
            },
          },
        },
        attendee_emails: { type: "array", items: { type: "string" }, description: "참석자 이메일 목록" },
        duration_minutes: { type: "number", description: "미팅 시간(분). 기본값 60" },
        preferred_start: { type: "string", description: "선호 시작 시각 HH:MM. 기본값 13:00" },
        preferred_end: { type: "string", description: "선호 종료 시각 HH:MM. 기본값 18:00" },
        date_start: { type: "string", description: "검색 시작 날짜 (YYYY-MM-DD)" },
        date_end: { type: "string", description: "검색 종료 날짜 (YYYY-MM-DD)" },
      },
      required: ["busy_data", "attendee_emails", "date_start", "date_end"],
    },
  },
  {
    name: "book_meeting",
    description: "Google Calendar에 미팅 이벤트를 생성합니다.",
    input_schema: {
      type: "object",
      properties: {
        summary: { type: "string", description: "미팅 제목" },
        start: { type: "string", description: "시작 시각 (ISO 8601 with timezone, 예: 2026-03-03T14:00:00+09:00)" },
        end: { type: "string", description: "종료 시각 (ISO 8601 with timezone)" },
        room_calendar_id: { type: "string", description: "회의실 캘린더 ID" },
        room_name: { type: "string", description: "회의실 이름" },
        attendee_emails: { type: "array", items: { type: "string" }, description: "참석자 이메일 목록" },
      },
      required: ["summary", "start", "end", "room_calendar_id", "room_name", "attendee_emails"],
    },
  },
  {
    name: "update_meeting",
    description: "기존 Google Calendar 미팅 이벤트를 수정합니다.",
    input_schema: {
      type: "object",
      properties: {
        event_id: { type: "string", description: "수정할 이벤트 ID" },
        calendar_id: { type: "string", description: "이벤트가 속한 캘린더 ID (book_meeting 결과의 calendar_id)" },
        changes: {
          type: "object",
          description: "변경할 필드",
          properties: {
            summary: { type: "string", description: "변경할 미팅 제목" },
            start: { type: "string", description: "변경할 시작 시각 (ISO 8601 with timezone)" },
            end: { type: "string", description: "변경할 종료 시각 (ISO 8601 with timezone)" },
            attendee_emails: { type: "array", items: { type: "string" }, description: "변경할 참석자 이메일 목록" },
            room_calendar_id: { type: "string", description: "변경할 회의실 캘린더 ID" },
            room_name: { type: "string", description: "변경할 회의실 이름" },
          },
        },
      },
      required: ["event_id", "calendar_id", "changes"],
    },
  },
  {
    name: "cancel_meeting",
    description: "Google Calendar 미팅 이벤트를 삭제합니다.",
    input_schema: {
      type: "object",
      properties: {
        event_id: { type: "string", description: "삭제할 이벤트 ID" },
        calendar_id: { type: "string", description: "이벤트가 속한 캘린더 ID (book_meeting 결과의 calendar_id)" },
      },
      required: ["event_id", "calendar_id"],
    },
  },
];
