/**
 * routes.js — 全部 /api/* 路由（从 dict-server.mjs 的 router 段移植）
 *
 * 与本地版的差异：
 *  - 入口是纯函数 handleApi(method, pathname, searchParams, body, app) 返回 {status, body}，
 *    不再直接操作 http 的 req/res；Worker fetch 和 Node 测试共用这一个入口；
 *  - 删除了 /api/sync/*（快照同步退役）和 /api/dict/keys（百度密钥改 Worker secret）；
 *  - /api/dict/sources 不再有 local 字段（云端没有本地词典）。
 *
 * 鉴权不在这一层：index.js 在进入 handleApi 之前统一校验 Bearer 令牌。
 */

import { normalizeText, capitalizeSentence } from './text.js'
import { MY_WORDS_COUNT } from './my-words.js'
import {
  ensureEntry, getCacheEntry, getCacheEntries, cacheStats, batchSearchError,
  mapConcurrent, isSentence, isPhrase, MAX_BATCH_SEARCH_ITEMS, BATCH_SEARCH_CONCURRENCY,
} from './dict.js'
import {
  applyReview, withoutMarks, enrichItem, nextDueAt, normalizeScope,
  REVIEW_ACTIONS, TALLY_KINDS, PURE_MARK_ACTIONS, REVIEW_INTERVALS,
  DAY, startOfDay, startOfWeek, pushMark, countOf, hasReviewKey, rememberReviewKey,
} from './review.js'
import {
  syncListTranslation, selectedTranslation, recordStudyEvent,
  loadLabels, saveLabels, loadGoal, saveGoal, loadPrints, savePrints,
  uniquePrintId, printBatchItemsKey, enrichBatch, detectType,
  normalizeSenseIds, normalizeCustomTranslations, normalizeTranslationIds,
  DEFAULT_LIST_ID, MAX_LABEL_LENGTH, MAX_LIBRARY_ID_LENGTH,
  MAX_PRINT_BATCHES, DEFAULT_PRINT_LIMIT, MAX_PRINT_TITLE, PRINT_KINDS,
} from './lists.js'
import {
  loadGameConfig, saveGameConfig, MAX_GAME_LIST_IDS, MAX_GAME_LIST_ID_LENGTH,
  MAX_GAME_WORDS, MAX_GAME_WORD_LENGTH,
  MAX_CHALLENGE_LEVELS, MIN_CHALLENGE_WORDS_PER_LEVEL, MAX_CHALLENGE_WORDS_PER_LEVEL,
} from './games.js'
import { progressRow } from './study-lists.js'
import { enqueuePrefetch, enqueuePhoneticPrefetch, enqueueFullPhoneticPrefetch, currentPrefetchState } from './prefetch.js'
import { synthesizeSpeech, ttsStatus, ttsConfigured, MAX_TTS_TEXT_LENGTH } from './tts.js'
import { enqueueTtsPrefill, currentTtsPrefillState } from './tts-prefill.js'

/**
 * 列表名：lists 表里有这一行就用行里的名字；没有时只有默认列表兜底，
 * 其余列表返回 null 表示不存在。
 */
async function ensureListName(app, listId) {
  const name = await app.listsStore.listName(listId)
  if (name !== null) return name
  return listId === DEFAULT_LIST_ID ? '默认列表' : null
}

// 新分组排到最前面：列表按 batchOrder 的顺序展示，追加到末尾会让新分组沉底。
function ensureBatchInOrder(list, batchKey) {
  if (!batchKey) return
  const order = Array.isArray(list.batchOrder) ? list.batchOrder : []
  if (!order.includes(batchKey)) list.batchOrder = [batchKey, ...order]
}

/** 打印档只引用少量词：按引用加载对应列表及词条，不扫描学习库。 */
async function loadReferencedLists(app, refs) {
  const grouped = new Map()
  for (const ref of Array.isArray(refs) ? refs : []) {
    const id = String(ref?.listId ?? '')
    const word = normalizeText(ref?.word)
    if (!id || !word) continue
    if (!grouped.has(id)) grouped.set(id, new Set())
    grouped.get(id).add(word)
  }
  const lists = []
  for (const [id, words] of grouped) {
    const list = await app.listsStore.listMeta(id)
    if (!list) continue
    list.words = await app.listsStore.selectWords(id, [...words])
    lists.push(list)
  }
  return lists
}

/** 打卡前给命中词逐词拍一份进度列快照，落盘前比对出真正变化的词 */
function progressSnapshot(listId, words) {
  return new Map(words.map(item => [item.word, progressRow(listId, item)]))
}

/** 快照里没有的词视为没动过；快照前后一致的词（幂等跳过）也不写回 */
function changedProgressWords(listId, words, before) {
  return words.filter(item => {
    const prior = before.get(item.word)
    return prior !== undefined
      && JSON.stringify(prior) !== JSON.stringify(progressRow(listId, item))
  })
}

/**
 * 复习打卡（tally / done / again / stop）的行级实现：
 * 只 SELECT 命中词、只 UPDATE 进度列真正变化的词。
 * 校验顺序、幂等逻辑和返回结构保持一致。
 */
async function reviewRowLevel(app, listId, body) {
  const env = app.env
  const listName = await ensureListName(app, listId)
  if (listName === null) return { status: 404, body: { error: 'list not found' } }
  const action = String(body?.action || 'done')
  if (!REVIEW_ACTIONS.has(action)) return { status: 400, body: { error: 'unknown action' } }
  if (action === 'tally' && !TALLY_KINDS.has(body?.successKind)) {
    return { status: 400, body: { error: 'tally requires successKind' } }
  }
  const raw = Array.isArray(body?.words) ? body.words : []
  const targets = new Set(raw.map(normalizeText).filter(Boolean))
  if (targets.size === 0) return { status: 400, body: { error: 'missing words' } }
  // 打卡只用到列表的 id / name / 命中词：applyReview 不碰列表的其余字段
  const words = await app.listsStore.selectWords(listId, [...targets])
  const list = { id: listId, name: listName, words }
  const rawIds = body?.requestIds && typeof body?.requestIds === 'object' ? body.requestIds : {}
  const requestIds = new Map()
  for (const word of targets) {
    const supplied = typeof rawIds[word] === 'string' ? rawIds[word] : ''
    const current = words.find(item => item.word === word)
    const fallback = [
      listId,
      word,
      current?.stage ?? 0,
      current ? nextDueAt(current, env) ?? 'new' : 'new',
      action,
      body?.scope || '',
      body?.successKind || '',
    ].join('|')
    requestIds.set(word, supplied || fallback)
  }
  const before = progressSnapshot(listId, words)
  const { updated, items } = await applyReview(list, targets, action, {
    scope: body?.scope,
    successKind: body?.successKind,
    requestIds,
    now: Date.now(),
    hasRequest: requestId => app.history.hasRequest(requestId),
    onEvent: event => recordStudyEvent(app, list, event),
  }, app)
  const changed = changedProgressWords(listId, words, before)
  await app.listsStore.saveWordProgress(listId, changed)
  console.log('[study ~]  ', action, updated, '->', listId)
  return { status: 200, body: { ok: true, updated, updatedWords: changed.map(item => item.word), items } }
}

/**
 * 撤销本周期内最近一次会拼 / 会读 / 知意：软删事件、回退计数，
 * 同样只写真正变化的词。
 */
async function tallyUndoRowLevel(app, listId, body) {
  const env = app.env
  const listName = await ensureListName(app, listId)
  if (listName === null) return { status: 404, body: { error: 'list not found' } }
  const kind = String(body?.successKind || '')
  if (!TALLY_KINDS.has(kind)) return { status: 400, body: { error: 'invalid successKind' } }
  const scope = normalizeScope(body?.scope)
  const now = Number(body?.now) || Date.now()
  const from = scope === 'week' ? startOfWeek(now, env) : startOfDay(now, env)
  const raw = Array.isArray(body?.words) ? body.words : []
  const targets = new Set(raw.map(normalizeText).filter(Boolean))
  if (targets.size === 0) return { status: 400, body: { error: 'missing words' } }
  const words = await app.listsStore.selectWords(listId, [...targets])
  const before = progressSnapshot(listId, words)
  let undone = 0
  const undoneWords = []
  const items = []
  for (const item of words) {
    // 事件表是唯一来源：软删本周期内最近一条 tally 事件，累计计数跟着回退
    const result = await app.history.undoTallyEvent({ listId, word: item.word, action: kind, from })
    if (result.deleted > 0) {
      if (kind === 'spelling') item.spellingCount = Math.max(0, countOf(item.spellingCount) - 1)
      else if (kind === 'reading') item.readingCount = Math.max(0, countOf(item.readingCount) - 1)
      else item.rememberedCount = Math.max(0, countOf(item.rememberedCount) - 1)
      item.markCount = Math.max(0, countOf(item.markCount) - 1)
      undone++
      undoneWords.push(item.word)
    }
    items.push(enrichItem(item, now, env))
  }
  await app.listsStore.saveWordProgress(listId, changedProgressWords(listId, words, before))
  console.log('[study ~]  tally-undo', kind, undone, '->', listId)
  return { status: 200, body: { ok: true, undone, undoneWords, items } }
}

