import { google, type Auth } from "googleapis";
import { ENV } from "../config/env.js";

/**
 * Google OAuth2 클라이언트 생성 (인증 전 - auth flow용)
 */
export function createOAuth2Client(): InstanceType<typeof google.auth.OAuth2> {
  return new google.auth.OAuth2(
    ENV.GOOGLE_CLIENT_ID,
    ENV.GOOGLE_CLIENT_SECRET,
    ENV.GOOGLE_REDIRECT_URI
  );
}

/**
 * refresh_token이 설정된 인증 완료 OAuth2 클라이언트 (API 호출용)
 */
export function getAuthenticatedOAuth2Client(): InstanceType<typeof google.auth.OAuth2> {
  const client = createOAuth2Client();
  client.setCredentials({ refresh_token: ENV.GOOGLE_REFRESH_TOKEN });
  return client;
}

/**
 * Google Calendar API 클라이언트 반환
 */
export function getCalendarClient() {
  const auth = getAuthenticatedOAuth2Client();
  return google.calendar({ version: "v3", auth });
}
