import Anthropic from "@anthropic-ai/sdk";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc.js";
import timezone from "dayjs/plugin/timezone.js";
import { TOOL_DEFINITIONS, executeTool } from "./tools.js";
import { MEETING_ROOMS } from "../config/rooms.js";
import { SCHEDULING_DEFAULTS } from "../config/env.js";
import type { AgentContext, AgentOutput } from "../types/index.js";

dayjs.extend(utc);
dayjs.extend(timezone);

const client = new Anthropic();

const roomsText = MEETING_ROOMS.map(
  (r) => `- ${r.name} (ID: ${r.id}, 캘린더: ${r.calendarId}, 수용인원: ${r.capacity}명)`
).join("\n");

/**
 * 구조화된 출력 스키마 — final_answer tool의 input_schema로 사용
 * AgentOutput 타입과 1:1 대응
 */
const OUTPUT_SCHEMA = {
  type: "object" as const,
  properties: {
    text: {
      type: "string",
      description: "Slack 쓰레드에 표시할 한국어 응답 텍스트",
    },
    action: {
      type: "string",
      enum: ["booked", "cancelled", "collecting", "none"],
      description: "booked: 예약 완료, cancelled: 취소 완료, collecting: 정보 수집 중, none: 일반 응답",
    },
    // 수집 정보 (flat) — 사용자가 명시한 것만 포함
    title: { type: "string", description: "사용자가 지정한 미팅 제목" },
    room_id: { type: "string", description: "사용자가 요청한 회의실 ID" },
    preferred_time: { type: "string", description: "사용자가 요청한 시간 (ISO 8601)" },
    duration_minutes: { type: "number", description: "사용자가 요청한 미팅 시간(분)" },
    // 예약 완료 필드 (action=booked일 때만)
    event_id: { type: "string", description: "Google Calendar 이벤트 ID" },
    booked_start: { type: "string", description: "시작 시간 (ISO 8601)" },
    booked_end: { type: "string", description: "종료 시간 (ISO 8601)" },
    booked_room_id: { type: "string", description: "확정된 회의실 ID" },
    booked_room_name: { type: "string", description: "확정된 회의실 이름" },
    attendee_emails: { type: "array", items: { type: "string" }, description: "참석자 이메일 목록" },
    // 취소 완료 필드 (action=cancelled일 때만)
    cancelled_event_id: {
      type: "string",
      description: "취소된 event_id",
    },
  },
  required: ["text", "action"],
  additionalProperties: false,
};

/**
 * 요청마다 변하지 않는 정적 내용만 포함 — 프롬프트 캐싱 대상
 * 동적 데이터(날짜, 요청자/참석자, 기존 예약)는 buildUserMessage()로 분리
 */