/** 一次请求按顺序处理多个熟悉度操作；客户端会把连续点击合并成 count。 */
async function tallyBatchRowLevel(app, listId, body) {
  const listName = await ensureListName(app, listId)
  if (listName === null) return { status: 404, body: { error: 'list not found' } }
  const operations = Array.isArray(body?.operations) ? body.operations : []
  if (operations.length === 0 || operations.length > 100) {
    return { status: 400, body: { error: 'invalid operations' } }
  }
  const processed = []
  for (const operation of operations) {
    const requestId = String(operation?.requestId || '').trim()
    const action = String(operation?.action || '')
    const count = Number(operation?.count)
    const word = normalizeText(operation?.word)
    const kind = String(operation?.successKind || '')
    if (!requestId || !word || !['tally', 'undo'].includes(action) || !TALLY_KINDS.has(kind)
      || !Number.isInteger(count) || count < 1 || count > 100) {
      return { status: 400, body: { error: 'invalid tally operation' } }
    }
    for (let index = 0; index < count; index++) {
      const id = requestId + ':' + index
      const claimed = await app.db.run(
        'INSERT OR IGNORE INTO study_tally_operations (request_id, list_id, created_at) VALUES (?, ?, ?)',
        id, listId, Date.now(),
      )
      if (Number(claimed) === 0) continue
      const result = action === 'tally'
        ? await reviewRowLevel(app, listId, {
          words: [word], action: 'tally', scope: operation.scope, successKind: kind,
          requestIds: { [word]: id },
        })
        : await tallyUndoRowLevel(app, listId, {
          words: [word], scope: operation.scope, successKind: kind,
        })
      if (result.status !== 200) return result
    }
    processed.push(requestId)
  }
  return { status: 200, body: { ok: true, processed } }
}

/** plan 里某个词的本周期熟悉度计数；聚合表里查不到就给全零，结构和逐词版一致 */
const EMPTY_TALLY_COUNTS = { spelling: 0, reading: 0, meaning: 0 }
function planTallyCounts(tallies, listId, word) {
  const wordKey = normalizeText(word)
  const day = tallies.day.get(listId)?.get(wordKey) || { ...EMPTY_TALLY_COUNTS }
  const week = tallies.week.get(listId)?.get(wordKey) || { ...EMPTY_TALLY_COUNTS }
  return { day, week }
}

