import { WebClient } from "@slack/web-api";
import { ENV } from "../config/env.js";

// Slack WebClient 싱글턴
let _client: WebClient | null = null;

function getClient(): WebClient {
  if (!_client) {
    _client = new WebClient(ENV.SLACK_BOT_TOKEN);
  }
  return _client;
}

/**
 * 쓰레드에 메시지 포스트 (메타데이터 포함)
 */
export async function postThreadMessage(params: {
  channel: string;
  threadTs: string;
  text: string;
  metadata?: {
    event_type: string;
    event_payload: Record<string, unknown>;
  };
}): Promise<{ ts: string }> {
  const client = getClient();

  const response = await client.chat.postMessage({
    channel: params.channel,
    thread_ts: params.threadTs,
    text: params.text,
    metadata: params.metadata as Parameters<typeof client.chat.postMessage>[0]["metadata"],
  });

  if (!response.ok || !response.ts) {
    throw new Error(`Failed to post message: ${response.error}`);
  }

  return { ts: response.ts };
}

/**
 * Slack 사용자 이메일 조회
 */
export async function getUserEmail(userId: string): Promise<string | null> {
  const client = getClient();

  try {
    const response = await client.users.info({ user: userId });
    if (!response.ok || !response.user) {
      console.warn(`[getUserEmail] users.info 실패 userId=${userId} error=${response.error}`);
      return null;
    }
    const email = response.user.profile?.email ?? null;
    if (!email) {
      console.warn(`[getUserEmail] 이메일 없음 userId=${userId} (Slack 프로필에 이메일 미설정 또는 권한 부족)`);
    }
    return email;
  } catch (err) {
    console.error(`[getUserEmail] 예외 발생 userId=${userId}`, err);
    return null;
  }
}

/**
 * 여러 Slack 사용자 이메일 일괄 조회
 */
export async function getUserEmails(
  userIds: string[]
): Promise<Map<string, string>> {
  const emailMap = new Map<string, string>();

  if (userIds.length === 0) return emailMap;

  await Promise.all(
    userIds.map(async (userId) => {
      const email = await getUserEmail(userId);
      if (email) {
        emailMap.set(userId, email);
      }
    })
  );

  const successCount = emailMap.size;
  const failedIds = userIds.filter((id) => !emailMap.has(id));
  console.log(`[getUserEmails] 조회 완료: ${successCount}/${userIds.length}명 성공${failedIds.length > 0 ? `, 실패: ${failedIds.join(", ")}` : ""}`);

  return emailMap;
}

/**
 * 메시지 메타데이터 조회 (쓰레드의 봇 메시지 검색)
 */
export async function getThreadBotMessage(params: {
  channel: string;
  threadTs: string;
  botUserId: string;
}): Promise<{
  ts: string;
  metadata?: Record<string, unknown>;
} | null> {
  const client = getClient();

  try {
    const response = await client.conversations.replies({
      channel: params.channel,
      ts: params.threadTs,
      include_all_metadata: true,
      limit: 100,
    });

    if (!response.ok || !response.messages) return null;

    // 봇이 보낸 메시지 중 메타데이터가 있는 것 찾기 (최신순)
    const botMessages = response.messages
      .filter(
        (msg) =>
          msg.user === params.botUserId ||
          msg.bot_id !== undefined
      )
      .filter((msg) => (msg as Record<string, unknown>).metadata !== undefined)
      .reverse();

    if (botMessages.length === 0) return null;

    const latest = botMessages[0];
    return {
      ts: latest.ts ?? "",
      metadata: (latest as Record<string, unknown>).metadata as Record<string, unknown> | undefined,
    };
  } catch {
    return null;
  }
}

/**
 * 봇 자신의 User ID 조회
 */

