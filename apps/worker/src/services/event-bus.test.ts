import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { fireEvent } from './event-bus.js';

interface CapturedInsert {
  sql: string;
  binds: unknown[];
}

const lineSdkMocks = vi.hoisted(() => ({
  tokens: [] as string[],
  replyMessage: vi.fn().mockResolvedValue(undefined),
  pushMessage: vi.fn().mockResolvedValue(undefined),
  linkRichMenuToUser: vi.fn().mockResolvedValue(undefined),
}));

function fakeDb(opts: {
  friend?: { line_user_id: string; line_account_id?: string | null };
  account?: { channel_access_token: string };
  capturedInserts: CapturedInsert[];
  blocked?: boolean | (() => boolean);
}): D1Database {
  return {
    prepare(sql: string) {
      return {
        bind(...args: unknown[]) {
          if (sql.includes('INSERT INTO messages_log')) {
            opts.capturedInserts.push({ sql, binds: args });
          }
          return this;
        },
        async all<T>(): Promise<{ results: T[] }> {
          if (sql.includes('JOIN friend_tags') && (typeof opts.blocked === 'function' ? opts.blocked() : opts.blocked)) {
            return { results: [{ name: 'ブロック' }] as T[] };
          }
          return { results: [] };
        },
        async first<T>(): Promise<T | null> {
          if (sql.includes('FROM friends WHERE id')) {
            return (opts.friend ?? null) as T | null;
          }
          if (sql.includes('FROM line_accounts WHERE id')) {
            return (opts.account ?? null) as T | null;
          }
          return null;
        },
        async run(): Promise<{ success: true }> {
          return { success: true };
        },
      };
    },
  } as unknown as D1Database;
}

vi.mock('@line-crm/db', async () => {
  const actual = await vi.importActual<Record<string, unknown>>('@line-crm/db');
  return {
    ...actual,
    getActiveOutgoingWebhooksByEvent: vi.fn().mockResolvedValue([]),
    applyScoring: vi.fn().mockResolvedValue(undefined),
    getActiveAutomationsByEvent: vi.fn(),
    createAutomationLog: vi.fn().mockResolvedValue(undefined),
    getActiveNotificationRulesByEvent: vi.fn().mockResolvedValue([]),
    createNotification: vi.fn().mockResolvedValue(undefined),
    addTagToFriend: vi.fn().mockResolvedValue(undefined),
    removeTagFromFriend: vi.fn().mockResolvedValue(undefined),
    enrollFriendInScenario: vi.fn().mockResolvedValue(undefined),
    jstNow: () => '2026-05-08T00:00:00.000+09:00',
    getFriendScore: vi.fn().mockResolvedValue(0),
    getTemplateById: vi.fn().mockResolvedValue(null),
    upsertChatOnMessage: vi.fn(),
    updateChat: vi.fn().mockResolvedValue(undefined),
  };
});

vi.mock('@line-crm/line-sdk', () => {
  return {
    LineClient: vi.fn().mockImplementation((token: string) => {
      lineSdkMocks.tokens.push(token);
      return {
        replyMessage: lineSdkMocks.replyMessage,
        pushMessage: lineSdkMocks.pushMessage,
        linkRichMenuToUser: lineSdkMocks.linkRichMenuToUser,
      };
    }),
  };
});

vi.mock('./ad-conversion.js', () => ({
  sendAdConversions: vi.fn().mockResolvedValue(undefined),
}));

