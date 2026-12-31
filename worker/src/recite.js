/**
 * recite.js — 开始背单词的任务、会话和卡片领域服务。
 *
 * 任务词池是学习列表的快照；真正的复习排期仍由 review.js 和 list_words 负责。
 */
import { normalizeText } from './text.js'
import {
  DAY, applyReview, countOf, enrichItem, hasReviewKey, nextDueAt,
  pushMark, rememberReviewKey, startOfDay, startOfWeek,
} from './review.js'
import { progressRow, UPDATE_WORD_PROGRESS_SQL } from './study-lists.js'
import { recordStudyEvent } from './lists.js'

const MAX_SELECTIONS = 500
const CARD_TYPES = new Set(['meaning', 'spelling'])
/** 家长一次「确定」最多提交多少张卡片；前端按同一上限分批，避免单个请求查库过多 */
const MAX_COMMIT_ANSWERS = 60
/** 保存弹窗里单张卡片最多给单词加多少次（普通卡记知意 / 拼写卡记会拼，前端同一上限） */
const MAX_CARD_TIMES = 10
/** 主动推送的会话 id 前缀：靠它把「推送的一次」和普通次数区分开，不用改表结构 */
const PUSH_SESSION_PREFIX = 'recite-push-'
/** 一次推送最多选多少个单词 */
const MAX_PUSH_WORDS = 200
/** 每周学习次数上限，与 preview / planTask 的校验保持一致 */
const MAX_SESSION_COUNT = 31

function parseJson(value, fallback) {
  try {
    const parsed = JSON.parse(String(value ?? ''))
    return parsed ?? fallback
  } catch {
    return fallback
  }
}

function stableHash(value) {
  let hash = 2166136261
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index)
    hash = Math.imul(hash, 16777619)
  }
  return hash >>> 0
}

function taskRange(weekStart) {
  return { weekStart, weekEnd: weekStart + 7 * DAY }
}

/**
 * 解析配置目标周：不传默认本周；必须对齐到周一，且只能配置本周到 12 周后的任务。
 * 过去的周已经不能学习，预排太远没有实际意义。
 */
function resolveWeekStart(input, env, now) {
  const thisWeek = startOfWeek(now, env)
  if (input == null || input === '') return thisWeek
  const raw = Number(input)
  if (!Number.isFinite(raw) || !Number.isInteger(raw) || raw <= 0) {
    throw new Error('周开始时间无效')
  }
  if (startOfWeek(raw, env) !== raw) throw new Error('周开始时间必须对齐到周一')
  if (raw < thisWeek) throw new Error('不能配置过去的周')
  if (raw > thisWeek + 12 * 7 * DAY) throw new Error('最多预排 12 周后的任务')
  return raw
}

function sourceGroupOf(row) {
  return row.batch_key || ''
}

function rowSnapshot(row, sourceType, sourceLastAt = null, sourceGroup = '') {
  return {
    word: row.word,
    listId: row.list_id,
    listName: row.list_name || '',
    type: row.type === 'sentence' ? 'sentence' : 'word',
    displayText: row.display_text || '',
    translation: row.translation || '',
    sourceType,
    sourceGroup: sourceGroup || sourceGroupOf(row),
    sourceLastAt: sourceLastAt == null ? null : Number(sourceLastAt),
  }
}

/** recite_task_words 的行 → 与 preview 同形状的快照，供只改一次学习时原样保留其他行 */
function rowSnapshotFromRow(row) {
  return {
    word: row.word,
    listId: row.list_id,
    type: row.type,
    displayText: row.display_text || '',
    translation: row.translation || '',
    sourceType: row.source_type,
    sourceGroup: row.source_group || '',
    sourceLastAt: row.source_last_at == null ? null : Number(row.source_last_at),
  }
}

/** 计划词表的行 → 带拼写标记的快照：复制 / 删除某一次时重建词表用 */
function taskRowSnapshot(row) {
  return { ...rowSnapshotFromRow(row), spellingEnabled: Number(row.spelling_enabled) === 1 }
}

function taskWordResponse(row) {
  return {
    word: row.word,
    listId: row.list_id,
    position: Number(row.position),
    type: row.type,
    displayText: row.display_text || undefined,
    translation: row.translation || undefined,
    sourceType: row.source_type,
    sourceGroup: row.source_group || undefined,
    sourceLastAt: row.source_last_at == null ? undefined : Number(row.source_last_at),
    spellingEnabled: Number(row.spelling_enabled) === 1,
  }
}

function cardResponse(row, includeAnswer = false) {
  const card = {
    id: row.id,
    position: Number(row.position),
    word: row.word,
    listId: row.list_id,
    cardType: row.card_type,
    displayText: row.display_text || undefined,
    translation: row.translation || undefined,
    status: row.status,
    result: row.result || undefined,
    attempts: Number(row.attempts || 0),
  }
  // 是单词还是句子：前端靠它决定卡片默认语速（句子 0.5 倍速、单词正常速），
  // 不能靠 display_text 猜——单词卡的 display_text 也是单词本身
  if (row.word_type === 'word' || row.word_type === 'sentence') card.type = row.word_type
  if (includeAnswer && row.card_type === 'spelling') card.answer = row.answer || row.word
  return card
}

function summaryFromRows(session, cards) {
  return {
    sessionId: session.id,
    sessionIndex: Number(session.session_index),
    status: session.status,
    startedAt: session.started_at == null ? undefined : Number(session.started_at),
    cursor: Number(session.cursor),
    cardCount: Number(session.card_count),
    completedCount: Number(session.completed_count),
    completedCards: cards.filter(card => card.status === 'answered').length,
    knownCount: cards.filter(card => card.result === 'known').length,
    unknownCount: cards.filter(card => card.result === 'unknown').length,
    spellingCorrect: cards.filter(card => card.result === 'correct').length,
    spellingSkipped: cards.filter(card => card.result === 'skipped').length,
  }
}

function createTaskId() {
  return 'recite-task-' + crypto.randomUUID()
}

function createSessionId() {
  return 'recite-session-' + crypto.randomUUID()
}

function createPushSessionId() {
  return PUSH_SESSION_PREFIX + crypto.randomUUID()
}

function isPushedSession(session) {
  return String(session?.id || '').startsWith(PUSH_SESSION_PREFIX)
}

function createCardId() {
  return 'recite-card-' + crypto.randomUUID()
}

async function loadWordRow(db, listId, word) {
  return await db.first(
    'SELECT w.*, l.name AS list_name FROM list_words w JOIN lists l ON l.id = w.list_id WHERE w.list_id = ? AND w.word = ?',
    String(listId), normalizeText(word),
  )
}

async function loadRowsByWord(db, word) {
  return await db.all(
    'SELECT w.*, l.name AS list_name FROM list_words w JOIN lists l ON l.id = w.list_id WHERE w.word = ? ORDER BY w.list_id, w.position',
    normalizeText(word),
  )
}

async function achievementCandidates(db) {
  return await db.all(
    `SELECT e.word_key AS word, MAX(e.occurred_at) AS last_at,
      (SELECT e2.source_ids_json FROM learning_events e2
       WHERE e2.word_key = e.word_key AND e2.deleted_at IS NULL
       ORDER BY e2.occurred_at DESC, e2.created_at DESC LIMIT 1) AS source_ids_json
     FROM learning_events e
     WHERE e.deleted_at IS NULL AND e.action IN ('done', 'again', 'spelling', 'reading', 'meaning')
     GROUP BY e.word_key
     ORDER BY last_at ASC, word ASC`,
  )
}

async function chooseCandidateRow(db, candidate) {
  const rows = await loadRowsByWord(db, candidate.word)
  if (rows.length === 0) return null
  const preferred = parseJson(candidate.source_ids_json, [])
  for (const listId of preferred) {
    const match = rows.find(row => row.list_id === String(listId))
    if (match) return match
  }
  return rows[0]
}

function previewResponse({ weekStart, perSessionCount, sessionCount, selected, ignored, autoFilled }) {
  const capacity = perSessionCount * sessionCount
  return {
    weekStart,
    weekEnd: weekStart + 7 * DAY,
    perSessionCount,
    sessionCount,
    capacity,
    selectedCount: selected.length,
    ignoredCount: ignored.length,
    autoFilledCount: autoFilled.length,
    gap: Math.max(0, capacity - selected.length - autoFilled.length),
    words: selected.map((item, index) => ({ ...item, position: index })),
    ignored: ignored.map((item, index) => ({ ...item, position: index })),
    autoFilled: autoFilled.map((item, index) => ({ ...item, position: selected.length + index })),
  }
}

