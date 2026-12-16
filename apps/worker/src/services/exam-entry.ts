import { attachTagAndFireSideEffects } from './friend-tag-attach.js';

// One campaign per exam. Do not key attribution off an unqualified grade,
// a partial message match or a friend's first-touch ref_code.
const ACCOUNT = '0797696f-e377-4132-bb17-77bc1db29b0a';
const campaigns = [
  { ref: 'kanken-2026', label: '漢検', end: Date.parse('2026-12-30T00:00:00+09:00'),
    grades: ['10','9','8','7','6','5','4','3','準2','2'] },
  { ref: 'suken-2026', label: '数検', end: Date.parse('2027-01-06T00:00:00+09:00'),
    grades: ['かず・かたち','11','10','9','8','7','6','5','4','3','準2','2','準1'] },
];
type Exam = typeof campaigns[number];
const events = new Map<string, Exam>();
const keywords = new Map<string, Exam>();
for (const exam of campaigns) {
  for (const suffix of ['', '申込', '申込み', '申し込み', '日程', '料金', '検定料', '申込確認', '確認', 'キャンセル']) {
    keywords.set(exam.label + suffix, exam);
  }
  for (const grade of exam.grades) {
    const preschool = grade === 'かず・かたち';
    keywords.set(exam.label + grade + (preschool ? '' : '級'), exam);
    const slug = preschool ? 'kazu-katachi' : grade.replace('準', 'p') + 'kyu';
    events.set(exam.ref + '-' + slug, exam);
  }
}

export function examForEvent(account: string | null | undefined, eventId: string) {
  return account === ACCOUNT ? events.get(eventId) : undefined;
}

export function examForKeyword(account: string | null | undefined, rule: {
  match_type: string; keyword: string; line_account_id?: string | null;
}) {
  if (account !== ACCOUNT || rule.line_account_id !== account || rule.match_type !== 'exact') return;
  return keywords.get(rule.keyword);
}

export function examClosed(exam: Exam | undefined, now = Date.now()) {
  return !!exam && now >= exam.end;
}

// The native route already handles both follows and repeat visits. A matching
// chat reply or an authenticated form visit may skip the route altogether.
// Reuse the active route's own tag. Keep attribution independent from bookings.
export async function recordExamEntry(db: D1Database, friendId: string, exam: Exam) {
  try {
    const route = await db.prepare(`
      SELECT er.tag_id FROM entry_routes er
      JOIN scenarios s ON s.id = er.scenario_id
      JOIN friends f ON f.line_account_id = s.line_account_id
      WHERE er.ref_code = ? AND er.is_active = 1 AND er.tag_id IS NOT NULL
        AND s.line_account_id = ? AND f.id = ? AND f.is_following = 1
        AND NOT EXISTS (SELECT 1 FROM friend_tags ft WHERE ft.friend_id = f.id AND ft.tag_id = er.tag_id)
    `).bind(exam.ref, ACCOUNT, friendId).first<{tag_id: string}>();
    if (route?.tag_id) await attachTagAndFireSideEffects(db, friendId, route.tag_id);
  } catch {
    // A repeat visit or the booking POST can repair a failed tag write.
    console.error('[exam-entry] could not record campaign', exam.ref);
  }
}

// Keep timetable and history available after closing. Old grade buttons
// should no longer lead to an application form.
export function closedExamReply(exam: Exam, keyword: string, now = Date.now()) {
  if (!examClosed(exam, now) || /(日程|料金|検定料|確認|キャンセル)$/.test(keyword)) return;
  return {
    messageType: 'text',
    content: '2026年度の' + exam.label + 'のお申し込みは締め切りました。\n申込状況は「' + exam.label +
      '申込確認」と送ってご確認ください。変更・取り消しは教室へご連絡ください。',
  };
}
