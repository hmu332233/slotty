import type { VercelRequest, VercelResponse } from "@vercel/node";
import { waitUntil } from "@vercel/functions";
import { verifySlackSignature } from "../../src/lib/verify.js";
import { handleMention } from "../../src/handlers/mention.js";
import type { SlackMentionEvent } from "../../src/types/index.js";

/**
 * POST /api/slack/events
 * Slack Event Subscriptions 엔드포인트
 * app_mention 이벤트를 받아 처리
 */
export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Method not allowed" });
  }

  // 원시 바디 읽기 (서명 검증에 필요)
  const rawBody = await getRawBody(req);
  const body = JSON.parse(rawBody);

  // Slack URL 검증 챌린지 응답
  if (body.type === "url_verification") {
    return res.status(200).json({ challenge: body.challenge });
  }

  // Slack 재시도 요청 무시 (3초 내 응답 못 받으면 최대 3회 재전송)
  const retryNum = req.headers["x-slack-retry-num"];
  if (retryNum) {
    return res.status(200).json({ ok: true });
  }

  // Slack 서명 검증
  const timestamp = req.headers["x-slack-request-timestamp"] as string;
  const signature = req.headers["x-slack-signature"] as string;

  if (!timestamp || !signature) {
    return res.status(401).json({ error: "Missing Slack headers" });
  }

  const isValid = verifySlackSignature(rawBody, timestamp, signature);
  if (!isValid) {
    return res.status(401).json({ error: "Invalid signature" });
  }

  // 이벤트 처리 대상 확인
  const event = body.event as SlackMentionEvent | undefined;

  if (!event) {
    return res.status(200).json({ ok: true });
  }

  // app_mention 또는 DM(message.im) 이벤트만 처리
  const isDM = event.type === "message" && event.channel_type === "im";
  const isMention = event.type === "app_mention";

  if (!isMention && !isDM) {
    return res.status(200).json({ ok: true });
  }

  // 봇 메시지 무시 (무한 루프 및 다른 봇과의 충돌 방지)
  if (event.bot_id || event.subtype === "bot_message") {
    return res.status(200).json({ ok: true });
  }

  // 백그라운드 처리 (waitUntil로 함수 종료 방지)
  waitUntil(processEvent(event));

  // 즉시 200 응답 (Slack은 3초 내 응답을 요구)
  return res.status(200).json({ ok: true });
}

/**
 * 이벤트 처리 로직 (waitUntil에서 실행)
 */
async function processEvent(event: SlackMentionEvent): Promise<void> {
  try {
    await handleMention({ event });
  } catch (err) {
    console.error("Failed to handle mention:", err);
  }
}

/**
 * Vercel Request에서 raw body 읽기
 *
 * Slack 서명 검증은 원본 바이트열과의 HMAC 일치가 필요하므로
 * JSON.stringify(req.body)는 키 순서/공백이 원본과 다를 수 있어 부적합하다.
 * Stream에서 원본을 먼저 읽고, 이미 소비된 경우에만 fallback한다.
 */
async function getRawBody(req: VercelRequest): Promise<string> {
  // 1) 문자열로 들어온 경우 그대로 사용
  if (typeof req.body === "string") {
    return req.body;
  }

  // 2) Stream에서 원본 읽기 시도
  try {
    const raw = await new Promise<string>((resolve, reject) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", reject);
      // Vercel이 이미 body를 소비한 경우 data 이벤트가 발생하지 않으므로 타임아웃 설정
      setTimeout(() => resolve(""), 100);
    });
    if (raw) return raw;
  } catch {
    // stream 읽기 실패 시 fallback
  }

  // 3) Fallback: Vercel이 이미 파싱한 body를 재직렬화 (서명 검증 실패 가능성 있음)
  if (req.body && typeof req.body === "object") {
    return JSON.stringify(req.body);
  }

  return "";
}
