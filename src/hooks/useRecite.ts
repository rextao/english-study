import { apiFetch } from '../utils/apiBase'
import { invalidateApiCache, queryApi } from '../utils/apiCache'

export interface ReciteTaskWord {
  word: string
  listId: string
  position: number
  type: 'word' | 'sentence'
  displayText?: string
  translation?: string
  sourceType: 'selected' | 'achievement'
  sourceGroup?: string
  sourceLastAt?: number
  spellingEnabled: boolean
}

export interface ReciteTask {
  id: string
  weekStart: number
  weekEnd: number
  perSessionCount: number
  sessionCount: number
  capacity: number
  configVersion: number
  status: string
  /** 已完成的会话数，学习页用来显示 X/Y 进度 */
  completedSessions: number
  /** 进行中的会话序号，没有进行中的会话时为 null */
  activeSessionIndex: number | null
  words: ReciteTaskWord[]
  /** 每次学习的单词出现顺序（下标 = 第几次 - 1），与背词页的卡片顺序一致 */
  wordOrder?: string[][]
  /** 已经建出来的每一次学习（含主动推送的那一次），用来标状态和「主动推送」 */
  sessions?: ReciteTaskSession[]
}

export interface ReciteTaskSession {
  /** 第几次（1-based） */
  index: number
  status: 'active' | 'completed'
  /** 主动推送的那一次：单词表在 words 里，不占本周计划词表的位置 */
  pushed: boolean
  /** 学完待保存：每张卡都判过了，只差家长点保存，不占用「进行中」 */
  judged?: boolean
  /** 推送会话的卡片顺序（只有 pushed 才有） */
  words?: string[]
  /** 推送会话里出了拼写卡的词（只有 pushed 才有） */
  spellingWords?: string[]
}

export interface RecitePreview {
  weekStart: number
  weekEnd: number
  perSessionCount: number
  sessionCount: number
  capacity: number
  selectedCount: number
  ignoredCount: number
  autoFilledCount: number
  gap: number
  words: ReciteTaskWord[]
  ignored: ReciteTaskWord[]
  autoFilled: ReciteTaskWord[]
  invalid: Array<{ word: string; listId: string }>
}

export interface ReciteCard {
  id: string
  position: number
  word: string
  listId: string
  cardType: 'meaning' | 'spelling'
  /** 词条类型：句子卡默认 0.5 倍速，单词卡默认正常速（老接口可能没有） */
  type?: 'word' | 'sentence'
  displayText?: string
  translation?: string
  answer?: string
  status: 'pending' | 'answered'
  result?: string
  attempts: number
}

export interface ReciteSummary {
  sessionId: string
  sessionIndex: number
  status: 'active' | 'completed'
  startedAt?: number
  cursor: number
  cardCount: number
  completedCount: number
  completedCards: number
  knownCount: number
  unknownCount: number
  spellingCorrect: number
  spellingSkipped: number
}

export interface ReciteDraft {
  cardId: string
  result: 'known' | 'unknown' | 'correct' | 'skipped'
  answer?: string
  attempts: number
}

export interface ReciteDraftCounts {
  known: number
  unknown: number
  correct: number
  skipped: number
  total: number
}

export interface ReciteDraftPayload {
  ok: boolean
  completed: boolean
  cardCount: number
  answeredCount: number
  counts: ReciteDraftCounts
  drafts: ReciteDraft[]
}

export interface ReciteSessionPayload {
  task: ReciteTask | null
  session: ReciteSummary | null
  card: ReciteCard | null
  cards?: ReciteCard[]
  /** 已经点过会 / 不会但还没确认的草稿，存在 Server，换设备也能接着判定 */
  drafts?: ReciteDraft[]
  /**
   * 本周全部「学习中 / 学完待保存」的会话：孩子没等家长保存就继续学下一次时会有多个，
   * 家长端要能逐个保存；session / cards / drafts 等字段仍是其中最早那一次的（兼容旧调用方）。
   */
  actives?: ReciteSessionPayload[]
  complete?: boolean
  empty?: boolean
}

export interface ReciteAnswerResponse {
  ok: boolean
  alreadyProcessed?: boolean
  completed: boolean
  card: ReciteCard
  nextCard: ReciteCard | null
  summary: ReciteSummary
}

export interface ReciteCommitAnswer {
  cardId: string
  result: 'known' | 'unknown' | 'correct' | 'skipped'
  answer?: string
  attempts?: number
  requestId?: string
  /** 保存抽屉里给这张卡各维度要加的次数（会拼 / 会读 / 知意） */
  times?: ReciteCardTimes
}

/** 保存抽屉里一张卡各维度要加的次数：会拼 / 会读 / 知意 */
export interface ReciteCardTimes {
  spelling: number
  reading: number
  meaning: number
}

