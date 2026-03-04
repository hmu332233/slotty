# AI SDK v6 전환 플랜

> Anthropic SDK (`@anthropic-ai/sdk`) → Vercel AI SDK v6 (`ai` + `@ai-sdk/anthropic`)
> 작성일: 2026-03-05

---

## 전환 범위 요약

| 파일 | 변경 수준 | 설명 |
|------|----------|------|
| `package.json` | 의존성 교체 | SDK 패키지 swap |
| `src/agent/tools.ts` | **전면 재작성** | Tool 정의+실행 통합, JSON Schema→Zod |
| `src/agent/runner.ts` | **전면 재작성** | ToolLoopAgent 도입, 루프 제거 |
| `src/types/index.ts` | 부분 수정 | AgentOutput → Zod 스키마 기반, ConversationMessage 타입 변경 |
| `src/handlers/mention.ts` | 최소 수정 | ConversationMessage 타입 호환 |
| 기타 파일 | **변경 없음** | calendar, scheduler, slack, config, metadata 등 |

---

## Phase 1: 의존성 교체

### 1-1. 패키지 제거 및 설치

```bash
pnpm remove @anthropic-ai/sdk
pnpm add ai@^6.0.0 @ai-sdk/anthropic@^3.0.0
```

### 1-2. 환경변수

변경 없음. `@ai-sdk/anthropic`은 동일하게 `ANTHROPIC_API_KEY` 환경변수를 자동 참조.

---

## Phase 2: `src/types/index.ts` 수정

### 2-1. `ConversationMessage` 타입 변경

AI SDK v6에서는 `CoreMessage` 대신 `ModelMessage`를 사용. 하지만 현재 `ConversationMessage`는 단순히 `role` + `content` 쌍이므로, AI SDK의 메시지 형식과 호환되도록 조정.

**현재:**
```typescript
export interface ConversationMessage {
  role: "user" | "assistant";
  content: string;
}
```

**변경:**
```typescript
import type { ModelMessage } from "ai";

// AI SDK v6 ModelMessage 타입 직접 사용
// ConversationMessage는 하위 호환을 위해 유지하되, 실제 runner에서는 ModelMessage 사용
export interface ConversationMessage {
  role: "user" | "assistant";
  content: string;
}
```

> ConversationMessage 자체는 유지. Slack 서비스에서 생성하는 단순 텍스트 메시지 구조이므로.
> runner.ts에서 `ModelMessage`로 변환하여 사용.

### 2-2. `AgentOutput` — Zod 스키마로 이중 정의 제거

현재 `AgentOutput` interface와 `runner.ts`의 `OUTPUT_SCHEMA` (JSON Schema)가 이중 관리됨.
Zod 스키마 하나로 통합하고, `z.infer<>`로 타입 추론.

**변경:** `AgentOutput` interface 삭제 → Zod 스키마에서 추론된 타입으로 대체.
별도 파일 `src/agent/schema.ts` 생성하여 스키마 정의.

---

## Phase 3: `src/agent/schema.ts` 신규 생성

AgentOutput Zod 스키마를 별도 파일로 분리. runner.ts와 types/index.ts 양쪽에서 참조.

```typescript
import { z } from "zod";

/**
 * Agent 구조화 출력 스키마
 * AI SDK v6 Output.object()에서 사용 + z.infer로 타입 추론
 */
export const agentOutputSchema = z.object({
  text: z.string().describe("Slack 쓰레드에 표시할 한국어 응답 텍스트"),
  action: z.enum(["booked", "collecting", "none"]).describe(
    "booked: 예약 완료, collecting: 정보 수집 중, none: 일반 응답"
  ),

  // 수집 정보 (flat) — 사용자가 명시한 것만 포함
  title: z.string().optional().describe("사용자가 지정한 미팅 제목"),
  room_id: z.string().optional().describe("사용자가 요청한 회의실 ID"),
  preferred_time: z.string().optional().describe("사용자가 요청한 시간 (ISO 8601)"),
  duration_minutes: z.number().optional().describe("사용자가 요청한 미팅 시간(분)"),

  // 예약 완료 필드 (action=booked일 때만)
  event_id: z.string().optional().describe("Google Calendar 이벤트 ID"),
  booked_start: z.string().optional().describe("시작 시간 (ISO 8601)"),
  booked_end: z.string().optional().describe("종료 시간 (ISO 8601)"),
  booked_room_id: z.string().optional().describe("확정된 회의실 ID"),
  booked_room_name: z.string().optional().describe("확정된 회의실 이름"),
  attendee_emails: z.array(z.string()).optional().describe("참석자 이메일 목록"),
});

export type AgentOutput = z.infer<typeof agentOutputSchema>;
```