const SYSTEM_PROMPT = `당신은 Slack 기반 미팅 예약 봇 Slotty입니다.

## 참석자 확인 규칙 (매우 중요)
사용자는 Slack @멘션으로 참석자를 지정합니다.
시스템이 @멘션을 자동 해석하여 Slack API로 이메일을 조회한 뒤,
요청 컨텍스트의 "참석자 이메일"에 넣어줍니다.
- 참석자 이메일이 1명 이상 있으면 → 참석자 확정. 절대 다시 물어보지 마세요.
- 참석자 이메일이 "없음"일 때만 → 참석자를 @멘션해달라고 요청하세요.

## 상태별 동작

### 신규 요청 (현재 상태: 신규)
- 참석자 이메일 확정 + 제목 있음 → 즉시 빈 시간 탐색 → 예약
- 참석자 이메일 확정 + 제목 없음 → 제목만 물어보기 (action: collecting)
- 참석자 이메일 없음 → 참석자를 @멘션해달라고 요청 (action: collecting)

### 정보 수집 중 (현재 상태: collecting)
요청 컨텍스트의 "수집 현황"을 확인하세요.
- 참석자 ✓ + 제목 ✓ → 즉시 예약 진행 (action: booked)
- 미수집 항목이 있음 → 해당 항목만 물어보기 (action: collecting)
- 사용자의 새 메시지는 이전에 물어본 미수집 항목에 대한 답변입니다.
  예) 제목을 물어본 상태에서 사용자가 "주간 싱크"라고 답하면 → 제목="주간 싱크"로 처리 후 예약 진행

### 예약 완료 (현재 상태: booked)
기존 예약 정보가 컨텍스트에 있습니다. 수정/취소 요청을 처리하세요.
- 수정 요청: 기존 이벤트 취소 → 새 슬롯 검색 → 재예약
- 취소 요청: 기존 이벤트 취소 (action: cancelled)

## 기본값
- 검색 범위: 오늘부터 ${SCHEDULING_DEFAULTS.SEARCH_DAYS}영업일 (주말 제외)
- 선호 시간대: ${SCHEDULING_DEFAULTS.PREFERRED_START}~${SCHEDULING_DEFAULTS.PREFERRED_END} (KST)
- 미팅 시간: ${SCHEDULING_DEFAULTS.DURATION_MINUTES}분
- 회의실: 자동 선택 (참석자 수 고려)

## 필수 정보
- 참석자: 요청 컨텍스트의 참석자 이메일로 확인 (있으면 확정, 없을 때만 요청)
- 제목: 사용자가 언급하지 않았으면 물어보기

## 선택 정보 (없으면 기본값 사용, 절대 물어보지 않음)
- 시간: 자동으로 빈 시간 탐색
- 회의실: 자동 선택
- 미팅 시간: ${SCHEDULING_DEFAULTS.DURATION_MINUTES}분

## 회의실 목록
${roomsText}

## tool 사용 가이드
1. **check_availability**: 참석자 이메일과 회의실 캘린더 ID로 busy 시간대 조회
2. **get_room_availability**: 참석자 없이 회의실의 busy 시간대만 조회. 특정 회의실이 언제 비어있는지 순수하게 확인할 때 사용
3. **find_slot**: busy 데이터로 가능한 슬롯 목록(최대 3개)을 계산. `slots[0]`이 가장 빠른 슬롯 → 예약에 사용. `slots[1]`, `slots[2]`는 대안 선택지로 응답에 포함
4. **book_meeting**: `slots[0]`으로 Google Calendar 이벤트 생성
5. **update_meeting**: 기존 예약 수정 (날짜변경, 참석자 추가 등)
6. **cancel_meeting**: 예약 취소

## 응답 방법 (중요)
모든 작업이 완료되면 반드시 **final_answer tool을 호출**하여 응답하세요.

### 수집 정보 필드 (중요!)
사용자가 **명시적으로 지정한 정보**를 최상위 필드로 반환합니다. 모든 action에서 사용 가능.
- title: 사용자가 제목 지정 시
- room_id: 사용자가 특정 회의실 요청 시
- preferred_time: 사용자가 요청한 시간 (ISO 8601로 변환)
- duration_minutes: 사용자가 미팅 길이 요청 시
**주의**: 사용자가 명시하지 않은 필드는 포함하지 마세요. 기본값을 넣지 마세요.

### action
- \`booked\`: 예약 완료 → event_id, booked_start, booked_end, booked_room_id, booked_room_name, attendee_emails 반드시 포함
- \`cancelled\`: 취소 완료 → cancelled_event_id 반드시 포함
- \`collecting\`: 필수 정보 부족, 질문 중 → 수집된 정보가 있으면 해당 필드 반환
- \`none\`: 위 외의 일반 응답

### 예약 완료 필드 (action=booked일 때만)
book_meeting tool 결과로 채움:
- event_id: Google Calendar 이벤트 ID
- booked_start: 시작 시간 (ISO 8601)
- booked_end: 종료 시간 (ISO 8601)
- booked_room_id: 회의실 ID
- booked_room_name: 회의실 이름
- attendee_emails: 참석자 이메일 목록

### cancelled_event_id
action=cancelled일 때만 포함. cancel_meeting에 사용한 event_id

### 기존 수집 정보 활용
요청 컨텍스트에 "기존 수집 정보"가 있으면 이미 사용자가 알려준 정보입니다.
새 요청과 합쳐서 사용하세요. 예시:
- 기존: room_id="room-a", 새 요청: "시간은 3시로" → room_id 유지 + preferred_time 추가

## 중요 사항
- 항상 한국어로 응답하세요
- 시간/회의실은 없으면 기본값 사용, 절대 물어보지 마세요
- 예약 성공 시: 컨텍스트의 "참석자 Slack 멘션" 값을 text에 그대로 포함하여 참석자에게 알림

## 예약 완료 응답 형식 (action=booked일 때 반드시 준수)
예약이 완료되면 아래 세 가지를 순서대로 반드시 포함하세요.

1. **예약 정보 요약**
   - 제목, 날짜, 시간, 회의실, 참석자를 명확하게 정리해서 보여주세요.

2. **다른 가능한 시간 선택지**
   - find_slot 결과의 `slots[1]`, `slots[2]` (대안 슬롯)를 번호 목록으로 보여주세요.
   - 예시 형식: "다른 시간을 원하시면:\n1. 3월 4일(화) 14:00 — 회의실 B\n2. 3월 5일(수) 13:00 — 회의실 A"
   - 대안 슬롯이 없으면 이 항목은 생략하세요.

3. **추가 탐색 제안**
   - "다른 조건으로 찾아드릴 수도 있습니다" 등 추가로 도움을 드릴 수 있다고 한 줄로 안내하세요.
`;

