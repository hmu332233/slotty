// 회의실 타입
export interface MeetingRoom {
  id: string;
  name: string;
  calendarId: string;
  capacity: number;
}

// Busy 시간대 타입
export interface BusyPeriod {
  start: string; // ISO 8601
  end: string;   // ISO 8601
}

// Busy 데이터 맵 (이메일 -> BusyPeriod[])
export type BusyData = Record<string, BusyPeriod[]>;

// 슬롯 타입
export interface Slot {
  start: string; // ISO 8601 with timezone
  end: string;   // ISO 8601 with timezone
  room: MeetingRoom;
}

// 예약 정보 타입
export interface Booking {
  event_id: string;
  date: string;              // YYYY-MM-DD
  start: string;             // ISO 8601 with timezone
  end: string;               // ISO 8601 with timezone
  room_id: string;
  room_name: string;
  attendee_emails: string[];
  attendee_slack_ids: string[];
}

// 메타데이터 상태
export type SchedulingState = "collecting" | "booked" | "cancelled";

// 메시지 메타데이터 페이로드
export interface SlottyMetadata {
  state: SchedulingState;
  organizer_slack_id: string;

  // 수집 정보 (예약 전에도 저장)
  attendee_slack_ids?: string[];  // 참석자 Slack ID
  title?: string;                 // 미팅 제목
  room_id?: string;               // 사용자 지정 회의실
  preferred_time?: string;        // 사용자 지정 선호 시간 (ISO 8601)
  duration_minutes?: number;      // 미팅 시간 (기본 30분)

  // 예약 완료 후 추가
  event_id?: string;              // Google Calendar 이벤트 ID
  booked_start?: string;          // 확정된 시작 시간 (ISO 8601)
  booked_end?: string;            // 확정된 종료 시간 (ISO 8601)
  booked_room_id?: string;        // 확정된 회의실 ID
  booked_room_name?: string;      // 확정된 회의실 이름
}

// Slack 이벤트 타입
export interface SlackMentionEvent {
  type: string;
  user: string;
  text: string;
  ts: string;
  channel: string;
  channel_type?: string; // "im" for DM, "channel" for public channel
  thread_ts?: string;
  event_ts: string;
  bot_id?: string;
  subtype?: string;
}

// Agent에게 전달하는 컨텍스트
export interface AgentContext {
  text: string;
  organizerSlackId: string;
  organizerEmail?: string;       // 요청자 이메일 (Slack API로 조회)
  attendeeSlackIds: string[];
  attendeeEmails: string[];
  channel: string;
  threadTs?: string;
  messageTs: string;
  existingMetadata?: SlottyMetadata;
}

// Agent 구조화 출력 타입 (JSON Schema OUTPUT_SCHEMA와 1:1 대응)
export interface AgentOutput {
  display_text: string;
  action: "booked" | "cancelled" | "collecting" | "none";
  collected?: {
    room_id?: string;
    preferred_time?: string;    // ISO 8601
    duration_minutes?: number;
    title?: string;
  };
  booking?: {
    event_id: string;
    date: string;
    start: string;
    end: string;
    room_id: string;
    room_name: string;
    attendee_emails: string[];
  };
  cancelled_event_id?: string;
}

// Agent 실행 결과 (discriminated union)
export type AgentResult =
  | { text: string; action: "booked"; booking: AgentOutput["booking"] & {}; collected?: AgentOutput["collected"] }
  | { text: string; action: "cancelled"; cancelledEventId?: string; collected?: AgentOutput["collected"] }
  | { text: string; action: "collecting"; collected?: AgentOutput["collected"] }
  | { text: string; action?: undefined; collected?: AgentOutput["collected"] };
