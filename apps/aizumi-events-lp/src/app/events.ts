export type EventItem = {
  id: string
  title: string
  audience?: string
  status?: string
  period: string
  publishedAt: string
  newUntil?: string
  // この日（日本時間）を過ぎたら、一覧で「受付終了」と表示し、申込みにつながるリンクを出さない。
  endsOn?: string
  href?: string
  linkLabel?: string
  documentHref?: string
  external?: boolean
  description: string
}

export const events: EventItem[] = [
  {
    id: 'winter-2026',
    title: '冬期講習（個別指導）',
    status: 'ご案内中',
    period: '11月下旬〜1月末',
    publishedAt: '2026-12-04',
    endsOn: '2027-01-31',
    href: 'https://bestone-winter-2026-lp-rework.vercel.app/',
    linkLabel: '冬期講習のページを見る',
    external: true,
    description: '学年・目的・受講回数に合わせて考える、個別指導の冬期講習です。内容と授業料をご確認いただけます。',
  },
  {
    id: 'kisogaku-stepup-autumn-2026',
    title: '基礎学ステップアップ集中講座',
    audience: '中学3年生対象',
    period: '第I期 9/8〜10/3｜第II期 10/6〜10/31（予定）',
    publishedAt: '2026-09-02',
    endsOn: '2026-10-31',
    href: '/events/kisogaku-stepup-autumn-2026',
    description: '基礎学力テストに向けて、これまでの学習を整理し、次に取り組むことを明確にする講座です。',
  },
  {
    id: 'eiken-intensive-autumn-2026',
    title: '英検® 集中講座',
    period: '2026年9月1日〜10月2日',
    publishedAt: '2026-08-25',
    endsOn: '2026-10-02',
    description: '2026年秋の講座です。',
  },
].sort((left, right) => right.publishedAt.localeCompare(left.publishedAt))