---

## Phase 4: `src/agent/tools.ts` 전면 재작성

### 핵심 변경: 정의와 실행의 통합

**현재 구조 (분리):**
- `TOOL_DEFINITIONS: Tool[]` — Anthropic JSON Schema 정의 (L240-360)
- `executeTool(name, input)` — switch문으로 실행 (L65-235)
- 각 case 내부에서 Zod parse 중복

**변경 구조 (통합):**
- `tool()` 함수로 정의 + Zod 파라미터 + execute 함수를 하나의 객체에
- `executeTool()` 함수와 `TOOL_DEFINITIONS` 배열 모두 삭제
- 단일 `tools` 객체로 export

### 변경 코드 구조

```typescript
import { tool } from "ai";
import { z } from "zod";
// ... 기존 import 유지 (calendar, scheduler, rooms 등)

// resolveCalendarId, normalizeDate, normalizeTime 헬퍼 함수 — 그대로 유지

export const tools = {
  check_availability: tool({
    description: "Query busy times for both attendees and meeting rooms using the FreeBusy API. Use this when you need to find a slot that works for specific attendees AND a room simultaneously. Pass the result directly to find_slot.",
    parameters: z.object({
      emails: z.array(z.string()).describe("List of attendee email addresses"),
      room_calendar_ids: z.array(z.string()).describe("List of room calendar IDs to check. Pass an empty array to check all rooms."),
      date_start: z.string().describe("Start date of the query range (YYYY-MM-DD)"),
      date_end: z.string().describe("End date of the query range (YYYY-MM-DD)"),
    }),
    execute: async ({ emails, room_calendar_ids, date_start, date_end }) => {
      // 현재 executeTool case "check_availability" 로직 그대로 이동
      const roomIds = room_calendar_ids.length > 0
        ? room_calendar_ids.map(resolveCalendarId)
        : MEETING_ROOMS.map((r) => r.calendarId);
      const busyData = await checkAvailability(
        emails, roomIds, normalizeDate(date_start), normalizeDate(date_end)
      );
      return JSON.stringify(busyData, null, 2);
    },
  }),

  get_room_availability: tool({
    description: "Query busy times for meeting rooms only, without any attendees...",
    parameters: z.object({
      room_calendar_ids: z.array(z.string()).optional().describe("..."),
      date_start: z.string().describe("..."),
      date_end: z.string().describe("..."),
    }),
    execute: async ({ room_calendar_ids, date_start, date_end }) => {
      // 현재 executeTool case "get_room_availability" 로직 이동
    },
  }),

  check_time_conflict: tool({
    description: "Check whether a specific time slot is already booked...",
    parameters: z.object({
      room_calendar_id: z.string().describe("Calendar ID of the meeting room to check"),
      start: z.string().describe("Requested start time in ISO 8601 with timezone"),
      end: z.string().describe("Requested end time in ISO 8601 with timezone"),
    }),
    execute: async ({ room_calendar_id, start, end }) => {
      // 현재 executeTool case "check_time_conflict" 로직 이동
    },
  }),

  find_slot: tool({
    description: "Compute up to 5 available meeting slots from busy time data...",
    parameters: z.object({
      busy_data: z.record(z.string(), z.array(z.object({
        start: z.string(),
        end: z.string(),
      }))).describe("Busy time map from check_availability"),
      attendee_emails: z.array(z.string()).describe("List of attendee email addresses"),
      duration_minutes: z.number().optional().describe("Meeting duration in minutes. Defaults to 60."),
      preferred_start: z.string().optional().describe("Preferred start time HH:MM (KST). Defaults to 13:00."),
      preferred_end: z.string().optional().describe("Preferred end time HH:MM (KST). Defaults to 18:00."),
      date_start: z.string().describe("Start date of the search range (YYYY-MM-DD)"),
      date_end: z.string().describe("End date of the search range (YYYY-MM-DD)"),
    }),
    execute: async ({ busy_data, attendee_emails, duration_minutes, preferred_start, preferred_end, date_start, date_end }) => {
      // 현재 executeTool case "find_slot" 로직 이동
    },
  }),

  book_meeting: tool({
    description: "Create a Google Calendar event for a meeting...",
    parameters: z.object({
      summary: z.string().describe("Meeting title"),
      start: z.string().describe("Start time in ISO 8601 with timezone"),
      end: z.string().describe("End time in ISO 8601 with timezone"),
      room_calendar_id: z.string().describe("Calendar ID of the meeting room"),
      room_name: z.string().describe("Display name of the meeting room"),
      attendee_emails: z.array(z.string()).describe("List of attendee email addresses"),
    }),
    execute: async ({ summary, start, end, room_calendar_id, room_name, attendee_emails }) => {
      // 현재 executeTool case "book_meeting" 로직 이동
    },
  }),

  update_meeting: tool({
    description: "Modify an existing Google Calendar event...",
    parameters: z.object({
      event_id: z.string().describe("ID of the event to update"),
      changes: z.object({
        summary: z.string().optional().describe("New meeting title"),
        start: z.string().optional().describe("New start time (ISO 8601 with timezone)"),
        end: z.string().optional().describe("New end time (ISO 8601 with timezone)"),
        attendee_emails: z.array(z.string()).optional().describe("Updated attendee email addresses"),
        room_calendar_id: z.string().optional().describe("Calendar ID of the new meeting room"),
        room_name: z.string().optional().describe("Display name of the new meeting room"),
      }).describe("Fields to update. Only include fields that are changing."),
    }),
    execute: async ({ event_id, changes }) => {
      // 현재 executeTool case "update_meeting" 로직 이동
    },
  }),
};
```

