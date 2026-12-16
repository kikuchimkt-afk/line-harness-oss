// Event booking feature HTTP routes.
//
// LIFF endpoints:    /api/liff/events/*           (account resolved from liffId)
// Admin endpoints:   /api/events/admin/events/*   (account_id query param)
//
// All UUIDs via crypto.randomUUID(). Time columns (starts_at / ends_at /
// requested_at / scheduled_at / decided_at / cancelled_at / expires_at) are
// written by the Worker as UTC ISO8601 (Z-suffixed).
//
// See: docs/superpowers/specs/2026-05-09-event-booking-design.md

import { Hono, type Context } from 'hono';
import { examClosed, examForEvent, recordExamEntry } from '../services/exam-entry.js';
import type { Env } from '../index.js';
import {
  EVENT_NAME_MAX,
  EVENT_DESCRIPTION_MAX,
  EVENT_DETAIL_URL_MAX,
  CUSTOMER_NOTE_MAX,
  EVENT_FORM_ANSWER_MAX,
  EVENT_FORM_ANSWERS_JSON_MAX,
  EVENT_FORM_FIELDS_MAX,
  EVENT_FORM_LABEL_MAX,
  EVENT_FORM_OPTION_MAX,
  EVENT_FORM_PLACEHOLDER_MAX,
  EVENT_IDEMPOTENCY_TTL_MINUTES,
  type EventBookingFormField,
  type EventBookingFormFieldType,
  type EventTargetType,
} from '../services/event-booking-types.js';
import { getSlotsWithRemaining } from '../services/event-availability.js';
import { verifyCallerLineUserId } from '../services/liff-auth.js';
import { BLOCKED_FRIEND_MESSAGE, isFriendBlocked, isLineUserBlocked } from '../services/friend-block-policy.js';
import { computeIdentityKey } from '../lib/identity-key.js';
import {
  reserveEventIdempotency,
  finalizeEventIdempotencyResponse,
} from '../services/event-booking-idempotency.js';
import {
  computeRemindersForBooking,
  insertRemindersForBooking,
  cancelPendingRemindersFor,
} from '../services/event-booking-reminders.js';
import {
  sendEventBookingNotification,
  type EventNotificationKind,
} from '../services/event-booking-notifier.js';
import {
  enqueueEventBookingDecisionNotification,
} from '../services/event-booking-decision-notifications.js';
import {
  buildEventAdminBookingUrl,
  notifyEventBookingAdminRecipients,
} from '../services/event-booking-admin-notifier.js';
import {
  canTransition,
  nextStatus,
  type EventBookingAction,
} from '../services/event-booking-state.js';
import {
  isBeforeEventWaitlistCutoff,
  promoteEventWaitlist,
} from '../services/event-booking-waitlist.js';

import { ensureWeeklyEventSlots } from '../services/event-weekly-slots.js';

const events = new Hono<Env>();

// ----------------------------------------------------------------
// Helpers

function bad(c: Context<Env>, code: string, status = 422): Response {
  return c.json({ error: code }, status as 400 | 401 | 403 | 404 | 409 | 410 | 422 | 429);
}

function getAccountId(c: Context<Env>): string | null {
  return c.req.query('account_id') ?? null;
}

async function resolveAccountIdFromLiff(c: Context<Env>): Promise<string | null> {
  const liffId = c.req.query('liffId');
  if (!liffId) return null;
  const acc = await c.env.DB
    .prepare(`SELECT id FROM line_accounts WHERE liff_id = ? AND is_active = 1`)
    .bind(liffId)
    .first<{ id: string }>();
  return acc?.id ?? null;
}

interface EventInput {
  name?: string;
  venue_name?: string | null;
  venue_url?: string | null;
  image_url?: string | null;
  description?: string | null;
  detail_url?: string | null;
  description_centered?: number;
  max_bookings_per_friend?: number | null;
  requires_approval?: number;
  waitlist_enabled?: number;
  cancel_deadline_hours_before?: number | null;
  reminder_day_before_enabled?: number;
  reminder_hours_before?: number | null;
  confirmation_message_extra?: string | null;
  is_published?: number;
  sort_order?: number;
  booking_form_fields?: EventBookingFormField[];
}

const EVENT_FORM_FIELD_TYPES: ReadonlySet<EventBookingFormFieldType> = new Set([
  'text',
  'textarea',
  'select',
  'checkbox',
]);

function cleanString(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (s.length === 0 || s.length > max) return null;
  return s;
}

function isValidHttpsUrl(value: unknown): value is string {
  if (typeof value !== 'string') return false;
  const normalized = value.trim();
  if (normalized.length === 0 || normalized.length > EVENT_DETAIL_URL_MAX) return false;
  try {
    const parsed = new URL(normalized);
    return (
      parsed.protocol === 'https:' &&
      parsed.hostname.length > 0 &&
      parsed.username.length === 0 &&
      parsed.password.length === 0
    );
  } catch {
    return false;
  }
}

function normalizeBookingFormFields(
  value: unknown,
): { ok: true; fields: EventBookingFormField[] } | { ok: false; code: string } {
  if (value == null) return { ok: true, fields: [] };
  if (!Array.isArray(value) || value.length > EVENT_FORM_FIELDS_MAX) {
    return { ok: false, code: 'invalid_booking_form_fields' };
  }
  const seen = new Set<string>();
  const fields: EventBookingFormField[] = [];
  for (const raw of value) {
    if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, code: 'invalid_booking_form_field' };
    }
    const item = raw as Record<string, unknown>;
    const id = cleanString(item.id, 80);
    const label = cleanString(item.label, EVENT_FORM_LABEL_MAX);
    const type = item.type;
    if (!id || !label || typeof type !== 'string' || !EVENT_FORM_FIELD_TYPES.has(type as EventBookingFormFieldType)) {
      return { ok: false, code: 'invalid_booking_form_field' };
    }
    if (seen.has(id)) return { ok: false, code: 'duplicate_booking_form_field_id' };
    seen.add(id);
    const normalized: EventBookingFormField = {
      id,
      label,
      type: type as EventBookingFormFieldType,
      required: item.required === true || item.required === 1,
    };
    if (typeof item.placeholder === 'string' && item.placeholder.trim()) {
      if (item.placeholder.trim().length > EVENT_FORM_PLACEHOLDER_MAX) {
        return { ok: false, code: 'invalid_booking_form_placeholder' };
      }
      normalized.placeholder = item.placeholder.trim();
    }
    if (normalized.type === 'select' || normalized.type === 'checkbox') {
      const options = Array.isArray(item.options)
        ? item.options
            .map((x) => cleanString(x, EVENT_FORM_OPTION_MAX))
            .filter((x): x is string => Boolean(x))
        : [];
      const uniqueOptions = [...new Set(options)];
      if (uniqueOptions.length === 0 || uniqueOptions.length > 20) {
        return { ok: false, code: 'invalid_booking_form_options' };
      }
      normalized.options = uniqueOptions;
    }
    fields.push(normalized);
  }
  return { ok: true, fields };
}

function parseBookingFormFields(raw: unknown): EventBookingFormField[] {
  if (Array.isArray(raw)) {
    const normalized = normalizeBookingFormFields(raw);
    return normalized.ok ? normalized.fields : [];
  }
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const normalized = normalizeBookingFormFields(JSON.parse(raw));
    return normalized.ok ? normalized.fields : [];
  } catch {
    return [];
  }
}

function validateFormAnswers(
  fields: EventBookingFormField[],
  input: unknown,
): { ok: true; answers: Record<string, string | string[]> } | { ok: false; code: string } {
  if (input == null) {
    input = {};
  }
  if (typeof input !== 'object' || Array.isArray(input)) {
    return { ok: false, code: 'invalid_form_answers' };
  }
  const source = input as Record<string, unknown>;
  const answers: Record<string, string | string[]> = {};
  for (const field of fields) {
    const value = source[field.id];
    if (field.type === 'checkbox') {
      const values = Array.isArray(value)
        ? value.filter((x): x is string => typeof x === 'string').map((x) => x.trim()).filter(Boolean)
        : [];
      const allowed = new Set(field.options ?? []);
      const unique = [...new Set(values)];
      if (unique.some((x) => !allowed.has(x))) return { ok: false, code: 'invalid_form_answer_option' };
      if (field.required && unique.length === 0) return { ok: false, code: 'missing_required_form_answer' };
      answers[field.id] = unique;
      continue;
    }

    const text = typeof value === 'string' ? value.trim() : '';
    if (field.required && text.length === 0) return { ok: false, code: 'missing_required_form_answer' };
    if (text.length > EVENT_FORM_ANSWER_MAX) return { ok: false, code: 'form_answer_too_long' };
    if (field.type === 'select' && text) {
      const allowed = new Set(field.options ?? []);
      if (!allowed.has(text)) return { ok: false, code: 'invalid_form_answer_option' };
    }
    answers[field.id] = text;
  }
  if (JSON.stringify(answers).length > EVENT_FORM_ANSWERS_JSON_MAX) {
    return { ok: false, code: 'form_answers_too_large' };
  }
  return { ok: true, answers };
}

interface SlotVisibilityCondition {
  fieldId: string;
  operator: 'in';
  values: string[];
}

interface SlotVisibilityRule {
  logic: 'and' | 'or';
  conditions: SlotVisibilityCondition[];
}

function normalizeSlotVisibilityConditions(
  value: unknown,
): { ok: true; rule: SlotVisibilityRule } | { ok: false; code: string } {
  if (value == null || value === '') return { ok: true, rule: { logic: 'and', conditions: [] } };
  let source: unknown = value;
  if (typeof value === 'string') {
    if (!value.trim()) return { ok: true, rule: { logic: 'and', conditions: [] } };
    try {
      source = JSON.parse(value) as unknown;
    } catch {
      return { ok: false, code: 'invalid_slot_visibility_conditions' };
    }
  }
  let logic: SlotVisibilityRule['logic'] = 'and';
  let rawConditions: unknown = source;
  // Plain arrays are the original format and always keep AND behavior.
  if (!Array.isArray(source)) {
    if (source == null || typeof source !== 'object') {
      return { ok: false, code: 'invalid_slot_visibility_conditions' };
    }
    const candidate = source as Record<string, unknown>;
    if (candidate.logic !== 'and' && candidate.logic !== 'or') {
      return { ok: false, code: 'invalid_slot_visibility_logic' };
    }
    logic = candidate.logic;
    rawConditions = candidate.conditions;
  }
  if (!Array.isArray(rawConditions) || rawConditions.length > 10) {
    return { ok: false, code: 'invalid_slot_visibility_conditions' };
  }
  const conditions: SlotVisibilityCondition[] = [];
  for (const raw of rawConditions) {
    if (raw == null || typeof raw !== 'object' || Array.isArray(raw)) {
      return { ok: false, code: 'invalid_slot_visibility_condition' };
    }
    const item = raw as Record<string, unknown>;
    const fieldId = cleanString(item.fieldId, 80);
    const rawValues = Array.isArray(item.values)
      ? item.values
      : typeof item.value === 'string'
        ? [item.value]
        : [];
    const values = [...new Set(
      rawValues
        .map((x) => (typeof x === 'string' ? x.trim() : ''))
        .filter((x) => x.length > 0 && x.length <= EVENT_FORM_OPTION_MAX),
    )];
    if (!fieldId && values.length === 0) continue;
    if (!fieldId || values.length === 0 || values.length > 20) {
      return { ok: false, code: 'invalid_slot_visibility_condition' };
    }
    conditions.push({ fieldId, operator: 'in', values });
  }
  return { ok: true, rule: { logic, conditions } };
}

function parseSlotVisibilityRule(raw: unknown): SlotVisibilityRule {
  const normalized = normalizeSlotVisibilityConditions(raw);
  return normalized.ok ? normalized.rule : { logic: 'and', conditions: [] };
}

function answerValuesForCondition(answer: string | string[] | undefined): string[] {
  if (Array.isArray(answer)) return answer.map((x) => x.trim()).filter(Boolean);
  if (typeof answer === 'string' && answer.trim()) return [answer.trim()];
  return [];
}

function slotVisibilityMatches(rawConditions: unknown, answers: Record<string, string | string[]>): boolean {
  const rule = parseSlotVisibilityRule(rawConditions);
  if (rule.conditions.length === 0) return true;
  const matches = (condition: SlotVisibilityCondition) => {
    const answerValues = answerValuesForCondition(answers[condition.fieldId]);
    return answerValues.some((value) => condition.values.includes(value));
  };
  return rule.logic === 'or' ? rule.conditions.some(matches) : rule.conditions.every(matches);
}

