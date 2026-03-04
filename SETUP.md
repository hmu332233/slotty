# Slotty 셋업 가이드

README의 셋업 요약을 보완한 단계별 가이드입니다.

## 사전 준비

- Node.js 18+, pnpm
- Vercel 계정
- Google Cloud 계정
- Slack 워크스페이스 관리자 권한

---

## 1. 의존성 설치

```bash
pnpm install
```

---

## 2. Vercel 프로젝트 연결

```bash
pnpm vercel link
```

처음 실행하면 대화형 프롬프트가 나타납니다:

```
? Set up and deploy "~/Documents/slotty"? Y
? Which scope? <your-account>
? Link to existing project? N
? What's your project's name? slotty
? In which directory is your code located? ./
```

이후 배포 시 `vercel --prod`를 사용합니다.

---

## 3. Slack App 생성

### 3-1. 앱 생성

[api.slack.com/apps](https://api.slack.com/apps) > **Create New App** > **From scratch**

- App Name: `slotty`
- Workspace: 사용할 워크스페이스 선택

### 3-2. Bot Token Scopes 설정

**OAuth & Permissions** > **Bot Token Scopes** > **Add an OAuth Scope**:

| Scope | 용도 |
|-------|------|
| `app_mentions:read` | @slotty 멘션 수신 |
| `chat:write` | 채널에 메시지 전송 |
| `users:read` | 사용자 정보 조회 |
| `users:read.email` | 사용자 이메일 조회 |
| `channels:history` | 쓰레드 조회 |

### 3-3. Event Subscriptions 설정

**Event Subscriptions** > **Enable Events**: ON

**Request URL** 필드는 배포 후 채웁니다 (7단계).

**Subscribe to bot events**:
- `app_mention` 추가

> **참고**: Interactivity & Shortcuts는 설정 불필요. 모든 인터랙션은 @멘션 기반입니다.

### 3-4. 메타데이터 권한 설정

Slotty는 Slack 메시지 메타데이터로 상태를 저장합니다. 이를 위해 추가 설정이 필요합니다.

**App Manifest** > YAML 편집에서 아래 항목이 포함되어 있는지 확인:

```yaml
settings:
  event_subscriptions:
    bot_events:
      - app_mention
  org_deploy_enabled: false
  socket_mode_enabled: false
  token_rotation_enabled: false
```

또는 **Event Subscriptions** 설정 후 Slack이 자동으로 포함합니다.

### 3-5. 앱 설치 및 토큰 수집

**OAuth & Permissions** > **Install to Workspace** > 권한 승인

설치 후 수집할 값:
- **Bot User OAuth Token** (`xoxb-...`): OAuth & Permissions 페이지
- **Signing Secret**: **Basic Information** > **App Credentials** > **Signing Secret**
- **Bot User ID** (`U...`): Slack에서 봇 프로필 클릭 > ⋮ 메뉴 > **멤버 ID 복사**

---

## 4. Google Cloud 프로젝트 설정

### 4-1. 프로젝트 생성 및 API 활성화

1. [Google Cloud Console](https://console.cloud.google.com/) > **새 프로젝트 만들기**
2. **API 및 서비스** > **라이브러리** > `Google Calendar API` 검색 > **사용 설정**

### 4-2. OAuth 동의 화면 설정

**API 및 서비스** > **OAuth 동의 화면**:

- User Type: **내부** (회사 Google Workspace) 또는 **외부**
- 앱 이름: `slotty`
- 개발자 연락처 이메일 입력
- 범위 추가: `https://www.googleapis.com/auth/calendar`

### 4-3. OAuth 2.0 클라이언트 ID 생성

**API 및 서비스** > **사용자 인증 정보** > **사용자 인증 정보 만들기** > **OAuth 클라이언트 ID**:

- 애플리케이션 유형: **웹 애플리케이션**
- 이름: `slotty-web`
- 승인된 리디렉션 URI: `https://<your-vercel-domain>/api/auth/google/callback`
  - 로컬 테스트용 추가: `http://localhost:3000/api/auth/google/callback`

생성 후 수집할 값:
- **클라이언트 ID** (`...apps.googleusercontent.com`)
- **클라이언트 보안 비밀번호**

---

## 5. 회의실 등록

`src/config/rooms.ts`를 편집합니다:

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

### 회의실 calendarId 찾는 방법

Google Workspace 관리자 계정으로:

1. [Google Calendar](https://calendar.google.com/) 접속
2. 좌측 **다른 캘린더** > **+** > **회의실 검색**으로 회의실 추가
3. 추가된 회의실 캘린더 우측 **...** > **설정 및 공유**
4. **캘린더 통합** > **캘린더 ID** 복사

또는 Google Workspace 관리자 콘솔 > **건물 및 리소스**에서 확인.

---

## 6. 환경변수 설정

### 로컬 개발 (`.env.local`)

프로젝트 루트에 `.env.local` 파일 생성:

```bash
# Slack
SLACK_BOT_TOKEN=xoxb-...
SLACK_SIGNING_SECRET=...
SLACK_BOT_USER_ID=U...

# Google OAuth
GOOGLE_CLIENT_ID=....apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=...
GOOGLE_REDIRECT_URI=http://localhost:3000/api/auth/google/callback
GOOGLE_REFRESH_TOKEN=              # 8단계에서 채움

# Anthropic
ANTHROPIC_API_KEY=sk-ant-...
```

> `.env.local`은 `.gitignore`에 추가하세요. 절대 커밋하지 마세요.

### Vercel 환경변수

```bash
vercel env add SLACK_BOT_TOKEN
vercel env add SLACK_SIGNING_SECRET
vercel env add SLACK_BOT_USER_ID
vercel env add GOOGLE_CLIENT_ID
vercel env add GOOGLE_CLIENT_SECRET
vercel env add GOOGLE_REDIRECT_URI
vercel env add ANTHROPIC_API_KEY
```

또는 [Vercel 대시보드](https://vercel.com/dashboard) > 프로젝트 > **Settings** > **Environment Variables**.

`GOOGLE_REFRESH_TOKEN`은 8단계 이후 추가합니다.

---

## 7. 배포

```bash
vercel --prod
```

배포 완료 후 도메인을 확인합니다 (예: `slotty.vercel.app`).

---

## 8. Event Subscriptions Request URL 설정

Slack App으로 돌아가서:

**Event Subscriptions** > **Request URL**:

```
https://<your-vercel-domain>/api/slack/events
```

Slack이 자동으로 URL을 검증합니다. **Verified** 표시가 나오면 성공.

> 검증 실패 시: Vercel 배포 로그에서 오류를 확인하세요.

---

## 9. Google OAuth 토큰 발급

브라우저에서 접속:

```
https://<your-vercel-domain>/api/auth/google
```

Google 계정 로그인 후 Calendar 접근 권한을 승인하면 화면에 `refresh_token`이 표시됩니다.

이 값을 환경변수에 추가:

```bash
vercel env add GOOGLE_REFRESH_TOKEN
```

프로덕션 환경에 반영:

```bash
vercel --prod
```

> **주의**: `refresh_token`은 최초 인증 시에만 발급됩니다.
> 재발급이 필요하면 [Google 계정 권한 관리](https://myaccount.google.com/connections)에서 이 앱 액세스를 제거한 뒤 다시 시도하세요.

---

## 10. 봇을 채널에 초대

```
/invite @slotty
```

---

## 11. 동작 확인

```
@slotty @alice @bob 내일 오후 미팅 잡아줘
```

봇이 쓰레드에 결과를 응답하면 셋업 완료.

---

## 트러블슈팅

### Slack 서명 검증 실패 (401)

`SLACK_SIGNING_SECRET` 값이 올바른지 확인. Slack **Basic Information** > **Signing Secret** 값과 일치해야 합니다.

### Google Calendar API 오류

- `GOOGLE_REFRESH_TOKEN`이 설정되어 있는지 확인
- Google Cloud Console에서 Calendar API가 활성화되어 있는지 확인
- OAuth 동의 화면에서 Calendar 범위(`https://www.googleapis.com/auth/calendar`)가 추가되어 있는지 확인

### 회의실을 찾을 수 없음

`src/config/rooms.ts`의 `calendarId`가 실제 Google 리소스 캘린더 ID와 일치하는지 확인.

### refresh_token이 반환되지 않음

OAuth 동의 화면에서 이미 앱을 승인한 경우 발생합니다.
[Google 계정 권한 관리](https://myaccount.google.com/connections)에서 앱을 삭제 후 `/api/auth/google`을 다시 방문하세요.

### Vercel 타임아웃 (함수 60초 초과)

Agent가 너무 많은 turn을 실행 중일 수 있습니다.
`src/agent/runner.ts`에서 `maxTurns` 값을 줄이거나, Vercel Pro 플랜을 사용하세요 (최대 300초).

### 디폴트값 변경

`src/config/env.ts` 또는 Vercel 환경변수로 조정:

| 환경변수 | 기본값 | 설명 |
|----------|--------|------|
| `SEARCH_DAYS` | `3` | 오늘부터 탐색할 영업일 수 |
| `PREFERRED_START` | `13:00` | 선호 시작 시각 (KST) |
| `PREFERRED_END` | `18:00` | 선호 종료 시각 (KST) |
| `DURATION_MINUTES` | `60` | 기본 미팅 시간(분) |