export interface ReciteCommitResponse {
  ok: boolean
  completed: boolean
  summary: ReciteSummary
  cards: ReciteCard[]
}

export interface ReciteHistoryCard {
  word: string
  listId: string
  cardType: 'meaning' | 'spelling'
  result: string
  displayText?: string
  translation?: string
}

export interface ReciteHistoryRecord {
  sessionId: string
  sessionIndex: number
  /** 这次学习属于哪一周（周一 0 点），任务列表页的家长确认弹窗按周过滤
   *  老数据关联不到任务时可能缺失 */
  weekStart?: number
  date: number
  cards: ReciteHistoryCard[]
}

interface ApiError { error?: string }

async function readJson<T>(response: Response): Promise<T> {
  const body = await response.json().catch(() => null) as T & ApiError | null
  if (!response.ok) throw new Error(body?.error || '背词请求失败')
  return body as T
}

export interface ReciteTaskInput {
  weekStart?: number
  perSessionCount: number
  sessionCount: number
  selections: Array<{ listId: string; word: string; sourceGroup?: string }>
  /** 改单行时其他次数已用的词：自动填充会避开它们 */
  excludeWords?: string[]
}

/**
 * 读取一周的背词任务；不传 weekStart 读本周。
 * 配置弹窗和学习页复习计划里的任务标记共用同一份共享读缓存。
 */
export async function fetchReciteTask(weekStart?: number): Promise<ReciteTask | null> {
  const url = weekStart == null
    ? '/api/recite/task'
    : '/api/recite/task?weekStart=' + encodeURIComponent(String(weekStart))
  const data = await queryApi<{ task: ReciteTask | null }>(url, {}, {
    staleTime: 15_000,
    tags: ['recite-task'],
  })
  return data.task
}

/**
 * 列出背词任务：背词配置二级页按周展示、学习页月历标记已配置的周。
 * 传 from / to（周一 0 点毫秒，含两端）只取这段周区间，不再把历史所有周一起拉下来；
 * 不传时服务端回全量。与单周读取共用同一份共享读缓存，保存任务后会整体作废重拉。
 */
export async function fetchReciteTasks(range?: { from?: number; to?: number }): Promise<ReciteTask[]> {
  const from = range?.from
  const to = range?.to
  const path = typeof from === 'number' && typeof to === 'number'
    ? '/api/recite/tasks?from=' + from + '&to=' + to
    : '/api/recite/tasks'
  const data = await queryApi<{ tasks: ReciteTask[] }>(path, {}, {
    staleTime: 15_000,
    tags: ['recite-task'],
  })
  return Array.isArray(data.tasks) ? data.tasks : []
}

/** 预览任务：按容量裁剪选词并给出自动填充建议，不落盘 */
export async function previewReciteTask(input: ReciteTaskInput): Promise<{ ok: boolean } & RecitePreview> {
  const response = await apiFetch('/api/recite/preview', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })
  return await readJson<{ ok: boolean } & RecitePreview>(response)
}

/**
 * 保存任务；成功后作废任务与会话缓存。
 * 带 session（1-based）时只替换这一次学习的单词，整周任务已经开始也能改没开始的那一次。
 */
export async function saveReciteTask(input: ReciteTaskInput & { spellingWords: string[]; session?: number }): Promise<ReciteTask> {
  const response = await apiFetch('/api/recite/task', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })
  const data = await readJson<{ ok: boolean; task: ReciteTask }>(response)
  invalidateApiCache(['recite-task', 'recite-session'])
  return data.task
}

/**
 * 把某一次学习的单词复制到新增的一次（本周次数 +1，新的一次排在最后）。
 * 已完成的、学习中的、没开始的次数都能复制，原有的会话和判定不受影响。
 */
export async function copyReciteSession(
  weekStart: number,
  session: number,
): Promise<{ task: ReciteTask; copiedFrom: number; sessionIndex: number; count: number }> {
  const response = await apiFetch('/api/recite/task/copy', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ weekStart, session }),
  })
  const data = await readJson<{ ok: boolean; task: ReciteTask; copiedFrom: number; sessionIndex: number; count: number }>(response)
  invalidateApiCache(['recite-task', 'recite-session'])
  return data
}

/**
 * 删除还没开始的一次学习（复制出来的次数）：本周次数 -1，那一次的单词一起移除。
 * 已经学过 / 正在学习的次数删不了，服务端会拒绝。
 */
export async function deleteReciteSession(
  weekStart: number,
  session: number,
): Promise<{ task: ReciteTask; removed: number; sessionCount: number }> {
  const response = await apiFetch('/api/recite/task/session', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ weekStart, session }),
  })
  const data = await readJson<{ ok: boolean; task: ReciteTask; removed: number; sessionCount: number }>(response)
  invalidateApiCache(['recite-task', 'recite-session'])
  return data
}

