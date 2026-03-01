import { query } from "@anthropic-ai/claude-agent-sdk";
import path from "path";
import { fileURLToPath } from "url";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc.js";
import timezone from "dayjs/plugin/timezone.js";
import { createSlottyMcpServer, ALLOWED_TOOLS } from "./tools.js";
import { MEETING_ROOMS } from "../config/rooms.js";
import { SCHEDULING_DEFAULTS } from "../config/env.js";
import type { AgentContext, AgentOutput, AgentResult } from "../types/index.js";

dayjs.extend(utc);
dayjs.extend(timezone);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// 프로젝트 루트 디렉토리 (src/agent에서 두 단계 위)
const PROJECT_ROOT = path.resolve(__dirname, "..", "..");

const roomsText = MEETING_ROOMS.map(
  (r) => `- ${r.name} (ID: ${r.id}, 캘린더: ${r.calendarId}, 수용인원: ${r.capacity}명, ${r.floor})`
).join("\n");

/**
 * 구조화된 출력 JSON Schema
 * display_text: Slack에 표시할 텍스트
 * action: 수행된 작업 유형
 * booking: action이 "booked"일 때만 포함
 */
const OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    display_text: {
      type: "string",
      description: "Slack 쓰레드에 표시할 한국어 응답 텍스트",
    },
    action: {
      type: "string",
      enum: ["booked", "cancelled", "collecting", "none"],
      description:
        "booked: 예약 완료, cancelled: 취소 완료, collecting: 정보 수집 중, none: 일반 응답",
    },
    booking: {
      type: "object",
      description: "action이 booked일 때만 포함",
      properties: {
        event_id: { type: "string" },
        date: { type: "string", description: "YYYY-MM-DD" },
        start: { type: "string", description: "ISO 8601" },
        end: { type: "string", description: "ISO 8601" },
        room_id: { type: "string" },
        room_name: { type: "string" },
        attendee_emails: { type: "array", items: { type: "string" } },
      },
      required: ["event_id", "date", "start", "end", "room_id", "room_name", "attendee_emails"],
    },
    cancelled_event_id: {
      type: "string",
      description: "action이 cancelled일 때 취소된 event_id",
    },
  },
  required: ["display_text", "action"],
  additionalProperties: false,
} as const;

/**
 * 요청마다 변하지 않는 정적 내용만 포함 — 프롬프트 캐싱 대상
 * 동적 데이터(날짜, 요청자/참석자, 기존 예약)는 buildUserMessage()로 분리
 */
const SYSTEM_PROMPT = `당신은 Slack 기반 미팅 예약 봇 Slotty입니다.

## 기본값
- 검색 범위: 오늘부터 ${SCHEDULING_DEFAULTS.SEARCH_DAYS}영업일 (주말 제외)
- 선호 시간대: ${SCHEDULING_DEFAULTS.PREFERRED_START}~${SCHEDULING_DEFAULTS.PREFERRED_END} (한국 시간)
- 미팅 시간: ${SCHEDULING_DEFAULTS.DURATION_MINUTES}분

## 회의실 목록
${roomsText}

## tool 사용 가이드
1. **check_availability**: 참석자 이메일과 회의실 캘린더 ID로 busy 시간대 조회
2. **find_slot**: busy 데이터로 최적 슬롯과 회의실 계산
3. **book_meeting**: 슬롯 확정 후 Google Calendar 이벤트 생성
4. **update_meeting**: 기존 예약 수정 (날짜변경, 참석자 추가 등)
5. **cancel_meeting**: 예약 취소

## 응답 필드 가이드
- **display_text**: Slack에 표시할 한국어 응답. 예약 성공 시 날짜·시간·회의실을 명확히 포함
- **action**:
  - \`booked\`: 예약 완료 → booking 필드 반드시 포함
  - \`cancelled\`: 취소 완료 → cancelled_event_id 반드시 포함
  - \`collecting\`: 참석자 등 정보 부족, 질문 중
  - \`none\`: 위 외의 일반 응답
- **booking**: action=booked일 때만 포함. book_meeting tool 결과의 event_id와 슬롯 정보로 채움
- **cancelled_event_id**: action=cancelled일 때만 포함. cancel_meeting에 사용한 event_id

## 중요 사항
- 항상 한국어로 응답하세요
- 변경 요청 시: 기존 이벤트 취소 → 새 슬롯 검색 → 재예약 순서로 진행하세요
`;

/**
 * 요청마다 달라지는 동적 컨텍스트를 user message 앞에 주입
 * (오늘 날짜, 요청자/참석자 정보, 기존 예약)
 */
function buildUserMessage(context: AgentContext): string {
  const todayStr = dayjs().tz("Asia/Seoul").format("YYYY-MM-DD");

  const existingBookingInfo = context.existingMetadata?.booking
    ? `\n\n## 기존 예약 정보\n\`\`\`json\n${JSON.stringify(context.existingMetadata.booking, null, 2)}\n\`\`\``
    : "";

  const contextBlock = `## 요청 컨텍스트
- 오늘 날짜: ${todayStr} (KST)
- 요청자 Slack ID: ${context.organizerSlackId}
- 참석자 Slack ID: ${context.attendeeSlackIds.join(", ") || "없음"}
- 참석자 이메일: ${context.attendeeEmails.join(", ") || "없음"}${existingBookingInfo}

## 사용자 요청
${context.text}`;

  return contextBlock;
}

/**
 * Agent SDK query() 래퍼
 * Agent를 실행하고 구조화된 응답을 반환
 */
export async function runAgent(context: AgentContext): Promise<AgentResult> {
  const userMessage = buildUserMessage(context);

  let output: AgentOutput | null = null;

  // Agent SDK query() 실행
  for await (const message of query({
    prompt: userMessage,
    options: {
      cwd: PROJECT_ROOT,
      systemPrompt: SYSTEM_PROMPT,
      outputFormat: {
        type: "json_schema",
        schema: OUTPUT_SCHEMA as Record<string, unknown>,
      },
        mcpServers: {
          slotty: createSlottyMcpServer(),
        },
      allowedTools: ALLOWED_TOOLS,
      permissionMode: "bypassPermissions",
      maxTurns: 8,
    },
  })) {
    if (message.type === "result" && message.subtype === "success") {
      output = message.structured_output as AgentOutput;
    }
  }

  if (!output) {
    return { text: "죄송합니다, 응답을 처리하지 못했습니다." };
  }

  const text = output.display_text;

  if (output.action === "booked" && output.booking) {
    return { text, action: "booked", booking: output.booking };
  }

  if (output.action === "cancelled") {
    return { text, action: "cancelled", cancelledEventId: output.cancelled_event_id };
  }

  if (output.action === "collecting") {
    return { text, action: "collecting" };
  }

  return { text };
}
