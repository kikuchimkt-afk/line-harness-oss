import { beforeEach, describe, expect, it } from 'vitest';
import { accountSettings } from './account-settings.js';

let stored: Map<string, string>;
let db: D1Database;
beforeEach(() => {
  stored = new Map();
  db = { prepare(query: string) {
    let args: unknown[] = [];
    const statement = { bind(...values: unknown[]) { args = values; return statement; },
      async first() {
        const value = stored.get(`${args[0]}|${args[1]}`);
        return value === undefined ? null : { value };
      },
      async run() {
        if (query.includes('INSERT INTO account_settings')) stored.set(`${args[1]}|${args[2]}`, String(args[3]));
        return { meta: { changes: 1 } };
      } };
    return statement;
  } } as unknown as D1Database;
});
const get = (accountId = 'acc-a') => accountSettings.request(`/api/account-settings/incoming-notice-mode?accountId=${accountId}`, {}, { DB: db });
const put = (body: unknown) => accountSettings.request('/api/account-settings/incoming-notice-mode',
  { method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }, { DB: db });

describe('incoming notice mode setting', () => {
  it("is 'all' until an account opts in, and other accounts stay 'all'", async () => {
    expect(await (await get()).json()).toEqual({ success: true, data: { mode: 'all' } });
    expect((await put({ accountId: 'acc-a', mode: 'unhandled' })).status).toBe(200);
    expect(stored.get('acc-a|incoming_notice_mode')).toBe('unhandled');
    expect(await (await get()).json()).toEqual({ success: true, data: { mode: 'unhandled' } });
    expect(await (await get('acc-b')).json()).toEqual({ success: true, data: { mode: 'all' } });
    expect((await put({ accountId: 'acc-a', mode: 'all' })).status).toBe(200);
    expect(await (await get()).json()).toEqual({ success: true, data: { mode: 'all' } });
  });

  it('rejects a missing account and an unknown mode without writing', async () => {
    expect((await put({ mode: 'unhandled' })).status).toBe(400);
    expect((await put({ accountId: 'acc-a', mode: 'none' })).status).toBe(400);
    expect((await accountSettings.request('/api/account-settings/incoming-notice-mode', {}, { DB: db })).status).toBe(400);
    expect(stored.size).toBe(0);
  });
});