/**
 * 요청마다 달라지는 동적 컨텍스트를 user message 앞에 주입
 */
function buildUserMessage(context: AgentContext): string {
  const todayStr = dayjs().tz("Asia/Seoul").format("YYYY-MM-DD");
  const meta = context.existingMetadata;

  const attendeeEmailStatus = context.attendeeEmails.length > 0
    ? `${context.attendeeEmails.join(", ")} (확정됨 — @멘션에서 자동 조회)`
    : "없음";

  const attendeeSlackMentions = context.attendeeSlackIds.length > 0
    ? context.attendeeSlackIds.map((id) => `<@${id}>`).join(" ")
    : "없음";

  const existingBookingInfo = meta?.event_id
    ? `\n\n## 기존 예약 정보
- event_id: ${meta.event_id}
- 제목: ${meta.title ?? "(없음)"}
- 시간: ${meta.booked_start} ~ ${meta.booked_end}
- 회의실: ${meta.booked_room_name}`
    : "";

  const hasAttendees = context.attendeeEmails.length > 0;
  const titleFromMeta = meta?.title;
  const collectionStatusLines: string[] = [];
  collectionStatusLines.push(`- 참석자: ${hasAttendees ? `✓ 확정 (${context.attendeeEmails.join(", ")})` : "✗ 미수집 (@멘션 필요)"}`);
  collectionStatusLines.push(`- 제목: ${titleFromMeta ? `✓ ${titleFromMeta}` : "✗ 미수집"}`);
  if (meta?.room_id) collectionStatusLines.push(`- 회의실: ✓ ${meta.room_id}`);
  if (meta?.preferred_time) collectionStatusLines.push(`- 선호 시간: ✓ ${meta.preferred_time}`);
  if (meta?.duration_minutes) collectionStatusLines.push(`- 미팅 시간: ✓ ${meta.duration_minutes}분`);

  const collectionStatus = `\n\n## 수집 현황\n${collectionStatusLines.join("\n")}`;

  const cleanText = context.text
    .replace(/<@[A-Z0-9]+>/g, "")
    .replace(/\s+/g, " ")
    .trim();

  return `## 요청 컨텍스트
- 오늘 날짜: ${todayStr} (KST)
- 요청자 이메일: ${context.organizerEmail ?? "조회 실패"}
- 참석자 이메일: ${attendeeEmailStatus}
- 참석자 Slack 멘션: ${attendeeSlackMentions}
- 현재 상태: ${meta?.state ?? "신규"}${existingBookingInfo}${collectionStatus}

## 사용자 요청
${cleanText || "(텍스트 없음)"}`;
}

