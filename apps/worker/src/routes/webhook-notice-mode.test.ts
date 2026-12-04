import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ upsertFriend: vi.fn(), updateFriendFollowStatus: vi.fn(),
  getFriendById: vi.fn(),
  getFriendByLineUserId: vi.fn(), getScenarios: vi.fn(), enrollFriendInScenario: vi.fn(), getScenarioSteps: vi.fn(),
  advanceFriendScenario: vi.fn(), completeFriendScenario: vi.fn(), upsertChatOnMessage: vi.fn(), getLineAccounts: vi.fn(),
  jstNow: vi.fn(() => '2026-12-04T12:00:00+09:00'), computeNextDeliveryAt: vi.fn(), resolveStepContent: vi.fn(),
  addTagToFriend: vi.fn(), getEntryRouteByRefCode: vi.fn(), getMessageTemplateById: vi.fn() }));
const line = vi.hoisted(() => ({ getProfile: vi.fn(), replyMessage: vi.fn(), pushMessage: vi.fn(), pushTextMessage: vi.fn() }));
const fireEvent = vi.hoisted(() => vi.fn());
vi.mock('@line-crm/db', () => mocks);
vi.mock('@line-crm/line-sdk', () => ({ verifySignature: vi.fn().mockResolvedValue(true),
  LineClient: vi.fn().mockImplementation(() => line) }));
vi.mock('../services/event-bus.js', () => ({ fireEvent }));
const { webhook } = await import('./webhook.js');

const friend = { id: 'synthetic-parent', line_user_id: 'U_synthetic', line_account_id: 'acc-a', is_following: 1, display_name: '架空の保護者' };
// 「冬期講習」はボットが自分でカードを返す言葉（無音の自動応答つき）。相談の言葉と自由入力には自動応答が無い。
const silentRule = { id: 'rule-1', keyword: '冬期講習', match_type: 'exact', response_type: 'silent', response_content: '',
  template_id: null, is_active: 1, created_at: '2026-12-01T00:00:00+09:00' };
let mode: string | null;
let db: D1Database;
beforeEach(() => {
  vi.clearAllMocks(); mode = null;
  mocks.getFriendByLineUserId.mockResolvedValue(friend);
  mocks.getLineAccounts.mockResolvedValue([{ id: 'acc-a', is_active: 1, channel_id: 'channel-a',
    channel_secret: 'synthetic-secret', channel_access_token: 'synthetic-access' }]);
  db = { prepare(query: string) {
    let args: unknown[] = [];
    const statement = { bind(...values: unknown[]) { args = values; return statement; },
      async first() {
        if (query.includes('FROM account_settings')) {
          if (args[1] === 'incoming_notice_mode') return mode === null ? null : { value: mode };
          if (args[1] === 'incoming_notice_recipients') return { value: '["manager"]' };
          return null;
        }
        if (query.includes('SELECT name FROM line_accounts')) return { name: '架空の教室' };
        return null;
      },
      async all() {
        if (query.includes('JOIN friend_tags')) return { results: [] };
        if (query.includes('FROM auto_replies')) return { results: [silentRule] };
        if (query.includes('FROM friends')) return { results: [{ id: 'manager', line_user_id: 'U_manager' }] };
        return { results: [] };
      },
      async run() { return { meta: { changes: 1 } }; } };
    return statement;
  } } as unknown as D1Database;
});
async function dispatch(message: Record<string, unknown>) {
  const deferred: Promise<unknown>[] = [];
  const response = await webhook.request('https://worker.example.com/webhook', { method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Line-Signature': 'A'.repeat(43) + '=' },
    body: JSON.stringify({ destination: 'channel-a', events: [{ type: 'message', source: { type: 'user', userId: 'U_synthetic' },
      replyToken: 'synthetic-reply', timestamp: Date.now(), message }] }),
  }, { DB: db, LINE_CHANNEL_SECRET: 'synthetic-secret', LINE_CHANNEL_ACCESS_TOKEN: 'synthetic-access' },
  { waitUntil: (promise: Promise<unknown>) => deferred.push(promise), passThroughOnException() {}, props: {} } as ExecutionContext);
  await Promise.all(deferred);
  return response;
}
const text = (value: string) => ({ type: 'text', id: 'synthetic-msg', text: value });
const noticesTo = () => line.pushTextMessage.mock.calls.map((call) => call[0]);

describe('incoming staff notice mode (account_settings.incoming_notice_mode)', () => {
  it.each([null, 'all', 'something-else'])('mode %s keeps the old behaviour: a button tap the bot answers still notifies', async (value) => {
    mode = value;
    expect((await dispatch(text('冬期講習'))).status).toBe(200);
    expect(noticesTo()).toEqual(['U_manager']);
    expect(mocks.upsertChatOnMessage).not.toHaveBeenCalled();
    expect(fireEvent).toHaveBeenCalledOnce();
  });

  it("mode 'unhandled': a button tap the bot answers sends no notice, and the automation still runs", async () => {
    mode = 'unhandled';
    expect((await dispatch(text('冬期講習'))).status).toBe(200);
    expect(line.pushTextMessage).not.toHaveBeenCalled();
    expect(mocks.upsertChatOnMessage).not.toHaveBeenCalled();
    expect(fireEvent).toHaveBeenCalledWith(db, 'message_received',
      expect.objectContaining({ friendId: friend.id, eventData: { text: '冬期講習', matched: true } }), 'synthetic-access', 'acc-a');
  });

  it.each(['冬期｜教室に相談', 'こんにちは。体験の日程を相談したいです'])("mode 'unhandled': %s leaves the chat unread and notifies once", async (value) => {
    mode = 'unhandled';
    expect((await dispatch(text(value))).status).toBe(200);
    expect(mocks.upsertChatOnMessage).toHaveBeenCalledWith(db, friend.id, 'acc-a');
    expect(noticesTo()).toEqual(['U_manager']);
    expect(String(line.pushTextMessage.mock.calls[0][1])).toContain(value);
    expect(fireEvent).toHaveBeenCalledOnce();
  });

  it("mode 'unhandled': a photo always notifies", async () => {
    mode = 'unhandled';
    expect((await dispatch({ type: 'image', id: 'synthetic-image' })).status).toBe(200);
    expect(noticesTo()).toEqual(['U_manager']);
  });
});
