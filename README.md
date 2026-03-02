# Slotty

Slack 멘션으로 미팅 일정을 자동 조율하고 Google Calendar에 등록하는 봇.

**Anthropic Messages API**가 자연어를 이해하고, 캘린더를 조회하고, 회의실을 잡는다.
DB 없이 **Slack 메시지 메타데이터**만으로 상태를 관리한다.

## 동작 흐름

### 신규 예약

```
사용자: @slotty @alice @bob 미팅 잡아줘
                    │
                    ▼
            mention handler → 참석자/텍스트 추출
                    │
                    ▼
            Agent Runner → Messages API 호출 (tool loop)
                    │
           Agent가 tool을 선택·실행:
           ┌────────┴──────────────────────────┐
           │ 1. check_availability              │
           │    → FreeBusy API로 일정 조회      │
           │ 2. find_slot                       │
           │    → 선호 시간대 내 최적 슬롯 계산  │
           │ 3. book_meeting                    │
           │    → Google Calendar 이벤트 생성    │
           │ 4. final_answer                    │
           │    → 구조화된 응답 반환             │
           └────────┬──────────────────────────┘
                    ▼
            쓰레드에 결과 포스트 + 메타데이터 저장
```

### 입력 부족 시

```
사용자: @slotty 미팅 잡아줘
        → Agent가 참석자 누락 감지
        → 봇: "누구와 미팅하시나요? 참석자를 멘션해주세요."
        → (메타데이터: state=collecting)

사용자 (쓰레드): @slotty @alice @bob
        → Agent가 이전 컨텍스트 + 새 입력으로 예약 진행
```

### 변경 요청 (쓰레드)

```
사용자 (쓰레드): @slotty 목요일로 바꿔줘
        → Agent가 메타데이터에서 event_id 확인
        → cancel → check → book (재예약)
        → "3/5(목) 14:00-15:00 회의실A로 변경했습니다."
```

## 아키텍처

```
┌─────────────────────────────────────────────────────┐
│  Slack  @slotty @alice @bob 내일 오후 미팅 잡아줘    │
└─────────────────────┬───────────────────────────────┘
                      │ POST /api/slack/events
                      ▼
┌─────────────────────────────────────────────────────┐
│  Vercel Function                                    │
│                                                     │
│  1. Slack 서명 검증                                  │
│  2. 즉시 200 응답 (waitUntil로 백그라운드 처리)       │
│  3. Anthropic Messages API 직접 호출 (tool loop)     │
│     ┌───────────────────────────────────────┐       │
│     │  model: claude-sonnet-4-6             │       │
│     │  tools: [check_availability,          │       │
│     │          get_room_availability,       │       │
│     │          find_slot, book_meeting,     │       │
│     │          update_meeting, cancel,      │       │
│     │          final_answer]                │       │
│     │       │                               │       │
│     │       ▼  tool 실행 (in-process)        │       │
│     │  services/calendar.ts (googleapis)    │       │
│     │  services/scheduler.ts               │       │
│     └───────────────────────────────────────┘       │
│  4. final_answer로 구조화된 응답 수신                 │
│  5. Slack 쓰레드 포스트 + 메타데이터 저장             │
└─────────────────────────────────────────────────────┘
```

| 결정 | 이유 |
|------|------|
| Anthropic Messages API 직접 사용 | subprocess spawn 없이 순수 HTTP 호출. 서버리스 환경 제약 없음 |
| final_answer tool | 구조화된 출력을 tool input_schema로 강제. 별도 파싱 로직 불필요 |
| System Prompt 정적/동적 분리 | 정적 부분은 프롬프트 캐싱 대상. 동적 데이터는 user message에 주입 |
| 메시지 메타데이터 | DB 없이 Slack 메시지에 상태 저장. 서버리스에 적합 |

## 프로젝트 구조

```
api/                               ← Vercel Serverless Functions
├── auth/google/
│   ├── index.ts                   GET  /api/auth/google          OAuth 시작
│   └── callback.ts                GET  /api/auth/google/callback  토큰 수신
└── slack/
    └── events.ts                  POST /api/slack/events          멘션 + 쓰레드 수신

src/
├── agent/
│   ├── runner.ts                  Anthropic Messages API agent loop
│   └── tools.ts                   tool 정의 (JSON Schema) + 실행 함수
├── config/
│   ├── env.ts                     환경변수 + 디폴트값
│   └── rooms.ts                   회의실 목록 (직접 편집)
├── handlers/
│   └── mention.ts                 @멘션/쓰레드 → Agent 실행 → Slack 응답
├── lib/
│   ├── google-auth.ts             Google OAuth2 클라이언트
│   └── verify.ts                  Slack 서명 검증 (HMAC SHA256)
├── services/
│   ├── calendar.ts                Google Calendar API (FreeBusy, Events CRUD)
│   ├── scheduler.ts               빈 시간 계산 + 최적 슬롯 선택
│   └── slack.ts                   Slack WebClient 래퍼
├── state/
│   └── metadata.ts                메시지 메타데이터 상태 관리
└── types/
    └── index.ts                   타입 정의
```

