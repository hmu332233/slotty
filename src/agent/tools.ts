import { tool, createSdkMcpServer } from "@anthropic-ai/claude-agent-sdk";
import { z } from "zod";
import { checkAvailability, bookMeeting, updateMeeting, cancelMeeting } from "../services/calendar.js";
import { findSlot } from "../services/scheduler.js";
import { MEETING_ROOMS } from "../config/rooms.js";
import type { BusyData } from "../types/index.js";

/**
 * check_availability tool
 * 참석자와 회의실의 busy 시간대를 FreeBusy API로 조회
 */
const checkAvailabilityTool = tool(
  "check_availability",
  "참석자와 회의실의 busy 시간대를 조회합니다. FreeBusy API를 사용합니다.",
  {
    emails: z.array(z.string()).describe("참석자 이메일 목록"),
    room_calendar_ids: z.array(z.string()).describe("회의실 캘린더 ID 목록. 비어있으면 모든 회의실을 조회합니다."),
    date_start: z.string().describe("조회 시작 날짜 (YYYY-MM-DD)"),
    date_end: z.string().describe("조회 종료 날짜 (YYYY-MM-DD)"),
  },
  async (args) => {
    const roomIds =
      args.room_calendar_ids.length > 0
        ? args.room_calendar_ids
        : MEETING_ROOMS.map((r) => r.calendarId);

    const busyData = await checkAvailability(
      args.emails,
      roomIds,
      args.date_start,
      args.date_end
    );

    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(busyData, null, 2),
        },
      ],
    };
  }
);

/**
 * find_slot tool
 * busy 데이터를 받아 최적 슬롯과 회의실을 계산
 */
const findSlotTool = tool(
  "find_slot",
  "busy 시간 데이터를 받아 참석자 모두가 가능한 최적 슬롯과 회의실을 계산합니다.",
  {
    busy_data: z.record(z.string(), z.array(z.object({ start: z.string(), end: z.string() }))).describe("check_availability 결과"),
    attendee_emails: z.array(z.string()).describe("참석자 이메일 목록"),
    duration_minutes: z.number().optional().describe("미팅 시간(분). 기본값 60"),
    preferred_start: z.string().optional().describe("선호 시작 시각 HH:MM. 기본값 13:00"),
    preferred_end: z.string().optional().describe("선호 종료 시각 HH:MM. 기본값 18:00"),
    date_start: z.string().describe("검색 시작 날짜 (YYYY-MM-DD)"),
    date_end: z.string().describe("검색 종료 날짜 (YYYY-MM-DD)"),
  },
  async (args) => {
    const slot = findSlot({
      busyData: args.busy_data as BusyData,
      attendeeEmails: args.attendee_emails,
      durationMinutes: args.duration_minutes,
      preferredStart: args.preferred_start,
      preferredEnd: args.preferred_end,
      dateStart: args.date_start,
      dateEnd: args.date_end,
    });

    if (!slot) {
      return {
        content: [
          {
            type: "text" as const,
            text: JSON.stringify({ slot: null, message: "가능한 슬롯을 찾을 수 없습니다." }),
          },
        ],
      };
    }

    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify({ slot }),
        },
      ],
    };
  }
);

/**
 * book_meeting tool
 * Google Calendar에 미팅 이벤트 생성
 */
const bookMeetingTool = tool(
  "book_meeting",
  "Google Calendar에 미팅 이벤트를 생성합니다.",
  {
    summary: z.string().describe("미팅 제목"),
    start: z.string().describe("시작 시각 (ISO 8601 with timezone, 예: 2026-03-03T14:00:00+09:00)"),
    end: z.string().describe("종료 시각 (ISO 8601 with timezone)"),
    room_calendar_id: z.string().describe("회의실 캘린더 ID"),
    room_name: z.string().describe("회의실 이름"),
    attendee_emails: z.array(z.string()).describe("참석자 이메일 목록"),
  },
  async (args) => {
    const result = await bookMeeting({
      summary: args.summary,
      start: args.start,
      end: args.end,
      roomCalendarId: args.room_calendar_id,
      roomName: args.room_name,
      attendeeEmails: args.attendee_emails,
    });

    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(result),
        },
      ],
    };
  }
);

/**
 * update_meeting tool
 * 기존 미팅 이벤트 수정
 */
const updateMeetingTool = tool(
  "update_meeting",
  "기존 Google Calendar 미팅 이벤트를 수정합니다.",
  {
    event_id: z.string().describe("수정할 이벤트 ID"),
    changes: z.object({
      summary: z.string().optional().describe("변경할 미팅 제목"),
      start: z.string().optional().describe("변경할 시작 시각 (ISO 8601 with timezone)"),
      end: z.string().optional().describe("변경할 종료 시각 (ISO 8601 with timezone)"),
      attendee_emails: z.array(z.string()).optional().describe("변경할 참석자 이메일 목록"),
      room_calendar_id: z.string().optional().describe("변경할 회의실 캘린더 ID"),
      room_name: z.string().optional().describe("변경할 회의실 이름"),
    }).describe("변경할 필드"),
  },
  async (args) => {
    await updateMeeting({
      eventId: args.event_id,
      changes: {
        summary: args.changes.summary,
        start: args.changes.start,
        end: args.changes.end,
        attendeeEmails: args.changes.attendee_emails,
        roomCalendarId: args.changes.room_calendar_id,
        roomName: args.changes.room_name,
      },
    });

    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify({ success: true }),
        },
      ],
    };
  }
);

/**
 * cancel_meeting tool
 * 미팅 이벤트 삭제
 */
const cancelMeetingTool = tool(
  "cancel_meeting",
  "Google Calendar 미팅 이벤트를 삭제합니다.",
  {
    event_id: z.string().describe("삭제할 이벤트 ID"),
  },
  async (args) => {
    await cancelMeeting(args.event_id);

    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify({ success: true }),
        },
      ],
    };
  }
);

/**
 * SDK MCP Server 생성
 * in-process로 서비스 함수를 tool로 노출
 */
export function createSlottyMcpServer() {
  return createSdkMcpServer({
    name: "slotty",
    version: "1.0.0",
    tools: [
      checkAvailabilityTool,
      findSlotTool,
      bookMeetingTool,
      updateMeetingTool,
      cancelMeetingTool,
    ],
  });
}

// Agent가 사용 가능한 tool 이름 목록
export const ALLOWED_TOOLS = [
  "mcp__slotty__check_availability",
  "mcp__slotty__find_slot",
  "mcp__slotty__book_meeting",
  "mcp__slotty__update_meeting",
  "mcp__slotty__cancel_meeting",
];
