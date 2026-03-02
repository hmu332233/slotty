import type { VercelRequest, VercelResponse } from "@vercel/node";
import { createOAuth2Client } from "../../../src/lib/google-auth.js";

/**
 * GET /api/auth/google
 * Google OAuth2 인증 시작
 * 브라우저에서 접속하면 Google 인증 페이지로 리디렉션
 */
export default function handler(req: VercelRequest, res: VercelResponse) {
  const oauth2Client = createOAuth2Client();

  const scopes = [
    "https://www.googleapis.com/auth/calendar.readonly", // 캘린더는 읽기만
    "https://www.googleapis.com/auth/calendar.events",   // 이벤트는 보기/생성/수정
  ];

  const authUrl = oauth2Client.generateAuthUrl({
    access_type: "offline",
    scope: scopes,
    prompt: "consent", // 항상 consent로 refresh_token 보장
  });

  res.redirect(302, authUrl);
}
