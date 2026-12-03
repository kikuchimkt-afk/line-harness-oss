import type { LineClient } from '@line-crm/line-sdk';

interface PendingFirstStepRow {
  id: string;
  friend_id: string;
  scenario_id: string;
  current_step_order: number;
  status: string;
  next_delivery_at: string | null;
  started_at: string;
  updated_at: string;
}

/**
 * Send step 1 of an enrollment this request has just created, so a family who
 * adds the account sees the first card straight away instead of waiting for
 * the next Cron run (up to five minutes).
 *
 * The send goes through the Cron worker's own claim, so the two can never both
 * deliver the same step. A failure only leaves the row for the next Cron run.
 */
export async function deliverFirstEntryStepNow(
  db: D1Database,
  lineClient: LineClient,
  friendId: string,
  scenarioId: string,
  workerUrl?: string,
): Promise<boolean> {
  try {
    const row = await db
      .prepare(
        `SELECT id, friend_id, scenario_id, current_step_order, status, next_delivery_at, started_at, updated_at
         FROM friend_scenarios
         WHERE friend_id = ? AND scenario_id = ? AND status = 'active' AND current_step_order = -1
         LIMIT 1`,
      )
      .bind(friendId, scenarioId)
      .first<PendingFirstStepRow>();
    if (!row?.next_delivery_at) return false;
    // A first step scheduled for later (e.g. a fixed clock time) stays with Cron.
    if (Date.parse(row.next_delivery_at) > Date.now()) return false;
    const { deliverScenarioStepNow } = await import('./step-delivery.js');
    return await deliverScenarioStepNow(db, lineClient, row, workerUrl);
  } catch (err) {
    console.error(`[entry] immediate first step failed friend=${friendId} scenario=${scenarioId}; Cron will retry`, err);
    return false;
  }
}