export async function handleApi(method, pathname, searchParams, body, app) {
  const env = app.env
  // ── 探活（免鉴权，由 index.js 放行） ─────────────────────────────────────
  if (method === 'GET' && pathname === '/api/health') {
    return { status: 200, body: { ok: true, time: Date.now() } }
  }

  // ── Dict ──────────────────────────────────────────────────────────────
  if (method === 'GET' && pathname === '/api/dict') {
    const queryText = String(searchParams.get('word') ?? '').trim().replace(/\s+/g, ' ')
    const word = normalizeText(queryText)
    if (!word) return { status: 400, body: { error: 'missing ?word=' } }
    const refresh = searchParams.get('refresh') === '1'
    const cached = await getCacheEntry(word, app)
    // 只有「抓齐了」而且句子翻译确实来自百度的缓存才敢直接用；
    // 上次半路失败的、翻译来源不明的都往下重抓一遍
    const sentenceNeedsRefresh = isSentence(word)
      && (cached?.translationSource !== 'baidu' || !cached?.phonetic
        || cached?.phoneticStatus === 'partial' || cached?.translationStatus !== 'ok')
    if (cached && cached.status === 'ok' && !refresh && !sentenceNeedsRefresh) {
      return { status: 200, body: Object.assign({}, cached, { fromCache: true }) }
    }
    try {
      const entry = await ensureEntry(queryText, refresh, app)
      return { status: 200, body: Object.assign({}, entry, { fromCache: false }) }
    } catch (e) {
      console.warn('[dict]', word, e.message)
      // 抓取彻底失败时，有旧缓存就先给旧的，别让页面空着
      if (cached) return { status: 200, body: Object.assign({}, cached, { fromCache: true }) }
      return { status: 502, body: { error: 'fetch failed' } }
    }
  }

  // POST /api/dict/search-batch  — 批量执行与首页相同的完整查询链路。
  if (method === 'POST' && pathname === '/api/dict/search-batch') {
    if (!Array.isArray(body?.words)) return { status: 400, body: { error: 'missing words' } }

    const words = []
    const seen = new Set()
    for (const raw of body.words) {
      const word = normalizeText(raw)
      if (!word || seen.has(word)) continue
      seen.add(word)
      words.push({ word, queryText: String(raw ?? '').trim().replace(/\s+/g, ' ') })
    }
    if (words.length === 0) return { status: 400, body: { error: 'missing words' } }
    if (words.length > MAX_BATCH_SEARCH_ITEMS) {
      return { status: 400, body: { error: 'too many words', max: MAX_BATCH_SEARCH_ITEMS } }
    }

    const results = await mapConcurrent(words, BATCH_SEARCH_CONCURRENCY, async ({ word, queryText }) => {
      try {
        // ensureEntry 是首页 GET /api/dict 使用的同一条缓存 → 外部接口链路。
        const entry = await ensureEntry(queryText || word, false, app)
        if (String(entry?.translation ?? '').trim()) return { word, ok: true, entry }
        return { word, ok: false, entry, error: batchSearchError(entry) }
      } catch (error) {
        console.warn('[dict-batch]', word, error?.message || error)
        return {
          word,
          ok: false,
          error: { code: 'fetch_failed', message: error?.message || '查询失败' },
        }
      }
    })
    const succeeded = results.filter(result => result.ok).length
    return {
      status: 200,
      body: {
        results,
        total: results.length,
        succeeded,
        failed: results.length - succeeded,
      },
    }
  }

  if (method === 'GET' && pathname === '/api/cache/stats') {
    return { status: 200, body: await cacheStats(app) }
  }

  // GET /api/tts?text=word  — 单词发音（Google TTS，base64 MP3）；GET /api/tts/status 只看能不能用
  if (method === 'GET' && pathname === '/api/tts/status') {
    return { status: 200, body: { ...ttsStatus(app), limit: MAX_TTS_TEXT_LENGTH } }
  }

  // rate = 前端倍速档位（1 正常速 / 0.5 / 0.3）：慢速交给 Google 用 speakingRate 原生念慢，音色不变；
  // speakingRate = 直接指定 Google 语速（句子整句用 0.7），传了就不看 rate
  if (method === 'GET' && pathname === '/api/tts') {
    return synthesizeSpeech(
      app,
      searchParams.get('text'),
      searchParams.get('rate'),
      searchParams.get('speakingRate'),
    )
  }

  // GET /api/tts/missing — 设置页展示所有学习列表里还没有发音缓存的词和句子
  if (method === 'GET' && pathname === '/api/tts/missing') {
    const tts = ttsStatus(app)
    const items = await app.listsStore.wordsMissingAudio(tts.voice, MAX_TTS_TEXT_LENGTH)
    return {
      status: 200,
      body: {
        tts,
        items: items.map(item => ({
          word: item.word,
          type: item.type === 'sentence' ? 'sentence' : 'word',
          listCount: Number(item.listCount) || 0,
        })),
      },
    }
  }

  // /api/tts/prefill — GET 查预合成进度，POST 把缺发音的词排进后台预合成队列
  if (pathname === '/api/tts/prefill') {
    // GET 顺带续跑：上一次 waitUntil 被平台回收在半路时，轮询进来就把队列接上
    if (method === 'GET') return { status: 200, body: await currentTtsPrefillState(app, { resume: true }) }
    if (method === 'POST') {
      if (!ttsConfigured(env)) {
        return { status: 503, body: { error: 'tts not configured: GOOGLE_TTS_API_KEY missing' } }
      }
      let texts = Array.isArray(body?.words) ? body.words.map(normalizeText).filter(Boolean) : []
      if (texts.length === 0) {
        // 不信任页面快照，入队前服务端再扫一遍当前学习列表
        texts = (await app.listsStore.wordsMissingAudio(ttsStatus(app).voice, MAX_TTS_TEXT_LENGTH)).map(row => row.word)
      }
      const queued = await enqueueTtsPrefill(texts, app)
      console.log('[tts-prefill]', texts.length, 'scanned,', queued, 'queued')
      return {
        status: 200,
        body: Object.assign({ ok: true, scanned: texts.length, queued }, await currentTtsPrefillState(app)),
      }
    }
  }

  // GET /api/dict/sources  — 查词链路状态：能不能联网、缓存多少、百度密钥配没配
  if (method === 'GET' && pathname === '/api/dict/sources') {
    const hasKey = Boolean(String(env.BAIDU_TRANSLATE_API_KEY ?? ''))
    const hasAppId = Boolean(String(env.BAIDU_TRANSLATE_APP_ID ?? ''))
    const baidu = {
      hasKey,
      hasAppId,
      keyHint: hasKey ? '••••' + String(env.BAIDU_TRANSLATE_API_KEY).slice(-4) : '',
      appIdHint: hasAppId ? '••••' + String(env.BAIDU_TRANSLATE_APP_ID).slice(-4) : '',
    }
    return {
      status: 200,
      body: {
        network: !app.config.noNetwork,
        cache: await cacheStats(app),
        personal: {
          id: 'my-words',
          name: '我的词典',
          file: 'vocab/my_words.csv',
          count: MY_WORDS_COUNT,
          available: true,
        },
        external: [
          {
            id: 'dictionaryapi',
            name: 'Free Dictionary API',
            url: 'https://api.dictionaryapi.dev',
            needsKey: false,
            available: !app.config.noNetwork,
          },
          {
            id: 'baidu',
            name: '百度翻译',
            url: String(env.BAIDU_TRANSLATE_API_URL || '')
              || 'https://fanyi-api.baidu.com/ait/api/aiTextTranslate',
            needsKey: true,
            available: !app.config.noNetwork && hasKey && hasAppId,
            ...baidu,
          },
        ],
      },
    }
  }

  // GET /api/dict/missing-phonetics — 设置页展示所有学习列表里缺音标的词
  if (method === 'GET' && pathname === '/api/dict/missing-phonetics') {
    const items = await app.listsStore.wordsMissingPhonetic()
    return {
      status: 200,
      body: {
        items: items.map(item => ({
          word: item.word,
          type: item.type === 'sentence' ? 'sentence' : 'word',
          listCount: Number(item.listCount) || 0,
        })),
      },
    }
  }

  // POST /api/dict/repair-phonetics — 只补音标并同步回学习列表快照，不重新翻译中文
  if (method === 'POST' && pathname === '/api/dict/repair-phonetics') {
    let words = Array.isArray(body?.words)
      ? body.words.map(normalizeText).filter(Boolean)
      : []
    if (words.length === 0) {
      words = (await app.listsStore.wordsMissingPhonetic()).map(row => row.word)
    }
    const queued = await enqueueFullPhoneticPrefetch(words, app)
    return {
      status: 200,
      body: Object.assign({ ok: true, scanned: words.length, queued }, await currentPrefetchState(app)),
    }
  }

  // POST /api/dict/batch  — 只读缓存的批量查询，打印卡片前先把已有释义捞出来
  if (method === 'POST' && pathname === '/api/dict/batch') {
    const words = Array.isArray(body?.words) ? body.words : []
    const cache = await getCacheEntries(words, app)
    const entries = {}
    const missing = []
    const incomplete = []
    for (const raw of words) {
      const word = normalizeText(raw)
      if (!word || entries[word]) continue
      const entry = cache[word]
      if (!entry) {
        if (!missing.includes(word)) missing.push(word)
        continue
      }
      entries[word] = entry
      // 在缓存里但没抓齐：前端可以据此提示「还能补齐」
      if (entry.status !== 'ok' || (isSentence(word) && (!entry.phonetic
        || entry.phoneticStatus === 'partial' || entry.translationStatus !== 'ok'))) incomplete.push(word)
    }
    return { status: 200, body: { entries, missing, incomplete } }
  }

  // /api/dict/prefetch  — GET 查补齐进度，POST 把词排进后台补齐队列
  if (pathname === '/api/dict/prefetch') {
    if (method === 'GET') return { status: 200, body: await currentPrefetchState(app) }
    if (method === 'POST') {
      const queued = await enqueuePrefetch(body?.words, body?.force === true, app)
      return { status: 200, body: Object.assign({ ok: true, queued }, await currentPrefetchState(app)) }
    }
  }

  // POST /api/dict/repair  — 不传 words 就扫所有学习列表，把缺音标/释义的词排队补齐
  if (method === 'POST' && pathname === '/api/dict/repair') {
    let words = Array.isArray(body?.words) ? body.words.map(normalizeText).filter(Boolean) : []
    if (words.length === 0) {
      words = (await app.listsStore.wordsNeedingRepair()).map(row => row.word)
    }
    const queued = await enqueuePrefetch(words, body?.force === true, app)
    console.log('[repair]   ', words.length, 'scanned,', queued, 'queued')
    return {
      status: 200,
      body: Object.assign({ ok: true, scanned: words.length, queued }, await currentPrefetchState(app)),
    }
  }

  // ── Lists ─────────────────────────────────────────────────────────────

  // GET /api/lists
  if (method === 'GET' && pathname === '/api/lists') {
    const lists = await app.listsStore.listSummaries()
    return {
      status: 200,
      body: lists.map(l => ({ id: l.id, name: l.name, createdAt: Number(l.createdAt), wordCount: Number(l.wordCount) })),
    }
  }

  // POST /api/lists  — create new list
  if (method === 'POST' && pathname === '/api/lists') {
    const name = body?.name?.trim()
    if (!name) return { status: 400, body: { error: 'missing name' } }
    if (await app.listsStore.nameExists(name)) {
      return { status: 409, body: { ok: false, error: '同名列表已存在' } }
    }
    const id = 'list_' + Date.now()
    const createdAt = Date.now()
    await app.listsStore.insertList({ id, name, createdAt })
    console.log('[list +]   ', name)
    return { status: 200, body: { ok: true, id, name } }
  }

  // Match /api/lists/:id  和  /api/lists/:id/<subpath>
  const listMatch = pathname.match(/^\/api\/lists\/([^/]+)(?:\/(.+))?$/)
  if (listMatch) {
    const listId  = decodeURIComponent(listMatch[1])
    const subpath = listMatch[2] || ''
    // 高频只读端点直接按主键/索引读取，避免为了一个列表或词载入整库。
    if (method === 'GET' && subpath === 'words') {
      const name = await ensureListName(app, listId)
      if (name === null) return { status: 404, body: { error: 'list not found' } }
      const now = Date.now()
      return { status: 200, body: (await app.listsStore.listWords(listId)).map(w => enrichItem(w, now, env)) }
    }
    if (method === 'GET' && subpath === 'batches') {
      const name = await ensureListName(app, listId)
      if (name === null) return { status: 404, body: { error: 'list not found' } }
      const meta = await app.listsStore.batchMeta(listId)
      return { status: 200, body: { batchNames: meta.names, batchOrder: meta.order, batchNotes: meta.notes } }
    }
    // 复习打卡 / 撤销熟悉度是高频写操作：走行级更新，不再整库重写
    if (method === 'POST' && subpath === 'review') return await reviewRowLevel(app, listId, body)
    if (method === 'POST' && subpath === 'suspend') {
      if (await ensureListName(app, listId) === null) return { status: 404, body: { error: 'list not found' } }
      const words = Array.isArray(body?.words) ? body.words : []
      if (words.length === 0) return { status: 400, body: { error: 'missing words' } }
      const suspended = await app.listsStore.setSuspended(listId, words, Date.now())
      return { status: 200, body: { ok: true, suspended } }
    }
    if (method === 'POST' && subpath === 'resume') {
      if (await ensureListName(app, listId) === null) return { status: 404, body: { error: 'list not found' } }
      const words = Array.isArray(body?.words) ? body.words : []
      if (words.length === 0) return { status: 400, body: { error: 'missing words' } }
      const resumed = await app.listsStore.setSuspended(listId, words, null)
      return { status: 200, body: { ok: true, resumed } }
    }
    if (method === 'POST' && subpath === 'tally-undo') return await tallyUndoRowLevel(app, listId, body)
    if (method === 'POST' && subpath === 'tally-batch') return await tallyBatchRowLevel(app, listId, body)
    const list    = await app.listsStore.listMeta(listId)
    if (!list) return { status: 404, body: { error: 'list not found' } }

    // PATCH /api/lists/:id  — rename
    if (method === 'PATCH' && subpath === '') {
      const name = body?.name?.trim()
      if (!name) return { status: 400, body: { error: 'missing name' } }
      if (await app.listsStore.nameExists(name, listId)) {
        return { status: 409, body: { ok: false, error: '同名列表已存在' } }
      }
      await app.listsStore.renameList(listId, name)
      console.log('[list ~]   ', listId, '->', name)
      return { status: 200, body: { ok: true, id: listId, name } }
    }

    // DELETE /api/lists/:id  — 默认列表不可删除
    if (method === 'DELETE' && subpath === '') {
      if (listId === DEFAULT_LIST_ID) {
        return { status: 400, body: { ok: false, error: '默认列表不可删除' } }
      }
      await app.listsStore.deleteList(listId)
      console.log('[list -]   ', listId)
      return { status: 200, body: { ok: true } }
    }

    // POST /api/lists/:id/words  — add single word / sentence
    if (method === 'POST' && subpath === 'words') {
      const word = normalizeText(body?.text ?? body?.word)
      if (!word) return { status: 400, body: { error: 'missing text' } }
      if ((await app.listsStore.selectWords(listId, [word])).length) {
        return { status: 200, body: { ok: false, reason: 'already exists' } }
      }
      const sourceIds = Array.isArray(body.sourceIds) ? body.sourceIds : []
      const senseIds  = normalizeSenseIds(body?.senseIds)
      const translationIds = normalizeTranslationIds(body?.translationIds)
      const customTranslations = normalizeCustomTranslations(body?.customTranslations)
      const type = detectType(word, sourceIds)
      const item = {
        word,
        type,
        sourceIds,
        addedAt: Date.now(),
      }
      if (type === 'sentence') item.displayText = capitalizeSentence(body?.text ?? body?.word ?? word)
      const phonetic = String(body?.phonetic ?? '').trim()
      if (phonetic) item.phonetic = phonetic
      if (senseIds.length) item.senseIds = senseIds
      if (translationIds.length) item.translationIds = translationIds
      if (customTranslations.length) item.customTranslations = customTranslations
      const translation = String(body?.translation ?? '').trim()
        || (customTranslations.length ? selectedTranslation(undefined, [], customTranslations) : '')
      if (translation) item.translation = translation
      const batchKey = String(body?.batchKey ?? '').trim()
      const batchName = batchKey ? String(body?.batchName ?? '').trim() : ''
      if (batchName.length > 40) return { status: 409, body: { ok: false, error: '标签过长' } }
      if (batchKey) item.batchKey = batchKey
      if (batchKey) ensureBatchInOrder(list, batchKey)
      if (batchKey && batchName) list.batchNames[batchKey] = batchName
      await app.listsStore.insertWords(
        listId, [item], batchKey ? { names: list.batchNames, order: list.batchOrder, notes: list.batchNotes } : undefined,
      )
      // 加入学习只保存搜索页传来的快照；缺失的音标等数据交给后台补齐，不阻塞响应。
      const queued = await enqueuePhoneticPrefetch([word], app)
      console.log('[word +]   ', word, '->', listId)
      return { status: 200, body: { ok: true, item, queued } }
    }

    // GET /api/lists/:id/batches  — 每个批次（自然日）的显示名
    if (method === 'GET' && subpath === 'batches') {
      return { status: 200, body: { batchNames: list.batchNames ?? {}, batchOrder: list.batchOrder ?? [], batchNotes: list.batchNotes ?? {} } }
    }

    // PATCH /api/lists/:id/batches  — 重命名某个批次；name 空串=重置为日期
    if (method === 'PATCH' && subpath === 'batches') {
      if (Array.isArray(body?.order)) {
        const order = [...new Set(body.order.map(value => String(value ?? '').trim()).filter(Boolean))]
        await app.listsStore.updateBatchOrder(listId, order)
        console.log('[list ~]   ', listId, 'batch order', order)
        return { status: 200, body: { ok: true, batchNames: list.batchNames ?? {}, batchOrder: order, batchNotes: list.batchNotes ?? {} } }
      }
      const date = String(body?.date ?? '').trim()
      if (!/^\d{4}-\d{2}-\d{2}$/.test(date) && !/^b:/.test(date)) return { status: 400, body: { error: 'invalid date' } }
      if ('note' in (body || {})) {
        const note = String(body?.note ?? '').trim()
        if (note.length > 500) return { status: 409, body: { ok: false, error: '备注过长' } }
        if (note) list.batchNotes[date] = note
        else delete list.batchNotes[date]
        await app.listsStore.updateBatchNotes(listId, list.batchNotes)
        console.log('[list ~]   ', listId, 'batch note', date, '->', note || '(空)')
        return { status: 200, body: { ok: true, batchNotes: list.batchNotes } }
      }
      const name = String(body?.name ?? '').trim()
      if (name.length > 40) return { status: 409, body: { ok: false, error: '标签过长' } }
      if (name) list.batchNames[date] = name
      else delete list.batchNames[date]
      await app.listsStore.updateBatchNames(listId, list.batchNames, list.batchOrder, list.batchNotes)
      console.log('[list ~]   ', listId, 'batch', date, '->', name || '(日期)')
      return { status: 200, body: { ok: true, batchNames: list.batchNames, batchNotes: list.batchNotes ?? {} } }
    }

    // DELETE /api/lists/:id/words/:text  — remove one item
    const wordPathMatch = subpath.match(/^words\/(.+)$/)
    if (method === 'DELETE' && wordPathMatch) {
      const target = normalizeText(decodeURIComponent(wordPathMatch[1]))
      const removed = await app.listsStore.removeWords(listId, [target])
      if (!removed) return { status: 404, body: { ok: false, reason: 'not found' } }
      console.log('[word -]   ', target, '<-', listId)
      return { status: 200, body: { ok: true } }
    }

    // PATCH /api/lists/:id/words/:text  — 改这个词这一阶段要背的释义
    if (method === 'PATCH' && wordPathMatch) {
      const target = normalizeText(decodeURIComponent(wordPathMatch[1]))
      const item = (await app.listsStore.selectWords(listId, [target]))[0]
      if (!item) return { status: 404, body: { ok: false, reason: 'not found' } }
      if ('batchKey' in (body || {})) {
        const batchKey = String(body?.batchKey ?? '').trim()
        const batchName = batchKey ? String(body?.batchName ?? '').trim() : ''
        if (batchName.length > 40) return { status: 409, body: { ok: false, error: '标签过长' } }
        if (batchKey) ensureBatchInOrder(list, batchKey)
        if (batchKey && batchName) list.batchNames[batchKey] = batchName
        await app.listsStore.updateWordBatch(
          listId, target, batchKey,
          batchKey ? { names: list.batchNames, order: list.batchOrder, notes: list.batchNotes } : undefined,
        )
        console.log('[word ~]   ', target, 'moved to batch', batchKey || '(date)')
        return { status: 200, body: { ok: true } }
      }
      if ('senseIds' in (body || {})) {
        const senseIds = normalizeSenseIds(body?.senseIds)
        if (senseIds.length) item.senseIds = senseIds
        else delete item.senseIds
      }
      if ('translationIds' in (body || {})) {
        const translationIds = normalizeTranslationIds(body?.translationIds)
        if (translationIds.length) item.translationIds = translationIds
        else delete item.translationIds
      }
      if ('customTranslations' in (body || {})) {
        const customTranslations = normalizeCustomTranslations(body?.customTranslations)
        if (customTranslations.length) item.customTranslations = customTranslations
        else delete item.customTranslations
      }
      if ('translation' in (body || {})) {
        const translation = String(body?.translation ?? '').trim()
        if (translation) item.translation = translation
        else if (item.customTranslations?.length) item.translation = selectedTranslation(undefined, [], item.customTranslations)
        else delete item.translation
      }
      await app.listsStore.updateWordContent(listId, item)
      console.log('[word ~]   ', target, 'updated selections')
      return { status: 200, body: { ok: true, item: enrichItem(item, Date.now(), env) } }
    }

    // POST /api/lists/:id/remove  — 批量移除词条
    if (method === 'POST' && subpath === 'remove') {
      const targets = new Set()
      for (const raw of (Array.isArray(body?.words) ? body.words : [])) {
        const word = normalizeText(typeof raw === 'string' ? raw : raw?.text ?? raw?.word)
        if (word) targets.add(word)
      }
      if (targets.size === 0) return { status: 400, body: { error: 'missing words' } }
      const removed = await app.listsStore.removeWords(listId, [...targets])
      // 一个都没对上就不写盘（比如界面上的选中项已经被别处删掉了）
      console.log('[word -]   ', removed, 'removed <-', listId)
      return { status: 200, body: { ok: true, removed, missing: targets.size - removed } }
    }

    // POST /api/lists/:id/import  — bulk import
    if (method === 'POST' && subpath === 'import') {
      const raw = Array.isArray(body?.items)
        ? body.items
        : (body?.words || []).map(w => ({ text: w, sourceIds: body?.sourceIds }))
      let added = 0, skipped = 0
      const fresh = []
      const candidates = raw.map(entry => normalizeText(entry?.text ?? entry)).filter(Boolean)
      const existing = await app.listsStore.selectWords(listId, candidates)
      const seen = new Set(existing.map(item => item.word))
      const importBatchKey = String(body?.batchKey ?? '').trim()
      const importBatchName = importBatchKey ? String(body?.batchName ?? '').trim() : ''
      if (importBatchName.length > 40) return { status: 409, body: { ok: false, error: '标签过长' } }
      // 批量查询页已经完成查词和中文选择：优先原样保存前端快照。
      // 缓存兜底只读一次，导入过程绝不发起查询。
      const cache = await getCacheEntries(candidates, app)
      const freshItems = []
      for (const entry of raw) {
        const word = normalizeText(entry?.text ?? entry)
        if (!word || seen.has(word)) { if (word) skipped++; continue }
        const sourceIds = Array.isArray(entry?.sourceIds) ? entry.sourceIds : []
        const senseIds  = normalizeSenseIds(entry?.senseIds)
        const translationIds = normalizeTranslationIds(entry?.translationIds)
        const customTranslations = normalizeCustomTranslations(entry?.customTranslations)
        const type = detectType(word, sourceIds)
        const item = {
          word,
          type,
          sourceIds,
          addedAt: Date.now(),
        }
        if (type === 'sentence') item.displayText = capitalizeSentence(entry?.text ?? entry ?? word)
        const phonetic = String(entry?.phonetic ?? '').trim()
        if (phonetic) item.phonetic = phonetic
        if (senseIds.length) item.senseIds = senseIds
        if (translationIds.length) item.translationIds = translationIds
        if (customTranslations.length) item.customTranslations = customTranslations
        // 批量查询页已经完成查词和中文选择：优先原样保存前端快照。
        const snapshot = String(entry?.translation ?? '').trim()
        const selected = snapshot || selectedTranslation(cache[word], translationIds, customTranslations)
        if (selected) item.translation = selected
        if (importBatchKey) item.batchKey = importBatchKey
        freshItems.push(item)
        seen.add(word)
        fresh.push(word)
        added++
      }
      if (importBatchKey && fresh.length > 0) ensureBatchInOrder(list, importBatchKey)
      if (importBatchKey && importBatchName && fresh.length > 0) list.batchNames[importBatchKey] = importBatchName
      await app.listsStore.insertWords(
        listId, freshItems,
        importBatchKey && freshItems.length ? { names: list.batchNames, order: list.batchOrder, notes: list.batchNotes } : undefined,
      )
      // 中文已在批量查询阶段确定；导入后最多后台补音标，不重新翻译、不覆盖中文快照。
      const queued = await enqueuePhoneticPrefetch(fresh, app)
      console.log('[import]   ', added, 'added,', skipped, 'skipped ->', listId)
      return { status: 200, body: { ok: true, added, skipped, queued } }
    }

    // POST /api/lists/:id/start  — 标记一批词开始学习
    if (method === 'POST' && subpath === 'start') {
      const raw = Array.isArray(body?.words) ? body.words : []
      const targets = new Set(raw.map(normalizeText).filter(Boolean))
      if (targets.size === 0) return { status: 400, body: { error: 'missing words' } }
      const at = Number(body?.startedAt) || Date.now()
      const scope = normalizeScope(body?.scope)
      let started = 0, skipped = 0
      const items = []
      const words = await app.listsStore.selectWords(listId, [...targets])
      const before = progressSnapshot(listId, words)
      for (const item of words) {
        if (!targets.has(item.word)) continue
        // 已经在学的词默认不动，避免重复打印时把进度清零；restart 才强制重开
        if (item.startedAt && !body?.restart) {
          skipped++
        } else {
          const again = Boolean(item.startedAt)
          item.startedAt = at
          item.stage = 0
          item.reviewedAt = []
          pushMark(item, again ? 'restart' : 'start', at)
          await recordStudyEvent(app, list, { item, action: again ? 'restart' : 'start', at, scope, stage: 0 })
          started++
        }
        items.push(enrichItem(item, at, env))
      }
      await app.listsStore.saveWordProgress(listId, changedProgressWords(listId, words, before))
      console.log('[study +]  ', started, 'started,', skipped, 'skipped ->', listId)
      return { status: 200, body: { ok: true, started, skipped, startedAt: at, items } }
    }

    // POST /api/lists/:id/mark  — 只记一次打标，不动复习排期
    if (method === 'POST' && subpath === 'mark') {
      const action = String(body?.action || 'print')
      if (!PURE_MARK_ACTIONS.has(action)) {
        return { status: 400, body: { error: 'unknown action' } }
      }
      const raw = Array.isArray(body?.words) ? body.words : []
      const targets = new Set(raw.map(normalizeText).filter(Boolean))
      if (targets.size === 0) return { status: 400, body: { error: 'missing words' } }
      const scope = normalizeScope(body?.scope)
      const now = Date.now()
      let marked = 0
      const items = []
      const rawIds = body?.requestIds && typeof body.requestIds === 'object' ? body.requestIds : {}
      const words = await app.listsStore.selectWords(listId, [...targets])
      const before = progressSnapshot(listId, words)
      for (const item of words) {
        if (!targets.has(item.word)) continue
        const requestId = typeof rawIds[item.word] === 'string'
          ? rawIds[item.word]
          : [listId, item.word, action, scope || ''].join('|')
        if (hasReviewKey(item, requestId) || await app.history.hasRequest(requestId)) {
          items.push(enrichItem(item, now, env))
          continue
        }
        pushMark(item, action, now)
        if (action === 'spelling') item.spellingCount = countOf(item.spellingCount) + 1
        if (action === 'reading') item.readingCount = countOf(item.readingCount) + 1
        await recordStudyEvent(app, list, { item, action, at: now, scope, stage: item.stage, requestId })
        rememberReviewKey(item, requestId)
        marked++
        items.push(enrichItem(item, now, env))
      }
      await app.listsStore.saveWordProgress(listId, changedProgressWords(listId, words, before))
      console.log('[mark +]   ', action, scope || 'day', marked, '->', listId)
      return { status: 200, body: { ok: true, marked, items } }
    }
  }

  // GET /api/word-lists?word=  — which lists contain this word
  if (method === 'GET' && pathname === '/api/word-lists') {
    const word = normalizeText(searchParams.get('word'))
    if (!word) return { status: 400, body: { error: 'missing ?word=' } }
    const found = (await app.listsStore.listIdsForWord(word)).map(row => row.list_id)
    return { status: 200, body: { word, listIds: found } }
  }

  // ── Recite：配置端任务与学生端会话 ───────────────────────────────────────
  // GET /api/recite/tasks?from=&to= — 背词任务，配置页按周列表和学习页月历标记共用。
  // from / to 为周一 0 点毫秒（含两端），只取这段周区间；不带参数时回全量，兼容老调用。
  if (method === 'GET' && pathname === '/api/recite/tasks') {
    // 推送的那一次跨天了还没学完：先按「不会」收尾，再吐任务
    await app.recite.sweepPushedSessions(app, env)
    const fromParam = searchParams.get('from')
    const toParam = searchParams.get('to')
    const from = Number(fromParam)
    const to = Number(toParam)
    const ranged = Boolean(fromParam) && Boolean(toParam) && Number.isFinite(from) && Number.isFinite(to)
    return { status: 200, body: { tasks: await app.recite.listTasks(ranged ? { from, to } : undefined) } }
  }

  // POST /api/recite/push — 主动推送一批单词：本周次数 +1，直接建好这一次会话
  if (method === 'POST' && pathname === '/api/recite/push') {
    try {
      await app.recite.sweepPushedSessions(app, env)
      const result = await app.recite.pushSession(app, {
        env, weekStart: body?.weekStart, selections: body?.selections, spellingWords: body?.spellingWords,
      })
      return { status: 200, body: { ok: true, ...result } }
    } catch (error) {
      const status = error?.code === 'SESSION_ACTIVE' ? 409 : 400
      return { status, body: { ok: false, error: error?.message || '推送失败' } }
    }
  }

  if (method === 'GET' && pathname === '/api/recite/task') {
    await app.recite.sweepPushedSessions(app, env)
    const rawWeek = searchParams.get('weekStart')
    let current = null
    if (rawWeek === null) {
      current = await app.recite.currentTask(env)
    } else {
      const weekStart = Number(rawWeek)
      if (!Number.isFinite(weekStart)) return { status: 400, body: { error: 'weekStart 无效' } }
      current = await app.recite.getTask(weekStart)
    }
    return { status: 200, body: { task: await app.recite.taskPayload(current) } }
  }

  if (method === 'POST' && pathname === '/api/recite/preview') {
    try {
      const result = await app.recite.preview({
        env,
        weekStart: body?.weekStart,
        perSessionCount: body?.perSessionCount,
        sessionCount: body?.sessionCount,
        selections: body?.selections,
        excludeWords: body?.excludeWords,
      })
      return { status: 200, body: { ok: true, ...result } }
    } catch (error) {
      return { status: 400, body: { ok: false, error: error?.message || '选词预览失败' } }
    }
  }

  // DELETE /api/recite/task — 删除还没开始的整周任务，删掉后这一周可以重新配置
  if (method === 'DELETE' && pathname === '/api/recite/task') {
    try {
      const result = await app.recite.deleteTask({ env, weekStart: body?.weekStart })
      return { status: 200, body: { ok: true, ...result } }
    } catch (error) {
      const started = error?.code === 'TASK_STARTED'
      return { status: started ? 409 : 400, body: { ok: false, error: error?.message || '任务删除失败' } }
    }
  }

  // PUT /api/recite/task — 带 session 时只改这一次学习的单词，整周任务已经开始也能改没开始的那一次
  if (method === 'PUT' && pathname === '/api/recite/task') {
    try {
      const result = body?.planOnly
        ? await app.recite.planTask({
            env,
            weekStart: body?.weekStart,
            perSessionCount: body?.perSessionCount,
            sessionCount: body?.sessionCount,
          })
        : body?.session != null
        ? await app.recite.saveSessionWords({
            env,
            weekStart: body?.weekStart,
            session: body?.session,
            selections: body?.selections,
            spellingWords: body?.spellingWords,
          })
        : await app.recite.saveTask({
            env,
            weekStart: body?.weekStart,
            perSessionCount: body?.perSessionCount,
            sessionCount: body?.sessionCount,
            selections: body?.selections,
            excludeWords: body?.excludeWords,
            spellingWords: body?.spellingWords,
          })
      return { status: 200, body: { ok: true, ...result } }
    } catch (error) {
      const started = error?.code === 'TASK_STARTED' || error?.code === 'SESSION_STARTED'
      return { status: started ? 409 : 400, body: { ok: false, error: error?.message || '任务保存失败' } }
    }
  }

  // POST /api/recite/task/copy — 把某一次学习的单词复制到新增的最后一次（已完成 / 未完成都能复制）
  if (method === 'POST' && pathname === '/api/recite/task/copy') {
    try {
      const result = await app.recite.copySession({
        env,
        weekStart: body?.weekStart,
        session: body?.session,
      })
      return { status: 200, body: { ok: true, ...result } }
    } catch (error) {
      return { status: 400, body: { ok: false, error: error?.message || '复制失败' } }
    }
  }

  // DELETE /api/recite/task/session — 删除还没开始的一次学习（复制出来的次数），本周次数 -1
  if (method === 'DELETE' && pathname === '/api/recite/task/session') {
    try {
      const result = await app.recite.deleteSession({
        env,
        weekStart: body?.weekStart,
        session: body?.session,
      })
      return { status: 200, body: { ok: true, ...result } }
    } catch (error) {
      return { status: 400, body: { ok: false, error: error?.message || '删除失败' } }
    }
  }

  // GET /api/recite/sessions/active  — 家长端读当前待确认会话（含草稿）
  if (method === 'GET' && pathname === '/api/recite/sessions/active') {
    await app.recite.sweepPushedSessions(app, env)
    return { status: 200, body: await app.recite.activeSession(env) }
  }

  // GET /api/recite/sessions/pending?weeks=  — 过去几周学完还没保存的会话（跨周补保存）
  if (method === 'GET' && pathname === '/api/recite/sessions/pending') {
    return {
      status: 200,
      body: await app.recite.pendingSessions(env, { weeks: searchParams.get('weeks') }),
    }
  }

  // GET /api/recite/history?limit=  — 已保存的背诵记录（哪天背了哪些词、结果如何）
  if (method === 'GET' && pathname === '/api/recite/history') {
    return { status: 200, body: await app.recite.history(searchParams.get('limit')) }
  }

  // ── 背词课堂录音：学完一次自动上传一段，只保留最近 15 天 ──────────────────
  // GET /api/recite/recordings?limit= — 最近录音列表（配置页用来展示与播放）
  if (method === 'GET' && pathname === '/api/recite/recordings') {
    return { status: 200, body: { recordings: await app.recordings.list(searchParams.get('limit')) } }
  }

  // DELETE /api/recite/recordings — { ids: [...] } 设置页统一删除，音频分片一起删
  if (method === 'DELETE' && pathname === '/api/recite/recordings') {
    const ids = Array.isArray(body?.ids) ? body.ids : []
    if (ids.length === 0) return { status: 400, body: { ok: false, error: '没有选择要删除的录音' } }
    return { status: 200, body: { ok: true, ...(await app.recordings.remove(ids)) } }
  }

  // POST /api/recite/recordings — 开始上传：
  // { sessionId?, mime, durationMs, sizeBytes, partCount, clientKey?, recordedAt?, segmentIndex? }
  if (method === 'POST' && pathname === '/api/recite/recordings') {
    try {
      const recording = await app.recordings.createUpload({
        sessionId: body?.sessionId,
        mime: body?.mime,
        durationMs: body?.durationMs,
        sizeBytes: body?.sizeBytes,
        partCount: body?.partCount,
        // 片段幂等键 + 录制时间 / 序号：本地缓存补传不重复入库，同一次学习的多段能按时间拼回
        clientKey: body?.clientKey,
        recordedAt: body?.recordedAt,
        segmentIndex: body?.segmentIndex,
      })
      return { status: 201, body: { ok: true, recording } }
    } catch (error) {
      return { status: 400, body: { ok: false, error: error?.message || '录音保存失败' } }
    }
  }

  // PUT /api/recite/recordings/:id/parts/:index —— 逐片上传（幂等，可单选重试）
  const reciteRecordingPartMatch = pathname.match(/^\/api\/recite\/recordings\/([^/]+)\/parts\/(\d+)$/)
  if (method === 'PUT' && reciteRecordingPartMatch) {
    try {
      const result = await app.recordings.savePart(
        decodeURIComponent(reciteRecordingPartMatch[1]),
        Number(reciteRecordingPartMatch[2]),
        body?.audio,
      )
      return { status: 200, body: { ok: true, ...result } }
    } catch (error) {
      const missing = error?.code === 'RECORDING_NOT_FOUND'
      return { status: missing ? 404 : 400, body: { ok: false, error: error?.message || '录音分片保存失败' } }
    }
  }

  // POST /api/recite/recordings/:id/complete —— 分片齐了才标成可播放
  const reciteRecordingCompleteMatch = pathname.match(/^\/api\/recite\/recordings\/([^/]+)\/complete$/)
  if (method === 'POST' && reciteRecordingCompleteMatch) {
    try {
      const recording = await app.recordings.complete(decodeURIComponent(reciteRecordingCompleteMatch[1]))
      return { status: 200, body: { ok: true, recording } }
    } catch (error) {
      const missing = error?.code === 'RECORDING_NOT_FOUND'
      return { status: missing ? 404 : 400, body: { ok: false, error: error?.message || '录音保存失败' } }
    }
  }

  // GET /api/recite/recordings/:id/audio — 整段音频（base64，前端转 Blob URL 播放）
  const reciteRecordingAudioMatch = pathname.match(/^\/api\/recite\/recordings\/([^/]+)\/audio$/)
  if (method === 'GET' && reciteRecordingAudioMatch) {
    const audio = await app.recordings.getAudio(decodeURIComponent(reciteRecordingAudioMatch[1]))
    if (!audio) return { status: 404, body: { error: 'recording not found' } }
    return { status: 200, body: audio }
  }

  if (method === 'POST' && pathname === '/api/recite/sessions/start') {
    try {
      await app.recite.sweepPushedSessions(app, env)
      const result = await app.recite.startSession(app, env)
      return { status: 200, body: result }
    } catch (error) {
      return { status: 500, body: { ok: false, error: error?.message || '学习任务启动失败' } }
    }
  }

  // 点会 / 不会先落草稿（不推进轮次），家长换设备也能读回并确认
  const reciteDraftsMatch = pathname.match(/^\/api\/recite\/sessions\/([^/]+)\/drafts$/)
  if (reciteDraftsMatch) {
    const sessionId = decodeURIComponent(reciteDraftsMatch[1])
    if (method === 'GET') return await app.recite.getDrafts(sessionId)
    if (method === 'POST') return await app.recite.saveDraft(sessionId, body)
  }

  // 家长确认后统一提交：一次请求按卡片顺序落库，复习轮次在此时才推进
  const reciteCommitMatch = pathname.match(/^\/api\/recite\/sessions\/([^/]+)\/commit$/)
  if (method === 'POST' && reciteCommitMatch) {
    return await app.recite.commitSession(app, decodeURIComponent(reciteCommitMatch[1]), body)
  }

  const reciteResultMatch = pathname.match(/^\/api\/recite\/sessions\/([^/]+)\/cards\/([^/]+)\/(result|spelling)$/)
  if (method === 'POST' && reciteResultMatch) {
    const sessionId = decodeURIComponent(reciteResultMatch[1])
    const cardId = decodeURIComponent(reciteResultMatch[2])
    const bodyInput = reciteResultMatch[3] === 'spelling'
      ? { ...body, result: body?.result || (body?.answer ? 'correct' : 'skipped') }
      : body
    return await app.recite.answerCard(app, sessionId, cardId, bodyInput)
  }

  // ── Study plan ────────────────────────────────────────────────────────

  // GET /api/study/plan  — 所有列表里正在学习的词，按下次复习日期排序
  if (method === 'GET' && pathname === '/api/study/plan') {
    const now = Date.now()
    const rawDayStart = searchParams.get('dayStart')
    const rawWeekStart = searchParams.get('weekStart')
    const requestedDay = rawDayStart === null ? NaN : Number(rawDayStart)
    const requestedWeek = rawWeekStart === null ? NaN : Number(rawWeekStart)
    const dayStart = Number.isFinite(requestedDay) ? requestedDay : startOfDay(now, env)
    const weekStart = Number.isFinite(requestedWeek) ? requestedWeek : startOfWeek(now, env)
    const planRows = await app.listsStore.activePlanRows()
    // 本周期会拼 / 会读 / 知意次数：一次聚合查全量，不再逐词往返
    const tallies = await app.history.periodTallyCountsAll({
      dayStart, dayEnd: dayStart + DAY, weekStart, weekEnd: weekStart + 7 * DAY,
    })
    const items = []
    for (const { listId, listName, item } of planRows) {
      if (!item.startedAt) continue
      items.push(Object.assign(withoutMarks(enrichItem(item, now, env)), {
        listId,
        listName,
        weekStart: startOfWeek(item.startedAt, env),
      }))
      // 按钮直接展示本周期计数，撤销也只认事件表这段镜像
      items[items.length - 1].tallyCounts = planTallyCounts(tallies, listId, item.word)
    }
    items.sort((a, b) => {
      const da = a.nextDueAt === null ? Infinity : a.nextDueAt
      const db = b.nextDueAt === null ? Infinity : b.nextDueAt
      return da === db ? a.word.localeCompare(b.word) : da - db
    })
    return { status: 200, body: { intervals: REVIEW_INTERVALS, today: dayStart, items } }
  }

  // ── 永久学习成果与历史 ───────────────────────────────────────────────

  if (method === 'GET' && pathname === '/api/study/achievements') {
    return { status: 200, body: await app.history.achievements({ libraryId: searchParams.get('libraryId') }) }
  }

  // ── 短文学习 ────────────────────────────────────────────────────────────
  if (method === 'GET' && pathname === '/api/passages') {
    return { status: 200, body: { passages: await app.passages.list() } }
  }

  if (method === 'POST' && pathname === '/api/passages') {
    const title = String(body?.title || '').trim()
    const content = String(body?.content || '').trim()
    if (!content) return { status: 400, body: { error: 'missing passage content' } }
    const passage = await app.passages.save({
      title,
      content,
      sourceWords: body?.sourceWords,
      groups: body?.groups,
    })
    return { status: 201, body: { passage } }
  }

  const passageMatch = pathname.match(/^\/api\/passages\/([^/]+)$/)
  if (method === 'PATCH' && passageMatch) {
    const title = String(body?.title || '').trim()
    const content = String(body?.content || '').trim()
    if (!content) return { status: 400, body: { error: 'missing passage content' } }
    const existing = (await app.passages.list()).find(item => item.id === decodeURIComponent(passageMatch[1]))
    if (!existing) return { status: 404, body: { error: 'passage not found' } }
    const passage = await app.passages.save({
      id: existing.id,
      title,
      content,
      sourceWords: body?.sourceWords,
      groups: body?.groups,
    })
    return { status: 200, body: { passage } }
  }

  const passageMarkMatch = pathname.match(/^\/api\/passages\/([^/]+)\/mark$/)
  if (method === 'POST' && passageMarkMatch) {
    const action = String(body?.action || '')
    const result = await app.passages.mark(decodeURIComponent(passageMarkMatch[1]), action)
    if (result.error === 'passage not found') return { status: 404, body: { error: result.error } }
    if (result.error) return { status: 400, body: { error: result.error } }
    return { status: 200, body: result }
  }

  const achievementMatch = pathname.match(/^\/api\/study\/achievements\/([^/]+)$/)
  if (method === 'PATCH' && achievementMatch) {
    const word = normalizeText(decodeURIComponent(achievementMatch[1]))
    const kind = String(body?.kind || '')
    const delta = Number(body?.delta)
    if (!word) return { status: 400, body: { ok: false, error: '缺少单词' } }
    if (!TALLY_KINDS.has(kind)) return { status: 400, body: { ok: false, error: '无效的次数类型' } }
    if (!Number.isInteger(delta) || Math.abs(delta) !== 1) {
      return { status: 400, body: { ok: false, error: '每次只能增加或减少 1 次' } }
    }
    const result = await app.history.adjustAchievementCount({
      word, action: kind, delta, requestId: body?.requestId,
    })
    if (result.changed > 0 && result.listId) {
      await app.listsStore.adjustTallyStats(result.listId, word, kind, result.delta)
    }
    return { status: 200, body: { ok: true, ...result } }
  }

  if (method === 'GET' && pathname === '/api/study/history') {
    return {
      status: 200,
      body: await app.history.history({
        libraryId: searchParams.get('libraryId'), word: searchParams.get('word'),
        action: searchParams.get('action'), limit: searchParams.get('limit'),
        offset: searchParams.get('offset'),
      }),
    }
  }

  if (method === 'GET' && pathname === '/api/study/history/integrity') {
    const result = await app.history.integrityCheck()
    return { status: 200, body: { ok: result === 'ok', result } }
  }

  if (method === 'POST' && pathname === '/api/study/history/purge') {
    const all = body?.all === true
    const rawWords = body?.words
    if (!all && !Array.isArray(rawWords)) {
      return { status: 400, body: { ok: false, error: 'words 必须是字符串数组' } }
    }
    if (Array.isArray(rawWords) && (rawWords.length > 500 || rawWords.some(word => typeof word !== 'string'))) {
      return { status: 400, body: { ok: false, error: 'words 必须是不超过 500 项的字符串数组' } }
    }
    const words = Array.isArray(rawWords) ? rawWords.map(word => word.trim()).filter(Boolean) : []
    if (!all && words.length === 0) {
      return { status: 400, body: { ok: false, error: '至少选择一个单词' } }
    }
    const result = await app.history.purge({ all, words })
    // 事件删了，列表里冗余的累计计数 / 复习时间也一起回退，两边重新对齐
    if (result.deletedEvents > 0) {
      await app.listsStore.resetStats({ words, all })
    }
    return { status: 200, body: { ok: true, ...result } }
  }

  const historyEventMatch = pathname.match(/^\/api\/study\/history\/events\/([^/]+)$/)
  if (method === 'DELETE' && historyEventMatch) {
    const result = await app.history.deleteEvent(decodeURIComponent(historyEventMatch[1]))
    return { status: 200, body: { ok: true, ...result } }
  }

  const historyWordMatch = pathname.match(/^\/api\/study\/history\/words\/([^/]+)$/)
  if (method === 'DELETE' && historyWordMatch) {
    const result = await app.history.clearWord(decodeURIComponent(historyWordMatch[1]))
    return { status: 200, body: { ok: true, ...result } }
  }

  // GET /api/study/goal  — 当前学习目标
  if (method === 'GET' && pathname === '/api/study/goal') {
    return { status: 200, body: await loadGoal(app) }
  }

  // PUT /api/study/goal  — 设置目标词库；libraryId 传空串表示不设目标
  if (method === 'PUT' && pathname === '/api/study/goal') {
    const raw = body?.libraryId
    if (raw != null && typeof raw !== 'string') {
      return { status: 400, body: { ok: false, error: 'libraryId 必须是字符串' } }
    }
    const libraryId = String(raw ?? '').trim()
    if (libraryId.length > MAX_LIBRARY_ID_LENGTH) {
      return { status: 400, body: { ok: false, error: 'libraryId 过长' } }
    }
    await saveGoal(app, { libraryId })
    console.log('[goal ~]   ', libraryId || '(none)')
    return { status: 200, body: { ok: true, libraryId } }
  }

  // GET /api/games/config  — 单词游戏的家长配置（无尽模式取词范围）
  if (method === 'GET' && pathname === '/api/games/config') {
    return { status: 200, body: await loadGameConfig(app) }
  }

  // PUT /api/games/config  — listIds 空 = 全部学习列表；words 空 = 范围内全部单词；
  //   闯关的关卡数 / 每关单词数不传就保留默认值（3 关 × 20 词）
  if (method === 'PUT' && pathname === '/api/games/config') {
    const raw = body?.endlessListIds
    if (!Array.isArray(raw) || raw.some(id => typeof id !== 'string')) {
      return { status: 400, body: { ok: false, error: 'endlessListIds 必须是字符串数组' } }
    }
    if (raw.length > MAX_GAME_LIST_IDS || raw.some(id => id.trim().length > MAX_GAME_LIST_ID_LENGTH)) {
      return { status: 400, body: { ok: false, error: 'endlessListIds 过长' } }
    }
    const rawWords = body?.endlessWords ?? []
    if (!Array.isArray(rawWords) || rawWords.some(word => typeof word !== 'string')) {
      return { status: 400, body: { ok: false, error: 'endlessWords 必须是字符串数组' } }
    }
    if (rawWords.length > MAX_GAME_WORDS || rawWords.some(word => word.trim().length > MAX_GAME_WORD_LENGTH)) {
      return { status: 400, body: { ok: false, error: 'endlessWords 过长' } }
    }
    const rawLevels = body?.challengeLevels
    if (rawLevels != null && (!Number.isInteger(rawLevels) || rawLevels < 1 || rawLevels > MAX_CHALLENGE_LEVELS)) {
      return { status: 400, body: { ok: false, error: 'challengeLevels 必须是 1–' + MAX_CHALLENGE_LEVELS + ' 的整数' } }
    }
    const rawWordsPerLevel = body?.challengeWordsPerLevel
    if (rawWordsPerLevel != null && (!Number.isInteger(rawWordsPerLevel)
      || rawWordsPerLevel < MIN_CHALLENGE_WORDS_PER_LEVEL
      || rawWordsPerLevel > MAX_CHALLENGE_WORDS_PER_LEVEL)) {
      return {
        status: 400,
        body: {
          ok: false,
          error: 'challengeWordsPerLevel 必须是 ' + MIN_CHALLENGE_WORDS_PER_LEVEL
            + '–' + MAX_CHALLENGE_WORDS_PER_LEVEL + ' 的整数',
        },
      }
    }
    await saveGameConfig(app, {
      endlessListIds: raw,
      endlessWords: rawWords,
      challengeLevels: rawLevels,
      challengeWordsPerLevel: rawWordsPerLevel,
    })
    return { status: 200, body: { ok: true, ...(await loadGameConfig(app)) } }
  }

  // POST /api/games/results  — 游戏里配对 / 失误按单词上报（批量，非法条目直接跳过）
  if (method === 'POST' && pathname === '/api/games/results') {
    try {
      const saved = await app.gameResults.save({
        gameId: body?.gameId,
        mode: body?.mode,
        results: body?.results,
        env: app.env,
      })
      console.log('[game +]   ', saved.recorded, 'results', saved.day)
      return { status: 200, body: { ok: true, ...saved } }
    } catch (error) {
      return { status: 400, body: { ok: false, error: error.message } }
    }
  }

  // GET /api/games/results?days=30  — 设置页「游戏记录」：按天 + 单词聚合
  if (method === 'GET' && pathname === '/api/games/results') {
    const results = await app.gameResults.summary({
      days: searchParams.get('days'),
      env: app.env,
    })
    return { status: 200, body: { results } }
  }

  // ── 打印批次（导出卡片的留档） ─────────────────────────────────────────

  // GET /api/print-batches?limit=  — 打印记录，新的在前
  if (method === 'GET' && pathname === '/api/print-batches') {
    const now   = Date.now()
    const asked = Number(searchParams.get('limit'))
    const limit = Number.isFinite(asked) && asked > 0
      ? Math.min(Math.floor(asked), MAX_PRINT_BATCHES)
      : DEFAULT_PRINT_LIMIT
    const { batches } = await loadPrints(app)
    const selected = batches
      .slice()
      .sort((a, b) => b.printedAt - a.printedAt)
      .slice(0, limit)
    const refs = selected.flatMap(batch => batch.items)
    const lists = await loadReferencedLists(app, refs)
    const out = selected.map(batch => enrichBatch(batch, lists, now, env))
    return { status: 200, body: { batches: out, total: batches.length } }
  }

  // POST /api/print-batches  — 记一次卡片导出
  if (method === 'POST' && pathname === '/api/print-batches') {
    const groups = Array.isArray(body?.groups) ? body.groups : []
    if (groups.length === 0) return { status: 400, body: { ok: false, error: 'missing groups' } }
    const printedAt = Number(body?.printedAt) || Date.now()
    const scope     = normalizeScope(body?.scope)
    const kindRaw   = String(body?.kind || 'start')
    const kind      = PRINT_KINDS.has(kindRaw) ? kindRaw : 'start'
    const items   = []
    const missing = []
    const refs = groups.flatMap(group => (Array.isArray(group?.words) ? group.words : [])
      .map(raw => ({ listId: String(group?.listId ?? ''), word: normalizeText(raw) })))
      .filter(ref => ref.listId && ref.word)
    const lists = await loadReferencedLists(app, refs)
    const listsById = new Map(lists.map(list => [list.id, list]))
    const beforeById = new Map(lists.map(list => [list.id, progressSnapshot(list.id, list.words)]))
    for (const group of groups) {
      const list  = listsById.get(String(group?.listId ?? ''))
      const words = Array.isArray(group?.words) ? group.words : []
      for (const raw of words) {
        const word = normalizeText(raw)
        if (!word) continue
        const item = list ? list.words.find(w => w.word === word) : undefined
        if (!item) { missing.push(word); continue }
        // 打印本身也是一次打标：记时间、粒度和当时轮次
        pushMark(item, 'print', printedAt)
        await recordStudyEvent(app, list, {
          item, action: 'print', at: printedAt, scope, stage: item.stage,
          eventKey: ['print', printedAt, list.id, item.word].join('|'),
        })
        items.push({ listId: list.id, listName: list.name, word: item.word })
      }
    }
    // 一个词都没对上（列表删了 / 词删了）就别留空记录
    if (items.length === 0) {
      return { status: 400, body: { ok: false, error: '没有匹配到学习列表里的词', missing } }
    }
    for (const list of lists) {
      await app.listsStore.saveWordProgress(list.id, changedProgressWords(list.id, list.words, beforeById.get(list.id)))
    }
    const store = await loadPrints(app)
    const title = String(body?.title ?? '').trim().slice(0, MAX_PRINT_TITLE)
      || ('打印 ' + items.length + ' 词')
    const batch = { id: uniquePrintId(store.batches, printedAt), printedAt, kind, title, wordCount: items.length, items }
    if (scope) batch.scope = scope
    const itemsKey = printBatchItemsKey(items)
    const differentBatches = store.batches
      .filter(saved => printBatchItemsKey(saved.items) !== itemsKey)
      .sort((a, b) => b.printedAt - a.printedAt)
    // 相同的一组打印单词只保留本次记录，并把本次记录放在最前。
    store.batches = [batch, ...differentBatches].slice(0, MAX_PRINT_BATCHES)
    await savePrints(app, store)
    console.log('[print +]  ', items.length, 'words', kind, scope || 'day', '->', batch.id)
    return { status: 200, body: { ok: true, batch: enrichBatch(batch, lists, Date.now(), env), missing } }
  }

  const printMatch = pathname.match(/^\/api\/print-batches\/([^/]+)(?:\/(.+))?$/)
  if (printMatch) {
    const batchId = decodeURIComponent(printMatch[1])
    const subpath = printMatch[2] || ''
    const store   = await loadPrints(app)
    const batch   = store.batches.find(b => b.id === batchId)
    if (!batch) return { status: 404, body: { ok: false, error: '打印记录不存在' } }

    // POST /api/print-batches/:id/review  — 把这一批词整批打卡
    if (method === 'POST' && subpath === 'review') {
      const action = String(body?.action || 'done')
      if (!REVIEW_ACTIONS.has(action)) return { status: 400, body: { ok: false, error: 'unknown action' } }
      if (action === 'tally' && !TALLY_KINDS.has(body?.successKind)) {
        return { status: 400, body: { ok: false, error: 'tally requires successKind' } }
      }
      const now   = Date.now()
      const scope = normalizeScope(body?.scope) || batch.scope
      const lists = await loadReferencedLists(app, batch.items)
      const rawIds = body?.requestIds && typeof body.requestIds === 'object' ? body.requestIds : {}
      let updated = 0
      const items = []
      for (const list of lists) {
        const batchItems = batch.items.filter(i => i.listId === list.id)
        const targets = new Set(batchItems.map(i => i.word))
        if (targets.size === 0) continue
        // 打卡前拍一份命中词的进度列快照，落盘时只写真正变化的词（行级更新）
        const before = progressSnapshot(list.id, list.words)
        const requestIds = new Map()
        for (const item of batchItems) {
          const supplied = typeof rawIds[list.id + '|' + item.word] === 'string'
            ? rawIds[list.id + '|' + item.word]
            : (typeof rawIds[item.word] === 'string' ? rawIds[item.word] : '')
          const current = list.words.find(word => word.word === item.word)
          const fallback = [
            batchId,
            list.id,
            item.word,
            current?.stage ?? 0,
            current ? nextDueAt(current, env) ?? 'new' : 'new',
            action,
            scope || '',
            body?.successKind || '',
          ].join('|')
          requestIds.set(item.word, supplied || fallback)
        }
        const result = await applyReview(list, targets, action, {
          scope,
          successKind: body?.successKind,
          requestIds,
          now,
          hasRequest: requestId => app.history.hasRequest(requestId),
          onEvent: event => recordStudyEvent(app, list, event),
        }, app)
        updated += result.updated
        for (const item of result.items) {
          items.push(Object.assign(withoutMarks(item), { listId: list.id, listName: list.name }))
        }
        await app.listsStore.saveWordProgress(list.id, changedProgressWords(list.id, list.words, before))
      }
      if (updated > 0) {
        batch.reviewedAt    = now
        batch.reviewAction  = action
        batch.reviewedCount = updated
        batch.reviewCount   = (Number(batch.reviewCount) || 0) + 1
      }
      await savePrints(app, store)
      console.log('[print ~]  ', action, updated, '->', batchId)
      return { status: 200, body: { ok: true, updated, items, batch: enrichBatch(batch, lists, now, env) } }
    }

    // DELETE /api/print-batches/:id  — 只删这条记录，词的学习进度不动
    if (method === 'DELETE') {
      store.batches = store.batches.filter(b => b.id !== batchId)
      await savePrints(app, store)
      console.log('[print -]  ', batchId)
      return { status: 200, body: { ok: true, id: batchId } }
    }
  }

  // ── Vocab labels ──────────────────────────────────────────────────────

  // GET /api/vocab-labels
  if (method === 'GET' && pathname === '/api/vocab-labels') {
    return { status: 200, body: await loadLabels(app) }
  }

  // POST /api/vocab-labels  — 批量合并，前端把 localStorage 里的旧标签迁上来时用
  if (method === 'POST' && pathname === '/api/vocab-labels') {
    const incoming = body?.labels
    if (!incoming || typeof incoming !== 'object') return { status: 400, body: { error: 'missing labels' } }
    const data = await loadLabels(app)
    let merged = 0
    for (const [id, label] of Object.entries(incoming)) {
      const value = String(label ?? '').trim()
      if (!id || !value || value.length > MAX_LABEL_LENGTH) continue
      data.labels[id] = value
      merged++
    }
    await saveLabels(app, data)
    console.log('[label ^]  ', merged, 'merged')
    return { status: 200, body: { ok: true, merged, labels: data.labels } }
  }

  // 打印标签与页面显示标签分开管理；未设置时由前端回落到显示标签。
  if (method === 'GET' && pathname === '/api/vocab-print-labels') {
    return { status: 200, body: { printLabels: (await loadLabels(app)).printLabels } }
  }

  if (method === 'POST' && pathname === '/api/vocab-print-labels') {
    const incoming = body?.printLabels
    if (!incoming || typeof incoming !== 'object') return { status: 400, body: { error: 'missing printLabels' } }
    const data = await loadLabels(app)
    let merged = 0
    for (const [id, label] of Object.entries(incoming)) {
      const value = String(label ?? '').trim()
      if (!id || !value || value.length > MAX_LABEL_LENGTH) continue
      data.printLabels[id] = value
      merged++
    }
    await saveLabels(app, data)
    console.log('[print-label ^]  ', merged, 'merged')
    return { status: 200, body: { ok: true, merged, printLabels: data.printLabels } }
  }

  const printLabelMatch = pathname.match(/^\/api\/vocab-print-labels\/([^/]+)$/)
  if (printLabelMatch) {
    const libId = decodeURIComponent(printLabelMatch[1])
    const data = await loadLabels(app)

    if (method === 'PATCH') {
      const label = String(body?.label ?? '').trim()
      if (!label) return { status: 400, body: { ok: false, error: '打印标签不能为空' } }
      if (label.length > MAX_LABEL_LENGTH) {
        return { status: 400, body: { ok: false, error: '打印标签最多 ' + MAX_LABEL_LENGTH + ' 个字符' } }
      }
      data.printLabels[libId] = label
      await saveLabels(app, data)
      console.log('[print-label ~]  ', libId, '->', label)
      return { status: 200, body: { ok: true, id: libId, label } }
    }

    if (method === 'DELETE') {
      const existed = libId in data.printLabels
      delete data.printLabels[libId]
      await saveLabels(app, data)
      console.log('[print-label -]  ', libId)
      return { status: 200, body: { ok: true, id: libId, existed } }
    }
  }

  const labelMatch = pathname.match(/^\/api\/vocab-labels\/([^/]+)$/)
  if (labelMatch) {
    const libId = decodeURIComponent(labelMatch[1])
    const data  = await loadLabels(app)

    // PATCH /api/vocab-labels/:id  — 改标签
    if (method === 'PATCH') {
      const label = String(body?.label ?? '').trim()
      if (!label) return { status: 400, body: { ok: false, error: '标签不能为空' } }
      if (label.length > MAX_LABEL_LENGTH) {
        return { status: 400, body: { ok: false, error: '标签最多 ' + MAX_LABEL_LENGTH + ' 个字符' } }
      }
      // 标签会显示在搜索结果上，重复了就分不清是哪个词库
      const clash = Object.entries(data.labels).find(([id, value]) => id !== libId && value === label)
      if (clash) return { status: 409, body: { ok: false, error: '这个标签已被 ' + clash[0] + ' 占用' } }
      data.labels[libId] = label
      await saveLabels(app, data)
      console.log('[label ~]  ', libId, '->', label)
      return { status: 200, body: { ok: true, id: libId, label } }
    }

    // DELETE /api/vocab-labels/:id  — 重置为默认（回落到词库 id）
    if (method === 'DELETE') {
      const existed = libId in data.labels
      delete data.labels[libId]
      await saveLabels(app, data)
      console.log('[label -]  ', libId)
      return { status: 200, body: { ok: true, id: libId, existed } }
    }
  }

  return { status: 404, body: { error: 'not found' } }
}
