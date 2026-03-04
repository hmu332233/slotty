# Slotty

> 회의 일정 조율을 대신 맡아드려요.

Slack @멘션으로 미팅 일정을 자동으로 잡아주는 서버리스 AI 봇이에요.

참석자의 Google Calendar를 분석해 가능한 시간을 찾고, 회의실을 배정하고, 캘린더 초대까지 자동으로 처리해요. 외부 데이터베이스 없이 **Slack 메시지 메타데이터**만으로 예약 상태를 관리해요.

## 사용법

채널에서 참석자를 멘션하면 돼요.

```
@slotty @alice @bob 내일 오후 미팅 잡아줘
```

봇이 두 사람의 일정과 회의실 가용성을 확인하고 쓰레드에 결과를 올려요. 이후 변경은 같은 쓰레드에서 요청하면 돼요.

```
@slotty 목요일로 바꿔줘
@slotty @charlie 추가해줘
@slotty 2시간으로 늘려줘
@slotty 취소해줘
```

정보가 부족하면 봇이 쓰레드에서 질문하고, 답을 받으면 이어서 처리해요.

## 동작 방식

Slack @멘션을 수신하면 즉시 200을 반환하고, `waitUntil`로 백그라운드에서 Anthropic Messages API tool loop를 실행해요.

```mermaid
sequenceDiagram
    participant U as User (Slack)
    participant S as Slack API
    participant V as Vercel Function
    participant A as Anthropic API
    participant G as Google Calendar

    U->>S: @slotty @alice @bob 미팅 잡아줘
    S->>V: POST /api/slack/events
    V-->>S: 200 OK

    Note over V,A: waitUntil (background)
    V->>A: Messages API (tool loop 시작)

    loop Tool Execution
        A->>V: check_availability / find_slot / book_meeting ...
        V->>G: FreeBusy / Events API
        G-->>V: 결과 반환
        V-->>A: tool result
    end

    A-->>V: final_answer
    V->>S: 쓰레드 포스트 + metadata 저장
    S-->>U: 예약 결과
```

### 상태 관리

봇이 보내는 메시지의 `metadata.event_payload`에 상태를 저장해요. 외부 DB가 필요 없어요.

```mermaid
stateDiagram-v2
    [*] --> COLLECTING : 정보 부족
    [*] --> BOOKED : 예약 완료
    COLLECTING --> BOOKED : 정보 입력 완료
    BOOKED --> BOOKED : 일정 변경
    BOOKED --> CANCELLED : 취소
    CANCELLED --> [*]
```

## 시작하기

```bash
pnpm install
pnpm vercel:dev
```

Slack App 생성, Google OAuth, Vercel 배포까지 전체 설정 절차는 **[SETUP.md](./SETUP.md)** 를 참고해 주세요.

## 기여

이슈와 PR을 환영해요. 작업 전 `pnpm typecheck` 를 통과하는지 확인해 주세요.