export function createReciteStore(db) {
  async function getTask(weekStart) {
    const task = await db.first('SELECT * FROM recite_tasks WHERE week_start = ?', Number(weekStart))
    if (!task) return null
    const words = await db.all(
      'SELECT * FROM recite_task_words WHERE task_id = ? ORDER BY position, word', task.id,
    )
    return { task, words }
  }

  /**
   * 批量取一组任务的附属数据（会话、卡片词序、判定是否齐全、已完成次数），固定只打 4 条查询。
   * 配置页一次要展示十几周，逐周、逐会话地查会退化成上百条串行 SQL，这是进页面慢的主因。
   */
  async function loadTaskExtras(tasks) {
    const extras = new Map()
    const ids = tasks.map(task => task.id)
    if (ids.length === 0) return extras
    const slots = ids.map(() => '?').join(', ')
    const [sessions, cards, judged, completed] = await Promise.all([
      db.all(
        `SELECT id, task_id, session_index, status FROM recite_sessions
         WHERE task_id IN (${slots}) ORDER BY task_id, session_index`,
        ...ids,
      ),
      db.all(
        `SELECT s.id AS session_id, s.task_id AS task_id, s.session_index AS session_index,
           c.word AS word, c.position AS position, c.card_type AS card_type
         FROM recite_cards c JOIN recite_sessions s ON s.id = c.session_id
         WHERE s.task_id IN (${slots}) ORDER BY s.task_id, s.session_index, c.position`,
        ...ids,
      ),
      // 每张卡都判过了（草稿齐了）就是「学完待保存」：没有卡片的会话也算判完，跟 sessionJudged 一致
      db.all(
        `SELECT c.session_id AS session_id,
           SUM(CASE WHEN c.status = 'pending' THEN 1 ELSE 0 END) AS pending,
           SUM(CASE WHEN c.status = 'pending' AND d.card_id IS NOT NULL THEN 1 ELSE 0 END) AS drafted
         FROM recite_cards c
         JOIN recite_sessions s ON s.id = c.session_id
         LEFT JOIN recite_card_drafts d ON d.card_id = c.id AND d.session_id = c.session_id
         WHERE s.task_id IN (${slots}) GROUP BY c.session_id`,
        ...ids,
      ),
      db.all(
        `SELECT task_id AS task_id, COUNT(*) AS total FROM recite_sessions
         WHERE status = 'completed' AND task_id IN (${slots}) GROUP BY task_id`,
        ...ids,
      ),
    ])
    const judgedBy = new Map()
    for (const row of judged) {
      judgedBy.set(row.session_id, Number(row.pending || 0) === Number(row.drafted || 0))
    }
    for (const id of ids) extras.set(id, { sessions: [], cardRows: [], completed: 0 })
    for (const row of sessions) {
      extras.get(row.task_id)?.sessions.push({
        id: row.id,
        index: Number(row.session_index),
        status: row.status,
        judged: judgedBy.get(row.id) ?? true,
      })
    }
    for (const row of cards) {
      extras.get(row.task_id)?.cardRows.push({
        sessionId: row.session_id,
        index: Number(row.session_index),
        word: row.word,
        position: Number(row.position),
        cardType: row.card_type,
      })
    }
    for (const row of completed) {
      const extra = extras.get(row.task_id)
      if (extra) extra.completed = Number(row.total || 0)
    }
    return extras
  }

  /**
   * 任务响应：附上已完成会话数与进行中的会话序号，供学习页显示 X/Y 进度。
   * 每次学习的单词出现顺序（wordOrder，下标 = 第几次 - 1）：已经有卡片（已完成 / 学习中）
   * 按实际卡片位置，还没开始的次数用与 startSession 同一套 hash 排序预测。
   */
  function buildTaskPayload(task, words, extra) {
    const per = Math.max(1, Number(task.per_session_count))
    const total = Math.max(1, Number(task.session_count))
    const order = Array.from({ length: total }, () => [])
    const seen = Array.from({ length: total }, () => new Set())
    const rowsBySession = new Map()
    for (const row of extra?.cardRows ?? []) {
      const index = row.index - 1
      if (index >= 0 && index < total && !seen[index].has(row.word)) {
        seen[index].add(row.word)
        order[index].push(row.word)
      }
      const list = rowsBySession.get(row.sessionId) ?? []
      list.push(row)
      rowsBySession.set(row.sessionId, list)
    }
    for (let index = 0; index < total; index++) {
      if (order[index].length > 0) continue
      const cards = []
      for (const item of words.slice(index * per, (index + 1) * per)) {
        cards.push({
          word: item.word,
          cardType: 'meaning',
          orderKey: stableHash(task.id + '|' + (index + 1) + '|' + item.word + '|meaning'),
        })
        if (Number(item.spelling_enabled) === 1 && item.type === 'word' && item.translation) {
          cards.push({
            word: item.word,
            cardType: 'spelling',
            orderKey: stableHash(task.id + '|' + (index + 1) + '|' + item.word + '|spelling'),
          })
        }
      }
      const picked = new Set()
      for (const card of orderSessionCards(cards)) {
        if (picked.has(card.word)) continue
        picked.add(card.word)
        order[index].push(card.word)
      }
    }
    // 学完但家长还没点保存的那一次不算「进行中」：孩子可以直接开始下一次
    let activeIndex = null
    for (const session of extra?.sessions ?? []) {
      if (session.status !== 'active') continue
      if (session.judged) continue
      activeIndex = session.index
      break
    }
    // 每一次学习的实际状态（推送的那一次在计划词表之外，单词要从卡片里取）
    const sessions = (extra?.sessions ?? []).map(session => {
      const pushed = isPushedSession(session)
      const item = { index: session.index, status: session.status, pushed }
      if (pushed) {
        const wordsInSession = []
        const spellingWords = []
        for (const row of rowsBySession.get(session.id) ?? []) {
          if (!wordsInSession.includes(row.word)) wordsInSession.push(row.word)
          if (row.cardType === 'spelling' && !spellingWords.includes(row.word)) spellingWords.push(row.word)
        }
        item.words = wordsInSession
        item.spellingWords = spellingWords
      }
      // 学完待保存：判定都在草稿里，只差家长点保存
      if (session.status === 'active') item.judged = session.judged
      return item
    })
    return {
      id: task.id,
      weekStart: Number(task.week_start),
      weekEnd: Number(task.week_end),
      perSessionCount: Number(task.per_session_count),
      sessionCount: Number(task.session_count),
      capacity: Number(task.capacity),
      configVersion: Number(task.config_version),
      status: task.status,
      completedSessions: Number(extra?.completed || 0),
      activeSessionIndex: activeIndex,
      words: words.map(taskWordResponse),
      wordOrder: order,
      sessions,
    }
  }

  /** 单个任务的响应：取一次附属数据再组装，shape 与批量版完全一致 */
  async function taskPayload(current) {
    if (!current) return null
    const extras = await loadTaskExtras([current.task])
    return buildTaskPayload(current.task, current.words || [], extras.get(current.task.id))
  }

  async function currentTask(env, now = Date.now()) {
    return await getTask(startOfWeek(now, env))
  }

  /**
   * 这次学习是不是「学完待保存」：每张还没落库的卡片都判过了（有草稿），只差家长点保存。
   * 这样的会话不再占用「进行中」——孩子可以继续学下一次，家长仍能回来保存这次的判定。
   */
  async function sessionJudged(sessionId) {
    const counts = await db.first(
      `SELECT
        (SELECT COUNT(*) FROM recite_cards WHERE session_id = ? AND status = 'pending') AS pending,
        (SELECT COUNT(*) FROM recite_cards c
          JOIN recite_card_drafts d ON d.card_id = c.id AND d.session_id = c.session_id
          WHERE c.session_id = ? AND c.status = 'pending') AS drafted`,
      sessionId, sessionId,
    )
    return Number(counts?.pending || 0) === Number(counts?.drafted || 0)
  }

  /**
   * 列出任务：背词配置页按周区间取齐，学习页月历也要标出当月已配置的周。
   * 传 from / to（周一 0 点毫秒，含两端）只取这段周区间，历史周不再跟着一起读；
   * 不传时保持全量，兼容老调用。
   */
  async function listTasks({ from, to } = {}) {
    const start = Number(from)
    const end = Number(to)
    const tasks = Number.isFinite(start) && Number.isFinite(end)
      ? await db.all(
        'SELECT * FROM recite_tasks WHERE week_start >= ? AND week_start <= ? ORDER BY week_start',
        start, end,
      )
      : await db.all('SELECT * FROM recite_tasks ORDER BY week_start')
    if (tasks.length === 0) return []
    const words = await db.all(
      `SELECT * FROM recite_task_words WHERE task_id IN (${tasks.map(() => '?').join(', ')})
       ORDER BY task_id, position, word`,
      ...tasks.map(task => task.id),
    )
    const wordsByTask = new Map()
    for (const row of words) {
      const list = wordsByTask.get(row.task_id) ?? []
      list.push(row)
      wordsByTask.set(row.task_id, list)
    }
    const extras = await loadTaskExtras(tasks)
    return tasks.map(task => buildTaskPayload(task, wordsByTask.get(task.id) ?? [], extras.get(task.id)))
  }

  async function preview({ env, now = Date.now(), weekStart, perSessionCount, sessionCount, selections, excludeWords }) {
    const per = Number(perSessionCount)
    const sessions = Number(sessionCount)
    if (!Number.isInteger(per) || per < 1 || per > 200) throw new Error('每次学习单词数必须是 1 到 200')
    if (!Number.isInteger(sessions) || sessions < 1 || sessions > 31) throw new Error('本周学习次数必须是 1 到 31')
    if (!Array.isArray(selections) || selections.length > MAX_SELECTIONS) throw new Error('选词数量无效')

    const selected = []
    const seen = new Set()
    const invalid = []
    for (const selection of selections) {
      const listId = String(selection?.listId ?? '').trim()
      const word = normalizeText(selection?.word)
      if (!listId || !word || seen.has(word)) continue
      const row = await loadWordRow(db, listId, word)
      if (!row) {
        invalid.push({ word, listId })
        continue
      }
      seen.add(word)
      selected.push(rowSnapshot(row, 'selected', null, String(selection?.sourceGroup || '')))
    }

    const capacity = per * sessions
    const kept = selected.slice(0, capacity)
    const ignored = selected.slice(capacity)
    // 改单行时把其他次数已用的词排掉，自动填充不会掏出重复词
    const excluded = new Set((Array.isArray(excludeWords) ? excludeWords : []).map(normalizeText).filter(Boolean))
    const autoFilled = []
    if (kept.length < capacity) {
      for (const candidate of await achievementCandidates(db)) {
        if (kept.length + autoFilled.length >= capacity) break
        const word = normalizeText(candidate.word)
        if (!word || seen.has(word) || excluded.has(word)) continue
        const row = await chooseCandidateRow(db, candidate)
        if (!row) continue
        seen.add(word)
        autoFilled.push(rowSnapshot(row, 'achievement', candidate.last_at))
      }
    }
    const range = taskRange(resolveWeekStart(weekStart, env, now))
    return {
      ...previewResponse({
        ...range, weekStart: range.weekStart, perSessionCount: per,
        sessionCount: sessions, selected: kept, ignored, autoFilled,
      }),
      invalid,
    }
  }

  async function saveTask({ env, now = Date.now(), weekStart, perSessionCount, sessionCount, selections, excludeWords, spellingWords }) {
    const previewData = await preview({ env, now, weekStart, perSessionCount, sessionCount, selections, excludeWords })
    const existing = await getTask(previewData.weekStart)
    if (existing) {
      const session = await db.first(
        "SELECT 1 FROM recite_sessions WHERE task_id = ? AND status IN ('active', 'completed') LIMIT 1",
        existing.task.id,
      )
      if (session) {
        const error = new Error('本周任务已经开始，不能静默修改已学习内容')
        error.code = 'TASK_STARTED'
        throw error
      }
    }
    const taskId = existing?.task.id || createTaskId()
    const version = Number(existing?.task.config_version || 0) + 1
    const spelling = new Set((Array.isArray(spellingWords) ? spellingWords : []).map(normalizeText).filter(Boolean))
    const words = [...previewData.words, ...previewData.autoFilled].map((item, position) => ({
      ...item,
      position,
      spellingEnabled: spelling.has(item.word) && item.type === 'word' && Boolean(item.translation),
    }))
    const statements = []
    if (existing) statements.push(['DELETE FROM recite_tasks WHERE id = ?', taskId])
    statements.push([
      `INSERT INTO recite_tasks
        (id, week_start, week_end, per_session_count, session_count, capacity, config_version, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?)`,
      taskId, previewData.weekStart, previewData.weekEnd, previewData.perSessionCount,
      previewData.sessionCount, previewData.capacity, version, Number(existing?.task.created_at || now), now,
    ])
    for (const item of words) {
      statements.push([
        `INSERT INTO recite_task_words
          (task_id, word, list_id, position, type, display_text, translation, source_type, source_group, source_last_at, spelling_enabled)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        taskId, item.word, item.listId, item.position, item.type, item.displayText || null,
        item.translation || null, item.sourceType, item.sourceGroup || null, item.sourceLastAt,
        item.spellingEnabled ? 1 : 0,
      ])
    }
    await db.batch(statements)
    const saved = await getTask(previewData.weekStart)
    return {
      task: await taskPayload(saved),
      ignored: previewData.ignored,
      invalid: previewData.invalid,
      gap: previewData.gap,
    }
  }

  /**
   * 只配置一周的任务框架（每次单词数 / 每周学习次数），不选单词：
   * 配置页右上角的「配置周任务」用它先把下一周建出来，单词留给每一行各自点开配置。
   * 这一周已经有任务时只改框架，已选好的单词原样保留。
   */
  async function planTask({ env, now = Date.now(), weekStart, perSessionCount, sessionCount }) {
    const per = Number(perSessionCount)
    const sessions = Number(sessionCount)
    if (!Number.isInteger(per) || per < 1 || per > 200) throw new Error('每次学习单词数必须是 1 到 200')
    if (!Number.isInteger(sessions) || sessions < 1 || sessions > 31) throw new Error('本周学习次数必须是 1 到 31')
    const range = taskRange(resolveWeekStart(weekStart, env, now))
    const existing = await getTask(range.weekStart)
    if (existing) {
      const session = await db.first(
        "SELECT 1 FROM recite_sessions WHERE task_id = ? AND status IN ('active', 'completed') LIMIT 1",
        existing.task.id,
      )
      if (session) {
        const error = new Error('这一周的任务已经开始，不能修改每次词数和次数')
        error.code = 'TASK_STARTED'
        throw error
      }
      await db.run(
        'UPDATE recite_tasks SET per_session_count = ?, session_count = ?, capacity = ?, config_version = ?, updated_at = ? WHERE id = ?',
        per, sessions, per * sessions, Number(existing.task.config_version || 0) + 1, now, existing.task.id,
      )
    } else {
      await db.run(
        `INSERT INTO recite_tasks
          (id, week_start, week_end, per_session_count, session_count, capacity, config_version, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, 1, 'active', ?, ?)`,
        createTaskId(), range.weekStart, range.weekEnd, per, sessions, per * sessions, now, now,
      )
    }
    return { task: await taskPayload(await getTask(range.weekStart)) }
  }

  /**
   * 删除一整周还没开始的任务：只要建过会话（含主动推送、学完待保存）就不让删，
   * 避免把已学记录和课堂录音的归属一起删掉。删掉后这一周回到「还没配置」，可以重新选词。
   */
  async function deleteTask({ env, now = Date.now(), weekStart }) {
    const week = resolveWeekStart(weekStart, env, now)
    const existing = await getTask(week)
    if (!existing) throw new Error('这一周还没有背词任务')
    const session = await db.first(
      'SELECT 1 FROM recite_sessions WHERE task_id = ? LIMIT 1', existing.task.id,
    )
    if (session) {
      const error = new Error('这一周的任务已经开始，不能删除')
      error.code = 'TASK_STARTED'
      throw error
    }
    // 显式删词表，不依赖外键级联在测试 shim 上的行为
    await db.batch([
      ['DELETE FROM recite_task_words WHERE task_id = ?', existing.task.id],
      ['DELETE FROM recite_tasks WHERE id = ?', existing.task.id],
    ])
    return { weekStart: week, deleted: true }
  }

  /**
   * 只改某一次学习的单词：整周任务已经开始时，没开始或正在学习中的次数仍然可以换词。
   * 只替换这一行（按任务的每次词数切分），其他次数原样保留；同一周里一个词可以在
   * 多次学习里重复选（自动填充仍优先避开其他次数已用的词，显式选中的照样保留）。
   * 改的是学习中那一次时，把这次会话连同草稿和卡片一起删掉，需要重新学。
   */
  async function saveSessionWords({ env, now = Date.now(), weekStart, session, selections, spellingWords }) {
    const week = resolveWeekStart(weekStart, env, now)
    const existing = await getTask(week)
    if (!existing) throw new Error('这一周还没有背词任务')
    const task = existing.task
    const per = Math.max(1, Number(task.per_session_count))
    const sessions = Math.max(1, Number(task.session_count))
    const index = Number(session)
    if (!Number.isInteger(index) || index < 1 || index > sessions) throw new Error('第几次学习无效')
    const progress = await db.first(
      `SELECT (SELECT COUNT(*) FROM recite_sessions WHERE task_id = ? AND status = 'completed') AS completed`,
      task.id,
    )
    const locked = message => {
      const error = new Error(message)
      error.code = 'SESSION_STARTED'
      return error
    }
    if (index <= Number(progress?.completed || 0)) throw locked('这一次已经学过了，不能再改单词')
    const activeSession = await db.first(
      "SELECT id FROM recite_sessions WHERE task_id = ? AND session_index = ? AND status = 'active'",
      task.id, index,
    )
    // 学完待保存的那一次不能换词：换词会连同草稿一起作废，先把这次的判定保存掉
    if (activeSession && await sessionJudged(activeSession.id)) {
      throw locked('这一次已经学完，等家长保存后再改单词')
    }
    // 正在学习中的那一次也能改词：这次会话（含草稿与卡片）会整体作废，单词需要重新学
    const start = (index - 1) * per
    const others = [...existing.words.slice(0, start), ...existing.words.slice(start + per)]
    const otherKeys = new Set(others.map(item => item.word))
    const previewData = await preview({
      env, now, weekStart: week, perSessionCount: per, sessionCount: 1, selections,
      excludeWords: [...otherKeys],
    })
    const row = [...previewData.words, ...previewData.autoFilled]
    const merged = [
      ...others.slice(0, start).map(rowSnapshotFromRow),
      ...row,
      ...others.slice(start).map(rowSnapshotFromRow),
    ]
    const spelling = new Set((Array.isArray(spellingWords) ? spellingWords : []).map(normalizeText).filter(Boolean))
    const statements = []
    if (activeSession) {
      // 先删子表再删会话本身
      statements.push(['DELETE FROM recite_card_drafts WHERE session_id = ?', activeSession.id])
      statements.push(['DELETE FROM recite_cards WHERE session_id = ?', activeSession.id])
      statements.push(['DELETE FROM recite_sessions WHERE id = ?', activeSession.id])
    }
    statements.push(['DELETE FROM recite_task_words WHERE task_id = ?', task.id])
    merged.forEach((item, position) => {
      statements.push([
        `INSERT INTO recite_task_words
          (task_id, word, list_id, position, type, display_text, translation, source_type, source_group, source_last_at, spelling_enabled)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        task.id, item.word, item.listId, position, item.type, item.displayText || null,
        item.translation || null, item.sourceType, item.sourceGroup || null, item.sourceLastAt,
        spelling.has(item.word) && item.type === 'word' && Boolean(item.translation) ? 1 : 0,
      ])
    })
    statements.push([
      'UPDATE recite_tasks SET config_version = ?, updated_at = ? WHERE id = ?',
      Number(task.config_version || 0) + 1, now, task.id,
    ])
    await db.batch(statements)
    return {
      task: await taskPayload(await getTask(week)),
      ignored: [],
      invalid: previewData.invalid,
      gap: previewData.gap,
      /** 是否把这次学习中的会话作废了（前端据此提示需要重新学） */
      resetSession: Boolean(activeSession),
    }
  }

  /**
   * 把某一次学习的单词复制到新增的一次：本周次数 +1，新的一次排在最后。
   * 已完成的、学习中的、还没开始的次数都能复制；主动推送的那一次不占计划词表，
   * 单词从会话卡片还原。复制只改配置，不动已有的会话和判定。
   */
  async function copySession({ env, now = Date.now(), weekStart, session }) {
    const week = resolveWeekStart(weekStart, env, now)
    const existing = await getTask(week)
    if (!existing) throw new Error('这一周还没有背词任务')
    const task = existing.task
    const per = Math.max(1, Number(task.per_session_count))
    const sessions = Math.max(1, Number(task.session_count))
    const index = Number(session)
    if (!Number.isInteger(index) || index < 1 || index > sessions) throw new Error('第几次学习无效')
    if (sessions >= MAX_SESSION_COUNT) throw new Error('本周学习次数已达上限 ' + MAX_SESSION_COUNT + ' 次，不能再复制')

    // 与 startSession 同一套取词口径：计划里的每一次按每次词数切分，摊平后顺序不变
    const slices = Array.from({ length: sessions }, (_, slot) => (
      existing.words.slice(slot * per, (slot + 1) * per).map(taskRowSnapshot)
    ))
    let copied = slices[index - 1]
    const source = await db.first(
      'SELECT id FROM recite_sessions WHERE task_id = ? AND session_index = ?',
      task.id, index,
    )
    if (source && isPushedSession(source)) {
      const cards = await db.all(
        'SELECT * FROM recite_cards WHERE session_id = ? ORDER BY position', source.id,
      )
      const spelling = new Set(cards.filter(card => card.card_type === 'spelling').map(card => card.word))
      const seen = new Set()
      copied = []
      for (const card of cards) {
        if (seen.has(card.word)) continue
        seen.add(card.word)
        const row = await loadWordRow(db, card.list_id, card.word)
        const translation = card.translation || row?.translation || ''
        copied.push({
          word: card.word,
          listId: card.list_id,
          type: row?.type === 'sentence' ? 'sentence' : 'word',
          displayText: card.display_text || row?.display_text || '',
          translation,
          sourceType: 'selected',
          sourceGroup: '',
          sourceLastAt: null,
          spellingEnabled: spelling.has(card.word) && Boolean(translation),
        })
      }
    }
    if (!copied || copied.length === 0) throw new Error('这一次还没有选单词，没法复制')

    const nextSessions = sessions + 1
    const merged = [...slices.flat(), ...copied]
    const statements = [['DELETE FROM recite_task_words WHERE task_id = ?', task.id]]
    merged.forEach((item, position) => {
      statements.push([
        `INSERT INTO recite_task_words
          (task_id, word, list_id, position, type, display_text, translation, source_type, source_group, source_last_at, spelling_enabled)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        task.id, item.word, item.listId, position, item.type, item.displayText || null,
        item.translation || null, item.sourceType, item.sourceGroup || null, item.sourceLastAt,
        item.spellingEnabled ? 1 : 0,
      ])
    })
    statements.push([
      'UPDATE recite_tasks SET session_count = ?, capacity = ?, config_version = ?, updated_at = ? WHERE id = ?',
      nextSessions, per * nextSessions, Number(task.config_version || 0) + 1, now, task.id,
    ])
    await db.batch(statements)
    return {
      task: await taskPayload(await getTask(week)),
      copiedFrom: index,
      sessionIndex: nextSessions,
      count: copied.length,
    }
  }

  /**
   * 删除还没开始的一次学习（复制出来的次数通常就排在最后）：本周次数 -1，单词一起删掉。
   * 只能删还没建过会话的次数，而且它后面的次数也都还没开始——否则已有记录会错位。
   */
  async function deleteSession({ env, now = Date.now(), weekStart, session }) {
    const week = resolveWeekStart(weekStart, env, now)
    const existing = await getTask(week)
    if (!existing) throw new Error('这一周还没有背词任务')
    const task = existing.task
    const per = Math.max(1, Number(task.per_session_count))
    const sessions = Math.max(1, Number(task.session_count))
    const index = Number(session)
    if (!Number.isInteger(index) || index < 1 || index > sessions) throw new Error('第几次学习无效')
    if (sessions <= 1) throw new Error('至少要保留一次学习')
    const started = await db.first(
      'SELECT session_index FROM recite_sessions WHERE task_id = ? AND session_index >= ? LIMIT 1',
      task.id, index,
    )
    if (started) throw new Error('这一次或后面几次已经开始学习，不能删除')

    const slices = Array.from({ length: sessions }, (_, slot) => (
      existing.words.slice(slot * per, (slot + 1) * per).map(taskRowSnapshot)
    ))
    const merged = slices.filter((_, slot) => slot !== index - 1).flat()
    const nextSessions = sessions - 1
    const statements = [['DELETE FROM recite_task_words WHERE task_id = ?', task.id]]
    merged.forEach((item, position) => {
      statements.push([
        `INSERT INTO recite_task_words
          (task_id, word, list_id, position, type, display_text, translation, source_type, source_group, source_last_at, spelling_enabled)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        task.id, item.word, item.listId, position, item.type, item.displayText || null,
        item.translation || null, item.sourceType, item.sourceGroup || null, item.sourceLastAt,
        item.spellingEnabled ? 1 : 0,
      ])
    })
    statements.push([
      'UPDATE recite_tasks SET session_count = ?, capacity = ?, config_version = ?, updated_at = ? WHERE id = ?',
      nextSessions, per * nextSessions, Number(task.config_version || 0) + 1, now, task.id,
    ])
    await db.batch(statements)
    return {
      task: await taskPayload(await getTask(week)),
      removed: index,
      sessionCount: nextSessions,
    }
  }

  async function startSession(app, env, now = Date.now()) {
    const current = await currentTask(env, now)
    if (!current) return { task: null, session: null, empty: true }
    const actives = await db.all(
      "SELECT * FROM recite_sessions WHERE task_id = ? AND status = 'active' ORDER BY session_index",
      current.task.id,
    )
    for (const active of actives) {
      // 学完但还没点保存的那一次留待家长保存，不拦着孩子学下一次
      if (await sessionJudged(active.id)) continue
      return await hydrateSession(current.task, active)
    }
    // 下一个要学的是 1..本周次数 里第一条还没建过会话的次数：
    // 推送出来的会话序号不一定是按顺序完成的，用「已完成条数 + 1」会撞号。
    const usedRows = await db.all(
      'SELECT session_index FROM recite_sessions WHERE task_id = ? ORDER BY session_index', current.task.id,
    )
    const used = new Set(usedRows.map(row => Number(row.session_index)))
    let nextIndex = 1
    while (nextIndex <= Number(current.task.session_count) && used.has(nextIndex)) nextIndex++
    if (nextIndex > Number(current.task.session_count)) {
      return { task: await taskPayload(current), session: null, complete: true }
    }
    const per = Number(current.task.per_session_count)
    const candidates = current.words.slice((nextIndex - 1) * per, nextIndex * per)
    const available = []
    for (const candidate of candidates) {
      const row = await loadWordRow(db, candidate.list_id, candidate.word)
      if (row) available.push({ candidate, row })
    }
    if (available.length === 0) return { task: await taskPayload(current), session: null, empty: true }
    await ensureStarted(app, available.map(item => item.row), now)

    const cards = buildSessionCards({
      taskId: current.task.id,
      sessionIndex: nextIndex,
      items: available.map(({ candidate, row }) => ({
        word: candidate.word,
        listId: candidate.list_id,
        displayText: candidate.display_text || row.display_text,
        translation: candidate.translation || row.translation,
        type: row.type,
        spellingEnabled: Number(candidate.spelling_enabled) === 1,
      })),
    })
    const sessionId = createSessionId()
    const statements = [[
      `INSERT INTO recite_sessions
        (id, task_id, session_index, status, cursor, card_count, completed_count, started_at, created_at, updated_at)
       VALUES (?, ?, ?, 'active', 0, ?, 0, ?, ?, ?)`,
      sessionId, current.task.id, nextIndex, cards.length, now, now, now,
    ]]
    cards.forEach((card, position) => statements.push([
      `INSERT INTO recite_cards
        (id, session_id, position, word, list_id, card_type, display_text, translation, answer, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
      createCardId(), sessionId, position, card.word, card.listId, card.cardType,
      card.displayText || null, card.translation || null, card.answer,
    ]))
    await db.batch(statements)
    const session = await db.first('SELECT * FROM recite_sessions WHERE id = ?', sessionId)
    return await hydrateSession(current.task, session)
  }

  /**
   * 主动推送一批单词：没有进行中的会话才能推。
   * 推送会在本周新增一条「次数」（session_count + 1）并直接建好这一次的会话（学习中）；
   * 这批词只存在这一次会话的卡片里，不掺进原来计划的单词表。
   */
  async function pushSession(app, { env, now = Date.now(), weekStart, selections, spellingWords }) {
    const week = resolveWeekStart(weekStart, env, now)
    const existing = await getTask(week)
    if (!existing) throw new Error('这一周还没有背词任务')
    const task = existing.task
    const actives = await db.all(
      "SELECT id FROM recite_sessions WHERE task_id = ? AND status = 'active' ORDER BY session_index",
      task.id,
    )
    for (const row of actives) {
      // 学完待保存的那一次不拦推送：判定留在草稿里等家长保存，孩子先学新的这一批
      if (await sessionJudged(row.id)) continue
      const error = new Error('有进行中的一次学习，学完再推送')
      error.code = 'SESSION_ACTIVE'
      throw error
    }
    if (!Array.isArray(selections) || selections.length === 0) throw new Error('先选要推送的单词')
    if (selections.length > MAX_PUSH_WORDS) throw new Error('一次最多推送 ' + MAX_PUSH_WORDS + ' 个单词')

    const picked = []
    const seen = new Set()
    const invalid = []
    for (const selection of selections) {
      const listId = String(selection?.listId ?? '').trim()
      const word = normalizeText(selection?.word)
      if (!listId || !word || seen.has(word)) continue
      const row = await loadWordRow(db, listId, word)
      if (!row) {
        invalid.push({ word, listId })
        continue
      }
      seen.add(word)
      picked.push(row)
    }
    if (picked.length === 0) throw new Error('选中的单词在学习列表里已经不在了')

    const usedRows = await db.all('SELECT session_index FROM recite_sessions WHERE task_id = ?', task.id)
    const sessionIndex = Math.max(
      Number(task.session_count || 0),
      ...usedRows.map(row => Number(row.session_index)),
    ) + 1
    const per = Math.max(1, Number(task.per_session_count))

    await ensureStarted(app, picked, now)
    const spelling = new Set((Array.isArray(spellingWords) ? spellingWords : []).map(normalizeText).filter(Boolean))
    // 和计划里的一次完全同一套卡片规则：每个词一张知意卡，勾了拼写的词再加一张拼写卡
    const cards = buildSessionCards({
      taskId: task.id,
      sessionIndex,
      items: picked.map(row => ({
        word: row.word,
        listId: row.list_id,
        displayText: row.display_text,
        translation: row.translation,
        type: row.type,
        spellingEnabled: spelling.has(row.word),
      })),
    })
    const sessionId = createPushSessionId()
    const statements = [[
      `INSERT INTO recite_sessions
        (id, task_id, session_index, status, cursor, card_count, completed_count, started_at, created_at, updated_at)
       VALUES (?, ?, ?, 'active', 0, ?, 0, ?, ?, ?)`,
      sessionId, task.id, sessionIndex, cards.length, now, now, now,
    ]]
    cards.forEach((card, position) => statements.push([
      `INSERT INTO recite_cards
        (id, session_id, position, word, list_id, card_type, display_text, translation, answer, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending')`,
      createCardId(), sessionId, position, card.word, card.listId, card.cardType,
      card.displayText || null, card.translation || null, card.answer,
    ]))
    // 本周次数跟着 +1（例：原来 3 次，推送后变 4 次），容量同步
    statements.push([
      'UPDATE recite_tasks SET session_count = ?, capacity = ?, updated_at = ? WHERE id = ?',
      sessionIndex, per * sessionIndex, now, task.id,
    ])
    await db.batch(statements)
    return {
      task: await taskPayload(await getTask(week)),
      sessionId,
      sessionIndex,
      count: cards.length,
      invalid,
    }
  }

  /**
   * 推送的那一次当天没学完：第二天自动收尾——已经判过的卡片保留判定，没打标的记「不会」。
   * 由各个读接口在做事情前顺手扫一遍，不需要定时任务。
   */
  async function sweepPushedSessions(app, env, now = Date.now()) {
    const today = startOfDay(now, env)
    const rows = await db.all(
      "SELECT * FROM recite_sessions WHERE status = 'active' AND id LIKE ?",
      PUSH_SESSION_PREFIX + '%',
    )
    const finalized = []
    for (const session of rows) {
      const started = Number(session.started_at || session.created_at || now)
      if (startOfDay(started, env) >= today) continue
      await finalizePushedSession(app, session, now)
      finalized.push(session.id)
    }
    return finalized
  }

  /** 收尾一次没学完的推送：保留草稿里的判定、没打标的记「不会」，清掉草稿后会话置完成 */
  async function finalizePushedSession(app, session, now) {
    const cards = await db.all(
      'SELECT * FROM recite_cards WHERE session_id = ? ORDER BY position', session.id,
    )
    const drafts = new Map((await listDrafts(session.id)).map(row => [row.card_id, row]))
    for (const card of cards) {
      if (card.status !== 'pending') continue
      const requestId = 'recite-push-auto|' + session.id + '|' + card.id
      const draft = drafts.get(card.id)
      // 孩子已经判过就按他的判定收尾；完全没打的知意卡记「不会」、拼写卡记「跳过」
      const result = draft ? draft.result : (card.card_type === 'spelling' ? 'skipped' : 'unknown')
      if (result !== 'skipped') {
        try {
          await applyCardReview(app, card, result, requestId)
        } catch {
          // 词条已经从学习列表里删掉：只把卡片收尾，不再补学习记录
        }
      }
      await db.run(
        `UPDATE recite_cards SET status = 'answered', result = ?, attempts = ?, request_id = ?, answered_at = ?
         WHERE id = ? AND status = 'pending'`,
        result, Number(draft?.attempts ?? card.attempts ?? 0), requestId, now, card.id,
      )
    }
    await db.run('DELETE FROM recite_card_drafts WHERE session_id = ?', session.id)
    await db.run(
      `UPDATE recite_sessions
        SET cursor = card_count, completed_count = card_count, status = 'completed',
          completed_at = ?, completion_request_id = ?, updated_at = ?
       WHERE id = ?`,
      now, 'recite-push-auto|' + session.id, now, session.id,
    )
  }

  async function hydrateSession(task, session, taskData) {
    // 顺带把词条类型（word / sentence）带出来：卡片表只存了 word + list_id
    const cards = await db.all(
      `SELECT c.*,
        (SELECT w.type FROM list_words w WHERE w.list_id = c.list_id AND w.word = c.word LIMIT 1) AS word_type
       FROM recite_cards c WHERE c.session_id = ? ORDER BY c.position`,
      session.id,
    )
    const drafts = await listDrafts(session.id)
    const current = cards.find(card => card.status === 'pending') || null
    return {
      // 同时有好几次待保存时调用方把任务响应算一次传进来，不用每个会话重算一遍
      task: taskData === undefined ? await taskPayload({ task, words: [] }) : taskData,
      session: summaryFromRows(session, cards),
      card: current ? cardResponse(current, false) : null,
      cards: cards.map(card => cardResponse(card, false)),
      drafts: drafts.map(draftResponse),
    }
  }

  async function answerCard(app, sessionId, cardId, input = {}) {
    const session = await db.first('SELECT * FROM recite_sessions WHERE id = ?', String(sessionId))
    if (!session) return { status: 404, body: { error: 'recite session not found' } }
    const card = await db.first('SELECT * FROM recite_cards WHERE id = ? AND session_id = ?', String(cardId), String(sessionId))
    if (!card) return { status: 404, body: { error: 'recite card not found' } }
    if (card.status === 'answered') {
      const cards = await db.all('SELECT * FROM recite_cards WHERE session_id = ? ORDER BY position', sessionId)
      return { status: 200, body: await answerResponse(session, cards, card, true) }
    }
    if (Number(card.position) !== Number(session.cursor)) {
      return { status: 409, body: { error: 'card is not current' } }
    }
    const requestId = String(input.requestId || '').trim()
    if (!requestId) return { status: 400, body: { error: 'missing requestId' } }
    let result
    if (card.card_type === 'meaning') {
      result = input.result === 'known' || input.result === 'unknown' ? input.result : null
      if (!result) return { status: 400, body: { error: 'invalid meaning result' } }
      await applyCardReview(app, card, result, requestId)
    } else if (card.card_type === 'spelling') {
      result = input.result === 'correct' || input.result === 'skipped' ? input.result : null
      if (!result) return { status: 400, body: { error: 'invalid spelling result' } }
      if (result === 'correct' && normalizeText(input.answer) !== normalizeText(card.answer)) {
        return { status: 400, body: { error: 'spelling answer is incorrect' } }
      }
      if (result === 'correct') await applyCardReview(app, card, 'correct', requestId)
    } else if (!CARD_TYPES.has(card.card_type)) {
      return { status: 400, body: { error: 'unknown card type' } }
    }
    const now = Date.now()
    const nextCursor = Number(session.cursor) + 1
    const completed = nextCursor >= Number(session.card_count)
    await db.batch([
      [
        `UPDATE recite_cards SET status = 'answered', result = ?, attempts = ?, request_id = ?, answered_at = ? WHERE id = ? AND status = 'pending'`,
        result, Math.max(Number(card.attempts || 0), Number(input.attempts || 0)), requestId, now, card.id,
      ],
      [
        `UPDATE recite_sessions SET cursor = ?, completed_count = ?, status = ?, completed_at = ?, completion_request_id = ?, updated_at = ? WHERE id = ?`,
        nextCursor, completed ? Number(session.card_count) : nextCursor, completed ? 'completed' : 'active',
        completed ? now : null, completed ? 'complete|' + requestId : null, now, session.id,
      ],
    ])
    const freshSession = await db.first('SELECT * FROM recite_sessions WHERE id = ?', session.id)
    const cards = await db.all('SELECT * FROM recite_cards WHERE session_id = ? ORDER BY position', session.id)
    return { status: 200, body: await answerResponse(freshSession, cards, card, false) }
  }

  /** 某会话还没提交的草稿，按卡片顺序返回；已答过的卡片不再算草稿 */
  async function listDrafts(sessionId) {
    return await db.all(
      `SELECT d.card_id, d.result, d.answer, d.attempts
       FROM recite_card_drafts d JOIN recite_cards c ON c.id = d.card_id
       WHERE d.session_id = ? AND c.status = 'pending'
       ORDER BY c.position`,
      String(sessionId),
    )
  }

  function draftResponse(row) {
    return {
      cardId: row.card_id,
      result: row.result,
      answer: row.answer ?? undefined,
      attempts: Number(row.attempts || 0),
    }
  }

  function draftCounts(rows) {
    const counts = { known: 0, unknown: 0, correct: 0, skipped: 0, total: 0 }
    for (const row of rows) {
      if (row.result === 'known') counts.known++
      else if (row.result === 'unknown') counts.unknown++
      else if (row.result === 'correct') counts.correct++
      else if (row.result === 'skipped') counts.skipped++
      counts.total++
    }
    return counts
  }

  async function draftsPayload(session) {
    const drafts = await listDrafts(session.id)
    const cards = await db.all('SELECT status FROM recite_cards WHERE session_id = ?', session.id)
    return {
      ok: true,
      completed: session.status === 'completed',
      cardCount: cards.length,
      answeredCount: cards.filter(card => card.status === 'answered').length,
      counts: draftCounts(drafts),
      drafts: drafts.map(draftResponse),
    }
  }

  /** 家长端读草稿：换设备打开同一个会话也能看到会 / 不会计数 */
  async function getDrafts(sessionId) {
    const session = await db.first('SELECT * FROM recite_sessions WHERE id = ?', String(sessionId))
    if (!session) return { status: 404, body: { error: 'recite session not found' } }
    return { status: 200, body: await draftsPayload(session) }
  }

  /**
   * 点「会 / 不会」只写草稿：不推进轮次、不累计次数，确认（commit）后才真正落进学习记录。
   * 草稿存在 D1，所以家长从另一台设备打开同一会话也能读到计数并确认。
   */
  async function saveDraft(sessionId, input = {}) {
    const session = await db.first('SELECT * FROM recite_sessions WHERE id = ?', String(sessionId))
    if (!session) return { status: 404, body: { error: 'recite session not found' } }
    if (session.status === 'completed') return { status: 409, body: { error: 'session already completed' } }
    const cardId = String(input?.cardId ?? '').trim()
    if (!cardId) return { status: 400, body: { error: 'missing cardId' } }
    const card = await db.first('SELECT * FROM recite_cards WHERE id = ? AND session_id = ?', cardId, session.id)
    if (!card) return { status: 404, body: { error: 'recite card not found' } }
    if (card.status === 'answered') return { status: 409, body: { error: 'card already answered' } }
    const result = String(input?.result ?? '')
    if (card.card_type === 'meaning') {
      if (result !== 'known' && result !== 'unknown') {
        return { status: 400, body: { error: 'invalid meaning result' } }
      }
    } else if (card.card_type === 'spelling') {
      if (result !== 'correct' && result !== 'skipped') {
        return { status: 400, body: { error: 'invalid spelling result' } }
      }
      if (result === 'correct' && normalizeText(input?.answer) !== normalizeText(card.answer)) {
        return { status: 400, body: { error: 'spelling answer is incorrect' } }
      }
    } else {
      return { status: 400, body: { error: 'unknown card type' } }
    }
    const attempts = Math.max(0, Math.floor(Number(input?.attempts) || 0))
    const answer = String(input?.answer ?? '')
    await db.run(
      `INSERT INTO recite_card_drafts (session_id, card_id, result, answer, attempts, updated_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(session_id, card_id) DO UPDATE SET
         result = excluded.result, answer = excluded.answer,
         attempts = excluded.attempts, updated_at = excluded.updated_at`,
      session.id, cardId, result, answer || null, attempts, Date.now(),
    )
    return { status: 200, body: await draftsPayload(session) }
  }

  /**
   * 家长端「确定」后统一落库：校验全部卡片，在内存里算好每张卡的复习进度和事件，
   * 最后一次 batch 落盘（一个事务，中途失败整体回滚，不会留下半截数据）。
   * 幂等靠 requestId：重发同一批时已答过的卡片直接跳过，不会重复推进轮次或累计次数。
   */
  async function commitSession(app, sessionId, input = {}) {
    const session = await db.first('SELECT * FROM recite_sessions WHERE id = ?', String(sessionId))
    if (!session) return { status: 404, body: { error: 'recite session not found' } }
    const answers = Array.isArray(input?.answers) ? input.answers : []
    if (answers.length === 0) return { status: 400, body: { error: 'missing answers' } }
    if (answers.length > MAX_COMMIT_ANSWERS) {
      return { status: 400, body: { error: 'too many answers', max: MAX_COMMIT_ANSWERS } }
    }
    for (const answer of answers) {
      const cardId = String(answer?.cardId ?? '').trim()
      if (!cardId) return { status: 400, body: { error: 'missing cardId' } }
    }
    const cardRows = await db.all('SELECT * FROM recite_cards WHERE session_id = ? ORDER BY position', session.id)
    const cardMap = new Map(cardRows.map(row => [row.id, row]))

    const baseRequestId = (answer, cardId) => String(answer?.requestId ?? '').trim()
      || 'recite-commit|' + session.id + '|' + cardId

    // 预读：涉及的词条、列表名、已存在的幂等键一次查完（不再逐张卡片串行查库）
    const listIds = new Set()
    const wordsByList = new Map()
    for (const answer of answers) {
      const card = cardMap.get(String(answer?.cardId ?? '').trim())
      if (!card || card.status === 'answered') continue
      listIds.add(card.list_id)
      const set = wordsByList.get(card.list_id) ?? new Set()
      set.add(card.word)
      wordsByList.set(card.list_id, set)
    }
    const listNames = new Map()
    const listIdList = [...listIds]
    for (let i = 0; i < listIdList.length; i += 80) {
      const chunk = listIdList.slice(i, i + 80)
      const rows = await db.all(
        'SELECT id, name FROM lists WHERE id IN (' + chunk.map(() => '?').join(', ') + ')', ...chunk,
      )
      for (const row of rows) listNames.set(row.id, row.name)
    }
    const wordEntries = new Map()
    for (const listId of listIds) {
      const items = await app.listsStore.selectWords(listId, [...(wordsByList.get(listId) ?? [])])
      for (const item of items) {
        wordEntries.set(listId + '\u0000' + normalizeText(item.word), { listId, item })
      }
    }
    // 本次可能用到的所有幂等键（基础键 + 会 / 拼写额外键 + 次数键），一次查清哪些已落过库
    const candidateKeys = new Set()
    for (const answer of answers) {
      const cardId = String(answer?.cardId ?? '').trim()
      const card = cardMap.get(cardId)
      if (!card || card.status === 'answered') continue
      const requestId = baseRequestId(answer, cardId)
      candidateKeys.add(requestId)
      if (answer?.result === 'known') candidateKeys.add(requestId + '|meaning')
      const times = cardTimesOf(answer?.times, card.card_type)
      for (const kind of ['spelling', 'reading', 'meaning']) {
        for (let index = 0; index < times[kind]; index++) {
          candidateKeys.add(requestId + '|' + kind + '|' + index)
        }
      }
    }
    const existingKeys = new Set()
    const keyList = [...candidateKeys]
    for (let i = 0; i < keyList.length; i += 80) {
      const chunk = keyList.slice(i, i + 80)
      const rows = await db.all(
        'SELECT request_id FROM learning_events WHERE request_id IN (' + chunk.map(() => '?').join(', ') + ')',
        ...chunk,
      )
      for (const row of rows) if (row.request_id) existingKeys.add(row.request_id)
    }
    const hasRequest = key => existingKeys.has(key)

    const now = Date.now()
    const statements = []
    const beforeProgress = new Map()
    let cursor = Number(session.cursor)
    let didProcess = false
    let lastRequestId = ''

    for (const answer of answers) {
      const cardId = String(answer?.cardId ?? '').trim()
      const card = cardMap.get(cardId)
      if (!card) return { status: 404, body: { error: 'recite card not found' } }
      if (card.status === 'answered') continue
      if (Number(card.position) !== cursor) return { status: 409, body: { error: 'card is not current' } }
      const requestId = baseRequestId(answer, cardId)
      const result = String(answer?.result ?? '')
      if (card.card_type === 'meaning') {
        if (result !== 'known' && result !== 'unknown') {
          return { status: 400, body: { error: 'invalid meaning result' } }
        }
      } else if (card.card_type === 'spelling') {
        if (result !== 'correct' && result !== 'skipped') {
          return { status: 400, body: { error: 'invalid spelling result' } }
        }
        if (result === 'correct' && normalizeText(answer?.answer) !== normalizeText(card.answer)) {
          return { status: 400, body: { error: 'spelling answer is incorrect' } }
        }
      } else {
        return { status: 400, body: { error: 'unknown card type' } }
      }
      const wordKey = card.list_id + '\u0000' + normalizeText(card.word)
      const entry = wordEntries.get(wordKey)
      if (!entry) return { status: 400, body: { error: '学习列表中的词条已不存在' } }
      const item = entry.item
      if (!beforeProgress.has(wordKey)) beforeProgress.set(wordKey, progressRow(entry.listId, item))
      const listName = listNames.get(card.list_id) ?? null
      const list = { id: card.list_id, name: listName, words: [item] }
      const targets = new Set([item.word])
      const onEvent = event => {
        const built = app.history.recordStatements({
          item: event.item, listId: list.id, listName: list.name, action: event.action,
          at: event.at, scope: event.scope, stage: event.stage, requestId: event.requestId,
          eventKey: event.eventKey, metadata: event.metadata,
        })
        if (!built) return
        statements.push(...built.statements)
        if (event.requestId) existingKeys.add(event.requestId)
      }

      // 卡片判定：和 answerCard / applyCardReview 同一套复习算法，只是不立刻写库
      const action = result === 'known' ? 'done' : result === 'unknown' ? 'again' : 'tally'
      const successKind = result === 'correct' ? 'spelling' : result === 'known' ? 'meaning' : undefined
      await applyReview(list, targets, action, {
        requestIds: new Map([[item.word, requestId]]),
        successKind,
        hasRequest, onEvent,
      }, app)
      if (result === 'known') {
        await applyReview(list, targets, 'tally', {
          requestIds: new Map([[item.word, requestId + '|meaning']]),
          successKind: 'meaning',
          hasRequest, onEvent,
        }, app)
      }
      // 保存弹窗里填的「次数」：按维度（会拼 / 会读 / 知意）累加，只对这次真正处理的卡片生效
      if (answer?.times != null) {
        const times = cardTimesOf(answer.times, card.card_type)
        for (const kind of ['spelling', 'reading', 'meaning']) {
          for (let index = 0; index < clampCardTimes(times[kind]); index++) {
            await applyReview(list, targets, 'tally', {
              requestIds: new Map([[item.word, requestId + '|' + kind + '|' + index]]),
              successKind: kind,
              hasRequest, onEvent,
            }, app)
          }
        }
      }

      const attemptsIn = Number(answer?.attempts || 0)
      const attempts = Math.max(Number(card.attempts || 0), Number.isFinite(attemptsIn) ? attemptsIn : 0)
      statements.push([
        `UPDATE recite_cards SET status = 'answered', result = ?, attempts = ?, request_id = ?, answered_at = ?
         WHERE id = ? AND status = 'pending'`,
        result, attempts, requestId, now, card.id,
      ])
      card.status = 'answered'
      cursor += 1
      didProcess = true
      lastRequestId = requestId
    }

    if (didProcess) {
      const cardCount = Number(session.card_count)
      const completed = cursor >= cardCount
      statements.push([
        `UPDATE recite_sessions
          SET cursor = ?, completed_count = ?, status = ?, completed_at = ?, completion_request_id = ?, updated_at = ?
          WHERE id = ?`,
        cursor, completed ? cardCount : cursor, completed ? 'completed' : 'active',
        completed ? now : null, completed ? 'complete|' + lastRequestId : null, now, session.id,
      ])
      // 进度列只在真正变化时才写回（同一批里同一个词的知意卡 + 拼写卡合并成一条 UPDATE）
      for (const [wordKey, before] of beforeProgress) {
        const entry = wordEntries.get(wordKey)
        if (!entry) continue
        const after = progressRow(entry.listId, entry.item)
        if (JSON.stringify(before) !== JSON.stringify(after)) {
          statements.push([
            UPDATE_WORD_PROGRESS_SQL, ...after, String(entry.listId), normalizeText(entry.item.word),
          ])
        }
      }
    }
    const committedIds = answers.map(answer => String(answer?.cardId ?? '').trim()).filter(Boolean)
    if (committedIds.length) {
      statements.push([
        'DELETE FROM recite_card_drafts WHERE session_id = ? AND card_id IN ('
          + committedIds.map(() => '?').join(', ') + ')',
        session.id, ...committedIds,
      ])
    }
    if (statements.length) await db.batch(statements)

    const fresh = await db.first('SELECT * FROM recite_sessions WHERE id = ?', session.id)
    const cards = await db.all('SELECT * FROM recite_cards WHERE session_id = ? ORDER BY position', session.id)
    return {
      status: 200,
      body: {
        ok: true,
        completed: fresh.status === 'completed',
        summary: summaryFromRows(fresh, cards),
        cards: cards.map(card => cardResponse(card, true)),
      },
    }
  }

  /** 家长端读取当前待确认会话（含草稿）；不存在进行中的会话时返回 session: null */
  async function activeSession(env, now = Date.now()) {
    const current = await currentTask(env, now)
    if (!current) return { task: null, session: null, cards: [], drafts: [], actives: [] }
    const rows = await db.all(
      "SELECT * FROM recite_sessions WHERE task_id = ? AND status = 'active' ORDER BY session_index",
      current.task.id,
    )
    if (rows.length === 0) {
      return { task: await taskPayload(current), session: null, cards: [], drafts: [], actives: [] }
    }
    // 孩子没等家长保存就点了「继续学习」时，可能同时有好几次「学习中 / 学完待保存」。
    // 全部返回，家长端才能给每一次单独保存；只给最早那一次会把后学的挡在外面。
    const extras = await loadTaskExtras([current.task])
    const taskData = buildTaskPayload(current.task, [], extras.get(current.task.id))
    const actives = []
    for (const row of rows) actives.push(await hydrateSession(current.task, row, taskData))
    return { ...actives[0], actives }
  }

  /**
   * 跨周没保存的会话：过去的周里还是 active 的会话（学完的判定都在草稿里等家长确认）。
   * 本接口只看 week_start 早于本周的任务，本周的仍由 activeSession 负责，避免两处重复；
   * 最多回溯 weeks 周（默认 8），更早的记录不再提供补保存入口。
   */
  async function pendingSessions(env, { weeks = 8, now = Date.now() } = {}) {
    const asked = Number(weeks)
    const span = Number.isFinite(asked) && asked > 0 ? Math.min(Math.floor(asked), 26) : 8
    const thisWeek = startOfWeek(now, env)
    const from = thisWeek - span * 7 * DAY
    const tasks = await db.all(
      'SELECT * FROM recite_tasks WHERE week_start >= ? AND week_start < ? ORDER BY week_start DESC',
      from, thisWeek,
    )
    // 任务响应按周算一次就够，多个待保存会话共用（每个会话再重算会慢一倍）
    const extras = await loadTaskExtras(tasks)
    const payloadByTask = new Map()
    for (const task of tasks) {
      payloadByTask.set(task.id, buildTaskPayload(task, [], extras.get(task.id)))
    }
    const sessions = []
    for (const task of tasks) {
      const rows = await db.all(
        "SELECT * FROM recite_sessions WHERE task_id = ? AND status = 'active' ORDER BY session_index",
        task.id,
      )
      for (const row of rows) {
        sessions.push({
          weekStart: Number(task.week_start),
          weekEnd: Number(task.week_end),
          ...(await hydrateSession(task, row, payloadByTask.get(task.id))),
        })
      }
    }
    return { sessions, weeks: span }
  }

  /** 已保存的背诵记录：按完成时间倒序，带上每张卡片的判定结果 */
  async function history(limit) {
    const asked = Number(limit)
    const size = Number.isFinite(asked) && asked > 0 ? Math.min(Math.floor(asked), 60) : 20
    const sessions = await db.all(
      `SELECT s.*, t.week_start FROM recite_sessions s
       LEFT JOIN recite_tasks t ON t.id = s.task_id
       WHERE s.status = 'completed'
       ORDER BY COALESCE(s.completed_at, s.started_at, s.created_at) DESC LIMIT ?`,
      size,
    )
    const records = []
    for (const session of sessions) {
      const cards = await db.all(
        `SELECT word, list_id, card_type, result, display_text, translation
         FROM recite_cards WHERE session_id = ? AND status = 'answered' ORDER BY position`,
        session.id,
      )
      records.push({
        sessionId: session.id,
        sessionIndex: Number(session.session_index),
        weekStart: session.week_start != null ? Number(session.week_start) : undefined,
        date: Number(session.completed_at || session.started_at || session.created_at),
        cards: cards.map(card => ({
          word: card.word,
          listId: card.list_id,
          cardType: card.card_type,
          result: card.result,
          displayText: card.display_text || undefined,
          translation: card.translation || undefined,
        })),
      })
    }
    return { records }
  }

  return {
    currentTask, preview, saveTask, planTask, deleteTask, saveSessionWords, copySession, deleteSession, startSession, answerCard, commitSession,
    getDrafts, saveDraft, activeSession, pendingSessions, history, getTask, taskPayload, listTasks,
    pushSession, sweepPushedSessions,
  }
}

