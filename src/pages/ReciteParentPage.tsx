import { useCallback, useEffect, useMemo, useState } from 'react'
import { PageHeader } from '../components/PageHeader'
import { Button } from '../ui'
import {
  commitReciteSession,
  fetchReciteActiveSession,
  fetchReciteHistory,
  fetchRecitePendingSessions,
} from '../hooks/useRecite'
import type {
  ReciteCard,
  ReciteCommitAnswer,
  ReciteDraft,
  ReciteHistoryCard,
  ReciteHistoryRecord,
  RecitePendingSession,
  ReciteSessionPayload,
} from '../hooks/useRecite'
import './ReciteParentPage.css'

interface ReciteParentPageProps {
  onBack: () => void
  /** 保存成功后刷新复习计划角标 */
  onSaved?: () => void
}

/** 一次保存按 30 张一批提交，服务端单请求最多 60 张 */
const COMMIT_CHUNK = 30

const RESULT_LABEL: Record<string, string> = {
  known: '会',
  unknown: '不会',
  correct: '拼写正确',
  skipped: '拼写跳过',
}

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六']

function formatDay(ts: number) {
  const date = new Date(ts)
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日 ${WEEKDAYS[date.getDay()]}`
}

/** 一周的日期区间，与背词任务配置页同一写法：11.9—11.15 */
function formatWeek(weekStart: number, weekEnd: number) {
  const a = new Date(weekStart)
  const b = new Date(weekEnd - 1)
  return (a.getMonth() + 1) + '.' + a.getDate() + '—' + (b.getMonth() + 1) + '.' + b.getDate()
}

interface RowCard {
  id?: string
  word: string
  cardType: string
  displayText?: string
  translation?: string
  result?: string
}

interface WordRow {
  key: string
  word: string
  translation: string
  meaning?: string
  spelling?: string
}

/** 同一个词的普通卡 / 拼写卡合并成一行，分别显示知意和拼写结果 */
function buildRows(cards: RowCard[], drafts: Map<string, ReciteDraft>): WordRow[] {
  const rows = new Map<string, WordRow>()
  for (const card of cards) {
    const row = rows.get(card.word) ?? {
      key: card.word,
      word: card.word,
      translation: card.translation || '',
    }
    const result = (card.id ? drafts.get(card.id)?.result : undefined) ?? card.result
    if (card.cardType === 'spelling') row.spelling = result
    else row.meaning = result
    if (!row.translation && card.translation) row.translation = card.translation
    rows.set(card.word, row)
  }
  return [...rows.values()]
}

function WordMarks({ row }: { row: WordRow }) {
  if (!row.meaning && !row.spelling) {
    return <i className="parent-recite__mark parent-recite__mark--pending">未判定</i>
  }
  return (
    <>
      {row.meaning && (
        <i className={'parent-recite__mark parent-recite__mark--' + row.meaning}>
          {RESULT_LABEL[row.meaning] || row.meaning}
        </i>
      )}
      {row.spelling && (
        <i className={'parent-recite__mark parent-recite__mark--' + row.spelling}>
          {RESULT_LABEL[row.spelling] || row.spelling}
        </i>
      )}
    </>
  )
}

/** 一次待保存会话摊平成「按词展示的行」+「要提交的答案」 */
interface PendingView {
  sessionId: string
  sessionIndex: number
  startedAt?: number
  pendingCount: number
  judgedCount: number
  missing: number
  rows: WordRow[]
  answers: ReciteCommitAnswer[]
}

function pendingView(payload: ReciteSessionPayload): PendingView | null {
  const session = payload.session
  if (!session) return null
  const cards: ReciteCard[] = payload.cards ?? []
  const draftMap = new Map((payload.drafts ?? []).map(draft => [draft.cardId, draft]))
  const pendingCards = cards.filter(card => card.status === 'pending')
  const answers: ReciteCommitAnswer[] = []
  for (const card of pendingCards) {
    const draft = draftMap.get(card.id)
    if (!draft) continue
    answers.push({
      cardId: card.id,
      result: draft.result,
      answer: draft.answer,
      attempts: draft.attempts,
      // 幂等键固定为会话 + 卡片，重复保存不会重复推进轮次
      requestId: 'recite|' + session.sessionId + '|' + card.id,
    })
  }
  return {
    sessionId: session.sessionId,
    sessionIndex: session.sessionIndex,
    startedAt: session.startedAt,
    pendingCount: pendingCards.length,
    judgedCount: answers.length,
    missing: pendingCards.length - answers.length,
    rows: buildRows(cards, draftMap),
    answers,
  }
}

export function ReciteParentPage({ onBack, onSaved }: ReciteParentPageProps) {
  const [active, setActive] = useState<ReciteSessionPayload | null>(null)
  const [pending, setPending] = useState<RecitePendingSession[]>([])
  const [records, setRecords] = useState<ReciteHistoryRecord[]>([])
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState('')
  const [savingId, setSavingId] = useState('')
  const [notice, setNotice] = useState('')
  /** 已保存记录默认折叠，点「展开」才展示 */
  const [recordsOpen, setRecordsOpen] = useState(false)

  const reload = useCallback(async () => {
    setLoading(true)
    setError('')
    try {
      const [session, history, stale] = await Promise.all([
        fetchReciteActiveSession(),
        fetchReciteHistory(20),
        fetchRecitePendingSessions(),
      ])
      setActive(session)
      setRecords(history.records || [])
      setPending(stale)
    } catch (loadError) {
      setError(loadError instanceof Error ? loadError.message : '读取背诵记录失败')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => { void reload() }, [reload])

  const current = useMemo(() => (active ? pendingView(active) : null), [active])
  /** 一张都没判定的会话＝未学习的任务，不算待保存 */
  const visibleCurrent = current && current.judgedCount > 0 ? current : null
  /** 跨周待保存：按周倒序（服务端已排好），同一次学习一条；一张都没判定的不显示 */
  const staleViews = useMemo(() => {
    const list: Array<{ week: RecitePendingSession; view: PendingView }> = []
    for (const item of pending) {
      const view = pendingView(item)
      if (view && view.judgedCount > 0) list.push({ week: item, view })
    }
    return list
  }, [pending])

  async function save(view: PendingView) {
    if (savingId || view.pendingCount === 0 || view.missing > 0) return
    setSavingId(view.sessionId)
    setError('')
    setNotice('')
    try {
      for (let start = 0; start < view.answers.length; start += COMMIT_CHUNK) {
        await commitReciteSession(view.sessionId, view.answers.slice(start, start + COMMIT_CHUNK))
      }
      setNotice('记录已保存，学习进度已更新。')
      onSaved?.()
      await reload()
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : '保存失败，请重试')
    } finally {
      setSavingId('')
    }
  }

  function historyRows(record: ReciteHistoryRecord): WordRow[] {
    return buildRows(record.cards as ReciteHistoryCard[], new Map())
  }

  return (
    <div className="page page--wide parent-recite">
      <PageHeader
        title="家长确认"
        subtitle="核对孩子背过的单词，保存后统一写入学习进度"
        actions={<Button onClick={onBack}>返回英语学习</Button>}
      />

      {loading ? (
        <p className="parent-recite__state">正在读取背诵记录…</p>
      ) : (
        <>
          {notice && <p className="callout callout--success">{notice}</p>}
          {error && <p className="callout callout--error">{error}</p>}

          <section className="card card--pad parent-recite__card">
            <div className="parent-recite__head">
              <div>
                <h2 className="parent-recite__title">待保存记录</h2>
                <p className="hint">
                  {visibleCurrent ? formatDay(visibleCurrent.startedAt || Date.now()) : '当前没有进行中的背诵'}
                </p>
              </div>
              {visibleCurrent && (
                <span className="parent-recite__count">
                  已判定 {visibleCurrent.judgedCount} / {visibleCurrent.pendingCount} 张
                </span>
              )}
            </div>

            {visibleCurrent ? (
              <>
                <ul className="parent-recite__words">
                  {visibleCurrent.rows.map(row => (
                    <li key={row.key} className="parent-recite__row">
                      <div className="parent-recite__word">
                        <b>{row.word}</b>
                        <span>{row.translation || '暂无中文含义'}</span>
                      </div>
                      <div className="parent-recite__marks"><WordMarks row={row} /></div>
                    </li>
                  ))}
                </ul>
                {visibleCurrent.missing > 0 && (
                  <p className="callout callout--warn">
                    还有 {visibleCurrent.missing} 张卡片没有判定，等孩子背完再保存。
                  </p>
                )}
                <div className="parent-recite__actions">
                  <Button
                    type="primary"
                    onClick={() => { void save(visibleCurrent) }}
                    disabled={visibleCurrent.pendingCount === 0 || visibleCurrent.missing > 0 || Boolean(savingId)}
                  >
                    {savingId === visibleCurrent.sessionId ? '保存中…' : '保存记录'}
                  </Button>
                  <span className="hint">保存后才会推进复习轮次、累计会 / 不会次数。</span>
                </div>
              </>
            ) : (
              <p className="empty empty--inline">还没有待保存的背诵记录。</p>
            )}
          </section>

          <section className="card card--pad parent-recite__card">
            <div className="parent-recite__head">
              <div>
                <h2 className="parent-recite__title">历史待保存</h2>
                <p className="hint">
                  上周及更早学过、但还没点保存的记录，最多回溯 8 周；保存后并入「已保存记录」。
                </p>
              </div>
            </div>

            {staleViews.length === 0 ? (
              <p className="empty empty--inline">没有跨周未保存的记录。</p>
            ) : (
              <div className="parent-recite__records">
                {staleViews.map(({ week, view }) => (
                  <article key={view.sessionId} className="parent-recite__record">
                    <header className="parent-recite__record-head">
                      <b>{formatWeek(week.weekStart, week.weekEnd)} · 第 {view.sessionIndex} 次</b>
                      <span>
                        {formatDay(view.startedAt || week.weekStart)} · 已判定 {view.judgedCount} / {view.pendingCount} 张
                      </span>
                    </header>
                    <ul className="parent-recite__words">
                      {view.rows.map(row => (
                        <li key={row.key} className="parent-recite__row">
                          <div className="parent-recite__word">
                            <b>{row.word}</b>
                            <span>{row.translation || '暂无中文含义'}</span>
                          </div>
                          <div className="parent-recite__marks"><WordMarks row={row} /></div>
                        </li>
                      ))}
                    </ul>
                    <div className="parent-recite__actions">
                      <Button
                        type="primary"
                        onClick={() => { void save(view) }}
                        disabled={view.pendingCount === 0 || view.missing > 0 || Boolean(savingId)}
                      >
                        {savingId === view.sessionId ? '保存中…' : '保存记录'}
                      </Button>
                      {view.missing > 0 && (
                        <span className="hint">还有 {view.missing} 张卡片没有判定，这一次暂时没法保存。</span>
                      )}
                    </div>
                  </article>
                ))}
              </div>
            )}
          </section>

          <section className="card card--pad parent-recite__card">
            <div className="parent-recite__head">
              <div>
                <h2 className="parent-recite__title">已保存记录</h2>
                <p className="hint">按保存时间倒序，最多显示最近 20 次 · 共 {records.length} 条</p>
              </div>
              {records.length > 0 && (
                <Button onClick={() => setRecordsOpen(open => !open)}>
                  {recordsOpen ? '收起' : '展开'}
                </Button>
              )}
            </div>

            {!recordsOpen ? null : records.length === 0 ? (
              <p className="empty empty--inline">还没有保存过背诵记录。</p>
            ) : (
              <div className="parent-recite__records">
                {records.map(record => {
                  const recordRows = historyRows(record)
                  return (
                    <article key={record.sessionId} className="parent-recite__record">
                      <header className="parent-recite__record-head">
                        <b>{formatDay(record.date)}</b>
                        <span>第 {record.sessionIndex} 次 · {record.cards.length} 张卡片</span>
                      </header>
                      <ul className="parent-recite__words">
                        {recordRows.map(row => (
                          <li key={row.key} className="parent-recite__row">
                            <div className="parent-recite__word">
                              <b>{row.word}</b>
                              <span>{row.translation || '暂无中文含义'}</span>
                            </div>
                            <div className="parent-recite__marks"><WordMarks row={row} /></div>
                          </li>
                        ))}
                      </ul>
                    </article>
                  )
                })}
              </div>
            )}
          </section>
        </>
      )}
    </div>
  )
}