function validateEventInput(
  body: Record<string, unknown>,
  isCreate: boolean,
): { ok: true } | { ok: false; code: string } {
  const has = (k: string) => Object.prototype.hasOwnProperty.call(body, k);
  if (isCreate || has('name')) {
    const name = body.name;
    if (typeof name !== 'string' || name.length === 0 || name.length > EVENT_NAME_MAX) {
      return { ok: false, code: 'invalid_name' };
    }
  }
  if (has('description') && body.description != null) {
    const d = body.description;
    if (typeof d !== 'string' || d.length > EVENT_DESCRIPTION_MAX) {
      return { ok: false, code: 'invalid_description' };
    }
  }
  if (has('detail_url') && body.detail_url != null && !isValidHttpsUrl(body.detail_url)) {
    return { ok: false, code: 'invalid_detail_url' };
  }
  for (const key of ['cancel_deadline_hours_before', 'reminder_hours_before', 'max_bookings_per_friend'] as const) {
    if (has(key) && body[key] != null) {
      const v = body[key];
      if (!Number.isInteger(v) || (v as number) < 0) {
        return { ok: false, code: `invalid_${key}` };
      }
    }
  }
  for (const key of ['description_centered', 'requires_approval', 'waitlist_enabled', 'reminder_day_before_enabled', 'is_published'] as const) {
    if (has(key) && body[key] != null) {
      const v = body[key];
      if (v !== 0 && v !== 1) return { ok: false, code: `invalid_${key}` };
    }
  }
  if (has('sort_order') && body.sort_order != null) {
    if (!Number.isInteger(body.sort_order)) return { ok: false, code: 'invalid_sort_order' };
  }
  if (
    body.waitlist_enabled === 1 &&
    (isCreate || has('cancel_deadline_hours_before'))
  ) {
    const cutoff = body.cancel_deadline_hours_before;
    if (!Number.isInteger(cutoff) || (cutoff as number) <= 0) {
      return { ok: false, code: 'waitlist_requires_cancel_deadline' };
    }
  }
  if (has('confirmation_message_extra') && body.confirmation_message_extra != null) {
    const message = body.confirmation_message_extra;
    if (typeof message !== 'string' || message.replace(/\r\n?/g, '\n').trim().length > EVENT_APPROVAL_COMMENT_MAX_LENGTH) {
      return { ok: false, code: 'invalid_confirmation_message_extra' };
    }
  }
  if (has('booking_form_fields')) {
    const fields = normalizeBookingFormFields(body.booking_form_fields);
    if (!fields.ok) return { ok: false, code: fields.code };
  }
  if (has('target_type') && body.target_type != null) {
    if (body.target_type !== 'single' && body.target_type !== 'multi-account-dedup') {
      return { ok: false, code: 'invalid_target_type' };
    }
  }
  if (body.target_type === 'multi-account-dedup') {
    const ids = body.account_ids;
    if (!Array.isArray(ids) || ids.length === 0 || !ids.every((x) => typeof x === 'string' && x.length > 0)) {
      return { ok: false, code: 'invalid_account_ids' };
    }
    if (body.dedup_priority != null) {
      if (!Array.isArray(body.dedup_priority) || !body.dedup_priority.every((x) => typeof x === 'string')) {
        return { ok: false, code: 'invalid_dedup_priority' };
      }
      const idSet = new Set(ids as string[]);
      if (!(body.dedup_priority as string[]).every((x) => idSet.has(x))) {
        return { ok: false, code: 'dedup_priority_not_subset' };
      }
    }
  }
  return { ok: true };
}

// ============================================================
// Admin: events CRUD
// ============================================================