async function answerResponse(session, cards, answeredCard, alreadyProcessed) {
  const current = cards.find(card => card.status === 'pending') || null
  return {
    ok: true,
    alreadyProcessed,
    completed: session.status === 'completed',
    card: cardResponse(answeredCard, true),
    nextCard: current ? cardResponse(current, false) : null,
    summary: summaryFromRows(session, cards),
  }
}

/**
 * 卡片顺序：单词之间按 stableHash 稳定打乱，同一个词的卡片永远挨在一起，
 * 知意卡在前、拼写卡紧跟在后（拼写一定要在读完之后出现）。
 * 计划里的一次、主动推送和配置页的预测顺序共用这一套规则。
 */
function orderSessionCards(cards) {
  const groups = new Map()
  for (const card of cards) {
    const group = groups.get(card.word)
    if (group) group.push(card)
    else groups.set(card.word, [card])
  }
  return Array.from(groups.values())
    .sort((a, b) => a[0].orderKey - b[0].orderKey)
    .flat()
}

/**
 * 生成一次学习的卡片：每个词一张 meaning 卡，勾了拼写的词再加一张 spelling 卡。
 * 同一个词的两张卡前后挨着，拼写卡一定跟在自己的知意卡后面。
 */
function buildSessionCards({ taskId, sessionIndex, items }) {
  const cards = []
  for (const item of items) {
    const translation = item.translation || ''
    cards.push({
      word: item.word, listId: item.listId, cardType: 'meaning',
      displayText: item.displayText || item.word,
      translation, answer: null,
      orderKey: stableHash(taskId + '|' + sessionIndex + '|' + item.word + '|meaning'),
    })
    if (item.spellingEnabled && item.type === 'word' && translation) {
      cards.push({
        word: item.word, listId: item.listId, cardType: 'spelling',
        displayText: translation, translation, answer: item.word,
        orderKey: stableHash(taskId + '|' + sessionIndex + '|' + item.word + '|spelling'),
      })
    }
  }
  return orderSessionCards(cards)
}

