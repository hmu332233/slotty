// 환경변수 및 디폴트값 설정

/**
 * 필수 환경변수를 읽고, 누락 시 즉시 에러를 던진다.
 * 서버리스 함수 초기화 시점에 실패하므로 디버깅이 쉬워진다.
 */
function requireEnv(key: string): string {
  const value = process.env[key];
  if (!value) {
    throw new Error(`Required environment variable ${key} is not set`);
  }
  return value;
}

export const ENV = {
  // Slack
  SLACK_BOT_TOKEN: requireEnv("SLACK_BOT_TOKEN"),
  SLACK_SIGNING_SECRET: requireEnv("SLACK_SIGNING_SECRET"),
  SLACK_BOT_USER_ID: requireEnv("SLACK_BOT_USER_ID"),

  // Google OAuth
  GOOGLE_CLIENT_ID: requireEnv("GOOGLE_CLIENT_ID"),
  GOOGLE_CLIENT_SECRET: requireEnv("GOOGLE_CLIENT_SECRET"),
  GOOGLE_REDIRECT_URI: requireEnv("GOOGLE_REDIRECT_URI"),
  GOOGLE_REFRESH_TOKEN: process.env.GOOGLE_REFRESH_TOKEN ?? "", // OAuth 초기 설정 전에는 비어있을 수 있음

  // Anthropic
  ANTHROPIC_API_KEY: requireEnv("ANTHROPIC_API_KEY"),
} as const;

// 스케줄링 디폴트값
export const SCHEDULING_DEFAULTS = {
  // 검색 범위: 오늘부터 3영업일
  SEARCH_DAYS: 3,

  // 선호 시작 시각 (HH:MM, 한국 시간 기준)
  PREFERRED_START: "13:00",

  // 선호 종료 시각 (HH:MM, 한국 시간 기준)
  PREFERRED_END: "18:00",

  // 기본 미팅 시간 (분)
  DURATION_MINUTES: 60,

  // 한국 시간대
  TIMEZONE: "Asia/Seoul",
} as const;