/**
 * 只配置一周的任务框架（每次单词数 / 每周学习次数），不选单词。
 * 配置页右上角的「配置周任务」用它把下一周建好，单词留给每一行各自点开配置；
 * 这一周已有任务且没开始时只改框架，已选好的单词保留。
 */
export async function planReciteTask(input: {
  weekStart?: number
  perSessionCount: number
  sessionCount: number
}): Promise<ReciteTask> {
  const response = await apiFetch('/api/recite/task', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...input, planOnly: true }),
  })
  const data = await readJson<{ ok: boolean; task: ReciteTask }>(response)
  invalidateApiCache(['recite-task', 'recite-session', 'study-plan'])
  return data.task
}

/**
 * 删除一周还没开始的背词任务：删掉后这一周回到「还没配置」，可以重新选词。
 * 已经开始过的周服务端拒绝（409），已学的次数和课堂录音都不会被删。
 */
export async function deleteReciteTask(weekStart: number): Promise<void> {
  const response = await apiFetch('/api/recite/task', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ weekStart }),
  })
  await readJson<{ ok: boolean }>(response)
  invalidateApiCache(['recite-task', 'recite-session', 'study-plan'])
}

/**
 * 主动推送一批单词：没有进行中的会话才能推。
 * 服务端把本周次数 +1 并直接建好这一次「学习中」的会话。
 */
export async function pushReciteWords(input: {
  weekStart?: number
  selections: Array<{ listId: string; word: string }>
  /** 要出拼写卡的词（可选，和配置任务时的 spellingWords 一样） */
  spellingWords?: string[]
}): Promise<{ task: ReciteTask; sessionIndex: number; count: number }> {
  const response = await apiFetch('/api/recite/push', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })
  const data = await readJson<{ ok: boolean; task: ReciteTask; sessionIndex: number; count: number }>(response)
  invalidateApiCache(['recite-task', 'recite-session', 'study-plan'])
  return data
}

/** 家长端：读当前待确认会话（不会创建新会话），含服务端草稿 */
export async function fetchReciteActiveSession(): Promise<ReciteSessionPayload> {
  const response = await apiFetch('/api/recite/sessions/active')
  return await readJson<ReciteSessionPayload>(response)
}

/** 跨周没保存的那一次：在本周会话的字段之外，再带上它属于哪一周 */
export interface RecitePendingSession extends ReciteSessionPayload {
  /** 这次学习属于哪一周（周一 0 点） */
  weekStart: number
  weekEnd: number
}

/**
 * 家长端：过去几周学完但没点保存的会话（本周的走 fetchReciteActiveSession）。
 * 服务端默认回溯 8 周，最多 26 周。
 */
export async function fetchRecitePendingSessions(weeks = 8): Promise<RecitePendingSession[]> {
  const response = await apiFetch('/api/recite/sessions/pending?weeks=' + encodeURIComponent(String(weeks)))
  const data = await readJson<{ sessions: RecitePendingSession[] }>(response)
  return Array.isArray(data.sessions) ? data.sessions : []
}

/** 家长端：已保存的背诵记录，按完成时间倒序 */
export async function fetchReciteHistory(limit = 20): Promise<{ records: ReciteHistoryRecord[] }> {
  const response = await apiFetch('/api/recite/history?limit=' + encodeURIComponent(String(limit)))
  return await readJson<{ records: ReciteHistoryRecord[] }>(response)
}

export async function startReciteSession(): Promise<ReciteSessionPayload> {
  const response = await apiFetch('/api/recite/sessions/start', { method: 'POST' })
  return await readJson<ReciteSessionPayload>(response)
}

/**
 * 点「会 / 不会」时先存草稿：只写 recite_card_drafts，不推进轮次。
 * 家长在另一台设备上打开同一会话，也能读到这份计数再确认。
 */
export async function saveReciteDraft(
  sessionId: string,
  draft: { cardId: string; result: 'known' | 'unknown' | 'correct' | 'skipped'; answer?: string; attempts?: number },
): Promise<ReciteDraftPayload> {
  const response = await apiFetch('/api/recite/sessions/' + encodeURIComponent(sessionId) + '/drafts', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(draft),
  })
  return await readJson<ReciteDraftPayload>(response)
}

/**
 * 家长端「确定」后统一提交：把本地攒下的全部卡片判定一次写进 Server。
 * 每次学习的卡片数可能超过单请求上限，调用方按 30 张一批循环提交。
 */