describe('fireEvent — send_message action logging', () => {
  let captured: CapturedInsert[];

  beforeEach(async () => {
    captured = [];
    const db = await import('@line-crm/db');
    (db.getActiveAutomationsByEvent as unknown as { mockResolvedValue: (v: unknown) => void }).mockResolvedValue([
      {
        id: 'auto-1',
        line_account_id: 'acc-1',
        conditions: JSON.stringify({ keyword: 'コスト比較' }),
        actions: JSON.stringify([
          {
            type: 'send_message',
            params: {
              messageType: 'flex',
              content: '{"type":"bubble","body":{"type":"box","layout":"vertical","contents":[{"type":"text","text":"hi"}]}}',
              altText: 'hi',
            },
          },
        ]),
      },
    ]);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it('suppresses every event side effect for an authoritative block tag', async () => {
    const exports = await import('@line-crm/db');
    const blockedDb = fakeDb({ capturedInserts: captured, blocked: true });
    await fireEvent(blockedDb, 'message_received', { friendId: 'blocked-fixture',
      eventData: { text: 'コスト比較' }, conversionEventName: 'synthetic-conversion' }, 'synthetic-token', 'acc-1');
    expect(exports.applyScoring).not.toHaveBeenCalled();
    expect(exports.getActiveOutgoingWebhooksByEvent).not.toHaveBeenCalled();
    expect(exports.getActiveAutomationsByEvent).not.toHaveBeenCalled();
    expect(lineSdkMocks.replyMessage).not.toHaveBeenCalled();
    expect(lineSdkMocks.pushMessage).not.toHaveBeenCalled();
    expect(captured).toEqual([]);
  });

  it('rechecks the tag immediately before sending when blocking arrives during action preparation', async () => {
    let policyReads = 0;
    const blockedDb = fakeDb({ capturedInserts: captured, friend: { line_user_id: 'U_synthetic' },
      blocked: () => ++policyReads >= 3 });
    await fireEvent(blockedDb, 'message_received', { friendId: 'synthetic-friend',
      eventData: { text: 'コスト比較' }, replyToken: 'synthetic-reply' }, 'synthetic-token', 'acc-1');
    expect(lineSdkMocks.replyMessage).not.toHaveBeenCalled();
    expect(lineSdkMocks.pushMessage).not.toHaveBeenCalled();
    expect(captured).toEqual([]);
  });

  it('logs flex outgoing message to messages_log when send_message fires via reply', async () => {
    const db = fakeDb({
      friend: { line_user_id: 'U_test' },
      capturedInserts: captured,
    });
    await fireEvent(
      db,
      'message_received',
      {
        friendId: 'friend-1',
        eventData: { text: 'コスト比較', matched: true },
        replyToken: 'reply-token-xyz',
      },
      'channel-token',
      'acc-1',
    );

    expect(captured).toHaveLength(1);
    const insert = captured[0];
    expect(insert.sql).toContain('INSERT INTO messages_log');
    // bind order: id, friendId, messageType, content, deliveryType, source, lineAccountId, createdAt
    expect(insert.binds[1]).toBe('friend-1');
    expect(insert.binds[2]).toBe('flex');
    expect(insert.binds[4]).toBe('reply');
    expect(insert.binds[5]).toBe('automation');
    expect(insert.binds[6]).toBe('acc-1');
  });

  it('logs delivery_type=push when no replyToken provided', async () => {
    const db = fakeDb({
      friend: { line_user_id: 'U_test' },
      capturedInserts: captured,
    });
    await fireEvent(
      db,
      'message_received',
      {
        friendId: 'friend-1',
        eventData: { text: 'コスト比較', matched: true },
      },
      'channel-token',
      'acc-1',
    );

    expect(captured).toHaveLength(1);
    expect(captured[0].binds[4]).toBe('push');
  });

  it('logs even when text message (not flex) is sent', async () => {
    const db = await import('@line-crm/db');
    (db.getActiveAutomationsByEvent as unknown as { mockResolvedValue: (v: unknown) => void }).mockResolvedValue([
      {
        id: 'auto-2',
        line_account_id: null,
        conditions: JSON.stringify({}),
        actions: JSON.stringify([
          {
            type: 'send_message',
            params: { messageType: 'text', content: 'hello' },
          },
        ]),
      },
    ]);

    const dbFake = fakeDb({
      friend: { line_user_id: 'U_test' },
      capturedInserts: captured,
    });
    await fireEvent(
      dbFake,
      'tag_added',
      { friendId: 'friend-1', eventData: {} },
      'channel-token',
      null,
    );

    expect(captured).toHaveLength(1);
    expect(captured[0].binds[2]).toBe('text');
    expect(captured[0].binds[3]).toBe('hello');
    expect(captured[0].binds[6]).toBe(null);
  });

  it('resolves params.template_id via templates table when set', async () => {
    const db = await import('@line-crm/db');
    (db.getActiveAutomationsByEvent as unknown as { mockResolvedValue: (v: unknown) => void }).mockResolvedValue([
      {
        id: 'auto-tpl',
        line_account_id: null,
        conditions: JSON.stringify({}),
        actions: JSON.stringify([
          {
            type: 'send_message',
            params: {
              template_id: 'tpl-1',
              // content / messageType を空にして template 経由 resolve を強制
            },
          },
        ]),
      },
    ]);
    (db.getTemplateById as unknown as { mockResolvedValue: (v: unknown) => void }).mockResolvedValue({
      id: 'tpl-1',
      name: 'test-tpl',
      category: 'general',
      message_type: 'flex',
      message_content: '{"type":"bubble","body":{"type":"box","layout":"vertical","contents":[{"type":"text","text":"from-template"}]}}',
      created_at: '2026-05-08T00:00:00.000+09:00',
      updated_at: '2026-05-08T00:00:00.000+09:00',
    });

    const dbFake = fakeDb({
      friend: { line_user_id: 'U_test' },
      capturedInserts: captured,
    });
    await fireEvent(
      dbFake,
      'manual_test',
      { friendId: 'friend-1', eventData: {} },
      'channel-token',
      null,
    );

    expect(captured).toHaveLength(1);
    // log には template から取得した messageType / content が記録される
    expect(captured[0].binds[2]).toBe('flex');
    expect(String(captured[0].binds[3])).toContain('from-template');
  });
});

describe('campaign restart and date boundaries', () => {
  afterEach(() => vi.useRealTimers());
  async function run(conditions: Record<string, string>, restart: boolean) {
    vi.clearAllMocks();
    const db = await import('@line-crm/db');
    vi.mocked(db.getActiveAutomationsByEvent).mockResolvedValue([{
      id: 'winter-restart', line_account_id: 'acc-1', conditions: JSON.stringify({ keyword_exact: '冬期講習', ...conditions }),
      actions: JSON.stringify([{ type: 'start_scenario', params: { scenarioId: 'winter-1', ...(restart ? { restart: 'true' } : {}) } }]),
    }] as never);
    const fake = fakeDb({ capturedInserts: [], friend: { line_user_id: 'U_synthetic', line_account_id: 'acc-1' } });
    await fireEvent(fake, 'message_received', { friendId: 'friend-1', eventData: { text: '冬期講習' } }, 'synthetic-token', 'acc-1');
    return { db, fake };
  }
  it('opts only explicit restart actions into a fresh run', async () => {
    const { db, fake } = await run({}, true);
    expect(db.enrollFriendInScenario).toHaveBeenCalledWith(fake, 'friend-1', 'winter-1', { restart: true });
  });
  it('keeps ordinary enrollment idempotent', async () => {
    const { db, fake } = await run({}, false);
    expect(db.enrollFriendInScenario).toHaveBeenCalledWith(fake, 'friend-1', 'winter-1');
  });
  it.each([
    ['2026-12-21T14:59:59Z', { before: '2026-12-22T00:00:00+09:00' }, true],
    ['2026-12-21T15:00:00Z', { before: '2026-12-22T00:00:00+09:00' }, false],
    ['2026-12-21T15:00:00Z', { on_or_after: '2026-12-22T00:00:00+09:00' }, true],
    ['2027-01-31T15:00:00Z', { before: '2027-02-01T00:00:00+09:00' }, false],
    ['2026-10-24T10:00:00Z', { before: 'invalid' }, false],
  ])('evaluates campaign window at %s', async (now, conditions, allowed) => {
    vi.useFakeTimers();vi.setSystemTime(new Date(now));
    const { db } = await run(conditions, true);
    expect(vi.mocked(db.enrollFriendInScenario).mock.calls.length).toBe(allowed ? 1 : 0);
  });
});

describe('staff handoff — mark_chat_unread', () => {
  async function run(status: string) {
    vi.clearAllMocks();
    const db = await import('@line-crm/db');
    vi.mocked(db.getActiveAutomationsByEvent).mockResolvedValue([{
      id: 'handoff', line_account_id: 'acc-1', conditions: JSON.stringify({ keyword_exact: '冬期｜藍住校・受験対策を相談' }),
      actions: JSON.stringify([{ type: 'mark_chat_unread', params: {} }]),
    }] as never);
    vi.mocked(db.upsertChatOnMessage).mockResolvedValue({ id: 'chat-1', status } as never);
    const fake = fakeDb({ capturedInserts: [], friend: { line_user_id: 'U_synthetic', line_account_id: 'acc-1' } });
    await fireEvent(fake, 'message_received', { friendId: 'friend-1', eventData: { text: '冬期｜藍住校・受験対策を相談' } }, 'synthetic-token', 'acc-1');
    return { db, fake };
  }
  it('returns a chat left in progress to the unread queue', async () => {
    const { db, fake } = await run('in_progress');
    expect(db.upsertChatOnMessage).toHaveBeenCalledWith(fake, 'friend-1', 'acc-1');
    expect(db.updateChat).toHaveBeenCalledWith(fake, 'chat-1', { status: 'unread' });
    expect(vi.mocked(db.createAutomationLog).mock.calls[0][1]).toMatchObject({ status: 'success' });
  });
  it('leaves a chat that is already unread untouched', async () => {
    const { db } = await run('unread');
    expect(db.updateChat).not.toHaveBeenCalled();
  });
  it('does nothing for other messages', async () => {
    const { db, fake } = await run('in_progress');
    vi.clearAllMocks();
    await fireEvent(fake, 'message_received', { friendId: 'friend-1', eventData: { text: 'こんにちは' } }, 'synthetic-token', 'acc-1');
    expect(db.upsertChatOnMessage).not.toHaveBeenCalled();
  });
});

describe('fireEvent — tag_change rich-menu automation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    lineSdkMocks.tokens.length = 0;
  });

  it('resolves the friend account/token and runs only the matching account rule on add', async () => {
    const db = await import('@line-crm/db');
    (db.getActiveAutomationsByEvent as unknown as { mockResolvedValue: (v: unknown) => void }).mockResolvedValue([
      {
        id: 'auto-target',
        line_account_id: 'acc-1',
        conditions: JSON.stringify({ tag_id: 'tag-1', action: 'add' }),
        actions: JSON.stringify([
          { type: 'switch_rich_menu', params: { richMenuId: 'richmenu-target' } },
        ]),
      },
      {
        id: 'auto-other-account',
        line_account_id: 'acc-2',
        conditions: JSON.stringify({ tag_id: 'tag-1', action: 'add' }),
        actions: JSON.stringify([
          { type: 'switch_rich_menu', params: { richMenuId: 'richmenu-other' } },
        ]),
      },
    ]);

    const dbFake = fakeDb({
      friend: { line_user_id: 'U_test', line_account_id: 'acc-1' },
      account: { channel_access_token: 'resolved-token' },
      capturedInserts: [],
    });

    await fireEvent(dbFake, 'tag_change', {
      friendId: 'friend-1',
      eventData: { tagId: 'tag-1', action: 'add' },
    });

    expect(lineSdkMocks.tokens).toEqual(['resolved-token']);
    expect(lineSdkMocks.linkRichMenuToUser).toHaveBeenCalledTimes(1);
    expect(lineSdkMocks.linkRichMenuToUser).toHaveBeenCalledWith('U_test', 'richmenu-target');
    expect(db.createAutomationLog).toHaveBeenCalledTimes(1);
    expect(db.createAutomationLog).toHaveBeenCalledWith(
      dbFake,
      expect.objectContaining({ automationId: 'auto-target', status: 'success' }),
    );
  });

  it('does not run an add-only rule when the tag is removed', async () => {
    const db = await import('@line-crm/db');
    (db.getActiveAutomationsByEvent as unknown as { mockResolvedValue: (v: unknown) => void }).mockResolvedValue([
      {
        id: 'auto-add-only',
        line_account_id: 'acc-1',
        conditions: JSON.stringify({ tag_id: 'tag-1', action: 'add' }),
        actions: JSON.stringify([
          { type: 'switch_rich_menu', params: { richMenuId: 'richmenu-target' } },
        ]),
      },
    ]);
    const dbFake = fakeDb({
      friend: { line_user_id: 'U_test', line_account_id: 'acc-1' },
      account: { channel_access_token: 'resolved-token' },
      capturedInserts: [],
    });

    await fireEvent(dbFake, 'tag_change', {
      friendId: 'friend-1',
      eventData: { tagId: 'tag-1', action: 'remove' },
    });

    expect(lineSdkMocks.linkRichMenuToUser).not.toHaveBeenCalled();
    expect(db.createAutomationLog).not.toHaveBeenCalled();
  });

  it('records a failed action when richMenuId is missing', async () => {
    const db = await import('@line-crm/db');
    (db.getActiveAutomationsByEvent as unknown as { mockResolvedValue: (v: unknown) => void }).mockResolvedValue([
      {
        id: 'auto-missing-menu',
        line_account_id: 'acc-1',
        conditions: JSON.stringify({ tag_id: 'tag-1', action: 'add' }),
        actions: JSON.stringify([{ type: 'switch_rich_menu', params: {} }]),
      },
    ]);
    const dbFake = fakeDb({
      friend: { line_user_id: 'U_test', line_account_id: 'acc-1' },
      account: { channel_access_token: 'resolved-token' },
      capturedInserts: [],
    });

    await fireEvent(dbFake, 'tag_change', {
      friendId: 'friend-1',
      eventData: { tagId: 'tag-1', action: 'add' },
    });

    expect(lineSdkMocks.linkRichMenuToUser).not.toHaveBeenCalled();
    expect(db.createAutomationLog).toHaveBeenCalledWith(
      dbFake,
      expect.objectContaining({
        automationId: 'auto-missing-menu',
        status: 'failed',
        actionsResult: expect.stringContaining('richMenuId is required'),
      }),
    );
  });

  it('records a failed action when no LINE access token can be resolved', async () => {
    const db = await import('@line-crm/db');
    (db.getActiveAutomationsByEvent as unknown as { mockResolvedValue: (v: unknown) => void }).mockResolvedValue([
      {
        id: 'auto-missing-token',
        line_account_id: null,
        conditions: JSON.stringify({ tag_id: 'tag-1', action: 'add' }),
        actions: JSON.stringify([
          { type: 'switch_rich_menu', params: { richMenuId: 'richmenu-target' } },
        ]),
      },
    ]);
    const dbFake = fakeDb({
      friend: { line_user_id: 'U_test', line_account_id: null },
      capturedInserts: [],
    });

    await fireEvent(dbFake, 'tag_change', {
      friendId: 'friend-1',
      eventData: { tagId: 'tag-1', action: 'add' },
    });

    expect(lineSdkMocks.linkRichMenuToUser).not.toHaveBeenCalled();
    expect(db.createAutomationLog).toHaveBeenCalledWith(
      dbFake,
      expect.objectContaining({
        automationId: 'auto-missing-token',
        status: 'failed',
        actionsResult: expect.stringContaining('LINE account token is unavailable'),
      }),
    );
  });
});
