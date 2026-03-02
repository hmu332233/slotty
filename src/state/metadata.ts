import { getThreadBotMessage } from "../services/slack.js";
import { ENV } from "../config/env.js";
import type { SlottyMetadata } from "../types/index.js";

export const METADATA_EVENT_TYPE = "slotty_scheduling";

/**
 * 쓰레드에서 기존 메타데이터 복원
 * 봇이 보낸 메시지 중 메타데이터가 있는 최신 메시지에서 읽음
 */
export async function getMetadataFromThread(params: {
  channel: string;
  threadTs: string;
}): Promise<SlottyMetadata | null> {
  try {
    const botMessage = await getThreadBotMessage({
      channel: params.channel,
      threadTs: params.threadTs,
      botUserId: ENV.SLACK_BOT_USER_ID,
    });

    if (!botMessage?.metadata) {
      console.log(`[getMetadataFromThread] 메타데이터 없음 (첫 메시지이거나 metadata:read 스코프 미설정) channel=${params.channel} threadTs=${params.threadTs}`);
      return null;
    }

    const meta = botMessage.metadata as {
      event_type?: string;
      event_payload?: unknown;
    };

    if (meta.event_type !== METADATA_EVENT_TYPE) {
      console.warn(`[getMetadataFromThread] event_type 불일치: ${meta.event_type}`);
      return null;
    }

    console.log(`[getMetadataFromThread] 메타데이터 복원 성공 state=${(meta.event_payload as SlottyMetadata)?.state}`);
    return meta.event_payload as SlottyMetadata;
  } catch (err) {
    console.error(`[getMetadataFromThread] 메타데이터 조회 실패 channel=${params.channel} threadTs=${params.threadTs}`, err);
    return null;
  }
}

/**
 * Slack 메시지에 저장할 메타데이터 포맷 생성
 */
export function buildMetadata(payload: SlottyMetadata): {
  event_type: string;
  event_payload: Record<string, unknown>;
} {
  return {
    event_type: METADATA_EVENT_TYPE,
    event_payload: payload as unknown as Record<string, unknown>,
  };
}
