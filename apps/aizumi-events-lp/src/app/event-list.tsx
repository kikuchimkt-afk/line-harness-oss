'use client'

import { useEffect, useState } from 'react'
import type { EventItem } from './events'
import { getJstDateKey, NewBadge } from './new-badge'

// このページを作った日（日本時間）。これより前に終わった講座は、最初から「受付終了」で出す。
// 開いた人の端末の日付は、表示のあとで読みこんで反映する。
const BUILT_ON = '2026-12-04'

export function EventList({ items }: { items: EventItem[] }) {
  const [today, setToday] = useState(BUILT_ON)

  useEffect(() => {
    setToday(getJstDateKey())
  }, [])

  const isEnded = (event: EventItem) => Boolean(event.endsOn && event.endsOn < today)
  const ordered = [...items.filter((event) => !isEnded(event)), ...items.filter(isEnded)]

  return (
    <div className="eventGrid">
      {ordered.map((event) => {
        const ended = isEnded(event)
        const linkLabel = ended
          ? '講座の内容を見る'
          : event.linkLabel ?? (event.external ? '案内PDFを見る' : '講座の詳細を見る')
        // 終了した講座は、同じサイト内の紹介ページだけにつなぐ（申込みや案内PDFにはつながない）。
        const href = ended && event.external ? undefined : event.href

        return (
          <article
            className={ended ? 'eventCard eventCardEnded' : 'eventCard'}
            key={event.id}
          >
            <div className="eventMeta">
              {ended ? null : <NewBadge publishedAt={event.publishedAt} newUntil={event.newUntil} />}
              {ended ? (
                <span className="badge badgeEnded">受付終了</span>
              ) : event.status ? (
                <span className="badge badgeStatus">{event.status}</span>
              ) : null}
              {event.audience ? <span className="audience">{event.audience}</span> : null}
            </div>

            <h2>{event.title}</h2>
            <p className="eventDescription">
              {event.description}
              {ended ? 'お申込みの受付は終了しました。' : null}
            </p>

            <div className="eventPeriod">
              <span>ご案内期間</span>
              <strong>{event.period}</strong>
            </div>

            {href || (event.documentHref && !ended) ? (
            <div className="eventActions">
              {href ? (
                <a
                  className="eventLink"
                  href={href}
                  target={event.external ? '_blank' : undefined}
                  rel={event.external ? 'noreferrer' : undefined}
                  aria-label={`${event.title}：${linkLabel}`}
                >
                  {linkLabel}
                  <span className="eventArrow" aria-hidden="true">→</span>
                </a>
              ) : null}
              {event.documentHref && !ended ? (
                <a
                  className="eventPdfLink"
                  href={event.documentHref}
                  target="_blank"
                  rel="noreferrer"
                >
                  案内PDFを見る
                  <span aria-hidden="true">↗</span>
                </a>
              ) : null}
            </div>
            ) : null}
          </article>
        )
      })}
    </div>
  )
}