## System Prompt

`src/agent/runner.ts`의 `SYSTEM_PROMPT`와 `buildUserMessage()`가 Agent 행동을 정의한다.

- **SYSTEM_PROMPT**: 정적 내용 (행동 규칙, tool 가이드, 회의실 목록). 프롬프트 캐싱 대상.
- **buildUserMessage()**: 동적 내용 (오늘 날짜, 요청자/참석자 이메일, 기존 예약 상태)

핵심 내용:

- **디폴트값**: 오늘~3영업일, 오후(13-18시), 1시간 (`src/config/env.ts`의 `SCHEDULING_DEFAULTS`에서 변경)
- **tool 사용 가이드**: 각 tool의 용도와 호출 순서
- **회의실 목록**: `src/config/rooms.ts`에서 동적 주입
- **선택 기준**: 선호 시간대 우선 → 가장 빠른 슬롯
- **정보 부족 시**: 부족한 정보를 질문하는 방법
- **변경 처리**: 기존 삭제 → 재검색 → 재예약

## 상태 관리

### 메타데이터 구조

봇이 보내는 모든 메시지의 `metadata.event_payload`에 저장된다:

```jsonc
{
  "event_type": "slotty_scheduling",
  "event_payload": {
    "state": "collecting" | "booked" | "cancelled",
    "organizer_slack_id": "U123",
    "booking": {                    // state=booked일 때
      "event_id": "abc123",
      "date": "2026-03-03",
      "start": "2026-03-03T14:00:00+09:00",
      "end": "2026-03-03T15:00:00+09:00",
      "room_id": "room-a",
      "room_name": "회의실 A (10F)",
      "attendee_emails": ["alice@company.com", "bob@company.com"],
      "attendee_slack_ids": ["U456", "U789"]
    }
  }
}
```

### 상태 전이

```
COLLECTING ──→ BOOKED ──→ BOOKED (변경)
     │            │
     └──→ CANCELLED ←──┘
```

| 상태 | 의미 | 트리거 |
|------|------|--------|
| `collecting` | 입력 부족, 질문 중 | 참석자/날짜 등 누락 |
| `booked` | 예약 완료 | Agent가 예약 성공. 변경 시에도 booking 갱신하며 유지 |
| `cancelled` | 취소됨 | 사용자 취소 요청 |

## Tools

Agent가 호출하는 tool 목록. `src/agent/tools.ts`에서 Anthropic JSON Schema 포맷으로 정의된다.

### check_availability

참석자와 회의실의 busy 시간대를 조회한다.

```jsonc
// 입력
{
  "emails": ["alice@co.com"],
  "room_calendar_ids": ["room@resource"],
  "date_start": "2026-03-03",
  "date_end": "2026-03-05"
}

// 출력
{
  "alice@co.com": [
    { "start": "2026-03-03T10:00:00Z", "end": "2026-03-03T11:00:00Z" }
  ],
  "room@resource": []
}
```

### get_room_availability

참석자 없이 회의실의 busy 시간대만 조회한다. 특정 회의실이 언제 비어있는지 확인할 때 사용.

```jsonc
// 입력
{
  "room_calendar_ids": ["room@resource"],
  "date_start": "2026-03-03",
  "date_end": "2026-03-05"
}
```

### find_slot

busy 데이터를 받아 최적 슬롯을 계산한다.

```jsonc
// 입력
{
  "busy_data": { ... },
  "attendee_emails": ["alice@co.com"],
  "duration_minutes": 60,
  "preferred_start": "13:00",
  "preferred_end": "18:00",
  "date_start": "2026-03-03",
  "date_end": "2026-03-05"
}

// 출력
{
  "slot": {
    "start": "2026-03-03T14:00:00+09:00",
    "end": "2026-03-03T15:00:00+09:00",
    "room": { "id": "room-a", "name": "회의실 A (10F)", "calendarId": "..." }
  }
}
```

### book_meeting

Google Calendar에 이벤트를 생성한다.

```jsonc
// 입력
{
  "summary": "미팅",
  "start": "2026-03-03T14:00:00+09:00",
  "end": "2026-03-03T15:00:00+09:00",
  "room_calendar_id": "room@resource",
  "room_name": "회의실 A (10F)",
  "attendee_emails": ["alice@co.com", "bob@co.com"]
}

// 출력
{ "event_id": "abc123def", "calendar_id": "primary" }
```

### update_meeting

기존 이벤트를 수정한다.