async function ensureStarted(app, rows, now) {
  const byList = new Map()
  for (const row of rows) {
    if (!byList.has(row.list_id)) byList.set(row.list_id, [])
    byList.get(row.list_id).push(row.word)
  }
  for (const [listId, words] of byList) {
    const items = await app.listsStore.selectWords(listId, words)
    const before = new Map(items.map(item => [item.word, progressRow(listId, item)]))
    const listName = await app.listsStore.listName(listId)
    for (const item of items) {
      if (item.startedAt) continue
      item.startedAt = now
      item.stage = 0
      item.reviewedAt = []
      pushMark(item, 'start', now)
      await recordStudyEvent(app, { id: listId, name: listName, words: items }, {
        item, listId, listName, action: 'start', at: now, stage: 0,
      })
    }
    await app.listsStore.saveWordProgress(listId, items.filter(item => {
      const prior = before.get(item.word)
      return prior && JSON.stringify(prior) !== JSON.stringify(progressRow(listId, item))
    }))
  }
}

/** 保存弹窗里填的「次数」：只接受 0 到 MAX_CARD_TIMES 的整数，其他一律当没填 */
function clampCardTimes(value) {
  const raw = Number(value)
  if (!Number.isFinite(raw)) return 0
  const times = Math.floor(raw)
  if (times <= 0) return 0
  return Math.min(times, MAX_CARD_TIMES)
}

