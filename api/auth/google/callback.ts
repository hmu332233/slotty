import type { VercelRequest, VercelResponse } from "@vercel/node";
import { createOAuth2Client } from "../../../src/lib/google-auth.js";

/**
 * GET /api/auth/google/callback
 * Google OAuth2 콜백
 * code를 받아 token을 교환하고 refresh_token을 화면에 표시
 */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  const code = req.query.code as string | undefined;
  const error = req.query.error as string | undefined;

  if (error) {
    res.status(400).send(`
      <h1>인증 오류</h1>
      <p>${error}</p>
    `);
    return;
  }

  if (!code) {
    res.status(400).send(`
      <h1>오류</h1>
      <p>Authorization code가 없습니다.</p>
    `);
    return;
  }

  try {
    const oauth2Client = createOAuth2Client();

    const { tokens } = await oauth2Client.getToken(code);

    if (!tokens.refresh_token) {
      res.status(200).send(`
        <h1>인증 완료</h1>
        <p><strong>주의:</strong> refresh_token이 반환되지 않았습니다.</p>
        <p>이미 이 앱을 인증한 경우 refresh_token이 재발급되지 않습니다.</p>
        <p><a href="https://myaccount.google.com/connections">Google 계정 권한 관리</a>에서 이 앱의 액세스를 제거한 후 다시 시도하세요.</p>
        <pre>${JSON.stringify(tokens, null, 2)}</pre>
      `);
      return;
    }

    res.status(200).send(`
      <h1>인증 성공!</h1>
      <p>아래 <code>refresh_token</code>을 환경변수 <code>GOOGLE_REFRESH_TOKEN</code>에 설정하세요:</p>
      <pre style="background:#f0f0f0;padding:16px;border-radius:4px;font-size:14px;word-break:break-all;">${tokens.refresh_token}</pre>
      <p><strong>주의:</strong> 이 토큰은 민감한 정보입니다. 안전하게 보관하세요.</p>
      <hr>
      <p>전체 토큰 정보:</p>
      <pre>${JSON.stringify({ ...tokens, refresh_token: "[위에 표시됨]" }, null, 2)}</pre>
    `);
  } catch (err) {
    console.error("Token exchange failed:", err);
    res.status(500).send(`
      <h1>토큰 교환 실패</h1>
      <p>${err instanceof Error ? err.message : "Unknown error"}</p>
    `);
  }
}
