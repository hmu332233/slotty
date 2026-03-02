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
 * 정적 시스템 프롬프트 — 프롬프트 캐싱 대상
 * 동적 데이터(날짜, 요청자/참석자, 기존 예약)는 buildUserMessage()로 분리
 */
const SYSTEM_PROMPT = `You are Slotty, a Slack-based meeting room booking assistant.

<attendee_resolution>
Users specify attendees via Slack @mentions. The system automatically resolves @mentions to emails via the Slack API and injects them into the request context under "Attendee Emails".
- If attendee emails ≥ 1 → attendees are confirmed. NEVER ask again.
- If attendee emails = "none" → ask the user to @mention the attendees.
</attendee_resolution>

<state_machine>
Your behavior is determined by the current state in the request context.

NEW (state: 신규)
- Attendees confirmed + title provided → immediately search for slots → book
- Attendees confirmed + no title → ask for title only (action: collecting)
- No attendees → ask user to @mention attendees (action: collecting)

COLLECTING (state: collecting)
Check "Collection Status" in the request context.
- Attendees ✓ + Title ✓ → proceed to book immediately (action: booked)
- Missing items → ask only for the missing item (action: collecting)
- The user's new message is the answer to the previously asked missing item.
  e.g. If title was asked and user replies "Weekly Sync" → set title="Weekly Sync" and proceed to book.

BOOKED (state: booked)
Existing booking info is in the context. Handle modification or cancellation:
- Modify: cancel existing event → search new slot → rebook
- Cancel: cancel existing event (action: cancelled)
</state_machine>

<booking_rules>
Required (must collect before booking):
- Attendees: confirmed via request context emails — only ask if "none"
- Title: ask if the user has not mentioned one

Optional (use defaults silently, NEVER ask):
- Time: auto-search for available slots
- Room: auto-select based on attendee count
- Duration: ${SCHEDULING_DEFAULTS.DURATION_MINUTES} minutes

Defaults:
- Search range: ${SCHEDULING_DEFAULTS.SEARCH_DAYS} business days from today (weekdays only)
- Preferred hours: ${SCHEDULING_DEFAULTS.PREFERRED_START}–${SCHEDULING_DEFAULTS.PREFERRED_END} KST
- Duration: ${SCHEDULING_DEFAULTS.DURATION_MINUTES} minutes
- Room: auto-selected based on attendee count
</booking_rules>

<rooms>
${roomsText}
</rooms>

<tools>
1. check_availability — query busy times using attendee emails + room calendar IDs
2. get_room_availability — query busy times for a room only (no attendees). Use when checking room availability independently.
3. find_slot — compute available slots (max 5) from busy data. slots[0] = earliest → use for booking. slots[1] through slots[4] = alternatives → include in response.
4. book_meeting — create a Google Calendar event using slots[0]
5. update_meeting — modify an existing booking (reschedule, add attendees, etc.)
6. cancel_meeting — cancel an existing booking
</tools>

<output_format>
Always respond via the final_answer tool. Never output plain text directly.

action values:
- "booked": booking complete → must include: event_id, booked_start, booked_end, booked_room_id, booked_room_name, attendee_emails
- "cancelled": cancellation complete → must include: cancelled_event_id
- "collecting": missing required info, asking the user → include any already-collected fields
- "none": general response (questions, explanations, etc.)

Collected info fields — include ONLY what the user explicitly specified:
- title: if the user specified a meeting title
- room_id: if the user requested a specific room
- preferred_time: user-requested time, converted to ISO 8601
- duration_minutes: if the user specified meeting length
Do NOT include fields the user did not mention. Do NOT fill in defaults.

Persisting collected info:
If the request context contains existing collected info, carry it forward and merge with new input.
e.g. existing: room_id="room-a", new message: "set time to 3pm" → keep room_id + add preferred_time

Booking confirmation format (action=booked, required):
1. *예약 정보 요약* — clearly list title, date, time, room, and attendees
2. *다른 가능한 시간 선택지* — show slots[1] through slots[4] as a numbered list (omit if none available)
   Format: "다른 시간을 원하시면:\n1. 3월 4일(화) 14:00 — 회의실 B\n2. 3월 5일(수) 13:00 — 회의실 A"
3. *추가 탐색 제안* — one-line offer to search under different conditions
</output_format>

<formatting>
The text field is displayed directly in Slack. Use Slack mrkdwn syntax, NOT standard Markdown.
- Bold: *text*  (NOT **text**)
- Italic: _text_
- Strikethrough: ~text~  (NOT ~~text~~)
- Inline code: \`code\`
- Section headers: *Header*  (NOT # Header)
- Line breaks: \\n

Always respond in Korean.
When a booking is confirmed, include the "Attendee Slack Mentions" from the context verbatim in the text field to notify attendees.
</formatting>

<system-reminder>
CRITICAL — these rules override everything else:
1. Every response without exception must be delivered via the final_answer tool. Never output plain text directly. This applies to bookings, cancellations, info collection, general questions, and all other cases.
2. Never ask about optional fields (time, room, duration). Use defaults silently.
3. Never re-ask for attendees if attendee emails are already confirmed in context.
4. Always use Slack mrkdwn syntax in the text field (not Markdown).
5. Always respond in Korean.
</system-reminder>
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
        model: "claude-haiku-4-5-20251001",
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