### 삭제 대상
- `TOOL_DEFINITIONS` 배열 전체
- `executeTool()` 함수 전체
- `import type { Tool } from "@anthropic-ai/sdk/resources/index.js"` — Anthropic 타입 import

### 유지 대상
- `resolveCalendarId()` — 그대로 유지
- `normalizeDate()`, `normalizeTime()` — 그대로 유지
- 모든 서비스 import (`checkAvailability`, `bookMeeting`, `updateMeeting`, `findSlots`) — 그대로 유지

---

## Phase 5: `src/agent/runner.ts` 전면 재작성

### 핵심 변경: 수동 루프 → ToolLoopAgent

**삭제 대상:**
- `import Anthropic from "@anthropic-ai/sdk"` (L1)
- `const client = new Anthropic()` (L13)
- `OUTPUT_SCHEMA` JSON Schema 객체 (L23-50) → Phase 3의 Zod 스키마로 대체
- `final_answer` tool 정의 (L259-264) → `Output.object()` 대체
- Agent 루프 전체 (L280-347, 68줄) → `agent.generate()` 1줄
- Tool 결과 수집 로직 (L328-344) → SDK 자동 처리
- 수동 메시지 관리 (L269-278) → `generate({ messages, prompt })` 전달

**유지 대상:**
- `SYSTEM_PROMPT` (L56-184) — `instructions`로 전달, 내용 변경 없음
- `buildUserMessage()` (L190-239) — 동적 컨텍스트 생성, 그대로 유지
- `elapsed()` 헬퍼 (L242-244) — 로깅에 계속 사용
- `roomsText` (L15-17) — SYSTEM_PROMPT에서 참조, 유지
- `runAgent()` 함수 시그니처 — `AgentContext → AgentOutput` 유지 (mention.ts 호환)

### 변경 코드 구조