/**
 * 保存弹窗里给一张卡各维度（会拼 / 会读 / 知意）要加的次数。
 * 新格式按维度填；老前端缓存还可能传单个数字，按卡片类型折算（普通卡知意、拼写卡会拼）。
 */
function cardTimesOf(raw, cardType) {
  if (raw != null && typeof raw === 'object') {
    return {
      spelling: clampCardTimes(raw.spelling),
      reading: clampCardTimes(raw.reading),
      meaning: clampCardTimes(raw.meaning),
    }
  }
  const legacy = clampCardTimes(raw)
  if (legacy <= 0) return { spelling: 0, reading: 0, meaning: 0 }
  const kind = cardType === 'spelling' ? 'spelling' : 'meaning'
  return { spelling: 0, reading: 0, meaning: 0, [kind]: legacy }
}

async function applyCardReview(app, card, result, requestId) {
  const items = await app.listsStore.selectWords(card.list_id, [card.word])
  const item = items[0]
  if (!item) throw new Error('学习列表中的词条已不存在')
  const before = progressRow(card.list_id, item)
  const listName = await app.listsStore.listName(card.list_id)
  const list = { id: card.list_id, name: listName, words: [item] }
  const targets = new Set([item.word])
  const action = result === 'known' ? 'done' : result === 'unknown' ? 'again' : 'tally'
  const options = {
    requestIds: new Map([[item.word, requestId]]),
    successKind: result === 'correct' ? 'spelling' : result === 'known' ? 'meaning' : undefined,
    hasRequest: key => app.history.hasRequest(key),
    onEvent: event => recordStudyEvent(app, list, { ...event, listId: card.list_id, listName }),
  }
  await applyReview(list, targets, action, options, app)
  if (result === 'known') {
    const meaningList = { id: card.list_id, name: listName, words: [item] }
    await applyReview(meaningList, targets, 'tally', {
      requestIds: new Map([[item.word, requestId + '|meaning']]),
      successKind: 'meaning',
      hasRequest: key => app.history.hasRequest(key),
      onEvent: event => recordStudyEvent(app, meaningList, { ...event, listId: card.list_id, listName }),
    }, app)
  }
  if (JSON.stringify(before) !== JSON.stringify(progressRow(card.list_id, item))) {
    await app.listsStore.saveWordProgress(card.list_id, [item])
  }
  return enrichItem(item, Date.now(), app.env)
}