```jsonc
// 입력
{
  "event_id": "abc123",
  "calendar_id": "primary",
  "changes": {
    "start": "2026-03-04T14:00:00+09:00",
    "end": "2026-03-04T15:00:00+09:00",
    "attendee_emails": ["alice@co.com", "bob@co.com", "charlie@co.com"]
  }
}
```

### cancel_meeting

이벤트를 삭제한다.

```jsonc
// 입력
{ "event_id": "abc123", "calendar_id": "primary" }
```

### final_answer

Agent가 모든 작업을 마친 후 최종 응답을 반환하기 위해 호출하는 tool. 구조화된 출력을 강제한다.

```jsonc
{
  "display_text": "Slack 쓰레드에 표시할 한국어 응답",
  "action": "booked" | "cancelled" | "collecting" | "none",
  "collected": { ... },   // 사용자가 명시한 정보
  "booking": { ... }      // action=booked일 때
}
```

## 셋업

### 1. 의존성 설치

```bash
pnpm install
```

### 2. 회의실 등록

`src/config/rooms.ts`를 편집한다:

```ts
export const MEETING_ROOMS: MeetingRoom[] = [
  {
    id: "room-a",
    name: "회의실 A (10F)",
    calendarId: "your-company.com_abc123@resource.calendar.google.com",
    capacity: 8,
    floor: "10F",
  },
];
```

`calendarId`는 Google Calendar 설정 > 캘린더 통합 > 캘린더 ID에서 확인할 수 있다.

### 3. Slack App 생성

[api.slack.com/apps](https://api.slack.com/apps)에서 새 앱을 만들고 설정한다:

**OAuth & Permissions > Bot Token Scopes:**

- `app_mentions:read`
- `chat:write`
- `users:read`
- `users:read.email`

**Event Subscriptions:**

- Request URL: `https://<your-domain>/api/slack/events`
- Subscribe to bot events: `app_mention`

설정 후 워크스페이스에 앱을 설치하면 Bot Token(`xoxb-...`)을 받을 수 있다.

> Interactivity 설정은 불필요하다. 모든 인터랙션은 @멘션 기반이다.

### 4. Google Cloud 프로젝트 설정

1. [Google Cloud Console](https://console.cloud.google.com/)에서 프로젝트 생성
2. Google Calendar API 활성화
3. OAuth 2.0 클라이언트 ID 생성 (웹 애플리케이션)
4. 승인된 리디렉션 URI에 `https://<your-domain>/api/auth/google/callback` 추가

### 5. 환경변수

Vercel 프로젝트 설정 또는 `.env.local`에 입력한다:

```
# Slack
SLACK_BOT_TOKEN=xoxb-...
SLACK_SIGNING_SECRET=...
SLACK_BOT_USER_ID=U...

# Google OAuth
GOOGLE_CLIENT_ID=...
GOOGLE_CLIENT_SECRET=...
GOOGLE_REDIRECT_URI=https://<your-domain>/api/auth/google/callback
GOOGLE_REFRESH_TOKEN=              ← 7단계에서 채움

# Anthropic
ANTHROPIC_API_KEY=sk-ant-...
```

### 6. 배포

```bash
vercel --prod
```

### 7. Google OAuth 토큰 발급

배포 후 브라우저에서 `https://<your-domain>/api/auth/google`에 접속한다.
Google 계정 인증을 완료하면 화면에 `refresh_token`이 표시된다.
이 값을 `GOOGLE_REFRESH_TOKEN` 환경변수에 설정한다.

> refresh_token은 최초 인증 시에만 발급된다.
> 재발급이 필요하면 [Google 계정 권한 관리](https://myaccount.google.com/connections)에서 앱 액세스를 제거한 뒤 다시 인증한다.

### 8. 사용

Slack 채널에서:

```
@slotty @alice @bob 미팅 잡아줘
```

봇이 자동으로 빈 시간을 찾아 회의실을 잡고 쓰레드에 결과를 알려준다.
변경이 필요하면 쓰레드에서 `@slotty`를 멘션한다:

```
@slotty 목요일로 바꿔줘
@slotty @charlie 도 추가해줘
@slotty 2시간으로 늘려줘
@slotty 취소해줘
```

## 기술 스택

| 항목 | 사용 |
|------|------|
| AI Agent | @anthropic-ai/sdk (Messages API, tool use) |
| 런타임 | Vercel Serverless Functions (maxDuration: 60s) |
| 언어 | TypeScript |
| Slack API | @slack/web-api |
| Calendar API | googleapis |
| 상태 저장 | Slack message metadata (DB 없음) |
| 유저 매핑 | Slack 프로필 이메일 = Google Calendar 이메일 |
| 디폴트값 | 오늘~3영업일 / 오후 13-18시 / 1시간 (env.ts에서 변경 가능) |
