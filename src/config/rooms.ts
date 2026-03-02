import type { MeetingRoom } from "../types/index.js";

// 회의실 목록 - calendarId는 Google Calendar 설정에서 확인
// Google Calendar 설정 > 캘린더 통합 > 캘린더 ID
export const MEETING_ROOMS: MeetingRoom[] = [
  {
    id: "room-a",
    name: "회의실 A (10F)",
    calendarId: "your-company.com_abc123@resource.calendar.google.com",
    capacity: 8
  }
];
