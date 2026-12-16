import { jstNow } from '@line-crm/db';
import { LineClient } from '@line-crm/line-sdk';
import { assertFriendNotBlocked, assertLineUserNotBlocked } from './friend-block-policy.js';

export type EventNotificationKind =
  | 'received_pending'      // 受付（承認制ON、未承認段階）
  | 'waitlisted'            // キャンセル待ち受付
  | 'waitlist_promoted'     // キャンセル待ちから本予約へ自動繰り上げ
  | 'received_confirmed'    // 受付＝即時確定
  | 'confirmed'             // 後追い承認で確定
  | 'rejected'              // 拒否
  | 'cancelled_by_admin'    // 運営側でキャンセル
  | 'reminder_day_before'   // 前日 18:00 JST
  | 'reminder_hours_before';// 開始 N 時間前

export interface EventNotificationContext {
  eventName: string;
  startsAtJst: string; // 例: "2026-06-01 10:00"
  startsAtJstList?: string[];
  venueName?: string | null;
  venueUrl?: string | null;
  bookingHistoryUrl?: string | null;
  approvalComment?: string | null;
  examWithoutCapacityLimit?: boolean;
  messageExtra?: string | null;
  hoursBefore?: number;
  waitlistPosition?: number | null;
  cancelDeadlineHoursBefore?: number | null;
}

export function renderEventNotificationText(
  kind: EventNotificationKind,
  ctx: EventNotificationContext,
): string {
  const venueLine = ctx.venueName ? `\n会場: ${ctx.venueName}` : '';
  const venueUrlLine = ctx.venueUrl ? `\n${ctx.venueUrl}` : '';
  const uniqueStartsAt = Array.from(new Set(ctx.startsAtJstList ?? []));
  const dateLine = uniqueStartsAt.length > 1
    ? `\n日時:\n${uniqueStartsAt.map((startsAt) => `・${startsAt}`).join('\n')}`
    : `\n日時: ${ctx.startsAtJst}`;
  const detail = `\nイベント: ${ctx.eventName}${dateLine}${venueLine}${venueUrlLine}`;
  const historyLine = ctx.bookingHistoryUrl
    ? `\n\n予約履歴はこちら:\n${ctx.bookingHistoryUrl}`
    : '';
  const approvalCommentLine = ctx.approvalComment
    ? `\n\n運営からのご案内:\n${ctx.approvalComment}`
    : '';
  const normalizedMessageExtra = ctx.messageExtra?.trim();
  const messageExtraLine = normalizedMessageExtra
    ? `\n\n教室からのご案内:\n${normalizedMessageExtra}`
    : '';
  switch (kind) {
    case 'received_pending':
      return `イベント申込みを受け付けました。${detail}\n\n運営の承認をお待ちください。${historyLine}`;
    case 'received_confirmed':
      return `イベント予約が確定しました。${detail}\n\n変更・キャンセルは予約履歴画面からお願いします。${historyLine}${messageExtraLine}`;
    case 'waitlisted': {
      const positionLine = ctx.waitlistPosition != null
        ? `\n現在の順番: ${ctx.waitlistPosition}番目`
        : '';
      const cutoffLine = ctx.cancelDeadlineHoursBefore != null
        ? `\n本予約への繰り上げは、開始${ctx.cancelDeadlineHoursBefore}時間前までです。`
        : '';
      return `キャンセル待ちを受け付けました。${detail}${positionLine}${cutoffLine}\n\n空席が出た場合は、受付順に本予約へ自動で繰り上がります。${historyLine}`;
    }
    case 'waitlist_promoted': {
      const cutoffLine = ctx.cancelDeadlineHoursBefore != null
        ? `\nキャンセルは開始${ctx.cancelDeadlineHoursBefore}時間前までです。期限後はキャンセルできません。`
        : '';
      return `キャンセル待ちから本予約へ繰り上がりました。${detail}\n\nこの予約は確定しています。${cutoffLine}${historyLine}`;
    }
    case 'confirmed':
      return `イベント予約が確定しました。${detail}${approvalCommentLine}\n\n変更・キャンセルは予約履歴画面からお願いします。${historyLine}`;
    case 'rejected':
      if (ctx.examWithoutCapacityLimit) {
        return `申し訳ございません。今回のお申し込みはお受けできませんでした。詳しくは教室へお問い合わせください。${detail}`;
      }
      return `申し訳ございません。今回のお申し込みは、定員などの都合によりお受けできませんでした。${detail}`;
    case 'cancelled_by_admin':
      return `運営側でイベント予約をキャンセルさせていただきました。${detail}\n\n詳細は LINE にてご連絡ください。`;
    case 'reminder_day_before':
      return `【リマインド】明日イベントが開催されます。${detail}${messageExtraLine}`;
    case 'reminder_hours_before': {
      const hours = ctx.hoursBefore ?? 0;
      return `【リマインド】まもなくイベント開始です（あと ${hours} 時間）。${detail}${messageExtraLine}`;
    }
  }
}

export interface SendEventNotificationParams {
  channelAccessToken: string;
  toLineUserId: string;
  kind: EventNotificationKind;
  ctx: EventNotificationContext;
  notificationDisabled?: boolean;
  db?: D1Database;
  friendId?: string;
  lineAccountId?: string | null;
}

export async function sendEventBookingNotification(
  params: SendEventNotificationParams,
): Promise<void> {
  if (params.db) {
    if (params.friendId) await assertFriendNotBlocked(params.db, params.friendId);
    else await assertLineUserNotBlocked(params.db, params.toLineUserId, params.lineAccountId ?? null);
  }
  const text = renderEventNotificationText(params.kind, params.ctx);
  const client = new LineClient(params.channelAccessToken);
  await client.pushMessage(
    params.toLineUserId,
    [{ type: 'text', text }],
    params.notificationDisabled
      ? { notificationDisabled: true }
      : undefined,
  );
  if (params.db && params.friendId) {
    try {
      await params.db
        .prepare(
          `INSERT INTO messages_log
             (id, friend_id, direction, message_type, content, source, line_account_id, created_at)
           VALUES (?, ?, 'outgoing', 'text', ?, 'event_booking', ?, ?)`,
        )
        .bind(
          crypto.randomUUID(),
          params.friendId,
          text,
          params.lineAccountId ?? null,
          jstNow(),
        )
        .run();
    } catch (error) {
      console.error('[event-booking-notifier] message history log failed', error);
    }
  }
}

export type EventBookingNotificationSender = (
  params: SendEventNotificationParams,
) => Promise<void>;