events.post('/api/events/admin/events', async (c) => {
  const account_id = getAccountId(c);
  if (!account_id) return bad(c, 'account_id_required', 400);
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const v = validateEventInput(body, true);
  if (!v.ok) return bad(c, v.code, 422);

  const id = crypto.randomUUID();
  const targetType = (body.target_type as EventTargetType | undefined) ?? 'single';
  const accountIds = targetType === 'multi-account-dedup' ? (body.account_ids as string[]) : null;
  const dedupPriority =
    targetType === 'multi-account-dedup' ? ((body.dedup_priority as string[] | undefined) ?? null) : null;
  const formFields = normalizeBookingFormFields(body.booking_form_fields);
  if (!formFields.ok) return bad(c, formFields.code, 422);
  // line_account_id sentinel: multi では account_ids[0] を保存 (NOT NULL 制約回避)
  const lineAccountIdToWrite = targetType === 'multi-account-dedup' ? accountIds![0] : account_id;

  await c.env.DB
    .prepare(
      `INSERT INTO events (
         id, line_account_id, name, venue_name, venue_url, image_url,
         description, description_centered,
         max_bookings_per_friend, requires_approval, waitlist_enabled, cancel_deadline_hours_before,
         reminder_day_before_enabled, reminder_hours_before,
         is_published, sort_order,
         target_type, account_ids, dedup_priority, booking_form_fields,
         confirmation_message_extra, detail_url
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      id,
      lineAccountIdToWrite,
      body.name as string,
      (body.venue_name as string | null) ?? null,
      (body.venue_url as string | null) ?? null,
      (body.image_url as string | null) ?? null,
      (body.description as string | null) ?? null,
      (body.description_centered as number | undefined) ?? 0,
      (body.max_bookings_per_friend as number | null | undefined) ?? null,
      (body.requires_approval as number | undefined) ?? 0,
      (body.waitlist_enabled as number | undefined) ?? 0,
      (body.cancel_deadline_hours_before as number | null | undefined) ?? null,
      (body.reminder_day_before_enabled as number | undefined) ?? 1,
      (body.reminder_hours_before as number | null | undefined) ?? null,
      (body.is_published as number | undefined) ?? 0,
      (body.sort_order as number | undefined) ?? 0,
      targetType,
      accountIds ? JSON.stringify(accountIds) : null,
      dedupPriority ? JSON.stringify(dedupPriority) : null,
      JSON.stringify(formFields.fields),
      (body.confirmation_message_extra as string | null | undefined) ?? null,
      typeof body.detail_url === 'string' ? body.detail_url.trim() : null,
    )
    .run();
  const row = await c.env.DB
    .prepare(`SELECT * FROM events WHERE id = ?`)
    .bind(id)
    .first();
  return c.json(row, 201);
});

events.get('/api/events/admin/events', async (c) => {
  const account_id = getAccountId(c);
  if (!account_id) return bad(c, 'account_id_required', 400);
  const { results } = await c.env.DB
    .prepare(
      `SELECT
         e.*,
         (SELECT MIN(s.starts_at)
            FROM event_slots s
           WHERE s.event_id = e.id
             AND s.deleted_at IS NULL
             AND s.is_active = 1
             AND s.starts_at >= strftime('%Y-%m-%dT%H:%M:%fZ','now')
         ) AS next_slot_starts_at,
         (SELECT COALESCE(SUM(s.capacity), NULL)
            FROM event_slots s
           WHERE s.event_id = e.id AND s.deleted_at IS NULL AND s.is_active = 1
         ) AS total_capacity,
         (SELECT COUNT(*)
            FROM event_bookings b
           WHERE b.event_id = e.id AND b.status IN ('requested','confirmed')
         ) AS total_active,
         (SELECT COUNT(*)
            FROM event_bookings b
           WHERE b.event_id = e.id AND b.status = 'requested'
         ) AS pending_count,
         (SELECT COUNT(*)
            FROM event_bookings b
           WHERE b.event_id = e.id AND b.status = 'waitlisted'
         ) AS waitlist_count
       FROM events e
       WHERE e.deleted_at IS NULL AND (
         (e.target_type = 'single' AND e.line_account_id = ?)
         OR (e.target_type = 'multi-account-dedup'
             AND EXISTS (SELECT 1 FROM json_each(e.account_ids) WHERE value = ?))
       )
       ORDER BY
         julianday(
           CASE
             WHEN substr(e.updated_at, -1) = 'Z'
               OR substr(e.updated_at, -6, 1) IN ('+', '-')
             THEN e.updated_at
             ELSE e.updated_at || '+09:00'
           END
         ) DESC,
         julianday(
           CASE
             WHEN substr(e.created_at, -1) = 'Z'
               OR substr(e.created_at, -6, 1) IN ('+', '-')
             THEN e.created_at
             ELSE e.created_at || '+09:00'
           END
         ) DESC,
         e.id ASC`,
    )
    .bind(account_id, account_id)
    .all();
  return c.json({ items: results ?? [] });
});

events.get('/api/events/admin/events/:id', async (c) => {
  const account_id = getAccountId(c);
  if (!account_id) return bad(c, 'account_id_required', 400);
  const row = await c.env.DB
    .prepare(
      `SELECT * FROM events
        WHERE id = ? AND deleted_at IS NULL AND (
          (target_type = 'single' AND line_account_id = ?)
          OR (target_type = 'multi-account-dedup'
              AND EXISTS (SELECT 1 FROM json_each(account_ids) WHERE value = ?))
        )`,
    )
    .bind(c.req.param('id'), account_id, account_id)
    .first();
  if (!row) return bad(c, 'not_found', 404);
  return c.json(row);
});

events.post('/api/events/admin/events/:id/duplicate', async (c) => {
  const account_id = getAccountId(c);
  if (!account_id) return bad(c, 'account_id_required', 400);
  const sourceId = c.req.param('id');
  const source = await c.env.DB
    .prepare(
      `SELECT * FROM events
        WHERE id = ? AND deleted_at IS NULL AND (
          (target_type = 'single' AND line_account_id = ?)
          OR (target_type = 'multi-account-dedup'
              AND EXISTS (SELECT 1 FROM json_each(account_ids) WHERE value = ?))
        )`,
    )
    .bind(sourceId, account_id, account_id)
    .first<Record<string, unknown>>();
  if (!source) return bad(c, 'not_found', 404);

  const newId = crypto.randomUUID();
  const targetType = source.target_type === 'multi-account-dedup' ? 'multi-account-dedup' : 'single';
  const accountIds =
    targetType === 'multi-account-dedup' && typeof source.account_ids === 'string' && source.account_ids.trim()
      ? source.account_ids
      : null;
  const parsedAccountIds = (() => {
    if (!accountIds) return null;
    try {
      const parsed = JSON.parse(accountIds) as unknown;
      return Array.isArray(parsed) && parsed.every((id) => typeof id === 'string') ? parsed : null;
    } catch {
      return null;
    }
  })();
  const lineAccountIdToWrite = targetType === 'multi-account-dedup'
    ? (parsedAccountIds?.[0] ?? account_id)
    : account_id;
  const sourceName = typeof source.name === 'string' ? source.name : 'イベント';
  const copiedName = `${sourceName} のコピー`.slice(0, EVENT_NAME_MAX);

  await c.env.DB
    .prepare(
      `INSERT INTO events (
         id, line_account_id, name, venue_name, venue_url, image_url,
         description, description_centered,
         max_bookings_per_friend, requires_approval, waitlist_enabled, cancel_deadline_hours_before,
         reminder_day_before_enabled, reminder_hours_before,
         is_published, sort_order,
         target_type, account_ids, dedup_priority, booking_form_fields,
         confirmation_message_extra, detail_url, reminder_message_extra,
         og_title, og_description, og_image_url
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      newId,
      lineAccountIdToWrite,
      copiedName,
      source.venue_name ?? null,
      source.venue_url ?? null,
      source.image_url ?? null,
      source.description ?? null,
      source.description_centered ?? 0,
      source.max_bookings_per_friend ?? null,
      source.requires_approval ?? 0,
      source.waitlist_enabled ?? 0,
      source.cancel_deadline_hours_before ?? null,
      source.reminder_day_before_enabled ?? 1,
      source.reminder_hours_before ?? null,
      0,
      source.sort_order ?? 0,
      targetType,
      accountIds,
      source.dedup_priority ?? null,
      source.booking_form_fields ?? '[]',
      source.confirmation_message_extra ?? null,
      source.detail_url ?? null,
      source.reminder_message_extra ?? null,
      source.og_title ?? null,
      source.og_description ?? null,
      source.og_image_url ?? null,
    )
    .run();

  const { results: sourceSlots } = await c.env.DB
    .prepare(
      `SELECT starts_at, ends_at, capacity, is_active, sort_order, visibility_conditions
         FROM event_slots
        WHERE event_id = ? AND deleted_at IS NULL
        ORDER BY sort_order ASC, starts_at ASC`,
    )
    .bind(sourceId)
    .all<Record<string, unknown>>();
  for (const slot of sourceSlots ?? []) {
    await c.env.DB
      .prepare(
        `INSERT INTO event_slots
           (id, event_id, starts_at, ends_at, capacity, is_active, sort_order, visibility_conditions)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        crypto.randomUUID(),
        newId,
        slot.starts_at,
        slot.ends_at,
        slot.capacity ?? null,
        slot.is_active ?? 1,
        slot.sort_order ?? 0,
        slot.visibility_conditions ?? null,
      )
      .run();
  }

  const row = await c.env.DB
    .prepare(`SELECT * FROM events WHERE id = ?`)
    .bind(newId)
    .first();
  return c.json(row, 201);
});

events.put('/api/events/admin/events/:id', async (c) => {
  const account_id = getAccountId(c);
  if (!account_id) return bad(c, 'account_id_required', 400);
  const id = c.req.param('id');
  const existing = await c.env.DB
    .prepare(
      `SELECT id, waitlist_enabled, cancel_deadline_hours_before FROM events
        WHERE id = ? AND deleted_at IS NULL AND (
          (target_type = 'single' AND line_account_id = ?)
          OR (target_type = 'multi-account-dedup'
              AND EXISTS (SELECT 1 FROM json_each(account_ids) WHERE value = ?))
        )`,
    )
    .bind(id, account_id, account_id)
    .first<{
      id: string;
      waitlist_enabled: number;
      cancel_deadline_hours_before: number | null;
    }>();
  if (!existing) return bad(c, 'not_found', 404);
  const body = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
  const v = validateEventInput(body, false);
  if (!v.ok) return bad(c, v.code, 422);
  const effectiveWaitlistEnabled = Object.prototype.hasOwnProperty.call(body, 'waitlist_enabled')
    ? body.waitlist_enabled
    : existing.waitlist_enabled;
  const effectiveCancelDeadline = Object.prototype.hasOwnProperty.call(body, 'cancel_deadline_hours_before')
    ? body.cancel_deadline_hours_before
    : existing.cancel_deadline_hours_before;
  if (
    effectiveWaitlistEnabled === 1 &&
    (!Number.isInteger(effectiveCancelDeadline) || (effectiveCancelDeadline as number) <= 0)
  ) {
    return bad(c, 'waitlist_requires_cancel_deadline', 422);
  }

  const updatable = [
    'name',
    'venue_name',
    'venue_url',
    'image_url',
    'description',
    'detail_url',
    'description_centered',
    'max_bookings_per_friend',
    'requires_approval',
    'waitlist_enabled',
    'cancel_deadline_hours_before',
    'reminder_day_before_enabled',
    'reminder_hours_before',
    'confirmation_message_extra',
    'is_published',
    'sort_order',
    'target_type',
  ] as const;
  const setClauses: string[] = [];
  const setValues: unknown[] = [];
  for (const k of updatable) {
    if (Object.prototype.hasOwnProperty.call(body, k)) {
      setClauses.push(`${k} = ?`);
      setValues.push(k === 'detail_url' && typeof body[k] === 'string' ? body[k].trim() : body[k]);
    }
  }
  // JSON-encoded columns (broadcasts と同じ扱い): account_ids / dedup_priority
  // null は NULL として書く、配列は JSON.stringify する。
  if (Object.prototype.hasOwnProperty.call(body, 'account_ids')) {
    setClauses.push('account_ids = ?');
    setValues.push(body.account_ids == null ? null : JSON.stringify(body.account_ids));
  }
  if (Object.prototype.hasOwnProperty.call(body, 'dedup_priority')) {
    setClauses.push('dedup_priority = ?');
    setValues.push(body.dedup_priority == null ? null : JSON.stringify(body.dedup_priority));
  }
  if (Object.prototype.hasOwnProperty.call(body, 'booking_form_fields')) {
    const formFields = normalizeBookingFormFields(body.booking_form_fields);
    if (!formFields.ok) return bad(c, formFields.code, 422);
    setClauses.push('booking_form_fields = ?');
    setValues.push(JSON.stringify(formFields.fields));
  }
  // multi-account-dedup に切り替わったら line_account_id sentinel を account_ids[0] に合わせる
  if (body.target_type === 'multi-account-dedup' && Array.isArray(body.account_ids) && (body.account_ids as string[]).length > 0) {
    setClauses.push('line_account_id = ?');
    setValues.push((body.account_ids as string[])[0]);
  }
  // multi → single に戻すときは line_account_id を caller account に書き戻す。
  // 他アカ admin が編集していた場合、古い sentinel のままだと自分の /events
  // 一覧から消えるため。target_type='single' かつ account_ids が null/省略
  // のケースを対象にする。
  if (body.target_type === 'single') {
    setClauses.push('line_account_id = ?');
    setValues.push(account_id);
  }
  if (setClauses.length === 0) {
    const row = await c.env.DB.prepare(`SELECT * FROM events WHERE id = ?`).bind(id).first();
    return c.json(row);
  }
  setClauses.push(`updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`);
  setValues.push(id);
  await c.env.DB
    .prepare(`UPDATE events SET ${setClauses.join(', ')} WHERE id = ?`)
    .bind(...setValues)
    .run();
  // If reminder settings changed, rebuild pending reminders for confirmed
  // bookings on this event so they reflect the new schedule.
  if (
    Object.prototype.hasOwnProperty.call(body, 'reminder_day_before_enabled') ||
    Object.prototype.hasOwnProperty.call(body, 'reminder_hours_before')
  ) {
    await rebuildRemindersForEvent(c.env.DB, id);
  }
  const row = await c.env.DB.prepare(`SELECT * FROM events WHERE id = ?`).bind(id).first();
  return c.json(row);
});

// Cancel all pending reminders for an event's confirmed bookings, then
// regenerate them from the latest event settings + slot starts_at.
async function rebuildRemindersForEvent(db: D1Database, event_id: string): Promise<void> {
  const ev = await db
    .prepare(
      `SELECT reminder_day_before_enabled, reminder_hours_before
         FROM events WHERE id = ?`,
    )
    .bind(event_id)
    .first<{ reminder_day_before_enabled: number; reminder_hours_before: number | null }>();
  if (!ev) return;
  const rows = await db
    .prepare(
      `SELECT b.id AS booking_id, s.starts_at
         FROM event_bookings b
         JOIN event_slots s ON s.id = b.slot_id
        WHERE b.event_id = ? AND b.status = 'confirmed'`,
    )
    .bind(event_id)
    .all<{ booking_id: string; starts_at: string }>();
  for (const r of rows.results ?? []) {
    await cancelPendingRemindersFor(db, r.booking_id);
    const reminders = computeRemindersForBooking({
      starts_at_utc: r.starts_at,
      reminder_day_before_enabled: ev.reminder_day_before_enabled === 1,
      reminder_hours_before: ev.reminder_hours_before,
    });
    await insertRemindersForBooking(db, r.booking_id, reminders);
  }
}

async function rebuildRemindersForSlot(db: D1Database, slot_id: string): Promise<void> {
  const slot = await db
    .prepare(`SELECT starts_at, event_id FROM event_slots WHERE id = ?`)
    .bind(slot_id)
    .first<{ starts_at: string; event_id: string }>();
  if (!slot) return;
  const ev = await db
    .prepare(
      `SELECT reminder_day_before_enabled, reminder_hours_before
         FROM events WHERE id = ?`,
    )
    .bind(slot.event_id)
    .first<{ reminder_day_before_enabled: number; reminder_hours_before: number | null }>();
  if (!ev) return;
  const rows = await db
    .prepare(
      `SELECT id AS booking_id FROM event_bookings
        WHERE slot_id = ? AND status = 'confirmed'`,
    )
    .bind(slot_id)
    .all<{ booking_id: string }>();
  for (const r of rows.results ?? []) {
    await cancelPendingRemindersFor(db, r.booking_id);
    const reminders = computeRemindersForBooking({
      starts_at_utc: slot.starts_at,
      reminder_day_before_enabled: ev.reminder_day_before_enabled === 1,
      reminder_hours_before: ev.reminder_hours_before,
    });
    await insertRemindersForBooking(db, r.booking_id, reminders);
  }
}

events.delete('/api/events/admin/events/:id', async (c) => {
  const account_id = getAccountId(c);
  if (!account_id) return bad(c, 'account_id_required', 400);
  const id = c.req.param('id');
  // Authorize via multi-account ownership: shared events can be deleted by
  // any account listed in account_ids, not only the sentinel line_account_id.
  if (!(await ownsEvent(c.env.DB, id, account_id))) return bad(c, 'not_found', 404);
  // Block deletion while live bookings exist — once the event row is
  // soft-deleted ownsEvent() hides it from admin endpoints, leaving any
  // requested/confirmed bookings unmanageable but still firing reminders.
  const active = await c.env.DB
    .prepare(
      `SELECT COUNT(*) AS c FROM event_bookings
        WHERE event_id = ? AND status IN ('requested','waitlisted','confirmed')`,
    )
    .bind(id)
    .first<{ c: number }>();
  if ((active?.c ?? 0) > 0) return bad(c, 'event_has_active_bookings', 409);
  const now = new Date().toISOString();
  const result = await c.env.DB
    .prepare(
      `UPDATE events SET deleted_at = ?, updated_at = ?
        WHERE id = ? AND deleted_at IS NULL`,
    )
    .bind(now, now, id)
    .run();
  if ((result.meta?.changes ?? 0) === 0) return bad(c, 'not_found', 404);
  return new Response(null, { status: 204 });
});

// ============================================================
// Admin: event_slots CRUD
// ============================================================

async function ownsEvent(
  db: D1Database,
  event_id: string,
  account_id: string,
): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT id FROM events
        WHERE id = ? AND deleted_at IS NULL AND (
          (target_type = 'single' AND line_account_id = ?)
          OR (target_type = 'multi-account-dedup'
              AND EXISTS (SELECT 1 FROM json_each(account_ids) WHERE value = ?))
        )`,
    )
    .bind(event_id, account_id, account_id)
    .first<{ id: string }>();
  return row != null;
}

interface SlotInput {
  starts_at?: string;
  ends_at?: string;
  capacity?: number | null;
  is_active?: number;
  sort_order?: number;
  visibility_conditions?: unknown;
}

function validateSlotInput(s: SlotInput, isCreate: boolean): { ok: true } | { ok: false; code: string } {
  if (isCreate) {
    if (typeof s.starts_at !== 'string' || typeof s.ends_at !== 'string') {
      return { ok: false, code: 'invalid_slot_range' };
    }
    if (s.starts_at >= s.ends_at) return { ok: false, code: 'invalid_slot_range' };
  } else {
    if (s.starts_at != null && typeof s.starts_at !== 'string') return { ok: false, code: 'invalid_slot_range' };
    if (s.ends_at != null && typeof s.ends_at !== 'string') return { ok: false, code: 'invalid_slot_range' };
    if (s.starts_at != null && s.ends_at != null && s.starts_at >= s.ends_at) {
      return { ok: false, code: 'invalid_slot_range' };
    }
  }
  if (s.capacity != null && (!Number.isInteger(s.capacity) || (s.capacity as number) < 1)) {
    return { ok: false, code: 'invalid_capacity' };
  }
  if (s.is_active != null && s.is_active !== 0 && s.is_active !== 1) {
    return { ok: false, code: 'invalid_is_active' };
  }
  if (s.sort_order != null && !Number.isInteger(s.sort_order)) {
    return { ok: false, code: 'invalid_sort_order' };
  }
  if (Object.prototype.hasOwnProperty.call(s, 'visibility_conditions')) {
    const conditions = normalizeSlotVisibilityConditions(s.visibility_conditions);
    if (!conditions.ok) return { ok: false, code: conditions.code };
  }
  return { ok: true };
}

events.get('/api/events/admin/events/:id/slots', async (c) => {
  const account_id = getAccountId(c);
  if (!account_id) return bad(c, 'account_id_required', 400);
  if (!(await ownsEvent(c.env.DB, c.req.param('id'), account_id))) return bad(c, 'not_found', 404);
  const { results } = await c.env.DB
    .prepare(
      `SELECT
         s.*,
         (SELECT COUNT(*) FROM event_bookings b WHERE b.slot_id = s.id AND b.status IN ('requested','confirmed')) AS active_count
       FROM event_slots s
       WHERE s.event_id = ? AND s.deleted_at IS NULL
       ORDER BY s.sort_order ASC, s.starts_at ASC`,
    )
    .bind(c.req.param('id'))
    .all();
  return c.json({ items: results ?? [] });
});

events.post('/api/events/admin/events/:id/slots', async (c) => {
  const account_id = getAccountId(c);
  if (!account_id) return bad(c, 'account_id_required', 400);
  const event_id = c.req.param('id');
  if (!(await ownsEvent(c.env.DB, event_id, account_id))) return bad(c, 'not_found', 404);

  const body = (await c.req.json().catch(() => ({}))) as { slots?: SlotInput[] };
  if (!Array.isArray(body.slots) || body.slots.length === 0) return bad(c, 'slots_required', 422);

  const pendingInserts: Array<{ id: string; statement: D1PreparedStatement }> = [];
  for (const s of body.slots) {
    const v = validateSlotInput(s, true);
    if (!v.ok) return bad(c, v.code, 422);
    const visibility = normalizeSlotVisibilityConditions(s.visibility_conditions);
    if (!visibility.ok) return bad(c, visibility.code, 422);
    const id = crypto.randomUUID();
    pendingInserts.push({
      id,
      statement: c.env.DB.prepare(
        `INSERT INTO event_slots
           (id, event_id, starts_at, ends_at, capacity, is_active, sort_order, visibility_conditions)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(
        id,
        event_id,
        s.starts_at as string,
        s.ends_at as string,
        s.capacity ?? null,
        s.is_active ?? 1,
        s.sort_order ?? 0,
        visibility.rule.conditions.length > 0 ? JSON.stringify(visibility.rule) : null,
      ),
    });
  }
  await c.env.DB.batch([
    ...pendingInserts.map(({ statement }) => statement),
    c.env.DB
      .prepare(`UPDATE events SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?`)
      .bind(event_id),
  ]);

  const inserted: Array<Record<string, unknown>> = [];
  for (const { id } of pendingInserts) {
    const row = await c.env.DB.prepare(`SELECT * FROM event_slots WHERE id = ?`).bind(id).first();
    if (row) inserted.push(row as Record<string, unknown>);
  }
  return c.json({ items: inserted }, 201);
});

events.put('/api/events/admin/events/:id/slots/:slotId', async (c) => {
  const account_id = getAccountId(c);
  if (!account_id) return bad(c, 'account_id_required', 400);
  const event_id = c.req.param('id');
  const slot_id = c.req.param('slotId');
  if (!(await ownsEvent(c.env.DB, event_id, account_id))) return bad(c, 'not_found', 404);
  const slot = await c.env.DB
    .prepare(`SELECT * FROM event_slots WHERE id = ? AND event_id = ? AND deleted_at IS NULL`)
    .bind(slot_id, event_id)
    .first<Record<string, unknown>>();
  if (!slot) return bad(c, 'not_found', 404);
  const body = (await c.req.json().catch(() => ({}))) as SlotInput;
  // when only one of starts_at / ends_at is provided, range check uses existing values
  const merged: SlotInput = {
    starts_at: body.starts_at ?? (slot.starts_at as string),
    ends_at: body.ends_at ?? (slot.ends_at as string),
    capacity: body.capacity,
    is_active: body.is_active,
    sort_order: body.sort_order,
    visibility_conditions: body.visibility_conditions ?? slot.visibility_conditions,
  };
  const v = validateSlotInput(merged, false);
  if (!v.ok) return bad(c, v.code, 422);

  if (Object.prototype.hasOwnProperty.call(body, 'capacity') && body.capacity != null) {
    const active = await c.env.DB
      .prepare(
        `SELECT COUNT(*) AS c
           FROM event_bookings
          WHERE slot_id = ? AND status IN ('requested','confirmed')`,
      )
      .bind(slot_id)
      .first<{ c: number }>();
    if ((active?.c ?? 0) > body.capacity) {
      return bad(c, 'capacity_below_active_bookings', 409);
    }
  }

  const updatable = ['starts_at', 'ends_at', 'capacity', 'is_active', 'sort_order', 'visibility_conditions'] as const;
  const setClauses: string[] = [];
  const setValues: unknown[] = [];
  for (const k of updatable) {
    if (Object.prototype.hasOwnProperty.call(body, k)) {
      setClauses.push(`${k} = ?`);
      if (k === 'visibility_conditions') {
        const visibility = normalizeSlotVisibilityConditions(body.visibility_conditions);
        if (!visibility.ok) return bad(c, visibility.code, 422);
        setValues.push(visibility.rule.conditions.length > 0 ? JSON.stringify(visibility.rule) : null);
      } else {
        setValues.push((body as Record<string, unknown>)[k]);
      }
    }
  }
  if (setClauses.length === 0) {
    return c.json(slot);
  }
  setClauses.push(`updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`);
  setValues.push(slot_id);
  await c.env.DB.batch([
    c.env.DB
      .prepare(`UPDATE event_slots SET ${setClauses.join(', ')} WHERE id = ?`)
      .bind(...setValues),
    c.env.DB
      .prepare(`UPDATE events SET updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now') WHERE id = ?`)
      .bind(event_id),
  ]);
  // If the slot time moved, reminders for the slot's confirmed bookings are
  // now stale (they still point at the old starts_at).
  if (Object.prototype.hasOwnProperty.call(body, 'starts_at')) {
    await rebuildRemindersForSlot(c.env.DB, slot_id);
  }
  await fillEventSlotFromWaitlist(c.env.DB, slot_id);
  const row = await c.env.DB.prepare(`SELECT * FROM event_slots WHERE id = ?`).bind(slot_id).first();
  return c.json(row);
});

// ============================================================
// LIFF: my bookings (history) + self-cancel
// MUST be registered before /:id paths so "me" is not consumed as :id.
// ============================================================

events.get('/api/liff/events/me', async (c) => {
  const account_id = await resolveAccountIdFromLiff(c);
  if (!account_id) return bad(c, 'liff_account_resolution_failed', 400);
  const callerLineUserId = await verifyCallerLineUserId(c.req.header('Authorization'), c.env);
  if (!callerLineUserId) return bad(c, 'unauthorized', 401);
  const friend = await c.env.DB
    .prepare(`SELECT id FROM friends WHERE line_user_id = ? AND line_account_id = ?`)
    .bind(callerLineUserId, account_id)
    .first<{ id: string }>();
  if (!friend) return c.json({ items: [] });

  const tab = c.req.query('tab') === 'past' ? 'past' : 'upcoming';
  const nowIso = new Date().toISOString();
  const sql =
    tab === 'upcoming'
      ? `SELECT b.id, b.event_id, b.status, b.customer_note, b.form_answers, b.requested_at, b.decided_at, b.cancelled_at,
                 CASE WHEN b.status = 'waitlisted' THEN (
                   SELECT COUNT(*) FROM event_bookings q
                    WHERE q.slot_id = b.slot_id AND q.status = 'waitlisted'
                      AND (q.requested_at < b.requested_at OR (q.requested_at = b.requested_at AND q.id <= b.id))
                 ) ELSE NULL END AS waitlist_position,
                 e.name AS event_name, e.image_url AS event_image_url,
                 e.venue_name, e.venue_url, e.cancel_deadline_hours_before,
                 s.starts_at AS slot_starts_at, s.ends_at AS slot_ends_at
           FROM event_bookings b
           JOIN events e ON e.id = b.event_id
           JOIN event_slots s ON s.id = b.slot_id
          WHERE b.friend_id = ?
            AND b.line_account_id = ?
            AND b.status IN ('requested','waitlisted','confirmed')
            AND s.starts_at >= ?
          ORDER BY s.starts_at ASC`
      : `SELECT b.id, b.event_id, b.status, b.customer_note, b.form_answers, b.requested_at, b.decided_at, b.cancelled_at,
                 NULL AS waitlist_position,
                 e.name AS event_name, e.image_url AS event_image_url,
                 e.venue_name, e.venue_url, e.cancel_deadline_hours_before,
                 s.starts_at AS slot_starts_at, s.ends_at AS slot_ends_at
           FROM event_bookings b
           JOIN events e ON e.id = b.event_id
           JOIN event_slots s ON s.id = b.slot_id
          WHERE b.friend_id = ?
            AND b.line_account_id = ?
            AND (b.status NOT IN ('requested','waitlisted','confirmed') OR s.starts_at < ?)
          ORDER BY s.starts_at DESC`;
  const { results } = await c.env.DB
    .prepare(sql)
    .bind(friend.id, account_id, nowIso)
    .all();
  return c.json({ items: results ?? [] });
});

events.post('/api/liff/events/me/:bookingId/cancel', async (c) => {
  const account_id = await resolveAccountIdFromLiff(c);
  if (!account_id) return bad(c, 'liff_account_resolution_failed', 400);
  const callerLineUserId = await verifyCallerLineUserId(c.req.header('Authorization'), c.env);
  if (!callerLineUserId) return bad(c, 'unauthorized', 401);
  const friend = await c.env.DB
    .prepare(`SELECT id FROM friends WHERE line_user_id = ? AND line_account_id = ?`)
    .bind(callerLineUserId, account_id)
    .first<{ id: string }>();
  if (!friend) return bad(c, 'friend_not_found', 404);
  if (await isFriendBlocked(c.env.DB, friend.id, account_id)) {
    return c.json({ error: BLOCKED_FRIEND_MESSAGE, code: 'FRIEND_BLOCKED' }, 403);
  }

  const row = await c.env.DB
    .prepare(
      `SELECT b.id, b.status, b.slot_id, e.cancel_deadline_hours_before, s.starts_at AS slot_starts_at
         FROM event_bookings b
         JOIN events e ON e.id = b.event_id
         JOIN event_slots s ON s.id = b.slot_id
        WHERE b.id = ? AND b.friend_id = ? AND b.line_account_id = ?`,
    )
    .bind(c.req.param('bookingId'), friend.id, account_id)
    .first<{ id: string; status: string; slot_id: string; cancel_deadline_hours_before: number | null; slot_starts_at: string }>();
  if (!row) return bad(c, 'not_found', 404);
  if (row.status !== 'requested' && row.status !== 'waitlisted' && row.status !== 'confirmed') {
    return bad(c, 'invalid_state', 409);
  }
  if (row.cancel_deadline_hours_before == null) return bad(c, 'cancel_not_allowed', 403);
  const deadlineMs =
    new Date(row.slot_starts_at).getTime() - row.cancel_deadline_hours_before * 3600_000;
  if (deadlineMs <= Date.now()) return bad(c, 'cancel_deadline_passed', 409);

  const nowIso = new Date().toISOString();
  const update = await c.env.DB
    .prepare(
      `UPDATE event_bookings
          SET status = 'cancelled', cancelled_at = ?, cancelled_by = 'friend', updated_at = ?
        WHERE id = ? AND status = ?`,
    )
    .bind(nowIso, nowIso, row.id, row.status)
    .run();
  if ((update.meta?.changes ?? 0) === 0) return bad(c, 'invalid_state', 409);
  await cancelPendingRemindersFor(c.env.DB, row.id);
  if (row.status === 'requested' || row.status === 'confirmed') {
    await fillEventSlotFromWaitlist(c.env.DB, row.slot_id, nowIso);
  }
  return c.json({ ok: true });
});

// ============================================================
// LIFF: read-only event/slots
// ============================================================

events.get('/api/liff/events/:id', async (c) => {
  const account_id = await resolveAccountIdFromLiff(c);
  if (!account_id) return bad(c, 'liff_account_resolution_failed', 400);
  const row = await c.env.DB
    .prepare(
      `SELECT * FROM events
        WHERE id = ? AND deleted_at IS NULL AND is_published = 1 AND (
          (target_type = 'single' AND line_account_id = ?)
          OR (target_type = 'multi-account-dedup'
              AND EXISTS (SELECT 1 FROM json_each(account_ids) WHERE value = ?))
        )`,
    )
    .bind(c.req.param('id'), account_id, account_id)
    .first<Record<string, unknown>>();
  if (!row) return bad(c, 'not_found', 404);

  const exam = examForEvent(account_id, c.req.param('id'));
  // 既存予約検出: caller が認証済 + friend が存在するなら identity_key で
  // active 予約を引いて my_existing_booking としてレスポンスに含める。
  // LIFF 詳細画面が「予約済」表示に分岐できるよう、POST 前に検出する。
  let myExistingBooking:
    | { id: string; status: string; slot_starts_at: string; line_account_id: string }
    | null = null;
  let caller: string | null = null;
  try {
    caller = await verifyCallerLineUserId(c.req.header('Authorization'), c.env);
  } catch {
    caller = null;
  }
  if (caller) {
    const friend = await c.env.DB
      .prepare(`SELECT id, user_id, picture_url FROM friends WHERE line_user_id = ? AND line_account_id = ?`)
      .bind(caller, account_id)
      .first<{ id: string; user_id: string | null; picture_url: string | null }>();
    if (friend) {
      if (exam) await recordExamEntry(c.env.DB, friend.id, exam);
      // url_token > 'uid:<user_id>' > 'solo:<friend.id>' の順 (broadcasts dedup
      // と同じ識別ロジック)。picture_url 経由の url_token を加えることで、
      // url_token が一致する複数アカ友だち間でも既予約を検出できる。
      const idKey = computeIdentityKey(friend);
      const existing = await c.env.DB
        .prepare(
          `SELECT b.id, b.status, b.line_account_id, s.starts_at AS slot_starts_at
             FROM event_bookings b
             JOIN event_slots s ON s.id = b.slot_id
            WHERE b.event_id = ?
              AND b.identity_key = ?
              AND b.status IN ('requested','waitlisted','confirmed')
            LIMIT 1`,
        )
        .bind(c.req.param('id'), idKey)
        .first<{ id: string; status: string; slot_starts_at: string; line_account_id: string }>();
      if (existing) myExistingBooking = existing;
    }
  }

  // Private instructions are sent only after required answers and booking.
  const publicEvent = { ...row };
  if (exam) publicEvent.registration_closed = examClosed(exam);
  delete publicEvent.confirmation_message_extra;
  delete publicEvent.reminder_message_extra;
  return c.json({ ...publicEvent, my_existing_booking: myExistingBooking });
});

events.get('/api/liff/events/:id/slots', async (c) => {
  const account_id = await resolveAccountIdFromLiff(c);
  if (!account_id) return bad(c, 'liff_account_resolution_failed', 400);
  const ev = await c.env.DB
    .prepare(
      `SELECT id FROM events
        WHERE id = ? AND deleted_at IS NULL AND is_published = 1 AND (
          (target_type = 'single' AND line_account_id = ?)
          OR (target_type = 'multi-account-dedup'
              AND EXISTS (SELECT 1 FROM json_each(account_ids) WHERE value = ?))
        )`,
    )
    .bind(c.req.param('id'), account_id, account_id)
    .first<{ id: string }>();
  if (!ev) return bad(c, 'not_found', 404);
  if (examClosed(examForEvent(account_id, c.req.param('id')))) return c.json({ items: [] });
  await ensureWeeklyEventSlots(c.env.DB, c.req.param('id'));
  const items = await getSlotsWithRemaining(c.env.DB, c.req.param('id'), {
    only_active: true,
    only_future: true,
  });
  return c.json({ items });
});

// ----------------------------------------------------------------
// LIFF: create booking
// ----------------------------------------------------------------

interface EventDbRow {
  id: string;
  name: string;
  venue_name: string | null;
  venue_url: string | null;
  requires_approval: number;
  waitlist_enabled: number;
  cancel_deadline_hours_before: number | null;
  max_bookings_per_friend: number | null;
  reminder_day_before_enabled: number;
  reminder_hours_before: number | null;
  booking_form_fields: string | null;
  confirmation_message_extra: string | null;
}

interface SlotDbRow {
  id: string;
  event_id: string;
  starts_at: string;
  is_active: number;
  deleted_at: string | null;
  visibility_conditions: string | null;
}

const JST_OFFSET_MS = 9 * 3600_000;

function startsAtJst(utcIso: string): string {
  const jst = new Date(new Date(utcIso).getTime() + JST_OFFSET_MS).toISOString();
  return `${jst.slice(0, 10)} ${jst.slice(11, 16)}`;
}

function buildEventBookingHistoryUrl(liffId?: string | null): string | null {
  if (!liffId) return null;
  const url = new URL(`https://liff.line.me/${liffId}`);
  url.searchParams.set('page', 'event-me');
  return url.toString();
}

const EVENT_BOOKING_BULK_LIMIT = 50;
const EVENT_APPROVAL_COMMENT_MAX_LENGTH = 2000;

interface DecisionNotificationOptions {
  notifyAt?: string;
  notificationDisabled: boolean;
}

function normalizeBookingIdList(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.length === 0 || value.length > EVENT_BOOKING_BULK_LIMIT) {
    return null;
  }
  const ids = value.map((item) => (typeof item === 'string' ? item.trim() : '')).filter(Boolean);
  if (ids.length === 0) return null;
  return Array.from(new Set(ids));
}

function normalizeApprovalComment(value: unknown): {
  valid: boolean;
  value?: string;
} {
  if (value == null || value === '') return { valid: true };
  if (typeof value !== 'string') return { valid: false };
  const normalized = value.replace(/\r\n?/g, '\n').trim();
  if (normalized.length > EVENT_APPROVAL_COMMENT_MAX_LENGTH) {
    return { valid: false };
  }
  return normalized ? { valid: true, value: normalized } : { valid: true };
}

function normalizeDecisionNotificationOptions(
  notifyAt: unknown,
  notificationDisabled: unknown,
  now = new Date(),
): { valid: true; value: DecisionNotificationOptions } | { valid: false; code: string } {
  if (
    notificationDisabled !== undefined &&
    typeof notificationDisabled !== 'boolean'
  ) {
    return { valid: false, code: 'invalid_notification_disabled' };
  }

  if (notifyAt == null || notifyAt === '') {
    return {
      valid: true,
      value: { notificationDisabled: notificationDisabled === true },
    };
  }
  if (typeof notifyAt !== 'string') {
    return { valid: false, code: 'invalid_notify_at' };
  }
  const parsed = new Date(notifyAt);
  if (!Number.isFinite(parsed.getTime()) || parsed.getTime() <= now.getTime()) {
    return { valid: false, code: 'invalid_notify_at' };
  }
  return {
    valid: true,
    value: {
      notifyAt: parsed.toISOString(),
      notificationDisabled: notificationDisabled === true,
    },
  };
}

async function appendBookingInternalNote(
  db: D1Database,
  bookingId: string,
  note: string,
  updatedAt: string,
): Promise<void> {
  await db
    .prepare(
      `UPDATE event_bookings
          SET internal_note = COALESCE(internal_note || char(10), '') || ?,
              updated_at = ?
        WHERE id = ?`,
    )
    .bind(note, updatedAt, bookingId)
    .run();
}

interface EventBookingNotificationRow {
  id: string;
  line_account_id: string;
  event_id: string;
  slot_id: string;
  friend_id: string;
  status: string;
  decided_at: string | null;
  event_name: string;
  venue_name: string | null;
  venue_url: string | null;
  slot_starts_at: string;
  channel_access_token: string | null;
  liff_id: string | null;
  line_user_id: string;
  friend_display_name: string | null;
  reminder_day_before_enabled: number;
  reminder_hours_before: number | null;
  cancel_deadline_hours_before: number | null;
  confirmation_message_extra: string | null;
}

async function sendGroupedBookingNotifications(
  db: D1Database,
  rows: EventBookingNotificationRow[],
  kind: EventNotificationKind,
  approvalComment?: string,
  options: DecisionNotificationOptions = { notificationDisabled: false },
): Promise<void> {
  const groups = new Map<string, EventBookingNotificationRow[]>();
  for (const row of rows) {
    if (!row.channel_access_token || !row.line_user_id) continue;
    const key = [
      kind,
      row.channel_access_token,
      row.line_user_id,
      row.liff_id ?? '',
      row.event_name,
    ].join('\u0000');
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }
  for (const group of groups.values()) {
    const sorted = group
      .slice()
      .sort((a, b) => a.slot_starts_at.localeCompare(b.slot_starts_at));
    const first = sorted[0];
    const ctx = {
      eventName: first.event_name,
      ...(kind === 'rejected' && examForEvent(first.line_account_id, first.event_id) ? { examWithoutCapacityLimit: true } : {}),
      startsAtJst: startsAtJst(first.slot_starts_at),
      startsAtJstList: sorted.map((row) => startsAtJst(row.slot_starts_at)),
      venueName: first.venue_name,
      venueUrl: first.venue_url,
      bookingHistoryUrl: buildEventBookingHistoryUrl(first.liff_id),
      approvalComment,
      messageExtra: kind === 'received_confirmed'
        ? first.confirmation_message_extra
        : undefined,
      cancelDeadlineHoursBefore: first.cancel_deadline_hours_before,
    };
    if (
      options.notifyAt &&
      (kind === 'confirmed' || kind === 'rejected')
    ) {
      await enqueueEventBookingDecisionNotification(db, {
        lineAccountId: first.line_account_id,
        eventId: first.event_id,
        friendId: first.friend_id,
        kind,
        ctx,
        scheduledAt: options.notifyAt,
        notificationDisabled: options.notificationDisabled,
      });
    } else {
      await sendEventBookingNotification({
        channelAccessToken: first.channel_access_token as string,
        toLineUserId: first.line_user_id,
        kind,
        ctx,
        notificationDisabled: options.notificationDisabled,
        db,
        friendId: first.friend_id,
        lineAccountId: first.line_account_id,
      });
    }
  }
}

async function sendGroupedBookingAdminNotifications(
  db: D1Database,
  rows: EventBookingNotificationRow[],
  status: 'requested' | 'confirmed',
  adminPublicUrl?: string,
): Promise<void> {
  const first = rows[0];
  if (!first?.channel_access_token) return;
  const startsAtJstList = rows
    .slice()
    .sort((a, b) => a.slot_starts_at.localeCompare(b.slot_starts_at))
    .map((row) => startsAtJst(row.slot_starts_at));
  await notifyEventBookingAdminRecipients({
    db,
    channelAccessToken: first.channel_access_token,
    lineAccountId: first.line_account_id,
    bookingFriendId: first.friend_id,
    friendName: first.friend_display_name,
    eventName: first.event_name,
    startsAtJstList,
    status,
    adminBookingUrl: buildEventAdminBookingUrl(adminPublicUrl, first.event_id),
  });
}

events.post('/api/liff/events/:id/bookings/summary', async (c) => {
  const account_id = await resolveAccountIdFromLiff(c);
  if (!account_id) return bad(c, 'liff_account_resolution_failed', 400);
  const callerLineUserId = await verifyCallerLineUserId(c.req.header('Authorization'), c.env);
  if (!callerLineUserId) return bad(c, 'unauthorized', 401);
  if (await isLineUserBlocked(c.env.DB, callerLineUserId, account_id)) {
    return c.json({ error: BLOCKED_FRIEND_MESSAGE, code: 'FRIEND_BLOCKED' }, 403);
  }

  const body = (await c.req.json().catch(() => ({}))) as { booking_ids?: unknown };
  const bookingIds = normalizeBookingIdList(body.booking_ids);
  if (!bookingIds) return bad(c, 'invalid_booking_ids', 422);

  const placeholders = bookingIds.map(() => '?').join(',');
  const { results } = await c.env.DB
    .prepare(
      `SELECT b.id, b.line_account_id, b.event_id, b.slot_id, b.friend_id, b.status, b.decided_at,
              e.name AS event_name, e.venue_name, e.venue_url,
              e.reminder_day_before_enabled, e.reminder_hours_before,
              e.cancel_deadline_hours_before,
              e.confirmation_message_extra,
              s.starts_at AS slot_starts_at,
              la.channel_access_token, la.liff_id,
              f.line_user_id, f.display_name AS friend_display_name
         FROM event_bookings b
         JOIN events e ON e.id = b.event_id
         JOIN event_slots s ON s.id = b.slot_id
         JOIN line_accounts la ON la.id = b.line_account_id
         JOIN friends f ON f.id = b.friend_id
        WHERE b.event_id = ?
          AND b.line_account_id = ?
          AND f.line_user_id = ?
          AND b.id IN (${placeholders})
          AND b.status IN ('requested','waitlisted','confirmed')
        ORDER BY s.starts_at ASC`,
    )
    .bind(c.req.param('id'), account_id, callerLineUserId, ...bookingIds)
    .all<EventBookingNotificationRow>();

  const rows = results ?? [];
  if (rows.length > 0) {
    const summaryIdempotencyKey = c.req.header('Idempotency-Key');
    if (summaryIdempotencyKey) {
      const reservation = await reserveEventIdempotency(c.env.DB, {
        key: summaryIdempotencyKey,
        lineAccountId: account_id,
        friendId: rows[0].friend_id,
        ttlMinutes: EVENT_IDEMPOTENCY_TTL_MINUTES,
        now: new Date(),
      });
      if (reservation.kind === 'cached') {
        return c.json(
          reservation.body as Record<string, unknown>,
          reservation.status as 200 | 201 | 400 | 409 | 410 | 422,
        );
      }
      if (reservation.kind === 'in_progress') {
        return bad(c, 'idempotent_in_progress', 429);
      }
    }

    const notificationGroups: Array<{
      rows: EventBookingNotificationRow[];
      kind: EventNotificationKind;
      adminStatus?: 'requested' | 'confirmed';
    }> = [
      { rows: rows.filter((row) => row.status === 'requested'), kind: 'received_pending', adminStatus: 'requested' },
      { rows: rows.filter((row) => row.status === 'waitlisted'), kind: 'waitlisted' },
      { rows: rows.filter((row) => row.status === 'confirmed'), kind: 'received_confirmed', adminStatus: 'confirmed' },
    ];
    for (const group of notificationGroups) {
      if (group.rows.length === 0) continue;
      try {
        await sendGroupedBookingNotifications(c.env.DB, group.rows, group.kind);
      } catch (err) {
        console.error('[event-booking] grouped friend notice failed', err);
      }
      if (group.adminStatus) {
        try {
          await sendGroupedBookingAdminNotifications(
            c.env.DB,
            group.rows,
            group.adminStatus,
            c.env.ADMIN_PUBLIC_URL,
          );
        } catch (err) {
          console.error('[event-booking] grouped admin notice failed', err);
        }
      }
    }
    if (summaryIdempotencyKey) {
      await finalizeEventIdempotencyResponse(c.env.DB, {
        key: summaryIdempotencyKey,
        lineAccountId: account_id,
        friendId: rows[0].friend_id,
        status: 200,
        body: { ok: true, count: rows.length },
      });
    }
  }
  return c.json({ ok: true, count: rows.length });
});

events.post('/api/liff/events/:id/bookings', async (c) => {
  const account_id = await resolveAccountIdFromLiff(c);
  if (!account_id) return bad(c, 'liff_account_resolution_failed', 400);
  const idemKey = c.req.header('Idempotency-Key');
  if (!idemKey) return bad(c, 'idempotency_key_required', 400);
  const callerLineUserId = await verifyCallerLineUserId(c.req.header('Authorization'), c.env);
  if (!callerLineUserId) return bad(c, 'unauthorized', 401);

  // is_following=1 必須: フォロー解除した友だちは push が届かない。
  // Salon booking と同じ防御を入れる。user_id / picture_url は identity_key
  // 算出に必要 (broadcasts dedup と同じ識別ロジック)。
  const friend = await c.env.DB
    .prepare(
      `SELECT id, user_id, picture_url, display_name FROM friends
        WHERE line_user_id = ? AND line_account_id = ? AND is_following = 1`,
    )
    .bind(callerLineUserId, account_id)
    .first<{
      id: string;
      user_id: string | null;
      picture_url: string | null;
      display_name: string | null;
    }>();
  if (!friend) return bad(c, 'friend_not_found', 404);
  if (await isFriendBlocked(c.env.DB, friend.id, account_id)) {
    return c.json({ error: BLOCKED_FRIEND_MESSAGE, code: 'FRIEND_BLOCKED' }, 403);
  }
  const bookingFriend = friend;
  const bookingLineUserId = callerLineUserId;

  // Reserve idempotency key BEFORE the booking work to dedupe concurrent
  // double-taps (the key is held for the full TTL window).
  const reservation = await reserveEventIdempotency(c.env.DB, {
    key: idemKey,
    lineAccountId: account_id,
    friendId: bookingFriend.id,
    ttlMinutes: EVENT_IDEMPOTENCY_TTL_MINUTES,
    now: new Date(),
  });
  if (reservation.kind === 'cached') {
    return c.json(
      reservation.body as Record<string, unknown>,
      reservation.status as 200 | 201 | 400 | 409 | 410 | 422,
    );
  }
  if (reservation.kind === 'in_progress') {
    return bad(c, 'idempotent_in_progress', 429);
  }

  // Helper that finalizes the reservation row before returning. Wraps every
  // exit path so retries after this point hit the cached branch above.
  const finalize = async (status: number, body: unknown): Promise<Response> => {
    await finalizeEventIdempotencyResponse(c.env.DB, {
      key: idemKey,
      lineAccountId: account_id,
      friendId: bookingFriend.id,
      status,
      body,
    });
    return c.json(body as Record<string, unknown>, status as 200 | 201 | 400 | 409 | 410 | 422);
  };
  // try/catch wrapper so an unexpected DB error does not strand the
  // idempotency reservation in the in_progress state for the full TTL.
  try {
    return await runBookingFlow();
  } catch (e) {
    console.error('[event-booking] booking flow threw', e);
    return finalize(500, { error: 'internal_error' });
  }

  async function runBookingFlow(): Promise<Response> {

  const event = await c.env.DB
    .prepare(
      `SELECT id, name, venue_name, venue_url, requires_approval, waitlist_enabled,
               cancel_deadline_hours_before, max_bookings_per_friend,
               reminder_day_before_enabled, reminder_hours_before, booking_form_fields,
               confirmation_message_extra
         FROM events
        WHERE id = ? AND deleted_at IS NULL AND is_published = 1 AND (
          (target_type = 'single' AND line_account_id = ?)
          OR (target_type = 'multi-account-dedup'
              AND EXISTS (SELECT 1 FROM json_each(account_ids) WHERE value = ?))
        )`,
    )
    .bind(c.req.param('id'), account_id, account_id)
    .first<EventDbRow>();
  if (!event) return finalize(409, { error: 'event_unpublished' });
  const exam = examForEvent(account_id, event.id);
  if (examClosed(exam)) return finalize(410, { error: 'registration_closed' });

  const body = (await c.req.json().catch(() => ({}))) as {
    slot_id?: string;
    customer_note?: string | null;
    form_answers?: unknown;
    suppress_notification?: boolean;
  };
  if (typeof body.slot_id !== 'string' || body.slot_id.length === 0) {
    return finalize(422, { error: 'invalid_slot_id' });
  }
  if (body.customer_note != null) {
    if (typeof body.customer_note !== 'string' || body.customer_note.length > CUSTOMER_NOTE_MAX) {
      return finalize(422, { error: 'invalid_customer_note' });
    }
  }
  const bookingFormFields = parseBookingFormFields(event.booking_form_fields);
  const formAnswers = validateFormAnswers(bookingFormFields, body.form_answers);
  if (!formAnswers.ok) {
    return finalize(422, { error: formAnswers.code });
  }

  const slot = await c.env.DB
    .prepare(
      `SELECT id, event_id, starts_at, is_active, deleted_at, visibility_conditions
         FROM event_slots WHERE id = ? AND event_id = ? AND deleted_at IS NULL`,
    )
    .bind(body.slot_id, event.id)
    .first<SlotDbRow>();
  if (!slot || slot.is_active !== 1) return finalize(409, { error: 'slot_inactive' });
  if (new Date(slot.starts_at).getTime() <= Date.now()) return finalize(410, { error: 'slot_started' });
  if (!slotVisibilityMatches(slot.visibility_conditions, formAnswers.answers)) {
    return finalize(409, { error: 'slot_condition_mismatch' });
  }

  // Repair any earlier vacancy before admitting a new request so an existing
  // FIFO waitlist member can never be skipped by a later visitor.
  await fillEventSlotFromWaitlist(c.env.DB, slot.id);

  // Pre-flight friend-limit check は identity_key ベースに統合済 (後段の
  // sameIdentityActive ブロック参照)。friend_id ベースの単一アカウント
  // 内カウントは cross-account 同一人物を捉えられないので使わない。
  // Pre-flight capacity check. A full finite slot becomes a FIFO waitlist
  // registration when the event has waitlisting enabled and the shared
  // cancellation/promotion cutoff has not passed.
  const slotRow = await c.env.DB
    .prepare(`SELECT capacity FROM event_slots WHERE id = ?`)
    .bind(slot.id)
    .first<{ capacity: number | null }>();
  let slotIsFull = false;
  if (slotRow?.capacity != null) {
    const cnt = await c.env.DB
      .prepare(
        `SELECT COUNT(*) AS c FROM event_bookings
          WHERE slot_id = ? AND status IN ('requested','confirmed')`,
      )
      .bind(slot.id)
      .first<{ c: number }>();
    slotIsFull = (cnt?.c ?? 0) >= slotRow.capacity;
    if (
      slotIsFull &&
      !(
        event.waitlist_enabled === 1 &&
        isBeforeEventWaitlistCutoff(
          slot.starts_at,
          event.cancel_deadline_hours_before,
        )
      )
    ) {
      return finalize(409, {
        error: event.waitlist_enabled === 1 ? 'waitlist_closed' : 'slot_full',
      });
    }
  }

  // identity_key 算出: broadcasts dedup と同じ式 (url_token > uid > solo)。
  // computeIdentityKey は friends.picture_url の url_token を最優先、なければ
  // user_id (UUID)、ともになければ自分自身のみ ('solo:'+id) にフォールバック。
  const identityKey = computeIdentityKey(bookingFriend);

  // 同一人物 (cross-account) の active 予約数を identity_key ベースでカウント。
  // 重複制限ロジック:
  //   - max=null: 制限なし (admin UI の「制限なし」と整合)、チェックスキップ
  //   - max=1: 同一人物の 2 件目を duplicate_friend_booking で弾く
  //   - max=N (>1): N 件まで許可、N+1 件目以降は over_friend_limit
  // UNIQUE INDEX を貼らないので max>1 の event も正しく動作する。
  if (event.max_bookings_per_friend != null) {
    const sameIdentityActive = await c.env.DB
      .prepare(
        `SELECT b.id, b.status, s.starts_at AS slot_starts_at, COUNT(*) OVER () AS total
           FROM event_bookings b
           JOIN event_slots s ON s.id = b.slot_id
          WHERE b.event_id = ?
            AND b.identity_key = ?
            AND b.status IN ('requested','waitlisted','confirmed')
          ORDER BY b.requested_at ASC
          LIMIT 1`,
      )
      .bind(event.id, identityKey)
      .first<{ id: string; status: string; slot_starts_at: string; total: number }>();
    if (sameIdentityActive && sameIdentityActive.total >= event.max_bookings_per_friend) {
      if (event.max_bookings_per_friend === 1) {
        return finalize(409, {
          error: 'duplicate_friend_booking',
          existing: {
            id: sameIdentityActive.id,
            status: sameIdentityActive.status,
            slot_starts_at: sameIdentityActive.slot_starts_at,
          },
        });
      }
      return finalize(409, { error: 'over_friend_limit' });
    }
  }

  // Capacity check and INSERT are one SQLite write for finite slots without
  // a waitlist. A preflight COUNT alone can overbook under concurrent requests.
  let status: 'requested' | 'waitlisted' | 'confirmed' = slotIsFull
    ? 'waitlisted' : event.requires_approval === 1 ? 'requested' : 'confirmed';
  const id = crypto.randomUUID();
  const nowIso = new Date().toISOString();
  const enforceCapacity = slotRow?.capacity != null && event.waitlist_enabled !== 1;
  const columns = 'id, line_account_id, event_id, slot_id, friend_id, status, customer_note, form_answers, requested_at, identity_key';
  const bindings: unknown[] = [id, account_id, event.id, slot.id, bookingFriend.id, status,
    body.customer_note ?? null, JSON.stringify(formAnswers.answers), nowIso, identityKey];
  const values = enforceCapacity
    ? `SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
         WHERE (SELECT COUNT(*) FROM event_bookings
                 WHERE slot_id = ? AND status IN ('requested','confirmed')) < ?`
    : 'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)';
  if (enforceCapacity) bindings.push(slot.id, slotRow!.capacity);
  const inserted = await c.env.DB.prepare(`INSERT INTO event_bookings (${columns}) ${values}`)
    .bind(...bindings).run();
  if (enforceCapacity && inserted.meta.changes === 0) return finalize(409, { error: 'slot_full' });

  // Verify capacity again. If there is a race winner ahead of us — i.e. an
  // earlier (smaller requested_at, then smaller id) row — we are the loser
  // and roll back our row.
  if (slotRow?.capacity != null) {
    const cnt = await c.env.DB
      .prepare(
        `SELECT COUNT(*) AS c FROM event_bookings
          WHERE slot_id = ? AND status IN ('requested','confirmed')`,
      )
      .bind(slot.id)
      .first<{ c: number }>();
    if ((cnt?.c ?? 0) > slotRow.capacity) {
      const winner = await c.env.DB
        .prepare(
          `SELECT id FROM event_bookings
            WHERE slot_id = ? AND status IN ('requested','confirmed')
            ORDER BY requested_at ASC, id ASC
            LIMIT ?`,
        )
        .bind(slot.id, slotRow.capacity)
        .all<{ id: string }>();
      const winners = new Set((winner.results ?? []).map((r) => r.id));
      if (!winners.has(id)) {
        if (
          event.waitlist_enabled === 1 &&
          isBeforeEventWaitlistCutoff(
            slot.starts_at,
            event.cancel_deadline_hours_before,
          )
        ) {
          await c.env.DB
            .prepare(
              `UPDATE event_bookings
                  SET status = 'waitlisted', updated_at = ?
                WHERE id = ? AND status IN ('requested','confirmed')`,
            )
            .bind(nowIso, id)
            .run();
          status = 'waitlisted';
        } else {
          await c.env.DB
            .prepare(`DELETE FROM event_bookings WHERE id = ?`)
            .bind(id)
            .run();
          return finalize(409, {
            error: event.waitlist_enabled === 1 ? 'waitlist_closed' : 'slot_full',
          });
        }
      }
    }
  }

  // Verify friend-limit again (identity_key ベース、cross-account 同一人物
  // を含めて再 COUNT)。並走 race の loser は DELETE してロールバック。
  // max=null は「制限なし」なので再チェックもスキップする。
  if (event.max_bookings_per_friend != null) {
    const effectiveMax = event.max_bookings_per_friend;
    const cnt2 = await c.env.DB
      .prepare(
        `SELECT COUNT(*) AS c FROM event_bookings
          WHERE event_id = ? AND identity_key = ? AND status IN ('requested','waitlisted','confirmed')`,
      )
      .bind(event.id, identityKey)
      .first<{ c: number }>();
    if ((cnt2?.c ?? 0) > effectiveMax) {
      const winner = await c.env.DB
        .prepare(
          `SELECT id FROM event_bookings
            WHERE event_id = ? AND identity_key = ? AND status IN ('requested','waitlisted','confirmed')
            ORDER BY requested_at ASC, id ASC
            LIMIT ?`,
        )
        .bind(event.id, identityKey, effectiveMax)
        .all<{ id: string }>();
      const winners = new Set((winner.results ?? []).map((r) => r.id));
      if (!winners.has(id)) {
        await c.env.DB
          .prepare(`DELETE FROM event_bookings WHERE id = ?`)
          .bind(id)
          .run();
        const code = effectiveMax === 1 ? 'duplicate_friend_booking' : 'over_friend_limit';
        return finalize(409, { error: code });
      }
    }
  }

  if (status === 'confirmed') {
    const reminders = computeRemindersForBooking({
      starts_at_utc: slot.starts_at,
      reminder_day_before_enabled: event.reminder_day_before_enabled === 1,
      reminder_hours_before: event.reminder_hours_before,
    });
    await insertRemindersForBooking(c.env.DB, id, reminders);
  }

  let waitlistPosition: number | null = null;
  if (status === 'waitlisted') {
    const position = await c.env.DB
      .prepare(
        `SELECT COUNT(*) AS c
           FROM event_bookings
          WHERE slot_id = ?
            AND status = 'waitlisted'
            AND (requested_at < ? OR (requested_at = ? AND id <= ?))`,
      )
      .bind(slot.id, nowIso, nowIso, id)
      .first<{ c: number }>();
    waitlistPosition = position?.c ?? 1;
  }

  // Some clients resume a saved form without reloading the detail screen.
  if (exam) await recordExamEntry(c.env.DB, bookingFriend.id, exam);

  // Notifications are best effort: a push failure must not roll back the booking.
  const acc = await c.env.DB
    .prepare(`SELECT channel_access_token FROM line_accounts WHERE id = ?`)
    .bind(account_id)
    .first<{ channel_access_token: string }>();
  if (acc?.channel_access_token && body.suppress_notification !== true) {
    try {
      const kind: EventNotificationKind = status === 'requested'
        ? 'received_pending'
        : status === 'waitlisted'
          ? 'waitlisted'
          : 'received_confirmed';
      await sendEventBookingNotification({
        channelAccessToken: acc.channel_access_token,
        toLineUserId: bookingLineUserId,
        kind,
        db: c.env.DB,
        friendId: bookingFriend.id,
        lineAccountId: account_id as string,
        ctx: {
          eventName: event.name,
          startsAtJst: startsAtJst(slot.starts_at),
          venueName: event.venue_name,
          venueUrl: event.venue_url,
          bookingHistoryUrl: buildEventBookingHistoryUrl(c.req.query('liffId')),
          messageExtra: kind === 'received_confirmed'
            ? event.confirmation_message_extra
            : undefined,
          waitlistPosition,
          cancelDeadlineHoursBefore: event.cancel_deadline_hours_before,
        },
      });
    } catch (e) {
      console.error('[event-booking] friend notice failed', e);
    }
    if (status !== 'waitlisted') {
      try {
        await notifyEventBookingAdminRecipients({
          db: c.env.DB,
          channelAccessToken: acc.channel_access_token,
          lineAccountId: account_id as string,
          bookingFriendId: bookingFriend.id,
          friendName: bookingFriend.display_name,
          eventName: event.name,
          startsAtJstList: [startsAtJst(slot.starts_at)],
          status,
          adminBookingUrl: buildEventAdminBookingUrl(c.env.ADMIN_PUBLIC_URL, event.id),
        });
      } catch (e) {
        console.error('[event-booking] admin notice failed', e);
      }
    }
  }

  return finalize(201, { id, status, waitlist_position: waitlistPosition });
  } // close runBookingFlow
});


events.delete('/api/events/admin/events/:id/slots/:slotId', async (c) => {
  const account_id = getAccountId(c);
  if (!account_id) return bad(c, 'account_id_required', 400);
  const event_id = c.req.param('id');
  const slot_id = c.req.param('slotId');
  if (!(await ownsEvent(c.env.DB, event_id, account_id))) return bad(c, 'not_found', 404);
  const slot = await c.env.DB
    .prepare(`SELECT id FROM event_slots WHERE id = ? AND event_id = ? AND deleted_at IS NULL`)
    .bind(slot_id, event_id)
    .first<{ id: string }>();
  if (!slot) return bad(c, 'not_found', 404);
  const active = await c.env.DB
    .prepare(`SELECT COUNT(*) AS c FROM event_bookings WHERE slot_id = ? AND status IN ('requested','waitlisted','confirmed')`)
    .bind(slot_id)
    .first<{ c: number }>();
  if ((active?.c ?? 0) > 0) return bad(c, 'slot_has_bookings', 409);
  const now = new Date().toISOString();
  await c.env.DB.batch([
    c.env.DB
      .prepare(`UPDATE event_slots SET deleted_at = ?, updated_at = ? WHERE id = ?`)
      .bind(now, now, slot_id),
    c.env.DB
      .prepare(`UPDATE events SET updated_at = ? WHERE id = ?`)
      .bind(now, event_id),
  ]);
  return new Response(null, { status: 204 });
});

// ============================================================
// Admin: bookings management
// ============================================================

events.get('/api/events/admin/events/notifications/pending', async (c) => {
  const account_id = getAccountId(c);
  if (!account_id) return bad(c, 'account_id_required', 400);
  const row = await c.env.DB
    .prepare(
      `SELECT COUNT(*) AS c
         FROM event_bookings
        WHERE line_account_id = ? AND status = 'requested'`,
    )
    .bind(account_id)
    .first<{ c: number }>();
  return c.json({ count: row?.c ?? 0 });
});

events.get('/api/events/admin/events/:id/bookings', async (c) => {
  const account_id = getAccountId(c);
  if (!account_id) return bad(c, 'account_id_required', 400);
  const event_id = c.req.param('id');
  if (!(await ownsEvent(c.env.DB, event_id, account_id))) return bad(c, 'not_found', 404);
  const status = c.req.query('status');
  const slot_id = c.req.query('slot_id');
  const conditions = ['b.event_id = ?'];
  const params: unknown[] = [event_id];
  if (status) {
    conditions.push('b.status = ?');
    params.push(status);
  }
  if (slot_id) {
    conditions.push('b.slot_id = ?');
    params.push(slot_id);
  }
  const { results } = await c.env.DB
    .prepare(
      `SELECT b.*,
              CASE WHEN b.status = 'waitlisted' THEN (
                SELECT COUNT(*) FROM event_bookings q
                 WHERE q.slot_id = b.slot_id AND q.status = 'waitlisted'
                   AND (q.requested_at < b.requested_at OR (q.requested_at = b.requested_at AND q.id <= b.id))
              ) ELSE NULL END AS waitlist_position,
              s.starts_at AS slot_starts_at, s.ends_at AS slot_ends_at,
              f.display_name AS friend_display_name, f.line_user_id AS friend_line_user_id,
              -- 参加申込フォームの回答は friends.metadata に q1..q7 で入る。
              -- 日程予約側のフォームは二重入力を避けるため運用で外しており、
              -- 受講者の情報はこちらにしか無いので、予約と一緒に返す。
              json_extract(f.metadata, '$.q1') AS friend_student_name,
              json_extract(f.metadata, '$.q2') AS friend_guardian_name,
              json_extract(f.metadata, '$.q3') AS friend_school_name,
              json_extract(f.metadata, '$.q4') AS friend_school_grade,
              json_extract(f.metadata, '$.q5') AS friend_course_level,
              json_extract(f.metadata, '$.q6') AS friend_affiliation,
              json_extract(f.metadata, '$.q7') AS friend_request_note
         FROM event_bookings b
         JOIN event_slots s ON s.id = b.slot_id
         LEFT JOIN friends f ON f.id = b.friend_id
        WHERE ${conditions.join(' AND ')}
        ORDER BY CASE WHEN b.status = 'waitlisted' THEN 0 ELSE 1 END,
                 CASE WHEN b.status = 'waitlisted' THEN b.requested_at END ASC,
                 b.requested_at DESC`,
    )
    .bind(...params)
    .all();
  return c.json({ items: results ?? [] });
});

interface BookingActionRow {
  id: string;
  line_account_id: string;
  event_id: string;
  slot_id: string;
  friend_id: string;
  status: string;
  decided_at: string | null;
  confirmation_message_extra: string | null;
}

async function loadBookingForAction(
  db: D1Database,
  _account_id: string,
  event_id: string,
  booking_id: string,
): Promise<BookingActionRow | null> {
  // 認可は呼び出し元の ownsEvent (event の account_ids / line_account_id に
  // caller account が含まれるか) で実施済。booking.line_account_id は通知の
  // 送信元アカ識別用なので、ここでは event_id だけで booking を一意取得する。
  // multi-account event では booking が別アカ経由で作られていても admin から
  // 操作可能にする。
  const row = await db
    .prepare(
      `SELECT b.id, b.line_account_id, b.event_id, b.slot_id, b.friend_id, b.status, b.decided_at,
              e.confirmation_message_extra
         FROM event_bookings b
         JOIN events e ON e.id = b.event_id
        WHERE b.id = ? AND b.event_id = ?`,
    )
    .bind(booking_id, event_id)
    .first<BookingActionRow>();
  return row ?? null;
}

async function notifyBookingFriend(
  db: D1Database,
  booking_id: string,
  kind: EventNotificationKind,
  approvalComment?: string,
  options: DecisionNotificationOptions = { notificationDisabled: false },
): Promise<void> {
  try {
    const row = await db
      .prepare(
        `SELECT e.name AS event_name, e.venue_name, e.venue_url,
                e.cancel_deadline_hours_before,
                s.starts_at AS slot_starts_at,
                b.event_id,
                b.friend_id,
                b.line_account_id,
                la.channel_access_token,
                la.liff_id,
                f.line_user_id
           FROM event_bookings b
           JOIN events e ON e.id = b.event_id
           JOIN event_slots s ON s.id = b.slot_id
           JOIN line_accounts la ON la.id = b.line_account_id
           JOIN friends f ON f.id = b.friend_id
          WHERE b.id = ?`,
      )
      .bind(booking_id)
      .first<{
        event_name: string;
        venue_name: string | null;
        venue_url: string | null;
        cancel_deadline_hours_before: number | null;
        slot_starts_at: string;
        event_id: string;
        friend_id: string;
        line_account_id: string;
        channel_access_token: string;
        liff_id: string | null;
        line_user_id: string;
      }>();
    if (!row || !row.channel_access_token) return;
    const ctx = {
      eventName: row.event_name,
      ...(kind === 'rejected' && examForEvent(row.line_account_id, row.event_id) ? { examWithoutCapacityLimit: true } : {}),
      startsAtJst: startsAtJst(row.slot_starts_at),
      venueName: row.venue_name,
      venueUrl: row.venue_url,
      bookingHistoryUrl: buildEventBookingHistoryUrl(row.liff_id),
      approvalComment,
      cancelDeadlineHoursBefore: row.cancel_deadline_hours_before,
    };
    if (
      options.notifyAt &&
      (kind === 'confirmed' || kind === 'rejected')
    ) {
      await enqueueEventBookingDecisionNotification(db, {
        lineAccountId: row.line_account_id,
        eventId: row.event_id,
        friendId: row.friend_id,
        kind,
        ctx,
        scheduledAt: options.notifyAt,
        notificationDisabled: options.notificationDisabled,
      });
    } else {
      await sendEventBookingNotification({
        channelAccessToken: row.channel_access_token,
        toLineUserId: row.line_user_id,
        kind,
        ctx,
        notificationDisabled: options.notificationDisabled,
        db,
        friendId: row.friend_id,
        lineAccountId: row.line_account_id,
      });
    }
  } catch (e) {
    console.error('[event-booking] notify failed', e);
  }
}

async function fillEventSlotFromWaitlist(
  db: D1Database,
  slotId: string,
  nowIso = new Date().toISOString(),
): Promise<string[]> {
  try {
    const result = await promoteEventWaitlist(db, {
      slotId,
      now: new Date(nowIso),
    });
    for (const bookingId of result.promotedBookingIds) {
      const policy = await db
        .prepare(
          `SELECT s.starts_at, e.reminder_day_before_enabled, e.reminder_hours_before
             FROM event_bookings b
             JOIN event_slots s ON s.id = b.slot_id
             JOIN events e ON e.id = b.event_id
            WHERE b.id = ?`,
        )
        .bind(bookingId)
        .first<{
          starts_at: string;
          reminder_day_before_enabled: number;
          reminder_hours_before: number | null;
        }>();
      if (policy) {
        const reminders = computeRemindersForBooking({
          starts_at_utc: policy.starts_at,
          reminder_day_before_enabled: policy.reminder_day_before_enabled === 1,
          reminder_hours_before: policy.reminder_hours_before,
        });
        await insertRemindersForBooking(db, bookingId, reminders);
      }
      await notifyBookingFriend(db, bookingId, 'waitlist_promoted');
    }
    return result.promotedBookingIds;
  } catch (error) {
    console.error('[event-booking] waitlist promotion failed', error);
    return [];
  }
}

events.post('/api/events/admin/events/:id/bookings/bulk-decide', async (c) => {
  const account_id = getAccountId(c);
  if (!account_id) return bad(c, 'account_id_required', 400);
  const event_id = c.req.param('id');
  if (!(await ownsEvent(c.env.DB, event_id, account_id))) return bad(c, 'not_found', 404);

  const body = (await c.req.json().catch(() => ({}))) as {
    booking_ids?: unknown;
    action?: string;
    reason?: string;
    comment?: unknown;
    notify_at?: unknown;
    notification_disabled?: unknown;
  };
  const bookingIds = normalizeBookingIdList(body.booking_ids);
  if (!bookingIds) return bad(c, 'invalid_booking_ids', 422);
  if (body.action !== 'confirm' && body.action !== 'reject') {
    return bad(c, 'invalid_action', 422);
  }
  const action: EventBookingAction = body.action;
  const hasApprovalComment = Object.prototype.hasOwnProperty.call(body, 'comment');
  const normalizedComment = normalizeApprovalComment(body.comment);
  if (!normalizedComment.valid) return bad(c, 'invalid_approval_comment', 422);
  if (action !== 'confirm' && normalizedComment.value) {
    return bad(c, 'approval_comment_requires_confirm', 422);
  }
  const normalizedNotification = normalizeDecisionNotificationOptions(
    body.notify_at,
    body.notification_disabled,
  );
  if (!normalizedNotification.valid) {
    return bad(c, normalizedNotification.code, 422);
  }
  const next = nextStatus('requested' as never, action);
  const placeholders = bookingIds.map(() => '?').join(',');
  const { results } = await c.env.DB
    .prepare(
      `SELECT b.id, b.line_account_id, b.event_id, b.slot_id, b.friend_id, b.status, b.decided_at,
              e.name AS event_name, e.venue_name, e.venue_url,
              e.reminder_day_before_enabled, e.reminder_hours_before,
              e.cancel_deadline_hours_before,
              e.confirmation_message_extra,
              s.starts_at AS slot_starts_at,
              la.channel_access_token, la.liff_id,
              f.line_user_id
         FROM event_bookings b
         JOIN events e ON e.id = b.event_id
         JOIN event_slots s ON s.id = b.slot_id
         JOIN line_accounts la ON la.id = b.line_account_id
         JOIN friends f ON f.id = b.friend_id
        WHERE b.event_id = ?
          AND b.id IN (${placeholders})
        ORDER BY f.line_user_id ASC, s.starts_at ASC`,
    )
    .bind(event_id, ...bookingIds)
    .all<EventBookingNotificationRow>();

  const rows = results ?? [];
  const defaultComment = normalizeApprovalComment(rows[0]?.confirmation_message_extra).value;
  const approvalComment = action === 'confirm'
    ? (hasApprovalComment ? normalizedComment.value : defaultComment)
    : undefined;
  const foundIds = new Set(rows.map((row) => row.id));
  let skipped = bookingIds.filter((id) => !foundIds.has(id)).length;
  const updatedRows: EventBookingNotificationRow[] = [];
  const nowIso = new Date().toISOString();
  const staff = c.get('staff');

  for (const row of rows) {
    if (row.decided_at != null || !canTransition(row.status as never, action)) {
      skipped += 1;
      continue;
    }
    const upd = await c.env.DB
      .prepare(
        `UPDATE event_bookings
            SET status = ?, decided_at = ?, decided_by_staff_id = ?, updated_at = ?
          WHERE id = ? AND status = ? AND decided_at IS NULL`,
      )
      .bind(next, nowIso, staff?.id ?? null, nowIso, row.id, row.status)
      .run();
    if ((upd.meta?.changes ?? 0) === 0) {
      skipped += 1;
      continue;
    }

    if (action === 'reject' && body.reason) {
      await appendBookingInternalNote(
        c.env.DB,
        row.id,
        `[reject reason] ${body.reason}`,
        nowIso,
      );
    }
    if (action === 'confirm' && approvalComment) {
      await appendBookingInternalNote(
        c.env.DB,
        row.id,
        `[approval comment] ${approvalComment}`,
        nowIso,
      );
    }

    if (action === 'confirm') {
      const reminders = computeRemindersForBooking({
        starts_at_utc: row.slot_starts_at,
        reminder_day_before_enabled: row.reminder_day_before_enabled === 1,
        reminder_hours_before: row.reminder_hours_before,
      });
      await insertRemindersForBooking(c.env.DB, row.id, reminders);
    }
    updatedRows.push({ ...row, status: next, decided_at: nowIso });
  }

  // Releasing capacity and promoting the FIFO waitlist is part of the booking
  // state transition, not a notification side effect. Do it before attempting
  // LINE Push so an exhausted messaging quota cannot leave an available seat
  // unfilled after a bulk rejection.
  if (action === 'reject') {
    for (const slotId of new Set(updatedRows.map((row) => row.slot_id))) {
      await fillEventSlotFromWaitlist(c.env.DB, slotId, nowIso);
    }
  }
  if (updatedRows.length > 0) {
    try {
      await sendGroupedBookingNotifications(
        c.env.DB,
        updatedRows,
        action === 'confirm' ? 'confirmed' : 'rejected',
        approvalComment,
        normalizedNotification.value,
      );
    } catch (error) {
      // Booking decisions are already durable. Match the single-booking and
      // booking-create paths by treating LINE notification delivery as
      // best-effort, especially when the account has reached its monthly cap.
      console.error('[event-booking] bulk decision notification failed', error);
    }
  }
  return c.json({
    ok: true,
    updated: updatedRows.length,
    skipped,
    notification: normalizedNotification.value.notifyAt
      ? { mode: 'scheduled', notify_at: normalizedNotification.value.notifyAt }
      : { mode: 'immediate' },
  });
});

events.post('/api/events/admin/events/:id/bookings/:bookingId/decide', async (c) => {
  const account_id = getAccountId(c);
  if (!account_id) return bad(c, 'account_id_required', 400);
  const event_id = c.req.param('id');
  if (!(await ownsEvent(c.env.DB, event_id, account_id))) return bad(c, 'not_found', 404);
  const booking = await loadBookingForAction(c.env.DB, account_id, event_id, c.req.param('bookingId'));
  if (!booking) return bad(c, 'not_found', 404);
  if (booking.decided_at != null) return bad(c, 'already_decided', 409);

  const body = (await c.req.json().catch(() => ({}))) as {
    action?: string;
    reason?: string;
    comment?: unknown;
    notify_at?: unknown;
    notification_disabled?: unknown;
  };
  if (body.action !== 'confirm' && body.action !== 'reject') {
    return bad(c, 'invalid_action', 422);
  }
  const action: EventBookingAction = body.action;
  const hasApprovalComment = Object.prototype.hasOwnProperty.call(body, 'comment');
  const normalizedComment = normalizeApprovalComment(body.comment);
  if (!normalizedComment.valid) return bad(c, 'invalid_approval_comment', 422);
  if (action !== 'confirm' && normalizedComment.value) {
    return bad(c, 'approval_comment_requires_confirm', 422);
  }
  const normalizedNotification = normalizeDecisionNotificationOptions(
    body.notify_at,
    body.notification_disabled,
  );
  if (!normalizedNotification.valid) {
    return bad(c, normalizedNotification.code, 422);
  }
  const defaultComment = normalizeApprovalComment(booking.confirmation_message_extra).value;
  const approvalComment = action === 'confirm'
    ? (hasApprovalComment ? normalizedComment.value : defaultComment)
    : undefined;
  if (!canTransition(booking.status as never, action)) return bad(c, 'invalid_state', 409);
  const next = nextStatus(booking.status as never, action);

  const nowIso = new Date().toISOString();
  const staff = c.get('staff');
  // Conditional UPDATE so two concurrent admins can't both transition the
  // same `requested` row. The losing request gets changes=0 and treats the
  // booking as already decided.
  const upd = await c.env.DB
    .prepare(
      `UPDATE event_bookings
          SET status = ?, decided_at = ?, decided_by_staff_id = ?, updated_at = ?
        WHERE id = ? AND status = ? AND decided_at IS NULL`,
    )
    .bind(next, nowIso, staff?.id ?? null, nowIso, booking.id, booking.status)
    .run();
  if ((upd.meta?.changes ?? 0) === 0) return bad(c, 'already_decided', 409);

  if (action === 'reject' && body.reason) {
    await appendBookingInternalNote(
      c.env.DB,
      booking.id,
      `[reject reason] ${body.reason}`,
      nowIso,
    );
  }
  if (action === 'confirm' && approvalComment) {
    await appendBookingInternalNote(
      c.env.DB,
      booking.id,
      `[approval comment] ${approvalComment}`,
      nowIso,
    );
  }

  if (action === 'confirm') {
    const slot = await c.env.DB
      .prepare(`SELECT starts_at FROM event_slots WHERE id = ?`)
      .bind(booking.slot_id)
      .first<{ starts_at: string }>();
    const evRow = await c.env.DB
      .prepare(
        `SELECT reminder_day_before_enabled, reminder_hours_before FROM events WHERE id = ?`,
      )
      .bind(booking.event_id)
      .first<{ reminder_day_before_enabled: number; reminder_hours_before: number | null }>();
    if (slot && evRow) {
      const reminders = computeRemindersForBooking({
        starts_at_utc: slot.starts_at,
        reminder_day_before_enabled: evRow.reminder_day_before_enabled === 1,
        reminder_hours_before: evRow.reminder_hours_before,
      });
      await insertRemindersForBooking(c.env.DB, booking.id, reminders);
    }
  }

  await notifyBookingFriend(
    c.env.DB,
    booking.id,
    action === 'confirm' ? 'confirmed' : 'rejected',
    approvalComment,
    normalizedNotification.value,
  );
  if (action === 'reject') {
    await fillEventSlotFromWaitlist(c.env.DB, booking.slot_id, nowIso);
  }
  const updated = await c.env.DB
    .prepare(`SELECT * FROM event_bookings WHERE id = ?`)
    .bind(booking.id)
    .first();
  return c.json(updated);
});

events.post('/api/events/admin/events/:id/bookings/:bookingId/cancel', async (c) => {
  const account_id = getAccountId(c);
  if (!account_id) return bad(c, 'account_id_required', 400);
  const event_id = c.req.param('id');
  if (!(await ownsEvent(c.env.DB, event_id, account_id))) return bad(c, 'not_found', 404);
  const booking = await loadBookingForAction(c.env.DB, account_id, event_id, c.req.param('bookingId'));
  if (!booking) return bad(c, 'not_found', 404);
  if (!canTransition(booking.status as never, 'cancel')) return bad(c, 'invalid_state', 409);

  const nowIso = new Date().toISOString();
  // Conditional UPDATE: another concurrent action (mark_attended /
  // mark_no_show / friend cancel) may have already changed status.
  const upd = await c.env.DB
    .prepare(
      `UPDATE event_bookings
          SET status = 'cancelled', cancelled_at = ?, cancelled_by = 'admin', updated_at = ?
        WHERE id = ? AND status = ?`,
    )
    .bind(nowIso, nowIso, booking.id, booking.status)
    .run();
  if ((upd.meta?.changes ?? 0) === 0) return bad(c, 'invalid_state', 409);
  await cancelPendingRemindersFor(c.env.DB, booking.id);
  await notifyBookingFriend(c.env.DB, booking.id, 'cancelled_by_admin');
  if (booking.status === 'requested' || booking.status === 'confirmed') {
    await fillEventSlotFromWaitlist(c.env.DB, booking.slot_id, nowIso);
  }
  return c.json({ ok: true });
});

events.put('/api/events/admin/events/:id/bookings/:bookingId', async (c) => {
  const account_id = getAccountId(c);
  if (!account_id) return bad(c, 'account_id_required', 400);
  const event_id = c.req.param('id');
  if (!(await ownsEvent(c.env.DB, event_id, account_id))) return bad(c, 'not_found', 404);
  const booking = await loadBookingForAction(c.env.DB, account_id, event_id, c.req.param('bookingId'));
  if (!booking) return bad(c, 'not_found', 404);

  const body = (await c.req.json().catch(() => ({}))) as { internal_note?: string | null; status?: string };
  const setClauses: string[] = [];
  const setValues: unknown[] = [];

  if ('internal_note' in body) {
    setClauses.push('internal_note = ?');
    setValues.push(body.internal_note ?? null);
  }
  if (body.status === 'no_show' || body.status === 'attended' || body.status === 'confirmed') {
    const action: EventBookingAction =
      body.status === 'attended'
        ? 'mark_attended'
        : body.status === 'no_show'
          ? 'mark_no_show'
          : 'restore_confirmed';
    if (!canTransition(booking.status as never, action)) return bad(c, 'invalid_state', 409);
    setClauses.push('status = ?');
    setValues.push(body.status);
  } else if (body.status != null) {
    return bad(c, 'invalid_status', 422);
  }
  if (setClauses.length === 0) {
    const row = await c.env.DB.prepare(`SELECT * FROM event_bookings WHERE id = ?`).bind(booking.id).first();
    return c.json(row);
  }
  setClauses.push(`updated_at = strftime('%Y-%m-%dT%H:%M:%fZ','now')`);
  setValues.push(booking.id, booking.status);
  // Conditional UPDATE on (id, status) — same race protection as the
  // decide / cancel handlers.
  const upd = await c.env.DB
    .prepare(`UPDATE event_bookings SET ${setClauses.join(', ')} WHERE id = ? AND status = ?`)
    .bind(...setValues)
    .run();
  if ((upd.meta?.changes ?? 0) === 0) return bad(c, 'invalid_state', 409);
  const row = await c.env.DB.prepare(`SELECT * FROM event_bookings WHERE id = ?`).bind(booking.id).first();
  return c.json(row);
});

export default events;
