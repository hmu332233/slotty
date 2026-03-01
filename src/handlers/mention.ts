import { getUserEmails, postThreadMessage } from "../services/slack.js";
import { ENV } from "../config/env.js";
import { getMetadataFromThread, buildMetadata } from "../state/metadata.js";
import { runAgent } from "../agent/runner.js";
import type { SlackMentionEvent, AgentContext, AgentResult, SlottyMetadata, Booking } from "../types/index.js";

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
 */
function getAttendeeIds(mentionedIds: string[], botUserId: string, organizerId: string): string[] {
  return mentionedIds.filter((id) => id !== botUserId && id !== organizerId);
}

/**
 * @멘션 및 쓰레드 메시지 처리 (DM 포함)
 * 1. 이전 상태 복원 (메타데이터)
 * 2. Agent 실행
 * 3. 결과를 쓰레드에 포스트 + 메타데이터 저장
 * 4. DM 알림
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
  if (isThread) {
    existingMetadata = await getMetadataFromThread({
      channel: event.channel,
      threadTs,
    });
  }

  // 멘션된 사용자 ID 추출
  // DM에서는 봇 자신에 대한 멘션이 없으므로 텍스트에서 @멘션된 다른 사용자만 추출
  const mentionedIds = extractMentionedUserIds(event.text);
  const attendeeSlackIds = getAttendeeIds(mentionedIds, botUserId, event.user);

  // 기존 메타데이터의 참석자와 합치기 (새 멘션이 있을 때)
  const allAttendeeIds = existingMetadata?.booking?.attendee_slack_ids
    ? [...new Set([...existingMetadata.booking.attendee_slack_ids, ...attendeeSlackIds])]
    : attendeeSlackIds;

  // 참석자 이메일 조회
  const emailMap = await getUserEmails(allAttendeeIds);
  const attendeeEmails = allAttendeeIds
    .map((id) => emailMap.get(id))
    .filter((email): email is string => !!email);

  // Agent 컨텍스트 구성
  const context: AgentContext = {
    text: event.text,
    organizerSlackId: event.user,
    attendeeSlackIds: allAttendeeIds,
    attendeeEmails,
    channel: event.channel,
    threadTs: isThread ? threadTs : undefined,
    messageTs: event.ts,
    existingMetadata: existingMetadata ?? undefined,
  };

  // Agent 실행
  let agentResult: AgentResult;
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

  if (agentResult.action === "booked") {
    const bd = agentResult.booking;

    const booking: Booking = {
      event_id: bd.event_id,
      date: bd.date,
      start: bd.start,
      end: bd.end,
      room_id: bd.room_id,
      room_name: bd.room_name,
      attendee_emails: bd.attendee_emails ?? attendeeEmails,
      attendee_slack_ids: allAttendeeIds,
    };

    newMetadata = {
      state: "booked",
      organizer_slack_id: event.user,
      booking,
    };
  } else if (agentResult.action === "cancelled") {
    newMetadata = {
      state: "cancelled",
      organizer_slack_id: event.user,
    };
  } else if (agentResult.action === "collecting") {
    newMetadata = {
      state: "collecting",
      organizer_slack_id: event.user,
    };
  } else if (existingMetadata) {
    // action이 명시적으로 없으면 기존 메타데이터 유지
    newMetadata = existingMetadata;
  }

  // 쓰레드에 결과 포스트 + 메타데이터 저장
  await postThreadMessage({
    channel: event.channel,
    threadTs,
    text: agentResult.text,
    metadata: newMetadata ? buildMetadata(newMetadata) : undefined,
  });

  // 쓰레드 알림: 예약 성공 시 참석자 태그와 함께 알림
  if (agentResult.action === "booked" && newMetadata?.booking) {
    const booking = newMetadata.booking;
    const attendeeMentions = allAttendeeIds.map((id) => `<@${id}>`).join(" ");
    const notifyText = `📅 미팅이 예약되었습니다!\n- 일시: ${booking.date} ${booking.start.slice(11, 16)}~${booking.end.slice(11, 16)}\n- 장소: ${booking.room_name}\n- 참석자: ${attendeeMentions}`;

    await postThreadMessage({
      channel: event.channel,
      threadTs,
      text: notifyText,
    });
  }
}
