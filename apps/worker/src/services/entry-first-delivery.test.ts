import { beforeEach, describe, expect, it, vi } from 'vitest';

const deliverScenarioStepNow = vi.hoisted(() => vi.fn());
vi.mock('./step-delivery.js', () => ({ deliverScenarioStepNow }));

const { deliverFirstEntryStepNow } = await import('./entry-first-delivery.js');

const lineClient = {} as never;

function dbWith(row: Record<string, unknown> | null) {
  const seen: { sql: string; binds: unknown[] } = { sql: '', binds: [] };
  const db = {
    prepare(sql: string) {
      seen.sql = sql;
      return {
        bind(...binds: unknown[]) {
          seen.binds = binds;
          return this;
        },
        async first() {
          return row;
        },
      };
    },
  } as unknown as D1Database;
  return { db, seen };
}

const pending = (nextDeliveryAt: string | null) => ({
  id: 'fs-1', friend_id: 'friend-1', scenario_id: 'scenario-1', current_step_order: -1, status: 'active',
  next_delivery_at: nextDeliveryAt, started_at: '2026-12-03T18:00:00.000+09:00', updated_at: '2026-12-03T18:00:00.000+09:00',
});

describe('deliverFirstEntryStepNow', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    deliverScenarioStepNow.mockResolvedValue(true);
  });

  it('hands a due, untouched first step to the claimed delivery path', async () => {
    const row = pending('2020-01-01T00:00:00.000+09:00');
    const { db, seen } = dbWith(row);
    expect(await deliverFirstEntryStepNow(db, lineClient, 'friend-1', 'scenario-1', 'https://worker.example.com')).toBe(true);
    expect(seen.sql).toContain("status = 'active' AND current_step_order = -1");
    expect(seen.binds).toEqual(['friend-1', 'scenario-1']);
    expect(deliverScenarioStepNow).toHaveBeenCalledWith(db, lineClient, row, 'https://worker.example.com');
  });

  it('sends nothing when Cron or another request already took the first step', async () => {
    const { db } = dbWith(null);
    expect(await deliverFirstEntryStepNow(db, lineClient, 'friend-1', 'scenario-1')).toBe(false);
    expect(deliverScenarioStepNow).not.toHaveBeenCalled();
  });

  it('leaves a first step scheduled for later to Cron', async () => {
    const { db } = dbWith(pending('2999-01-01T18:30:00.000+09:00'));
    expect(await deliverFirstEntryStepNow(db, lineClient, 'friend-1', 'scenario-1')).toBe(false);
    expect(deliverScenarioStepNow).not.toHaveBeenCalled();
  });

  it('never fails the entry request when LINE rejects the send', async () => {
    deliverScenarioStepNow.mockRejectedValue(new Error('LINE 500'));
    const { db } = dbWith(pending('2020-01-01T00:00:00.000+09:00'));
    const quiet = vi.spyOn(console, 'error').mockImplementation(() => {});
    expect(await deliverFirstEntryStepNow(db, lineClient, 'friend-1', 'scenario-1')).toBe(false);
    quiet.mockRestore();
  });
});
