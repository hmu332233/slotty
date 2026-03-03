import { getUserEmails, postThreadMessage, getThreadMessages } from "../services/slack.js";
import { ENV } from "../config/env.js";
import { getMetadataFromThread, buildMetadata } from "../state/metadata.js";
import { runAgent } from "../agent/runner.js";
import type { SlackMentionEvent, AgentContext, AgentOutput, SlottyMetadata, ConversationMessage } from "../types/index.js";

/**
 * Slack 텍스트에서 @멘션된 사용자 ID 추출
 * <@U123456> 형식
 */
function extractMentionedUserIds(text: string): string[] {
  const matches = text.match(/<@([A-Z0-9]+)>/g) ?? [];
  return matches.map((m) => m.slice(2, -1));
}

/**
 * 봇 자신의 ID를 제외한 멘션 사용자 목록
 * 요청자(organizer)가 자기 자신을 멘션한 경우 참석자로 포함
 */
function getAttendeeIds(mentionedIds: string[], botUserId: string): string[] {
  return mentionedIds.filter((id) => id !== botUserId);
}

/**
 * @멘션 및 쓰레드 메시지 처리 (DM 포함)
 * 1. 이전 상태 복원 (메타데이터)
 * 2. Agent 실행
 * 3. 결과를 쓰레드에 포스트 + 메타데이터 저장
 */
export async function handleMention(params: {
  event: SlackMentionEvent;
}): Promise<void> {
  const { event } = params;
  const botUserId = ENV.SLACK_BOT_USER_ID;
  const isDM = event.channel_type === "im";

  // 쓰레드의 루트 메시지 ts
  const threadTs = event.thread_ts ?? event.ts;
  const isThread = !!event.thread_ts;

  // 이전 메타데이터 복원 (쓰레드가 있을 때만)
  let existingMetadata: SlottyMetadata | null = null;
  let conversationHistory: ConversationMessage[] = [];
  if (isThread) {
    [existingMetadata, conversationHistory] = await Promise.all([
      getMetadataFromThread({ channel: event.channel, threadTs }),
      getThreadMessages({
        channel: event.channel,
        threadTs,
        botUserId,
        currentMessageTs: event.ts,
        limit: 20,  // user+bot 최대 20개 메시지
      }),
    ]);
  }

  // 메타데이터 로깅
  console.log("[handleMention] 메시지 수신 메타데이터:", JSON.stringify({
    event_ts: event.ts,
    thread_ts: threadTs,
    is_thread: isThread,
    channel: event.channel,
    channel_type: event.channel_type,
    user: event.user,
    is_dm: isDM,
    existing_metadata: existingMetadata,
  }, null, 2));

  // 멘션된 사용자 ID 추출
  // DM에서는 봇 자신에 대한 멘션이 없으므로 텍스트에서 @멘션된 다른 사용자만 추출
  const mentionedIds = extractMentionedUserIds(event.text);
  const attendeeSlackIds = getAttendeeIds(mentionedIds, botUserId);

  // 기존 메타데이터의 참석자와 합치기 (새 멘션이 있을 때)
  const allAttendeeIds = existingMetadata?.attendee_slack_ids
    ? [...new Set([...existingMetadata.attendee_slack_ids, ...attendeeSlackIds])]
    : attendeeSlackIds;

  // 요청자 + 참석자 이메일 일괄 조회 (organizer 포함)
  const allIdsToLookup = [...new Set([event.user, ...allAttendeeIds])];
  const emailMap = await getUserEmails(allIdsToLookup);

  const organizerEmail = emailMap.get(event.user) ?? undefined;
  const attendeeEmails = allAttendeeIds
    .map((id) => emailMap.get(id))
    .filter((email): email is string => !!email);

  // 참석자가 지정됐는데 이메일 조회가 한 명도 안 된 경우 조기 에러 안내
  if (allAttendeeIds.length > 0 && attendeeEmails.length === 0) {
    console.error(`[handleMention] 참석자 이메일 조회 전체 실패 attendeeIds=${allAttendeeIds.join(", ")}`);
    await postThreadMessage({
      channel: event.channel,
      threadTs,
      text: "참석자 이메일을 조회하지 못했습니다. Slack 프로필에 이메일이 설정되어 있는지 확인해주세요.",
    });
    return;
  }

  // Agent 컨텍스트 구성
  const context: AgentContext = {
    text: event.text,
    organizerSlackId: event.user,
    organizerEmail,
    attendeeSlackIds: allAttendeeIds,
    attendeeEmails,
    channel: event.channel,
    threadTs: isThread ? threadTs : undefined,
    messageTs: event.ts,
    existingMetadata: existingMetadata ?? undefined,
    conversationHistory: conversationHistory.length > 0 ? conversationHistory : undefined,
  };

  // Agent 실행
  let agentResult: AgentOutput;
  try {
    agentResult = await runAgent(context);
  } catch (error) {
    console.error("Agent execution failed:", error);
    await postThreadMessage({
      channel: event.channel,
      threadTs,
      text: "죄송합니다, 일시적인 오류가 발생했습니다. 잠시 후 다시 시도해주세요.",
    });
    return;
  }

  // 메타데이터 구성
  let newMetadata: SlottyMetadata | null = null;

  if (agentResult.action !== "none") {
    // 수집 정보 머지: 새 값 우선, 없으면 기존 값 유지
    const baseMetadata: SlottyMetadata = {
      state: agentResult.action,
      organizer_slack_id: event.user,
      attendee_slack_ids: allAttendeeIds,
      title: agentResult.title ?? existingMetadata?.title,
      room_id: agentResult.room_id ?? existingMetadata?.room_id,
      preferred_time: agentResult.preferred_time ?? existingMetadata?.preferred_time,
      duration_minutes: agentResult.duration_minutes ?? existingMetadata?.duration_minutes,
    };

    if (agentResult.action === "booked") {
      newMetadata = {
        ...baseMetadata,
        event_id: agentResult.event_id,
        booked_start: agentResult.booked_start,
        booked_end: agentResult.booked_end,
        booked_room_id: agentResult.booked_room_id,
        booked_room_name: agentResult.booked_room_name,
      };
    } else {
      newMetadata = baseMetadata;
    }
  } else if (existingMetadata) {
    // action: "none" 이면 기존 메타데이터 유지
    newMetadata = { ...existingMetadata };
  }

  // 쓰레드에 결과 포스트 + 메타데이터 저장
  await postThreadMessage({
    channel: event.channel,
    threadTs,
    text: agentResult.text,
    metadata: newMetadata ? buildMetadata(newMetadata) : undefined,
  });

}