export async function commitReciteSession(
  sessionId: string,
  answers: ReciteCommitAnswer[],
): Promise<ReciteCommitResponse> {
  const response = await apiFetch('/api/recite/sessions/' + encodeURIComponent(sessionId) + '/commit', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ answers }),
  })
  const data = await readJson<ReciteCommitResponse>(response)
  invalidateApiCache(['recite-task', 'recite-session', 'study-plan', 'achievements', 'history'])
  return data
}

export interface ReciteRecordingSummary {
  id: string
  /** uploading = 分片还没传齐，ready = 可播放 */
  status?: 'uploading' | 'ready'
  createdAt: number
  durationMs: number
  mime: string
  size: number
  /** 这段录音分了几片（上传时用） */
  partCount?: number
  /** 属于第几次学习；老数据 / 未关联会话时缺失 */
  sessionIndex?: number
  sessionId?: string
  /** 所在周的周一 0 点 */
  weekStart?: number
  /** 片段开始录制的时间（客户端毫秒），同一次学习的多段按它排时间顺序 */
  recordedAt?: number
  /** 片段在这次学习里的序号（从 0 起），与 recordedAt 一起保证拼接顺序不出错 */
  segmentIndex?: number
}

/** 课堂录音列表：服务端只保留最近 15 天 */
export async function fetchReciteRecordings(limit = 20): Promise<ReciteRecordingSummary[]> {
  const response = await apiFetch('/api/recite/recordings?limit=' + encodeURIComponent(String(limit)))
  const data = await readJson<{ recordings: ReciteRecordingSummary[] }>(response)
  return Array.isArray(data.recordings) ? data.recordings : []
}

/** 统一删除若干条录音（音频分片一起删），返回实际删掉的条数 */
export async function deleteReciteRecordings(ids: string[]): Promise<number> {
  const response = await apiFetch('/api/recite/recordings', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ids }),
  })
  const data = await readJson<{ deleted: number }>(response)
  return Number(data.deleted) || 0
}

/**
 * 录音分三步上传：先建记录，再逐片传，最后 complete。
 * 分片上传的意义是某一片失败只重传那一片，不会因为一次超时把整段录音丢掉。
 */
export async function createReciteRecording(input: {
  sessionId?: string
  mime: string
  durationMs: number
  sizeBytes: number
  partCount: number
  /** 片段幂等键：断网 / 关页面后从本地缓存补传，带着同一个键就不会重复入库 */
  clientKey?: string
  /** 片段开始录制的时间（客户端毫秒） */
  recordedAt?: number
  /** 片段在这次学习里的序号（从 0 起） */
  segmentIndex?: number
}): Promise<{ id: string; partCount: number; status?: 'uploading' | 'ready' }> {
  const response = await apiFetch('/api/recite/recordings', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })
  const data = await readJson<{ recording: ReciteRecordingSummary }>(response)
  return {
    id: data.recording.id,
    partCount: data.recording.partCount || input.partCount,
    status: data.recording.status,
  }
}

/** 上传一片（同序号重复上传会覆盖，可安全重试） */
export async function uploadReciteRecordingPart(
  id: string,
  index: number,
  audio: string,
): Promise<void> {
  const response = await apiFetch(
    '/api/recite/recordings/' + encodeURIComponent(id) + '/parts/' + index,
    {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ audio }),
    },
  )
  await readJson<{ ok: boolean }>(response)
}

/** 分片齐了再调用：服务端校验片数，齐了才让这条录音出现在列表里 */
export async function completeReciteRecording(id: string): Promise<ReciteRecordingSummary> {
  const response = await apiFetch('/api/recite/recordings/' + encodeURIComponent(id) + '/complete', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  })
  const data = await readJson<{ recording: ReciteRecordingSummary }>(response)
  return data.recording
}

/** 取一条录音的整段音频（base64）；接口同源带 Bearer，页面再转 Blob URL 播放 */
export async function fetchReciteRecordingAudio(id: string): Promise<{ audio: string; mime: string }> {
  const response = await apiFetch('/api/recite/recordings/' + encodeURIComponent(id) + '/audio')
  return await readJson<{ audio: string; mime: string }>(response)
}

export async function answerReciteCard(
  sessionId: string,
  cardId: string,
  input: { result: 'known' | 'unknown' | 'correct' | 'skipped'; answer?: string; attempts?: number; requestId: string },
): Promise<ReciteAnswerResponse> {
  const path = input.result === 'correct' || input.result === 'skipped' ? 'spelling' : 'result'
  const response = await apiFetch('/api/recite/sessions/' + encodeURIComponent(sessionId) + '/cards/' + encodeURIComponent(cardId) + '/' + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(input),
  })
  return await readJson<ReciteAnswerResponse>(response)
}
