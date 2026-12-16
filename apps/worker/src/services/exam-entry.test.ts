import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';
import { closedExamReply, examClosed, examForEvent, examForKeyword, recordExamEntry } from './exam-entry.js';
import { renderEventNotificationText } from './event-booking-notifier.js';

const attach = vi.hoisted(() => vi.fn());
vi.mock('./friend-tag-attach.js', () => ({ attachTagAndFireSideEffects: attach }));

const account = '0797696f-e377-4132-bb17-77bc1db29b0a';
const exact = (keyword:string) => ({ keyword, match_type:'exact', line_account_id:account });
const kan = examForKeyword(account, exact('漢検申込'))!;
const math = examForKeyword(account, exact('数検申込'))!;

describe('2026 exam entry', () => {
  it('shares a tag source between the menu and each event without matching generic or other-account replies', () => {
    expect(kan.ref).toBe('kanken-2026');
    expect(math.ref).toBe('suken-2026');
    expect(examForKeyword(account, exact('漢検3級'))).toBe(kan);
    expect(examForKeyword(account, exact('数検準1級'))).toBe(math);
    expect(examForEvent(account, 'suken-2026-kazu-katachi')).toBe(math);
    expect(examForEvent(account, 'kanken-2026-p2kyu')).toBe(kan);
    expect(examForEvent(account, 'kanken-2026-p1kyu')).toBeUndefined();
    expect(examForEvent(account, 'eiken-2026-r3-3kyu')).toBeUndefined();
    expect(examForEvent('other', 'suken-2026-3kyu')).toBeUndefined();
    for (const word of ['3級', '英検3級', '数検に行きたい', '漢検11級', '数検1級']) {
      expect(examForKeyword(account, exact(word))).toBeUndefined();
    }
    expect(examForKeyword(account, { ...exact('漢検'), line_account_id: null })).toBeUndefined();
    expect(examForKeyword(account, { ...exact('数検'), match_type: 'contains' })).toBeUndefined();
    expect(examForKeyword('other', exact('漢検'))).toBeUndefined();
  });

  it('closes each application at the start of the next day in Japan, keeping history and schedules available', () => {
    const k = Date.parse('2026-12-29T15:00:00Z');
    const s = Date.parse('2027-01-05T15:00:00Z');
    expect(examClosed(kan, k-1)).toBe(false);
    expect(examClosed(kan, k)).toBe(true);
    expect(examClosed(math, k)).toBe(false);
    expect(examClosed(math, s-1)).toBe(false);
    expect(examClosed(math, s)).toBe(true);
    expect(examClosed(undefined, s)).toBe(false);
    expect(closedExamReply(math, '数検3級', s-1)).toBeUndefined();
    expect(closedExamReply(math, '数検3級', s)?.content).toContain('数検申込確認');
    expect(closedExamReply(kan, '漢検申込', k)?.content).toContain('締め切りました');
    expect(closedExamReply(kan, '漢検申込確認', k)).toBeUndefined();
    expect(closedExamReply(kan, '漢検日程', k)).toBeUndefined();
  });

  it('only tags a following friend on the active, account-bound route, retaining the first source and both tags', async () => {
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const sql = new DatabaseSync(':memory:');
    sql.exec(`
      CREATE TABLE friends(id TEXT, line_account_id TEXT, is_following INTEGER, ref_code TEXT);
      CREATE TABLE entry_routes(ref_code TEXT, tag_id TEXT, scenario_id TEXT, is_active INTEGER);
      CREATE TABLE scenarios(id TEXT, line_account_id TEXT);
      CREATE TABLE friend_tags(friend_id TEXT, tag_id TEXT, UNIQUE(friend_id, tag_id));
      INSERT INTO entry_routes VALUES('kanken-2026','kan','ks',1),('suken-2026','math','ss',1);
      INSERT INTO friend_tags VALUES('existing','previous');
    `);
    const friend = sql.prepare('INSERT INTO friends VALUES(?,?,?,?)');
    friend.run('existing',account,1,'original');
    friend.run('new',account,1,null);
    friend.run('other','other',1,null);
    friend.run('unfollowed',account,0,null);
    sql.prepare("INSERT INTO scenarios VALUES ('ks',?), ('ss',?)").run(account,account);
    const db = { prepare: (query:string) => ({
      bind: (...params:string[]) => ({ first: async () => sql.prepare(query).get(...params) }),
    }) } as unknown as D1Database;
    attach.mockImplementation(async (_, id:string, tag:string) => {
      sql.prepare('INSERT INTO friend_tags VALUES(?,?)').run(id,tag);
    });
    for (const id of ['existing','new','other','unfollowed']) {
      await recordExamEntry(db,id,kan);
      await recordExamEntry(db,id,kan);
      await recordExamEntry(db,id,math);
    }
    expect(attach).toHaveBeenCalledTimes(4);
    expect(sql.prepare("SELECT tag_id FROM friend_tags WHERE friend_id='existing' ORDER BY tag_id").all().map(r=>r.tag_id)).toEqual(['kan','math','previous']);
    expect(sql.prepare("SELECT ref_code FROM friends WHERE id='existing'").get()?.ref_code).toBe('original');
    friend.run('late',account,1,null);
    sql.exec("UPDATE entry_routes SET is_active = 0 WHERE tag_id='kan'; UPDATE scenarios SET line_account_id='other' WHERE id='ss'");
    await recordExamEntry(db,'late',kan);
    await recordExamEntry(db,'late',math);
    expect(attach).toHaveBeenCalledTimes(4);
    sql.close();
  });

  it('avoids attributing an exam refusal to an enrollment limit', () => {
    const ctx = { eventName:'test', startsAtJst:'2027-01-30 15:00' };
    expect(renderEventNotificationText('rejected', ctx)).toContain('定員');
    const text = renderEventNotificationText('rejected', { ...ctx, examWithoutCapacityLimit:true });
    expect(text).not.toContain('定員');
    expect(text).toContain('教室');
  });
});