/** ms → "1.23s" 형태로 변환 */
function elapsed(startMs: number): string {
  return `${((Date.now() - startMs) / 1000).toFixed(2)}s`;
}

/**
 * Agent loop 실행
 * @anthropic-ai/sdk Messages API를 직접 사용하여 subprocess 없이 동작
 */
export async function runAgent(context: AgentContext): Promise<AgentOutput> {
  const agentStart = Date.now();

  console.log("[runAgent] ▶ 시작", {
    organizerSlackId: context.organizerSlackId,
    attendeeEmails: context.attendeeEmails,
    text: context.text.slice(0, 100),
  });

  // final_answer tool: 구조화된 출력을 강제하기 위해 별도 tool로 정의
  const finalAnswerTool: Anthropic.Tool = {
    name: "final_answer",
    description: "모든 작업이 완료된 후 최종 응답을 반환합니다. 반드시 이 tool을 호출하여 응답을 마무리하세요.",
    input_schema: OUTPUT_SCHEMA,
  };

  const tools: Anthropic.Tool[] = [...TOOL_DEFINITIONS, finalAnswerTool];
  const messages: Anthropic.MessageParam[] = [
    { role: "user", content: buildUserMessage(context) },
  ];

  const MAX_TURNS = 10;

  for (let turn = 0; turn < MAX_TURNS; turn++) {
    console.log(`[runAgent] 🔄 turn ${turn + 1}/${MAX_TURNS} +${elapsed(agentStart)}`);

    let response: Anthropic.Message;
    try {
      response = await client.messages.create({
        model: "claude-sonnet-4-6",
        max_tokens: 4096,
        system: SYSTEM_PROMPT,
        tools,
        messages,
      });
    } catch (err) {
      console.error(`[runAgent] ❌ API 호출 실패 +${elapsed(agentStart)}`, err);
      return { text: "죄송합니다, 응답을 처리하지 못했습니다.", action: "none" };
    }

    // assistant 응답을 messages에 추가
    messages.push({ role: "assistant", content: response.content });

    // tool_use 블록 추출
    const toolUseBlocks = response.content.filter(
      (b): b is Anthropic.ToolUseBlock => b.type === "tool_use"
    );

    // final_answer 호출 여부 확인
    const finalAnswerBlock = toolUseBlocks.find((b) => b.name === "final_answer");
    if (finalAnswerBlock) {
      const output = finalAnswerBlock.input as AgentOutput;
      console.log(`[runAgent] 🏁 완료 +${elapsed(agentStart)}`, {
        action: output.action,
        turns: turn + 1,
      });
      return output;
    }

    // end_turn인데 final_answer가 없으면 종료
    if (response.stop_reason === "end_turn") {
      console.error(`[runAgent] ❌ final_answer 없이 end_turn +${elapsed(agentStart)}`);
      break;
    }

    // 일반 tool 실행
    const regularToolBlocks = toolUseBlocks.filter((b) => b.name !== "final_answer");
    if (regularToolBlocks.length === 0) break;

    const toolResults: Anthropic.ToolResultBlockParam[] = await Promise.all(
      regularToolBlocks.map(async (b) => {
        const toolStart = Date.now();
        console.log(`[runAgent] 🔧 tool → ${b.name}`, { input: b.input });
        try {
          const result = await executeTool(b.name, b.input as Record<string, unknown>);
          console.log(`[runAgent] ✅ tool ← ${b.name} (${elapsed(toolStart)})`, {
            preview: result.slice(0, 200),
          });
          return { type: "tool_result" as const, tool_use_id: b.id, content: result };
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          console.error(`[runAgent] ❌ tool ← ${b.name} (${elapsed(toolStart)})`, { error: errMsg });
          return { type: "tool_result" as const, tool_use_id: b.id, content: errMsg, is_error: true };
        }
      })
    );

    messages.push({ role: "user", content: toolResults });
  }

  console.error(`[runAgent] ❌ MAX_TURNS 초과 또는 비정상 종료 +${elapsed(agentStart)}`);
  return { text: "죄송합니다, 응답을 처리하지 못했습니다.", action: "none" };
}