```typescript
import { ToolLoopAgent, Output, stepCountIs } from "ai";
import type { ModelMessage } from "ai";
import { anthropic } from "@ai-sdk/anthropic";
import dayjs from "dayjs";
import utc from "dayjs/plugin/utc.js";
import timezone from "dayjs/plugin/timezone.js";
import { tools } from "./tools.js";
import { agentOutputSchema, type AgentOutput } from "./schema.js";
import { MEETING_ROOMS } from "../config/rooms.js";
import { SCHEDULING_DEFAULTS } from "../config/env.js";
import type { AgentContext } from "../types/index.js";

dayjs.extend(utc);
dayjs.extend(timezone);

const roomsText = MEETING_ROOMS.map(
  (r) => `- ${r.name} (ID: ${r.id}, 캘린더: ${r.calendarId}, 수용인원: ${r.capacity}명)`
).join("\n");

// SYSTEM_PROMPT — 내용 그대로 유지 (final_answer 관련 부분만 수정)
// 변경 필요: <output_format> 섹션에서 "final_answer tool" 언급을 제거하고
// "구조화된 출력 형식으로 응답" 등으로 교체
const SYSTEM_PROMPT = `...`; // 기존과 동일하되 아래 수정사항 반영

// buildUserMessage() — 그대로 유지
function buildUserMessage(context: AgentContext): string { /* 기존과 동일 */ }

// elapsed() — 그대로 유지
function elapsed(startMs: number): string { /* 기존과 동일 */ }

/**
 * ToolLoopAgent 인스턴스 (모듈 레벨에서 1회 생성, 재사용)
 */
const agent = new ToolLoopAgent({
  model: anthropic("claude-sonnet-4-6"),
  instructions: SYSTEM_PROMPT,
  tools,
  stopWhen: stepCountIs(10),
  output: Output.object({ schema: agentOutputSchema }),
  maxOutputTokens: 4096,

  // 스텝별 로깅
  onStepFinish: ({ stepNumber, text, toolCalls, toolResults, usage }) => {
    console.log(`[agent] step ${stepNumber} 완료`, {
      hasText: !!text,
      toolCalls: toolCalls?.map((tc) => tc.toolName) ?? [],
      tokens: usage?.totalTokens,
    });
  },

  // Tool 호출 로깅
  experimental_onToolCallStart: ({ toolName, args }) => {
    console.log(`[agent] 🔧 tool → ${toolName}`, { input: args });
  },
  experimental_onToolCallFinish: ({ toolName, result }) => {
    const preview = typeof result === "string" ? result.slice(0, 200) : JSON.stringify(result).slice(0, 200);
    console.log(`[agent] ✅ tool ← ${toolName}`, { preview });
  },
});

/**
 * Agent 실행
 * 시그니처 유지: (AgentContext) → AgentOutput
 */
export async function runAgent(context: AgentContext): Promise<AgentOutput> {
  const agentStart = Date.now();

  console.log("[runAgent] ▶ 시작", {
    organizerSlackId: context.organizerSlackId,
    attendeeEmails: context.attendeeEmails,
    text: context.text.slice(0, 100),
  });

  // 대화 히스토리를 ModelMessage[]로 변환
  const messages: ModelMessage[] = [];
  if (context.conversationHistory && context.conversationHistory.length > 0) {
    for (const msg of context.conversationHistory) {
      messages.push({ role: msg.role, content: msg.content });
    }
    console.log(`[runAgent] 대화 히스토리 ${context.conversationHistory.length}개 메시지 포함`);
  }

  try {
    const result = await agent.generate({
      messages,
      prompt: buildUserMessage(context),
    });

    const output = result.output;
    if (!output) {
      console.error(`[runAgent] ❌ 구조화 출력 없음 +${elapsed(agentStart)}`);
      return { text: "죄송합니다, 응답을 처리하지 못했습니다.", action: "none" };
    }

    console.log(`[runAgent] 🏁 완료 +${elapsed(agentStart)}`, {
      action: output.action,
      steps: result.steps.length,
      totalTokens: result.usage?.totalTokens,
    });

    return output;
  } catch (err) {
    console.error(`[runAgent] ❌ Agent 실행 실패 +${elapsed(agentStart)}`, err);
    return { text: "죄송합니다, 응답을 처리하지 못했습니다.", action: "none" };
  }
}
```

### SYSTEM_PROMPT 수정사항

`<output_format>` 섹션에서 `final_answer` tool 언급을 구조화 출력 형식으로 교체:

**현재 (L137-161):**
```
<output_format>
Always respond via the final_answer tool. Never output plain text directly.
...
</output_format>
```

**변경:**
```
<output_format>
Always respond with structured output in the specified format. Never output plain text directly.

action values:
- "booked": booking complete → must include: event_id, booked_start, booked_end, booked_room_id, booked_room_name, attendee_emails
- "collecting": missing required info, asking the user → include any already-collected fields
- "none": general response (questions, explanations, etc.)
... (나머지 동일)
</output_format>
```

