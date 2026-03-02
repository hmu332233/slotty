import dayjs from "dayjs";
import utc from "dayjs/plugin/utc.js";
import timezone from "dayjs/plugin/timezone.js";
import { getUserEmails, postThreadMessage } from "../services/slack.js";
import { ENV } from "../config/env.js";
import { getMetadataFromThread, buildMetadata } from "../state/metadata.js";
import { runAgent } from "../agent/runner.js";
import type { SlackMentionEvent, AgentContext, AgentResult, SlottyMetadata } from "../types/index.js";

dayjs.extend(utc);
dayjs.extend(timezone);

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

  // Agent가 수집한 정보 (기존 정보와 병합, 새 정보가 우선)
  const mergedCollected = {
    title: agentResult.collected?.title ?? existingMetadata?.title,
    room_id: agentResult.collected?.room_id ?? existingMetadata?.room_id,
    preferred_time: agentResult.collected?.preferred_time ?? existingMetadata?.preferred_time,
    duration_minutes: agentResult.collected?.duration_minutes ?? existingMetadata?.duration_minutes,
  };

  if (agentResult.action === "booked") {
    const bd = agentResult.booking;

    newMetadata = {
      state: "booked",
      organizer_slack_id: event.user,
      attendee_slack_ids: allAttendeeIds,
      title: mergedCollected.title,
      room_id: mergedCollected.room_id,
      preferred_time: mergedCollected.preferred_time,
      duration_minutes: mergedCollected.duration_minutes,
      event_id: bd.event_id,
      booked_start: bd.start,
      booked_end: bd.end,
      booked_room_id: bd.room_id,
      booked_room_name: bd.room_name,
    };
  } else if (agentResult.action === "cancelled") {
    newMetadata = {
      state: "cancelled",
      organizer_slack_id: event.user,
      attendee_slack_ids: allAttendeeIds,
      title: mergedCollected.title,
    };
  } else if (agentResult.action === "collecting") {
    newMetadata = {
      state: "collecting",
      organizer_slack_id: event.user,
      attendee_slack_ids: allAttendeeIds,
      title: mergedCollected.title,
      room_id: mergedCollected.room_id,
      preferred_time: mergedCollected.preferred_time,
      duration_minutes: mergedCollected.duration_minutes,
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
  if (agentResult.action === "booked" && newMetadata?.booked_start) {
    const attendeeMentions = allAttendeeIds.map((id) => `<@${id}>`).join(" ");
    const kstStart = dayjs(newMetadata.booked_start).tz("Asia/Seoul");
    const kstEnd = newMetadata.booked_end ? dayjs(newMetadata.booked_end).tz("Asia/Seoul") : null;
    const date = kstStart.format("YYYY-MM-DD");
    const startTime = kstStart.format("HH:mm");
    const endTime = kstEnd?.format("HH:mm");
    const notifyText = `📅 미팅이 예약되었습니다!\n- 제목: ${newMetadata.title ?? "(제목 없음)"}\n- 일시: ${date} ${startTime}~${endTime}\n- 장소: ${newMetadata.booked_room_name}\n- 참석자: ${attendeeMentions}`;

    await postThreadMessage({
      channel: event.channel,
      threadTs,
      text: notifyText,
    });
  }
}
