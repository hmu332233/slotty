import { createHmac, timingSafeEqual } from "crypto";
import { ENV } from "../config/env.js";

/**
 * Slack 서명 검증 (HMAC SHA256)
 * https://api.slack.com/authentication/verifying-requests-from-slack
 */
export function verifySlackSignature(
  body: string,
  timestamp: string,
  signature: string
): boolean {
  const signingSecret = ENV.SLACK_SIGNING_SECRET;
  if (!signingSecret) {
    throw new Error("SLACK_SIGNING_SECRET is not set");
  }

  // 5분 이상 오래된 요청 거부 (replay attack 방지)
  const currentTime = Math.floor(Date.now() / 1000);
  if (Math.abs(currentTime - parseInt(timestamp, 10)) > 300) {
    return false;
  }

  const sigBaseString = `v0:${timestamp}:${body}`;
  const hmac = createHmac("sha256", signingSecret);
  hmac.update(sigBaseString);
  const computedSig = `v0=${hmac.digest("hex")}`;

  // 타이밍 공격 방지를 위한 안전한 비교
  try {
    return timingSafeEqual(
      Buffer.from(computedSig, "utf8"),
      Buffer.from(signature, "utf8")
    );
  } catch {
    return false;
  }
}