**`<system-reminder>` 섹션 (L174-183):**
```
CRITICAL — these rules override everything else:
1. Every response without exception must be delivered as structured output. Never output plain text directly. ...
```
(기존 "via the final_answer tool" → "as structured output" 으로 변경)

---

## Phase 6: `src/types/index.ts` 최종 수정

### 6-1. `AgentOutput` interface 제거

`AgentOutput`은 이제 `src/agent/schema.ts`에서 Zod 추론 타입으로 제공.
`types/index.ts`에서 interface 삭제하고, re-export로 대체.

**삭제:**
```typescript
// L98-119: AgentOutput interface 전체 삭제
```

**추가:**
```typescript
// Zod 스키마 기반 타입 re-export
export type { AgentOutput } from "../agent/schema.js";
```

> `mention.ts` 등 기존 코드에서 `import type { AgentOutput } from "../types/index.js"`로 가져오는 패턴이 유지됨.

---

## Phase 7: `src/handlers/mention.ts` 확인

### 변경 사항: 없음

`mention.ts`는 `runAgent(context: AgentContext): Promise<AgentOutput>`만 호출.
- `AgentContext` — 변경 없음
- `AgentOutput` — re-export로 호환 유지
- `ConversationMessage` — 변경 없음
- `runAgent` 함수 시그니처 — 변경 없음

추가 확인만 하고 코드 수정 불필요.

---

## Phase 8: 검증

### 8-1. 타입 체크

```bash
pnpm typecheck
```

### 8-2. 로컬 테스트 (Vercel dev)

```bash
pnpm vercel:dev
```

Slack에서 다음 시나리오 테스트:
1. **INFO_QUERY**: "회의실 현황 알려줘" → action: "none", tool 호출 후 응답
2. **BOOKING (신규)**: "@참석자 미팅 잡아줘" → collecting → title 수집 → booked
3. **BOOKING (쓰레드 이어서)**: 쓰레드에서 "제목은 Weekly Sync" → booked
4. **MODIFICATION**: 예약 완료 후 "시간 변경해줘" → update_meeting 호출

### 8-3. 로깅 확인

`onStepFinish`, `experimental_onToolCallStart/Finish` 콜백의 로그가
기존 수동 `console.log`와 동등한 정보를 제공하는지 확인.

---

## 변경 파일 체크리스트

| # | 파일 | 작업 | Phase |
|---|------|------|-------|
| 1 | `package.json` | 의존성 교체 | 1 |
| 2 | `src/agent/schema.ts` | **신규 생성** — AgentOutput Zod 스키마 | 3 |
| 3 | `src/agent/tools.ts` | **전면 재작성** — tool() 통합 | 4 |
| 4 | `src/agent/runner.ts` | **전면 재작성** — ToolLoopAgent | 5 |
| 5 | `src/types/index.ts` | AgentOutput 삭제 → re-export | 6 |
| 6 | `src/handlers/mention.ts` | 확인만 (변경 없음) | 7 |

---

## 리스크 및 주의사항

| 리스크 | 대응 |
|--------|------|
| AI SDK v6 `Output.object()` + tools 조합에서 구조화 출력 생성이 1 step으로 카운트됨 | `stopWhen: stepCountIs(10)` — 기존과 동일한 10턴이면 tool 9턴 + output 1턴으로 충분 |
| `@ai-sdk/anthropic`의 prompt caching 동작이 기존과 다를 수 있음 | 현재 prompt caching 미사용이므로 영향 없음. 향후 추가 시 `providerOptions`로 설정 |
| `ModelMessage` 타입에 text content만 전달 가능한지 확인 필요 | `{ role: "user" \| "assistant", content: string }` 형식은 호환됨 |
| ToolLoopAgent가 tool 에러를 어떻게 처리하는지 확인 필요 | SDK가 자동으로 `is_error: true` 결과를 LLM에 피드백. 기존 동작과 동일 |
| `zod` v4 호환성 | AI SDK v6는 Zod v4 지원. 현재 프로젝트도 `"zod": "^4.0.0"` 사용 중이므로 호환 |
