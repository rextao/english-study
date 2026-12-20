/**
 * 学习列表接口自测（云端版：直接驱动 routes.handleApi，不占端口、不起 Worker 进程）
 * 运行：npm run test:server
 *
 * 与 server/dict-server.test.mjs 的差异：
 *  - 存储从文件 sqlite 换成 worker/test/d1-shim.mjs（node:sqlite 模拟 D1）；
 *  - 删除了本地 ECDICT、json→sqlite 迁移、zip 解压、快照同步（computeSyncDiff）
 *    等已退役特性的用例；
 *  - 新增 Bearer 鉴权 401 用例（走真正的 worker/src/index.js fetch 入口）。
 */
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { handleApi } from '../src/routes.js'
import workerIndex from '../src/index.js'
import { createApp } from '../src/app.js'
import { createDb } from '../src/db.js'
import { readStudyLists } from '../src/study-lists.js'
import { readKv, readDictCache, writeDictCache, KV_KEYS } from '../src/kv.js'
import { createShimDb, applySchema, countRows } from './d1-shim.mjs'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dict-worker-test-'))
const schemaSql = fs.readFileSync(path.join(__dirname, '../schema.sql'), 'utf8')

// 复习排期按「当地 0 点」翻转；Workers 进程时区是 UTC，这里把偏移设成
// 跑测试的机器一致，让测试里的 startOfDayMs（本地时区）可以逐值对上。
const TZ_HOURS = -new Date().getTimezoneOffset() / 60

function makeContext(envOverrides = {}) {
  const rawDb = createShimDb(path.join(dataDir, 'db-' + Math.random().toString(36).slice(2) + '.sqlite'))
  applySchema(rawDb, schemaSql)
  const db = createDb(rawDb) // 与生产同一条适配层（all/first/run/batch）
  return {
    db,
    env: {
      DB: rawDb,
      DICT_NO_NETWORK: '1',
      DICT_TZ_OFFSET_HOURS: String(TZ_HOURS),
      BAIDU_TRANSLATE_API_KEY: '',
      BAIDU_TRANSLATE_APP_ID: '',
      DICT_NETWORK_TIMEOUT_MS: '1000',
      ...envOverrides,
    },
  }
}

let ctx = makeContext()
function use(context) { ctx = context }
const db = () => ctx.db
const env = () => ctx.env

const waitUntilPromises = []
function collectWaitUntil(promise) {
  waitUntilPromises.push(promise)
  promise.catch(() => {})
}

async function call(method, url, body) {
  const parsed = new URL('http://test.local' + url)
  const app = createApp(ctx.env, collectWaitUntil)
  try {
    const { status, body: out } = await handleApi(method, parsed.pathname, parsed.searchParams, body, app)
    return { status, body: out }
  } catch (error) {
    return { status: 500, body: { error: error?.message || String(error) } }
  }
}

/** 等后台补齐队列跑空，免得它在断言之后回写缓存 */
async function waitForPrefetch(limit) {
  for (let i = 0; i < (limit || 200); i++) {
    const state = await call('GET', '/api/dict/prefetch')
    if (state.body?.finished) return state.body
    await new Promise(go => setTimeout(go, 10))
  }
  return null
}

let pass = 0, fail = 0
function check(name, cond, extra) {
  if (cond) { pass++; console.log('  ok   ' + name) }
  else { fail++; console.log('  FAIL ' + name + (extra !== undefined ? '  <- ' + JSON.stringify(extra) : '')) }
}

/**
 * 进度字段必须齐全：前端直接拿 total / done / finished 渲染进度，
 * 少一个字段界面就会显示「补齐中 undefined/undefined」并且永远转圈。
 */
function hasProgressShape(body) {
  if (body === null || typeof body !== 'object') return false
  const nums = ['total', 'done', 'failed', 'pending', 'running']
  return nums.every(key => Number.isFinite(body[key])) && typeof body.finished === 'boolean'
}

/** 永久成果接口按单词返回汇总；这里兼容直接数组，便于测试错误响应时给出完整上下文。 */
function achievementItems(body) {
  if (Array.isArray(body)) return body
  if (Array.isArray(body?.items)) return body.items
  return []
}

function achievementOf(body, word) {
  const key = String(word).trim().toLowerCase()
  return achievementItems(body).find(item => String(item?.word ?? item?.wordKey).trim().toLowerCase() === key)
}

/** 永久历史可以按单词分组返回；管理页只需展开每组的 events。 */
function historyEvents(body, word) {
  const key = String(word ?? '').trim().toLowerCase()
  const direct = Array.isArray(body?.events) ? body.events : []
  const items = Array.isArray(body?.items) ? body.items : []
  const nested = items.flatMap(item => {
    if (Array.isArray(item?.events)) {
      return item.events.map(event => ({ ...event, word: event.word ?? item.word ?? item.wordKey }))
    }
    return item?.action ? [item] : []
  })
  return [...direct, ...nested].filter(event => {
    if (!key) return true
    return String(event?.word ?? event?.wordKey).trim().toLowerCase() === key
  })
}

/** 打标日志以事件表为唯一来源：按动作筛选某个词的永久事件。 */
async function wordEvents(word, action) {
  const params = new URLSearchParams({ word, limit: '100' })
  if (action) params.set('action', action)
  const r = await call('GET', '/api/study/history?' + params)
  return historyEvents(r.body, word)
}

function eventAt(event) {
  return Number(event?.at ?? event?.occurredAt)
}

function meaningIdentity(event) {
  if (event?.meaningProfileId) return String(event.meaningProfileId)
  if (event?.meaningKey) return String(event.meaningKey)
  if (event?.selectionKey) return String(event.selectionKey)
  if (Array.isArray(event?.meaningKeys)) return JSON.stringify([...event.meaningKeys].sort())
  if (Array.isArray(event?.meanings)) {
    return JSON.stringify(event.meanings.map(item => item?.meaningKey ?? item?.id ?? item).sort())
  }
  return ''
}

let r = await call('GET', '/api/lists')
check('GET /api/lists 自动创建 default', r.status === 200 && r.body.length === 1 && r.body[0].id === 'default', r.body)

r = await call('POST', '/api/lists', { name: 'IELTS' })
const newId = r.body?.id
check('新建列表', r.body?.ok === true && !!newId, r.body)

r = await call('POST', '/api/lists', { name: 'IELTS' })
check('重名列表 -> 409', r.status === 409 && r.body.ok === false, r.body)

r = await call('GET', '/api/lists')
check('现在有 2 个列表', r.body.length === 2, r.body)

// 首页加入学习直接保存搜索结果快照，不由写列表接口重新查询词典。
writeDictCache(db(), {
  apple: {
    word: 'apple', phonetic: '/ˈæpəl/', translation: '苹果',
    senses: [{ id: 'noun#0', pos: 'noun', definition: 'a fruit' }],
    cachedAt: Date.now(), status: 'ok', source: 'api',
  },
})
r = await call('POST', '/api/lists/default/words', {
  text: '  ApPle ', sourceIds: ['a2-key-2020'], phonetic: '/ˈæpəl/', translation: 'n. 苹果',
  translationIds: ['api#0::0'],
})
check('加词并归一化且保存中文翻译',
  r.body?.ok === true && r.body.item.word === 'apple'
  && r.body.item.type === 'word' && r.body.item.translation === 'n. 苹果'
  && r.body.item.phonetic === '/ˈæpəl/'
  && JSON.stringify(r.body.item.translationIds) === '["api#0::0"]', r.body)

r = await call('POST', '/api/lists/default/words', {
  text: "i've got a dog", translation: '我有一只狗。',
})
check('加句子直接保存前端中文快照，不依赖词典缓存',
  r.body?.ok === true && r.body.item.translation === '我有一只狗。', r.body)
check('单条添加句子保留小写主键并返回首字母大写展示文本',
  r.body?.item?.word === "i've got a dog"
  && r.body?.item?.displayText === "I've got a dog", r.body)

r = await call('PATCH', '/api/lists/default/words/' + encodeURIComponent("I've got a dog"), {
  translationIds: ['baidu#0'], translation: '我养了一只狗。',
})
check('补充中文词义直接更新前端快照',
  r.body?.ok === true && r.body.item.translation === '我养了一只狗。'
  && JSON.stringify(r.body.item.translationIds) === '["baidu#0"]', r.body)

r = await call('POST', '/api/lists/default/words', { text: 'apple' })
check('重复词跳过', r.body?.ok === false && r.body.reason === 'already exists', r.body)

r = await call('POST', '/api/lists/default/words', { text: '  How   are  you? ' })
check('句子识别 + 空白压缩，同时返回首字母大写展示文本',
  r.body?.item?.type === 'sentence' && r.body.item.word === 'how are you?'
  && r.body.item.displayText === 'How are you?', r.body)

r = await call('POST', '/api/lists/default/words', { text: 'a few', sourceIds: ['a2-key-2020'] })
check('命中词库的短语算 word 而非句子', r.body?.item?.type === 'word', r.body)

r = await call('DELETE', '/api/lists/default/words/' + encodeURIComponent('a few'))
check('移除短语', r.body?.ok === true, r.body)

r = await call('GET', '/api/lists/default/words')
check('default 有 3 条', r.body.length === 3, r.body)

r = await call('GET', '/api/word-lists?word=APPLE')
check('查词所属列表（忽略大小写）', JSON.stringify(r.body.listIds) === '["default"]', r.body)

r = await call('GET', '/api/word-lists?word=' + encodeURIComponent('HOW ARE YOU?'))
check('句子仍可用任意大小写按小写主键匹配所属列表',
  JSON.stringify(r.body.listIds) === '["default"]', r.body)

r = await call('POST', '/api/lists/' + newId + '/import', {
  items: [
    { text: 'apple' },
    { text: 'Banana', sourceIds: ['a2-key-2020'] },
    { text: 'we enjoy coding.', translation: '我们喜欢编程。' },
    { text: 'apple' },
    { text: '   ' },
  ],
})
check('批量导入 added=3 skipped=1', r.body?.added === 3 && r.body.skipped === 1, r.body)

const importedDisplayWords = await call('GET', '/api/lists/' + newId + '/words')
const importedSentence = importedDisplayWords.body?.find(item => item.word === 'we enjoy coding.')
check('批量导入句子保留小写主键并提供首字母大写展示文本',
  importedSentence?.type === 'sentence'
  && importedSentence?.displayText === 'We enjoy coding.'
  && importedSentence?.translation === '我们喜欢编程。', importedDisplayWords.body)

r = await call('GET', '/api/word-lists?word=apple')
check('apple 同时属于 2 个列表', r.body.listIds.length === 2, r.body)

// ---- 批次显示名 batchNames ----
r = await call('POST', '/api/lists', { name: '批次命名' })
const batchListId = r.body?.id

r = await call('GET', '/api/lists/' + batchListId + '/batches')
check('新列表 GET batches 返回空对象', r.status === 200 && r.body?.batchNames && Object.keys(r.body.batchNames).length === 0, r.body)

r = await call('PATCH', '/api/lists/' + batchListId + '/batches', { date: '2026-09-15', name: '秋词汇' })
check('PATCH 批次名成功', r.status === 200 && r.body?.ok === true && r.body.batchNames['2026-09-15'] === '秋词汇', r.body)
r = await call('GET', '/api/lists/' + batchListId + '/batches')
check('GET 返回设置的批次名', r.body?.batchNames?.['2026-09-15'] === '秋词汇', r.body)
r = await call('PATCH', '/api/lists/' + batchListId + '/batches', { date: '2026-09-15', name: '新名' })
r = await call('GET', '/api/lists/' + batchListId + '/batches')
check('同日期重命名覆盖旧名', r.body?.batchNames?.['2026-09-15'] === '新名', r.body)

r = await call('PATCH', '/api/lists/' + batchListId + '/batches', { date: '2026-09-15', name: '' })
check('空串重置批次名成功', r.status === 200 && r.body?.ok === true, r.body)
r = await call('GET', '/api/lists/' + batchListId + '/batches')
check('重置后 GET 不再含该日期', r.status === 200 && !('2026-09-15' in (r.body?.batchNames ?? {})), r.body)

r = await call('PATCH', '/api/lists/' + batchListId + '/batches', { date: '2026-9-15', name: 'x' })
check('非法日期 -> 400 invalid date', r.status === 400 && r.body?.error === 'invalid date', r.body)
r = await call('PATCH', '/api/lists/' + batchListId + '/batches', { date: '2026-09-15', name: 'a'.repeat(41) })
check('41 字批次名 -> 409 标签过长', r.status === 409 && r.body?.error === '标签过长', r.body)

// batchNames 落盘持久化
r = await call('PATCH', '/api/lists/' + batchListId + '/batches', { date: '2026-09-15', name: '秋词汇' })
const savedBatchList = (await readStudyLists(db())).lists?.find(l => l.id === batchListId)
check('batchNames 字段落盘', savedBatchList?.batchNames?.['2026-09-15'] === '秋词汇', savedBatchList)

r = await call('PATCH', '/api/lists/' + batchListId + '/batches', {
  order: ['b:custom-order', '2026-09-15'],
})
check('PATCH 分组顺序成功',
  r.status === 200 && r.body?.ok === true
  && JSON.stringify(r.body?.batchOrder) === JSON.stringify(['b:custom-order', '2026-09-15']), r.body)
r = await call('GET', '/api/lists/' + batchListId + '/batches')
check('GET 返回持久化的分组顺序',
  JSON.stringify(r.body?.batchOrder) === JSON.stringify(['b:custom-order', '2026-09-15']), r.body)
r = await call('PATCH', '/api/lists/' + batchListId + '/batches', { date: '2026-09-15', name: '秋词汇-保序' })
r = await call('GET', '/api/lists/' + batchListId + '/batches')
check('重命名分组不改变自定义顺序',
  r.body?.batchNames?.['2026-09-15'] === '秋词汇-保序'
  && JSON.stringify(r.body?.batchOrder) === JSON.stringify(['b:custom-order', '2026-09-15']), r.body)

// 分组备注：PATCH note 保存 / 读取 / 清空 / 不影响名字和顺序
r = await call('PATCH', '/api/lists/' + batchListId + '/batches', { date: '2026-09-15', note: '这一批是秋季课程' })
check('PATCH 分组备注成功', r.status === 200 && r.body?.ok === true && r.body.batchNotes['2026-09-15'] === '这一批是秋季课程', r.body)
r = await call('GET', '/api/lists/' + batchListId + '/batches')
check('GET 返回分组备注且名字顺序不变',
  r.body?.batchNotes?.['2026-09-15'] === '这一批是秋季课程'
  && r.body?.batchNames?.['2026-09-15'] === '秋词汇-保序'
  && JSON.stringify(r.body?.batchOrder) === JSON.stringify(['b:custom-order', '2026-09-15']), r.body)
r = await call('PATCH', '/api/lists/' + batchListId + '/batches', { date: '2026-09-15', name: '新名2' })
r = await call('GET', '/api/lists/' + batchListId + '/batches')
check('重命名不丢分组备注', r.body?.batchNotes?.['2026-09-15'] === '这一批是秋季课程', r.body)
r = await call('PATCH', '/api/lists/' + batchListId + '/batches', { date: '2026-09-15', note: '' })
r = await call('GET', '/api/lists/' + batchListId + '/batches')
check('空串删除分组备注', !('2026-09-15' in (r.body?.batchNotes ?? {})), r.body)
r = await call('PATCH', '/api/lists/' + batchListId + '/batches', { date: '2026-09-15', note: 'x'.repeat(501) })
check('501 字备注 -> 409 备注过长', r.status === 409 && r.body?.error === '备注过长', r.body)

// 重复单词永远留在旧批次：addedAt 不变
r = await call('POST', '/api/lists/' + batchListId + '/import', { items: [{ text: 'batch-dup' }] })
check('首次导入 batch-dup added=1', r.body?.added === 1, r.body)
let dupWords = await call('GET', '/api/lists/' + batchListId + '/words')
const dupAddedAt = dupWords.body?.find(i => i.word === 'batch-dup')?.addedAt
await new Promise(go => setTimeout(go, 50))
r = await call('POST', '/api/lists/' + batchListId + '/import', { items: [{ text: 'batch-dup' }] })
check('重复导入 skipped=1', r.body?.skipped === 1 && r.body?.added === 0, r.body)
dupWords = await call('GET', '/api/lists/' + batchListId + '/words')
const dupItems = dupWords.body?.filter(i => i.word === 'batch-dup') ?? []
check('重复单词只有一条且 addedAt 不变（留在旧批次）',
  dupItems.length === 1 && dupItems[0].addedAt === dupAddedAt, dupWords.body)

// 空列表的批次接口：新建列表自带空 batchNames，不能因为没批次就报错
await waitForPrefetch()
r = await call('POST', '/api/lists', { name: 'empty-batches' })
const emptyBatchesId = r.body?.id
check('空批次列表创建成功', r.status === 200 && r.body?.ok === true && !!emptyBatchesId, r.body)
r = await call('GET', '/api/lists/' + emptyBatchesId + '/words')
check('空列表 GET words 正常', r.status === 200 && Array.isArray(r.body) && r.body.length === 0, r.body)
r = await call('GET', '/api/lists/' + emptyBatchesId + '/batches')
check('空列表 GET batches 返回空对象不报错',
  r.status === 200 && r.body?.batchNames && Object.keys(r.body.batchNames).length === 0, r.body)
r = await call('DELETE', '/api/lists/' + emptyBatchesId)
check('删除空批次测试列表', r.body?.ok === true, r.body)

// ---- 自定义批次归属 batchKey：一天内可分到不同批次 ----
r = await call('POST', '/api/lists', { name: 'batchkey-list' })
const batchKeyListId = r.body?.id
check('批次键测试列表创建成功', r.status === 200 && !!batchKeyListId, r.body)
// (a) 导入时带 batchKey + batchName
r = await call('POST', '/api/lists/' + batchKeyListId + '/import', { items: [{ text: 'bkword' }], batchKey: 'b:test-1', batchName: '自定义X' })
check('带 batchKey 导入 added=1', r.body?.added === 1, r.body)
let bkWords = await call('GET', '/api/lists/' + batchKeyListId + '/words')
check('导入词条带上 batchKey', bkWords.body?.find(i => i.word === 'bkword')?.batchKey === 'b:test-1', bkWords.body)
const savedBk = (await readStudyLists(db())).lists.find(l => l.id === batchKeyListId)
check('batchKey 落盘持久化', savedBk?.words?.find(w => w.word === 'bkword')?.batchKey === 'b:test-1', savedBk)
r = await call('GET', '/api/lists/' + batchKeyListId + '/batches')
check('batchName 随自定义键落盘', r.body?.batchNames?.['b:test-1'] === '自定义X', r.body)
// (b) 单词加入时带 batchKey
r = await call('POST', '/api/lists/' + batchKeyListId + '/words', { text: 'bkword2', batchKey: 'b:test-1' })
check('单加带 batchKey', r.body?.ok === true && r.body?.item?.batchKey === 'b:test-1', r.body)
r = await call('POST', '/api/lists/' + batchKeyListId + '/import', {
  items: [{ text: 'bkword4' }], batchKey: 'b:test-2', batchName: '自定义Y',
})
check('第二个自定义批次导入成功', r.body?.added === 1, r.body)
r = await call('PATCH', '/api/lists/' + batchKeyListId + '/batches', {
  order: ['b:test-2', 'b:test-1'],
})
check('自定义批次顺序可保存', r.body?.ok === true, r.body)
r = await call('PATCH', '/api/lists/' + batchKeyListId + '/words/bkword2', { batchKey: 'b:test-2' })
check('移动词条不改变已有批次顺序', r.body?.ok === true, r.body)
r = await call('GET', '/api/lists/' + batchKeyListId + '/batches')
check('移动词条后批次顺序仍保持',
  JSON.stringify(r.body?.batchOrder) === JSON.stringify(['b:test-2', 'b:test-1']), r.body)
// (c) PATCH 自定义批次键重命名（正则泛化回归）
r = await call('PATCH', '/api/lists/' + batchKeyListId + '/batches', { date: 'b:test-1', name: '改名' })
check('PATCH 自定义批次键 200', r.status === 200 && r.body?.ok === true && r.body.batchNames['b:test-1'] === '改名', r.body)
// (d) 不带 batchKey 的旧式加入不写 batchKey 字段
r = await call('POST', '/api/lists/' + batchKeyListId + '/words', { text: 'bkword3' })
check('旧式加入无 batchKey 字段', r.body?.ok === true && !('batchKey' in (r.body?.item ?? {})), r.body)
r = await call('DELETE', '/api/lists/' + batchKeyListId)
check('删除批次键测试列表', r.body?.ok === true, r.body)
// 清掉本组用例创建的列表，免得影响后面「回到 1 个列表」的断言
r = await call('DELETE', '/api/lists/' + batchListId)
check('删除批次测试列表', r.body?.ok === true, r.body)

r = await call('DELETE', '/api/lists/default/words/apple')
check('移除单词', r.body?.ok === true, r.body)

r = await call('GET', '/api/lists/default/words')
check('default 剩 2 条', r.body.length === 2, r.body)

r = await call('DELETE', '/api/lists/default/words/' + encodeURIComponent('how are you?'))
check('移除句子（含空格/问号）', r.body?.ok === true, r.body)

r = await call('DELETE', '/api/lists/default/words/' + encodeURIComponent("I've got a dog"))
check('移除带缩写的句子', r.body?.ok === true, r.body)

r = await call('DELETE', '/api/lists/default')
check('default 不可删除', r.status === 400 && r.body.ok === false, r.body)

r = await call('PATCH', '/api/lists/' + newId, { name: 'IELTS core' })
check('重命名列表', r.body?.ok === true && r.body.name === 'IELTS core', r.body)

r = await call('PATCH', '/api/lists/' + newId, { name: '默认列表' })
check('重命名撞名 -> 409', r.status === 409, r.body)

r = await call('POST', '/api/lists/' + newId + '/import', { words: ['kiwi', 'pear'], sourceIds: ['legacy'] })
check('兼容旧的 words 格式', r.body?.added === 2, r.body)

r = await call('GET', '/api/lists/' + newId + '/words')
check('旧格式 sourceIds 生效', r.body.find(w => w.word === 'kiwi')?.sourceIds[0] === 'legacy', r.body)

r = await call('DELETE', '/api/lists/' + newId)
check('删除自建列表', r.body?.ok === true, r.body)

r = await call('GET', '/api/lists')
check('回到 1 个列表', r.body.length === 1, r.body)

r = await call('GET', '/api/lists/nope/words')
check('不存在的列表 -> 404', r.status === 404, r.body)

// ── 批量移除（学习列表页的多选删除走这个接口）─────────────────────────────

r = await call('POST', '/api/lists/default/import', {
  items: [{ text: 'mango' }, { text: 'papaya' }, { text: 'guava' }],
})
check('批量移除：先放 3 个词进 default', r.body?.added === 3, r.body)

r = await call('POST', '/api/lists/default/remove', {
  words: ['  MANGO ', 'papaya', 'papaya', 'never-added'],
})
check('批量移除：归一化 + 去重 + 报缺失',
  r.body?.ok === true && r.body.removed === 2 && r.body.missing === 1, r.body)

r = await call('GET', '/api/lists/default/words')
check('批量移除只删选中的那些', r.body.length === 1 && r.body[0].word === 'guava', r.body)

r = await call('POST', '/api/lists/default/remove', { words: [] })
check('批量移除没给词 -> 400', r.status === 400, r.body)

r = await call('POST', '/api/lists/nope/remove', { words: ['guava'] })
check('批量移除不存在的列表 -> 404', r.status === 404, r.body)

r = await call('POST', '/api/lists/default/remove', { words: ['GUAVA'] })
check('批量移除收尾：default 清空', r.body?.removed === 1 && r.body.missing === 0, r.body)

// ── 艾宾浩斯学习进度 ──────────────────────────────────────────────────────

const DAY_MS = 86400000
function startOfDayMs(ts) { const d = new Date(ts); d.setHours(0, 0, 0, 0); return d.getTime() }

r = await call('POST', '/api/lists', { name: 'Ebbinghaus' })
const studyId = r.body?.id
r = await call('POST', '/api/lists/' + studyId + '/import', {
  items: [{ text: 'melon' }, { text: 'grape' }, { text: 'lemon' }],
})
check('学习进度：准备 3 个词', r.body?.added === 3, r.body)

const threeDaysAgo = Date.now() - 3 * DAY_MS
r = await call('POST', '/api/lists/' + studyId + '/start', { words: ['melon', 'GRAPE'], startedAt: threeDaysAgo })
check('开始学习 2 个词（忽略大小写）', r.body?.ok === true && r.body.started === 2, r.body)

r = await call('POST', '/api/lists/' + studyId + '/start', { words: ['melon'] })
check('已在学习中的词不会被重置', r.body?.started === 0 && r.body.skipped === 1, r.body)

r = await call('POST', '/api/lists/' + studyId + '/start', { words: [] })
check('start 没给词 -> 400', r.status === 400, r.body)

r = await call('GET', '/api/lists/' + studyId + '/words')
let melon = r.body.find(w => w.word === 'melon')
check('词条返回 state / nextDueAt',
  melon?.state === 'due' && melon.nextDueAt === startOfDayMs(threeDaysAgo), melon)
check('没开始学的词 state=new', r.body.find(w => w.word === 'lemon')?.state === 'new', r.body)
check('旧数据缺少独立计数字段时按 0 返回',
  melon?.spellingCount === 0 && melon?.rememberedCount === 0, melon)

const today = startOfDayMs(Date.now())
r = await call('POST', '/api/lists/' + studyId + '/start', { words: ['lemon'] })
let lemon = r.body?.items?.find(w => w.word === 'lemon')
check('今天开始学习后立即进入今天待复习',
  lemon?.stage === 0 && lemon.state === 'due' && lemon.nextDueAt === today, lemon)

r = await call('POST', '/api/lists/' + studyId + '/suspend', { words: ['MELON'] })
check('暂时移出学习计划成功', r.body?.ok === true && r.body.suspended === 1, r.body)
r = await call('GET', '/api/lists/' + studyId + '/words')
melon = r.body.find(w => w.word === 'melon')
check('暂时移出保留原记忆曲线和统计',
  melon?.suspendedAt > 0 && melon.stage === 0 && melon.markCount === 1, melon)
r = await call('GET', '/api/study/plan')
check('暂时移出的词不再出现在复习计划',
  !r.body.items.some(item => item.listId === studyId && item.word === 'melon'), r.body)
r = await call('POST', '/api/lists/' + studyId + '/resume', { words: ['melon'] })
check('恢复学习成功且不重置曲线', r.body?.ok === true && r.body.resumed === 1, r.body)
r = await call('GET', '/api/lists/' + studyId + '/words')
melon = r.body.find(w => w.word === 'melon')
check('恢复后保留原记忆曲线', !melon?.suspendedAt && melon?.stage === 0 && melon?.markCount === 1, melon)

r = await call('POST', '/api/lists/' + studyId + '/review', { words: ['lemon'], action: 'done' })
lemon = r.body?.items?.find(w => w.word === 'lemon')
check('首次真正打卡后才进入第一个 1 天间隔',
  lemon?.stage === 1 && lemon.state === 'scheduled' && lemon.nextDueAt === today + DAY_MS, lemon)

r = await call('POST', '/api/lists/' + studyId + '/review', { words: ['lemon'], action: 'stop' })
check('回归用词停止学习后恢复 new',
  r.body?.items?.find(w => w.word === 'lemon')?.state === 'new', r.body)

r = await call('POST', '/api/lists/' + studyId + '/review', { words: ['melon'], action: 'tally' })
check('tally 没给 successKind -> 400', r.status === 400, r.body)

const spellingRequestId = [studyId, 'melon', 'tally-spelling', 'day', '1'].join('|')
r = await call('POST', '/api/lists/' + studyId + '/review', {
  words: ['melon'], action: 'tally', successKind: 'spelling', requestIds: { melon: spellingRequestId },
})
melon = r.body?.items?.find(w => w.word === 'melon')
check('会拼只累计拼写次数，不动轮次和排期',
  r.body?.updated === 1 && melon?.spellingCount === 1
  && melon?.readingCount === 0 && melon?.rememberedCount === 0 && melon?.reviewCount === 0
  && melon.stage === 0 && melon.nextDueAt === startOfDayMs(threeDaysAgo)
  && (await wordEvents('melon', 'spelling')).some(e => e.action === 'spelling'), melon)

r = await call('POST', '/api/lists/' + studyId + '/review', {
  words: ['melon'], action: 'tally', successKind: 'spelling', requestIds: { melon: spellingRequestId },
})
melon = r.body?.items?.find(w => w.word === 'melon')
check('重复提交会拼写任务不重复统计', r.body?.updated === 0 && melon?.spellingCount === 1 && melon?.reviewCount === 0, melon)

r = await call('POST', '/api/lists/' + studyId + '/review', {
  words: ['melon'], action: 'tally', successKind: 'spelling', requestIds: { melon: spellingRequestId + '-2' },
})
melon = r.body?.items?.find(w => w.word === 'melon')
check('重新点击会拼各算一次，轮次仍然不动',
  r.body?.updated === 1 && melon?.spellingCount === 2 && melon.stage === 0, melon)

r = await call('POST', '/api/lists/' + studyId + '/import', { items: [{ text: 'papaya' }] })
check('批量熟悉度操作：准备 papaya', r.body?.added === 1, r.body)
r = await call('POST', '/api/lists/' + studyId + '/start', { words: ['papaya'], startedAt: threeDaysAgo })
check('批量熟悉度操作：开始学习 papaya', r.body?.started === 1, r.body)
r = await call('POST', '/api/lists/' + studyId + '/tally-batch', {
  operations: [
    { word: 'papaya', action: 'tally', successKind: 'spelling', scope: 'day', count: 3, requestId: 'batch-papaya-3' },
    { word: 'papaya', action: 'undo', successKind: 'spelling', scope: 'day', count: 1, requestId: 'batch-papaya-undo-1' },
  ],
})
const batchPapaya = (await call('GET', '/api/lists/' + studyId + '/words')).body.find(w => w.word === 'papaya')
check('批量熟悉度操作按顺序落库并减少一次请求',
  r.body?.ok === true && batchPapaya?.spellingCount === 2
  && (await wordEvents('papaya', 'spelling')).length === 2, batchPapaya)
r = await call('POST', '/api/lists/' + studyId + '/tally-batch', {
  operations: [
    { word: 'papaya', action: 'tally', successKind: 'spelling', scope: 'day', count: 3, requestId: 'batch-papaya-3' },
    { word: 'papaya', action: 'undo', successKind: 'spelling', scope: 'day', count: 1, requestId: 'batch-papaya-undo-1' },
  ],
})
check('批量熟悉度操作重复提交不重复执行',
  r.body?.ok === true && (await wordEvents('papaya', 'spelling')).length === 2, r.body)
r = await call('DELETE', '/api/lists/' + studyId + '/words/papaya')
check('批量熟悉度操作清理测试词', r.body?.ok === true, r.body)

// 会读（reading）与知意（meaning）互相独立：只累计自己的次数，同样不推进轮次
r = await call('POST', '/api/lists/' + studyId + '/import', { items: [{ text: 'apricot' }] })
check('会读用例：准备 apricot', r.body?.added === 1, r.body)
r = await call('POST', '/api/lists/' + studyId + '/start', { words: ['apricot'], startedAt: threeDaysAgo })
check('会读用例：开始学习 apricot', r.body?.started === 1, r.body)
r = await call('POST', '/api/lists/' + studyId + '/review', {
  words: ['apricot'], action: 'tally', successKind: 'reading',
  requestIds: { apricot: 'apricot-reading-1' },
})
let apricot = r.body?.items?.find(w => w.word === 'apricot')
check('会读只累计阅读次数，不影响记住 / 拼写次数和轮次',
  r.body?.updated === 1 && apricot?.readingCount === 1
  && apricot?.rememberedCount === 0 && apricot?.spellingCount === 0
  && apricot?.reviewCount === 0 && apricot.stage === 0
  && apricot.nextDueAt === startOfDayMs(threeDaysAgo)
  && (await wordEvents('apricot', 'reading')).some(e => e.action === 'reading'), apricot)

r = await call('POST', '/api/lists/' + studyId + '/review', {
  words: ['apricot'], action: 'tally', successKind: 'reading',
  requestIds: { apricot: 'apricot-reading-1' },
})
apricot = r.body?.items?.find(w => w.word === 'apricot')
check('重复提交会读任务不重复统计', r.body?.updated === 0 && apricot?.readingCount === 1 && apricot?.reviewCount === 0, apricot)

r = await call('GET', '/api/study/history?action=reading&word=apricot&limit=100')
const readingOnlyEvents = historyEvents(r.body, 'apricot')
check('学习记录可单独筛选会读',
  readingOnlyEvents.length === 1 && readingOnlyEvents[0]?.action === 'reading', r.body)

r = await call('POST', '/api/lists/' + studyId + '/review', { words: ['apricot'], action: 'stop' })
check('会读用例：停止学习 apricot', r.body?.updated === 1, r.body)

// 会拼 / 会读 / 知意可撤销：按钮上的「−」减掉本周期内最近一次，计数下限 0
r = await call('POST', '/api/lists/' + studyId + '/review', {
  words: ['apricot'], action: 'tally', successKind: 'reading',
  requestIds: { apricot: 'apricot-reading-2' },
})
check('撤销用例：再记一次会读',
  r.body?.updated === 1 && r.body?.items?.find(w => w.word === 'apricot')?.readingCount === 2, r.body)

r = await call('POST', '/api/lists/' + studyId + '/tally-undo', { words: ['apricot'], successKind: 'bogus' })
check('撤销接口非法 successKind -> 400', r.status === 400, r.body)
r = await call('POST', '/api/lists/' + studyId + '/tally-undo', { words: [], successKind: 'reading' })
check('撤销接口缺词 -> 400', r.status === 400, r.body)

r = await call('GET', '/api/study/achievements')
check('撤销前学习成果页能看到两次会读',
  achievementOf(r.body, 'apricot')?.readingCount === 2, r.body)

r = await call('POST', '/api/lists/' + studyId + '/tally-undo', { words: ['apricot'], successKind: 'reading' })
apricot = r.body?.items?.find(w => w.word === 'apricot')
check('撤销一次：会读次数减一，永久事件软删一条',
  r.body?.ok === true && r.body?.undone === 1 && apricot?.readingCount === 1
  && (await wordEvents('apricot', 'reading')).length === 1, apricot)

r = await call('POST', '/api/lists/' + studyId + '/tally-undo', { words: ['apricot'], successKind: 'reading' })
apricot = r.body?.items?.find(w => w.word === 'apricot')
check('再撤销一次：会读次数归零，事件表一条不剩',
  r.body?.undone === 1 && apricot?.readingCount === 0
  && (await wordEvents('apricot', 'reading')).length === 0, apricot)

r = await call('POST', '/api/lists/' + studyId + '/tally-undo', { words: ['apricot'], successKind: 'reading' })
apricot = r.body?.items?.find(w => w.word === 'apricot')
check('无可撤销记录时 undone=0 且计数不低于 0',
  r.body?.ok === true && r.body?.undone === 0 && apricot?.readingCount === 0, apricot)

r = await call('GET', '/api/study/achievements')
check('撤销后永久事件同步软删，成果页不再计这两次会读',
  !achievementOf(r.body, 'apricot') || achievementOf(r.body, 'apricot')?.readingCount === 0, r.body)

// 学习成果页允许人工修正三类熟悉度总次数；仍通过永久事件账本落盘，并同步列表镜像。
r = await call('PATCH', '/api/study/achievements/apricot', {
  kind: 'spelling', delta: 1, requestId: 'achievement-edit-apricot-1',
})
check('学习成果人工增加一次会拼', r.body?.ok === true && r.body.changed === 1 && r.body.count === 1, r.body)
r = await call('GET', '/api/study/achievements')
check('人工增加后的成果总和可读', achievementOf(r.body, 'apricot')?.spellingCount === 1, r.body)
r = await call('GET', '/api/lists/' + studyId + '/words')
check('人工修改同步学习列表次数镜像',
  r.body.find(item => item.word === 'apricot')?.spellingCount === 1, r.body)
r = await call('PATCH', '/api/study/achievements/apricot', {
  kind: 'spelling', delta: 1, requestId: 'achievement-edit-apricot-1',
})
check('成果人工修改请求幂等', r.body?.changed === 0 && r.body.count === 1, r.body)
r = await call('PATCH', '/api/study/achievements/apricot', {
  kind: 'spelling', delta: -1, requestId: 'achievement-edit-apricot-2',
})
check('学习成果人工减少一次会拼', r.body?.ok === true && r.body.changed === 1 && r.body.count === 0, r.body)
r = await call('PATCH', '/api/study/achievements/apricot', { kind: 'wrong', delta: 1 })
check('成果人工修改拒绝非法类型', r.status === 400, r.body)
r = await call('PATCH', '/api/study/achievements/apricot', { kind: 'reading', delta: 2 })
check('成果人工修改拒绝一次改多次', r.status === 400, r.body)

// 按天 / 按周窗口：周期以外的 tally 撤销不到（now 可以由调用方指定，测试才好造时间）
r = await call('POST', '/api/lists/' + studyId + '/import', { items: [{ text: 'undo-window' }] })
check('撤销用例：准备 undo-window', r.body?.added === 1, r.body)
r = await call('POST', '/api/lists/' + studyId + '/review', {
  words: ['undo-window'], action: 'tally', successKind: 'spelling',
  requestIds: { 'undo-window': 'undo-window-spelling-1' },
})
check('撤销用例：记一次会拼',
  r.body?.updated === 1 && r.body?.items?.find(w => w.word === 'undo-window')?.spellingCount === 1, r.body)
r = await call('POST', '/api/lists/' + studyId + '/tally-undo', {
  words: ['undo-window'], successKind: 'spelling', scope: 'day', now: Date.now() + DAY_MS,
})
check('按天撤销只覆盖当天：明天撤销不到今天的记录',
  r.body?.undone === 0
  && r.body?.items?.find(w => w.word === 'undo-window')?.spellingCount === 1, r.body)
r = await call('POST', '/api/lists/' + studyId + '/tally-undo', {
  words: ['undo-window'], successKind: 'spelling', scope: 'week',
})
check('按周撤销能覆盖本周内的记录',
  r.body?.undone === 1
  && r.body?.items?.find(w => w.word === 'undo-window')?.spellingCount === 0, r.body)

r = await call('POST', '/api/lists/' + studyId + '/review', { words: ['melon'], action: 'done' })
melon = r.body?.items?.find(w => w.word === 'melon')
check('进入下一轮 -> 只推进轮次并锚定打卡当天，不加知意计数',
  r.body?.updated === 1 && melon.rememberedCount === 0
  && melon.stage === 1 && melon.nextDueAt === startOfDayMs(Date.now()) + DAY_MS
  && typeof melon.lastDoneAt === 'number', melon)

const againRequestId = [studyId, 'melon', melon?.stage ?? 0, melon?.nextDueAt ?? 'new', 'again', 'day'].join('|')
r = await call('POST', '/api/lists/' + studyId + '/review', {
  words: ['melon'], action: 'again', requestIds: { melon: againRequestId },
})
melon = r.body?.items?.find(w => w.word === 'melon')
check('没记住 -> 轮次归零并从今天重开',
  melon?.stage === 0 && melon.state === 'due' && melon.nextDueAt === startOfDayMs(Date.now())
  && melon.reviewedAt.length === 2 && melon.lastDoneAt === undefined
  && melon.rememberedCount === 0 && melon.forgottenCount === 1
  && (await wordEvents('melon', 'again')).some(e => e.action === 'again'), melon)

r = await call('POST', '/api/lists/' + studyId + '/review', {
  words: ['melon'], action: 'again', requestIds: { melon: againRequestId },
})
melon = r.body?.items?.find(w => w.word === 'melon')
check('重复提交没记住任务不重复统计', r.body?.updated === 0 && melon?.forgottenCount === 1 && melon?.reviewCount === 2, melon)

r = await call('POST', '/api/lists/' + studyId + '/review', { words: ['grape'], action: 'stop' })
check('停止学习 -> 回到 new', r.body?.items?.find(w => w.word === 'grape')?.state === 'new', r.body)

r = await call('GET', '/api/lists/' + studyId + '/words')
check('停止学习后不再落盘 startedAt', r.body.find(w => w.word === 'grape')?.startedAt === undefined, r.body)

for (let i = 0; i < 8; i++) {
  r = await call('POST', '/api/lists/' + studyId + '/review', { words: ['melon'], action: 'done' })
}
melon = r.body?.items?.find(w => w.word === 'melon')
check('首次打卡及 7 段间隔全部完成 -> 毕业',
  melon?.state === 'mastered' && melon.nextDueAt === null, melon)

r = await call('POST', '/api/lists/' + studyId + '/review', { words: ['melon'], action: 'sleep' })
check('未知复习动作 -> 400', r.status === 400, r.body)

r = await call('GET', '/api/study/plan')
check('复习计划返回 7 段间隔', r.body?.intervals?.length === 7, r.body)
check('复习计划只含正在学习的词', r.body.items.length === 1 && r.body.items[0].word === 'melon', r.body)
check('复习计划带列表名与周批次',
  r.body.items[0].listId === studyId && r.body.items[0].listName === 'Ebbinghaus'
  && typeof r.body.items[0].weekStart === 'number', r.body.items[0])
check('复习计划带本周期熟悉度计数（melon 今天会拼过两次）',
  r.body.items[0].tallyCounts?.day?.spelling === 2
  && r.body.items[0].tallyCounts?.week?.spelling === 2
  && r.body.items[0].tallyCounts?.day?.reading === 0, r.body.items[0])

const previousCycle = startOfWeekMs(Date.now()) - 7 * DAY_MS
r = await call('GET', '/api/study/plan?dayStart=' + (previousCycle + 2 * DAY_MS) + '&weekStart=' + previousCycle)
const previousCycleMelon = r.body.items.find(item => item.word === 'melon')
check('切换到其他日历周期时熟悉度计数从 0 开始',
  previousCycleMelon?.tallyCounts?.day?.spelling === 0
  && previousCycleMelon?.tallyCounts?.week?.spelling === 0, {
    today: r.body.today,
    previousCycle,
    item: previousCycleMelon,
  })
r = await call('GET', '/api/study/plan?dayStart=' + startOfDayMs(Date.now()) + '&weekStart=' + startOfWeekMs(Date.now()))
const currentCycleMelon = r.body.items.find(item => item.word === 'melon')
check('切回当前周期仍只显示当前周期计数',
  currentCycleMelon?.tallyCounts?.day?.spelling === 2
  && currentCycleMelon?.tallyCounts?.week?.spelling === 2, currentCycleMelon)

// ── 按周维度的打卡 + 打标日志 ─────────────────────────────────────────────

function startOfWeekMs(ts) {
  const day = startOfDayMs(ts)
  const weekday = (new Date(day).getDay() + 6) % 7
  return day - weekday * DAY_MS
}

r = await call('POST', '/api/lists', { name: 'Weekly' })
const weekId = r.body?.id
r = await call('POST', '/api/lists/' + weekId + '/import', {
  items: [{ text: 'mango' }, { text: 'papaya' }, { text: 'guava' }],
})
check('按周：准备 3 个词', r.body?.added === 3, r.body)

const monday  = startOfWeekMs(Date.now())

r = await call('POST', '/api/lists/' + weekId + '/start',
  { words: ['mango', 'papaya', 'guava'], startedAt: monday, scope: 'week' })
check('按周开始学习 3 个词', r.body?.ok === true && r.body.started === 3, r.body)

// 按周打卡一次管一周：排到下周一；按天打卡仍按天顺延
r = await call('POST', '/api/lists/' + weekId + '/review',
  { words: ['mango'], action: 'done', scope: 'week' })
let mango = r.body?.items?.find(w => w.word === 'mango')
check('按周打卡只推进一轮，排到下周一',
  mango?.stage === 1 && mango.nextDueAt === monday + 7 * DAY_MS, mango)
check('一次打卡只算一次复习', mango?.reviewCount === 1 && mango.reviewedAt.length === 1, mango)

r = await call('POST', '/api/lists/' + weekId + '/review',
  { words: ['mango'], action: 'done', scope: 'week' })
mango = r.body?.items?.find(w => w.word === 'mango')
check('同一周内再点一次仍停在下周一，不继续往后滚',
  mango?.stage === 2 && mango.nextDueAt === monday + 7 * DAY_MS, mango)

r = await call('POST', '/api/lists/' + weekId + '/review',
  { words: ['mango'], action: 'tally', successKind: 'meaning', scope: 'week' })
mango = r.body?.items?.find(w => w.word === 'mango')
check('知意计数只累计次数，不推进轮次',
  mango?.stage === 2 && mango.rememberedCount === 1
  && mango.nextDueAt === monday + 7 * DAY_MS, mango)

r = await call('POST', '/api/lists/' + weekId + '/review', { words: ['papaya'], action: 'done' })
let papaya = r.body?.items?.find(w => w.word === 'papaya')
check('按天打卡也只前进一轮',
  papaya?.stage === 1 && papaya.nextDueAt === startOfDayMs(Date.now()) + DAY_MS, papaya)

r = await call('POST', '/api/lists/' + weekId + '/mark', { words: ['papaya'], action: 'print', scope: 'week' })
check('打标接口只记日志', r.body?.ok === true && r.body.marked === 1, r.body)
papaya = r.body?.items?.find(w => w.word === 'papaya')
check('打标不动复习排期', papaya?.stage === 1 && papaya.nextDueAt === startOfDayMs(Date.now()) + DAY_MS, papaya)

r = await call('POST', '/api/lists/' + weekId + '/mark', { words: ['papaya'], action: 'done' })
check('打标接口不接受复习动作 -> 400', r.status === 400, r.body)

r = await call('POST', '/api/lists/' + weekId + '/mark', { words: [] })
check('打标没给词 -> 400', r.status === 400, r.body)

r = await call('POST', '/api/lists/' + weekId + '/start', { words: ['guava'], startedAt: monday, restart: true })
check('重开学习会重置进度', r.body?.started === 1 && r.body.skipped === 0, r.body)

r = await call('POST', '/api/lists/' + weekId + '/review', { words: ['guava'], action: 'stop' })
check('停止学习 -> updated', r.body?.updated === 1, r.body)

r = await call('GET', '/api/lists/' + weekId + '/words')
papaya = r.body.find(w => w.word === 'papaya')
check('打标日志落盘：时间 / 动作 / 粒度 / 次数',
  papaya?.markCount === 3 && papaya.reviewCount === 1
  && (await wordEvents('papaya', 'start')).some(e => e.scope === 'week' && typeof e.at === 'number')
  && (await wordEvents('papaya', 'done')).some(e => e.scope === undefined && typeof e.at === 'number')
  && (await wordEvents('papaya', 'print')).some(e => e.scope === 'week' && typeof e.at === 'number'), papaya)
const guava = r.body.find(w => w.word === 'guava')
check('重开与停止各留一条打标',
  guava?.markCount === 3
  && (await wordEvents('guava', 'start')).length >= 1
  && (await wordEvents('guava', 'restart')).length >= 1
  && (await wordEvents('guava', 'stop')).length >= 1, guava)

r = await call('GET', '/api/study/plan')
const planMango = r.body?.items?.find(w => w.word === 'mango')
check('复习计划不带打标日志但保留次数',
  planMango !== undefined && planMango.marks === undefined && planMango.markCount === 4, planMango)

r = await call('DELETE', '/api/lists/' + weekId)
check('清理按周测试用的列表', r.body?.ok === true, r.body)

// ── 这一阶段要背哪几条释义（senseIds） ────────────────────────────────────

r = await call('POST', '/api/lists/' + studyId + '/words', { text: 'kiwi', senseIds: ['noun#0', 'noun#0', '   ', 'verb#1'] })
check('加词时记下要背的释义（去重去空）',
  JSON.stringify(r.body?.item?.senseIds) === '["noun#0","verb#1"]', r.body)

r = await call('PATCH', '/api/lists/' + studyId + '/words/kiwi', { senseIds: ['noun#2'] })
check('换一批要背的释义', JSON.stringify(r.body?.item?.senseIds) === '["noun#2"]', r.body)

r = await call('PATCH', '/api/lists/' + studyId + '/words/kiwi', { senseIds: [] })
check('释义清空 -> 恢复自动，字段不落盘', r.body?.ok === true && r.body.item.senseIds === undefined, r.body)

r = await call('PATCH', '/api/lists/' + studyId + '/words/nope', { senseIds: ['noun#0'] })
check('给不存在的词改释义 -> 404', r.status === 404, r.body)

r = await call('POST', '/api/lists/' + studyId + '/import', { items: [{ text: 'peach', senseIds: ['noun#0'] }] })
check('批量导入带释义并排队补齐', r.body?.added === 1 && typeof r.body.queued === 'number', r.body)

r = await call('POST', '/api/lists/' + studyId + '/import', {
  items: [{ text: 'nectarine', phonetic: '/ˈnektəriːn/', translation: 'n. 油桃', translationIds: ['translation#0'] }],
})
check('批量导入直接保存前端中文快照',
  r.body?.added === 1 && typeof r.body.queued === 'number', r.body)

r = await call('GET', '/api/lists/' + studyId + '/words')
check('导入时选的释义已落盘',
  JSON.stringify(r.body.find(w => w.word === 'peach')?.senseIds) === '["noun#0"]', r.body)
check('批量导入的中文快照已落盘',
  r.body.find(w => w.word === 'nectarine')?.translation === 'n. 油桃'
  && r.body.find(w => w.word === 'nectarine')?.phonetic === '/ˈnektəriːn/'
  && JSON.stringify(r.body.find(w => w.word === 'nectarine')?.translationIds) === '["translation#0"]', r.body)

// ── 自定义词义（customTranslations）──────────────────────────────────────
// 词典给的词义不一定是要背的那几条；允许手填自定义词义，与选中的词典词义一并写进中文快照。

r = await call('POST', '/api/lists/' + studyId + '/words', {
  text: 'longan',
  customTranslations: ['我自己的叫法', '我自己的叫法', '   ', 'x'.repeat(61)],
})
check('加词时自定义词义去重去空限长',
  r.body?.ok === true
  && JSON.stringify(r.body?.item?.customTranslations) === '["我自己的叫法"]'
  && r.body?.item?.translation === '我自己的叫法', r.body)

r = await call('PATCH', '/api/lists/' + studyId + '/words/longan', {
  customTranslations: ['改过的叫法', '另一条'],
})
check('自定义词义可二次编辑，已存快照不动',
  JSON.stringify(r.body?.item?.customTranslations) === '["改过的叫法","另一条"]'
  && r.body?.item?.translation === '我自己的叫法', r.body)

r = await call('PATCH', '/api/lists/' + studyId + '/words/longan', { translation: '' })
check('清空中文快照时用自定义词义重建',
  r.body?.item?.translation === '改过的叫法,另一条', r.body)

r = await call('PATCH', '/api/lists/' + studyId + '/words/longan', { customTranslations: [] })
check('清空自定义词义 -> 字段不落盘，快照保留',
  r.body?.item?.customTranslations === undefined
  && r.body?.item?.translation === '改过的叫法,另一条', r.body)

// 选中的词典词义与自定义词义合并：词典词义按词性分组在前，自定义跟在后面
writeDictCache(db(), {
  ...(await readDictCache(db())),
  loquat: {
    word: 'loquat', phonetic: '/ˈloʊkwɑːt/', translation: 'n. 枇杷',
    translations: [
      { id: 'translation#0', text: '枇杷', pos: 'noun' },
      { id: 'translation#1', text: '枇杷树', pos: 'noun' },
    ],
    senses: [], cachedAt: Date.now(), status: 'ok', source: 'api',
  },
})

r = await call('POST', '/api/lists/' + studyId + '/import', {
  items: [{ text: 'loquat', translationIds: ['translation#0'], customTranslations: ['我背的就是这个'] }],
})
r = await call('POST', '/api/lists/' + studyId + '/import', {
  items: [{ text: 'pomelo', customTranslations: ['柚子', '柚子汁'] }],
})
r = await call('GET', '/api/lists/' + studyId + '/words')
const loquat = r.body.find(w => w.word === 'loquat')
check('导入时词典词义与自定义词义合并',
  JSON.stringify(loquat?.customTranslations) === '["我背的就是这个"]'
  && loquat?.translation === 'n. 枇杷；我背的就是这个', loquat)
const pomelo = r.body.find(w => w.word === 'pomelo')
check('没有词典词义时中文快照只用自定义词义',
  JSON.stringify(pomelo?.customTranslations) === '["柚子","柚子汁"]'
  && pomelo?.translation === '柚子,柚子汁', pomelo)

// ── 永久学习历史 ──────────────────────────────────────────────────────────
// 学习列表只保存当前排期；成果和每次操作的具体时间由独立事件账本负责。

r = await call('POST', '/api/lists', { name: 'Permanent history' })
const historyListId = r.body?.id
r = await call('POST', '/api/lists/' + historyListId + '/import', {
  items: [
    {
      text: 'archive-one', sourceIds: ['a2-key-2020'], translation: 'n. 归档一',
      translationIds: ['translation#0'], senseIds: ['noun#0'],
    },
    { text: 'archive-list', sourceIds: ['a2-key-2020'], translation: 'n. 归档列表' },
  ],
})
check('永久历史：准备删除词与删除列表两个场景',
  r.body?.added === 2 && typeof historyListId === 'string', r.body)

const archiveStartedAt = 1700000000123
r = await call('POST', '/api/lists/' + historyListId + '/start', {
  words: ['archive-one', 'archive-list'], startedAt: archiveStartedAt,
})
check('永久历史：start 成功', r.body?.started === 2, r.body)

const archiveDoneId = 'permanent-archive-one-done-1'
r = await call('POST', '/api/lists/' + historyListId + '/review', {
  words: ['archive-one'], action: 'done', requestIds: { 'archive-one': archiveDoneId },
})
check('永久历史：done 成功', r.body?.updated === 1, r.body)

r = await call('POST', '/api/lists/' + historyListId + '/review', {
  words: ['archive-one'], action: 'again', requestIds: { 'archive-one': 'permanent-archive-one-again-1' },
})
check('永久历史：again 成功', r.body?.updated === 1, r.body)

r = await call('POST', '/api/lists/' + historyListId + '/review', {
  words: ['archive-one'], action: 'tally', successKind: 'meaning',
  requestIds: { 'archive-one': 'permanent-archive-one-meaning-1' },
})
check('永久历史：知意计数成功', r.body?.updated === 1, r.body)

r = await call('GET', '/api/study/history?word=archive-one&limit=100')
let archiveEvents = historyEvents(r.body, 'archive-one')
check('学习记录管理默认只返回复习与熟悉度动作',
  r.status === 200
  && ['done', 'again'].every(action => archiveEvents.some(event => event.action === action))
  && archiveEvents.every(event => ['done', 'again', 'spelling', 'reading', 'meaning'].includes(event.action)),
  r.body)
check('永久事件保存每次具体时间',
  archiveEvents.length === 3
  && archiveEvents.every(event => Number.isFinite(eventAt(event)) && eventAt(event) > 0)
  && archiveEvents.some(event => event.action === 'done'),
  archiveEvents)

r = await call('GET', '/api/study/history?word=melon&action=spelling&limit=100')
const spellingOnlyEvents = historyEvents(r.body, 'melon')
check('学习记录可单独筛选会拼',
  spellingOnlyEvents.length === 2 && spellingOnlyEvents.every(event => event.action === 'spelling'), r.body)

r = await call('GET', '/api/study/achievements')
let archiveAchievement = achievementOf(r.body, 'archive-one')
check('成果按单词聚合 done / again 次数',
  archiveAchievement?.reviewCount === 2
  && archiveAchievement.rememberedCount === 1
  && archiveAchievement.forgottenCount === 1, archiveAchievement)

r = await call('DELETE', '/api/lists/' + historyListId + '/words/archive-one')
check('永久历史：从学习列表移除单词', r.body?.ok === true, r.body)
r = await call('GET', '/api/study/achievements')
archiveAchievement = achievementOf(r.body, 'archive-one')
check('移除学习列表单词后成果仍存在',
  archiveAchievement?.rememberedCount === 1 && archiveAchievement?.forgottenCount === 1, archiveAchievement)

r = await call('POST', '/api/lists/' + historyListId + '/review', {
  words: ['archive-list'], action: 'done', requestIds: { 'archive-list': 'permanent-archive-list-done-1' },
})
check('永久历史：删除列表前先产生一次成果', r.body?.updated === 1, r.body)
r = await call('POST', '/api/lists/' + historyListId + '/review', {
  words: ['archive-list'], action: 'tally', successKind: 'meaning',
  requestIds: { 'archive-list': 'permanent-archive-list-meaning-1' },
})
check('永久历史：删除列表前再留一次知意计数', r.body?.updated === 1, r.body)
r = await call('DELETE', '/api/lists/' + historyListId)
check('永久历史：删除整个学习列表', r.body?.ok === true, r.body)
r = await call('GET', '/api/study/achievements')
check('删除整个学习列表后成果仍存在',
  achievementOf(r.body, 'archive-list')?.rememberedCount === 1, r.body)

// 同一个单词更换词义再学习：底层身份不同，成果页仍只能把每次事件算一次。
r = await call('POST', '/api/lists', { name: 'Meaning profiles' })
const meaningListId = r.body?.id
r = await call('POST', '/api/lists/' + meaningListId + '/words', {
  text: 'meaning-word', translation: 'n. 第一义', translationIds: ['translation#0'], senseIds: ['noun#0'],
})
r = await call('POST', '/api/lists/' + meaningListId + '/start', { words: ['meaning-word'], startedAt: 1700000100000 })
r = await call('POST', '/api/lists/' + meaningListId + '/review', {
  words: ['meaning-word'], action: 'done', requestIds: { 'meaning-word': 'meaning-profile-done-a' },
})
check('词义身份：第一组词义产生事件', r.body?.updated === 1, r.body)
r = await call('PATCH', '/api/lists/' + meaningListId + '/words/meaning-word', {
  translation: 'v. 第二义', translationIds: ['translation#1'], senseIds: ['verb#0'],
})
r = await call('POST', '/api/lists/' + meaningListId + '/review', {
  words: ['meaning-word'], action: 'again', requestIds: { 'meaning-word': 'meaning-profile-again-b' },
})
check('词义身份：第二组词义产生事件', r.body?.updated === 1, r.body)
r = await call('GET', '/api/study/history?word=meaning-word&limit=100')
const meaningReviewEvents = historyEvents(r.body, 'meaning-word')
  .filter(event => event.action === 'done' || event.action === 'again')
const meaningIdentities = new Set(meaningReviewEvents.map(meaningIdentity).filter(Boolean))
check('不同 translationIds / senseIds 形成不同的永久词义身份',
  meaningReviewEvents.length === 2 && meaningIdentities.size === 2, meaningReviewEvents)
r = await call('GET', '/api/study/achievements')
const meaningAchievement = achievementOf(r.body, 'meaning-word')
check('成果页按事件聚合，不因一次事件关联多个词义而重复计数',
  meaningAchievement?.reviewCount === 2
  && meaningAchievement.rememberedCount === 0
  && meaningAchievement.forgottenCount === 1, meaningAchievement)

// 删除单条永久事件后，聚合必须由剩余事件重新计算。
const eventToDelete = meaningReviewEvents.find(event => event.action === 'done')
r = await call('DELETE', '/api/study/history/events/' + encodeURIComponent(eventToDelete?.id ?? ''))
check('永久历史：可删除单条事件', r.status === 200 && r.body?.ok === true, r.body)
r = await call('GET', '/api/study/achievements')
const afterEventDelete = achievementOf(r.body, 'meaning-word')
check('删除单条事件后成果统计重算',
  afterEventDelete?.reviewCount === 1
  && afterEventDelete.rememberedCount === 0
  && afterEventDelete.forgottenCount === 1, afterEventDelete)

// 清空某词历史只管理成果，不能反向删除词条或重置复习排期。
r = await call('GET', '/api/lists/' + meaningListId + '/words')
const scheduleBeforeClear = r.body?.find(item => item.word === 'meaning-word')
r = await call('DELETE', '/api/study/history/words/' + encodeURIComponent('meaning-word'))
check('永久历史：可清空某个单词的历史', r.status === 200 && r.body?.ok === true, r.body)
r = await call('GET', '/api/study/achievements')
check('清空某词历史后成果中不再显示该词',
  achievementOf(r.body, 'meaning-word') === undefined, r.body)
r = await call('GET', '/api/lists/' + meaningListId + '/words')
const scheduleAfterClear = r.body?.find(item => item.word === 'meaning-word')
check('清空某词历史不删除学习列表词条', scheduleAfterClear !== undefined, r.body)
check('清空某词历史不改变当前复习排期',
  scheduleAfterClear?.startedAt === scheduleBeforeClear?.startedAt
  && scheduleAfterClear?.stage === scheduleBeforeClear?.stage
  && scheduleAfterClear?.nextDueAt === scheduleBeforeClear?.nextDueAt
  && scheduleAfterClear?.state === scheduleBeforeClear?.state,
  { before: scheduleBeforeClear, after: scheduleAfterClear })

// 旧实现只保留 40 条 marks/reviewedAt；永久事件账本必须完整保存更多记录。
r = await call('POST', '/api/lists', { name: 'Long history' })
const longHistoryListId = r.body?.id
r = await call('POST', '/api/lists/' + longHistoryListId + '/words', {
  text: 'long-history', translation: 'n. 长历史', translationIds: ['translation#0'],
})
r = await call('POST', '/api/lists/' + longHistoryListId + '/start', { words: ['long-history'], startedAt: 1700000200000 })
for (let index = 0; index < 45; index++) {
  r = await call('POST', '/api/lists/' + longHistoryListId + '/review', {
    words: ['long-history'],
    action: index % 2 === 0 ? 'again' : 'done',
    requestIds: { 'long-history': 'long-history-event-' + index },
  })
}
r = await call('GET', '/api/study/history?word=long-history&limit=200')
const longHistoryEvents = historyEvents(r.body, 'long-history')
check('超过 40 条后永久历史仍可查询全部事件',
  longHistoryEvents.filter(event => event.action === 'done' || event.action === 'again').length === 45,
  { count: longHistoryEvents.length, body: r.body })
check('超过 40 条后每条事件的具体时间仍保留',
  longHistoryEvents.length === 45 && longHistoryEvents.every(event => Number.isFinite(eventAt(event)) && eventAt(event) > 0),
  longHistoryEvents)

const idempotentRequestId = 'long-history-idempotent-request'
r = await call('POST', '/api/lists/' + longHistoryListId + '/review', {
  words: ['long-history'], action: 'again', requestIds: { 'long-history': idempotentRequestId },
})
const firstIdempotentResponse = r.body
r = await call('POST', '/api/lists/' + longHistoryListId + '/review', {
  words: ['long-history'], action: 'again', requestIds: { 'long-history': idempotentRequestId },
})
check('同一个 requestId 重试不重复执行复习',
  firstIdempotentResponse?.updated === 1 && r.body?.updated === 0, r.body)
r = await call('GET', '/api/study/history?word=long-history&limit=200')
check('同一个 requestId 重试不重复插入永久事件',
  historyEvents(r.body, 'long-history').filter(event => event.requestId === idempotentRequestId).length === 1, r.body)

// 物理删除按单词清除事件，并回退同一个库里的列表累计计数，但保留当前复习排期。
r = await call('GET', '/api/lists/' + longHistoryListId + '/words')
const scheduleBeforePurge = r.body?.find(item => item.word === 'long-history')
r = await call('POST', '/api/study/history/purge', { words: ['long-history'] })
check('物理删除选中单词返回删除数量',
  r.status === 200 && r.body?.ok === true && r.body?.deletedEvents >= 46, r.body)
r = await call('GET', '/api/study/history?word=long-history&limit=100')
check('物理删除包含正常和已逻辑删除的历史行',
  historyEvents(r.body, 'long-history').length === 0 && r.body?.total === 0, r.body)
r = await call('GET', '/api/lists/' + longHistoryListId + '/words')
const scheduleAfterPurge = r.body?.find(item => item.word === 'long-history')
check('物理删除不改变学习列表和当前复习排期',
  scheduleAfterPurge?.startedAt === scheduleBeforePurge?.startedAt
  && scheduleAfterPurge?.stage === scheduleBeforePurge?.stage,
  { before: scheduleBeforePurge, after: scheduleAfterPurge })
check('物理删除同步清理学习列表次数镜像',
  scheduleAfterPurge?.reviewCount === 0 && scheduleAfterPurge?.spellingCount === 0
  && scheduleAfterPurge?.rememberedCount === 0 && scheduleAfterPurge?.forgottenCount === 0,
  scheduleAfterPurge)

r = await call('POST', '/api/study/history/purge', { words: [] })
check('物理删除拒绝空单词数组', r.status === 400 && r.body?.ok === false, r.body)
r = await call('POST', '/api/study/history/purge', { words: ['ok', 3] })
check('物理删除拒绝非字符串单词', r.status === 400 && r.body?.ok === false, r.body)

const listsBeforePurgeAll = await call('GET', '/api/lists')
r = await call('POST', '/api/study/history/purge', { all: true })
check('全部物理删除成功', r.status === 200 && r.body?.ok === true, r.body)
const afterPurgeAll = await call('GET', '/api/study/achievements')
check('全部物理删除后学习成果为空', achievementItems(afterPurgeAll.body).length === 0, afterPurgeAll.body)
const listsAfterPurgeAll = await call('GET', '/api/lists')
check('全部物理删除不删除学习列表',
  JSON.stringify(listsAfterPurgeAll.body.map(item => item.id))
  === JSON.stringify(listsBeforePurgeAll.body.map(item => item.id)), listsAfterPurgeAll.body)
check('全部物理删除清空历史表',
  await countRows(db(), 'learning_events') === 0 && await countRows(db(), 'learning_event_meanings') === 0
  && await countRows(db(), 'meaning_profiles') === 0,
  { events: await countRows(db(), 'learning_events'), meanings: await countRows(db(), 'meaning_profiles') })

r = await call('GET', '/api/study/history/integrity')
check('历史表完整性检查可用', r.status === 200 && r.body?.ok === true && r.body?.result === 'ok', r.body)

// ── 词典缓存：音标 / 释义全集 / 抓齐与否 ───────────────────────────────────

await waitForPrefetch()

// status 列由写入方给出：生产环境的词条都经过 normalizeEntry，本来就带 status，
// 这里显式写上，跟真实写入的形状一致（旧数据没有 status，靠迁移脚本回填）。
writeDictCache(db(), {
  melon: {
    word: 'melon', phonetic: 'ˈmelən', translation: '瓜', meanings: [],
    cachedAt: Date.now(), status: 'ok',
  },
  lemon: {
    word: 'lemon', cachedAt: Date.now(), status: 'partial',
    meanings: [{ partOfSpeech: 'noun', definitions: ['a yellow citrus fruit'], examples: ['a slice of lemon'] }],
  },
})

r = await call('POST', '/api/dict/batch', { words: ['Melon', 'grape', 'LEMON'] })
check('批量取缓存：命中 melon、缺 grape',
  r.body?.entries?.melon?.translation === '瓜' && JSON.stringify(r.body.missing) === '["grape"]', r.body)
check('lemon 在缓存里但没抓齐（缺音标和中文）',
  JSON.stringify(r.body.incomplete) === '["lemon"]' && r.body.entries.lemon.status === 'partial', r.body)
check('老 meanings 缓存自动迁移成 senses，例句字段一并丢掉',
  r.body.entries.lemon.senses[0].id === 'noun#0'
  && r.body.entries.lemon.senses[0].definition === 'a yellow citrus fruit'
  && r.body.entries.lemon.senses[0].example === undefined, r.body.entries.lemon)

r = await call('GET', '/api/cache/stats')
check('缓存统计区分抓齐 / 没抓齐',
  r.body?.total === 2 && r.body.complete === 1 && r.body.incomplete === 1, r.body)

r = await call('GET', '/api/dict?word=' + encodeURIComponent('  MELON '))
check('抓齐的缓存直接命中', r.body?.fromCache === true && r.body.word === 'melon', r.body)

r = await call('GET', '/api/dict/prefetch')
check('补齐进度可查', r.status === 200 && typeof r.body?.finished === 'boolean', r.body)
check('进度响应带齐 total/done/failed/pending/running/finished', hasProgressShape(r.body), r.body)

r = await call('GET', '/api/dict/missing-phonetics')
check('设置页只返回缺音标词条',
  r.status === 200 && Array.isArray(r.body?.items)
  && r.body.items.some(item => item.word === 'kiwi' && item.type === 'word'), r.body)

writeDictCache(db(), {
  ...(await readDictCache(db())),
  kiwi: { word: 'kiwi', phonetic: '/ˈkiːwiː/', translation: '猕猴桃', senses: [], cachedAt: Date.now(), status: 'ok' },
})
r = await call('POST', '/api/dict/repair-phonetics', { words: ['kiwi'] })
check('音标补齐接口只排队音标任务', r.body?.ok === true && r.body.queued === 1 && hasProgressShape(r.body), r.body)
await waitForPrefetch()
r = await call('GET', '/api/lists/' + studyId + '/words')
check('音标补齐会把缓存音标写回学习列表', r.body.find(item => item.word === 'kiwi')?.phonetic === '/ˈkiːwiː/', r.body)

r = await call('POST', '/api/dict/repair', {})
check('repair 扫出学习列表里没抓齐的词', r.body?.ok === true && r.body.scanned > 0, r.body)
check('repair 响应同样带齐进度字段（前端据此显示 x/y）',
  hasProgressShape(r.body) && Number.isFinite(r.body.queued), r.body)
await waitForPrefetch()

r = await call('GET', '/api/cache/stats')
check('断网时 repair 不会往缓存里塞空壳', r.body?.incomplete === 0, r.body)

r = await call('DELETE', '/api/lists/' + studyId)
check('清理学习进度用的列表', r.body?.ok === true, r.body)

// ── 词库显示标签 ──────────────────────────────────────────────────────────

r = await call('GET', '/api/vocab-labels')
check('标签初始为空', r.status === 200 && JSON.stringify(r.body.labels) === '{}', r.body)

r = await call('PATCH', '/api/vocab-labels/a2-key-2020', { label: '  KET  ' })
check('改标签并去掉首尾空白', r.body?.ok === true && r.body.label === 'KET', r.body)

r = await call('PATCH', '/api/vocab-labels/a2-key-2020', { label: '   ' })
check('空标签 -> 400', r.status === 400 && r.body.ok === false, r.body)

r = await call('PATCH', '/api/vocab-labels/b1-pet', { label: 'KET' })
check('标签撞名 -> 409', r.status === 409 && r.body.ok === false, r.body)

r = await call('PATCH', '/api/vocab-labels/a2-key-2020', { label: 'KET' })
check('改回自己原来的标签不算撞名', r.body?.ok === true, r.body)

r = await call('PATCH', '/api/vocab-labels/b1-pet', { label: 'x'.repeat(41) })
check('标签超长 -> 400', r.status === 400 && r.body.ok === false, r.body)

r = await call('POST', '/api/vocab-labels', { labels: { 'b1-pet': 'PET', 'blank-id': '   ' } })
check('批量合并跳过空标签', r.body?.ok === true && r.body.merged === 1 && r.body.labels['b1-pet'] === 'PET', r.body)

r = await call('GET', '/api/vocab-labels')
check('标签读回 2 条', Object.keys(r.body.labels).length === 2, r.body)

r = await call('DELETE', '/api/vocab-labels/a2-key-2020')
check('重置标签', r.body?.ok === true && r.body.existed === true, r.body)

r = await call('DELETE', '/api/vocab-labels/a2-key-2020')
check('重复重置仍返回 ok', r.body?.ok === true && r.body.existed === false, r.body)

r = await call('GET', '/api/vocab-labels')
check('只剩 1 条标签覆写', JSON.stringify(r.body.labels) === '{"b1-pet":"PET"}', r.body)

r = await call('GET', '/api/vocab-print-labels')
check('打印标签初始为空', r.status === 200 && JSON.stringify(r.body.printLabels) === '{}', r.body)

r = await call('PATCH', '/api/vocab-print-labels/a2-key-2020', { label: '  KET PRINT  ' })
check('打印标签保存并去掉首尾空白', r.body?.ok === true && r.body.label === 'KET PRINT', r.body)

r = await call('PATCH', '/api/vocab-print-labels/a2-key-2020', { label: '   ' })
check('空打印标签 -> 400', r.status === 400 && r.body.ok === false, r.body)

r = await call('POST', '/api/vocab-print-labels', { printLabels: { 'b1-pet': 'PET PRINT' } })
check('批量合并打印标签', r.body?.ok === true && r.body.printLabels['b1-pet'] === 'PET PRINT', r.body)

r = await call('DELETE', '/api/vocab-print-labels/a2-key-2020')
check('重置打印标签', r.body?.ok === true && r.body.existed === true, r.body)

r = await call('GET', '/api/vocab-print-labels')
check('打印标签重置后只剩一条', JSON.stringify(r.body.printLabels) === '{"b1-pet":"PET PRINT"}', r.body)

const saved = await readStudyLists(db())
check('已落盘', Array.isArray(saved.lists) && saved.lists[0].id === 'default', saved)

const savedLabels = await readKv(db(), KV_KEYS.labels, { labels: {}, printLabels: {} })
check('标签已落盘', savedLabels.labels['b1-pet'] === 'PET', savedLabels)
check('打印标签已落盘', savedLabels.printLabels['b1-pet'] === 'PET PRINT', savedLabels)

// ── 学习目标（目标 = 某个词库） ────────────────────────────────────────────

r = await call('GET', '/api/study/goal')
check('目标初始为空', r.status === 200 && r.body.libraryId === '', r.body)

r = await call('PUT', '/api/study/goal', { libraryId: '  a2-key-2020  ' })
check('设置目标并去掉首尾空白', r.body?.ok === true && r.body.libraryId === 'a2-key-2020', r.body)

r = await call('GET', '/api/study/goal')
check('目标读回', r.body?.libraryId === 'a2-key-2020', r.body)

r = await call('PUT', '/api/study/goal', { libraryId: 123 })
check('目标 libraryId 非字符串 -> 400', r.status === 400 && r.body.ok === false, r.body)

r = await call('GET', '/api/study/goal')
check('非法请求不会覆盖已存的目标', r.body?.libraryId === 'a2-key-2020', r.body)

const savedGoal = await readKv(db(), KV_KEYS.goal, {})
check('目标已落盘', savedGoal.libraryId === 'a2-key-2020', savedGoal)

r = await call('PUT', '/api/study/goal', { libraryId: '' })
check('清空目标', r.body?.ok === true && r.body.libraryId === '', r.body)

r = await call('GET', '/api/study/goal')
check('清空后读回空串', r.body?.libraryId === '', r.body)

// ── 单词游戏配置（无尽模式取词范围） ──────────────────────────────────────

r = await call('GET', '/api/games/config')
check('游戏配置初始为空（= 全部学习列表）',
  r.status === 200 && JSON.stringify(r.body.endlessListIds) === '[]', r.body)

r = await call('PUT', '/api/games/config', { endlessListIds: ['  default  ', 'default', 'list-b'] })
check('保存取词范围：去空白去重',
  r.body?.ok === true && JSON.stringify(r.body.endlessListIds) === '["default","list-b"]', r.body)

r = await call('GET', '/api/games/config')
check('取词范围读回', JSON.stringify(r.body.endlessListIds) === '["default","list-b"]', r.body)

r = await call('PUT', '/api/games/config', { endlessListIds: 'default' })
check('endlessListIds 非数组 -> 400', r.status === 400 && r.body.ok === false, r.body)

r = await call('PUT', '/api/games/config', { endlessListIds: [1] })
check('endlessListIds 含非字符串 -> 400', r.status === 400 && r.body.ok === false, r.body)

const savedGameConfig = await readKv(db(), KV_KEYS.gameConfig, {})
check('游戏配置已落盘',
  JSON.stringify(savedGameConfig.endlessListIds) === '["default","list-b"]', savedGameConfig)

r = await call('PUT', '/api/games/config', { endlessListIds: [] })
check('清空取词范围 = 全部学习列表',
  r.body?.ok === true && JSON.stringify(r.body.endlessListIds) === '[]', r.body)

r = await call('PUT', '/api/games/config',
  { endlessListIds: ['default'], endlessWords: [' Apple ', 'apple', 'banana'] })
check('保存具体单词：去空白去重（不区分大小写）',
  r.body?.ok === true && JSON.stringify(r.body.endlessWords) === '["Apple","banana"]', r.body)

r = await call('GET', '/api/games/config')
check('具体单词读回',
  JSON.stringify(r.body.endlessWords) === '["Apple","banana"]' && JSON.stringify(r.body.endlessListIds) === '["default"]',
  r.body)

r = await call('PUT', '/api/games/config', { endlessListIds: [], endlessWords: 'apple' })
check('endlessWords 非数组 -> 400', r.status === 400 && r.body.ok === false, r.body)

r = await call('PUT', '/api/games/config', { endlessListIds: [], endlessWords: [1] })
check('endlessWords 含非字符串 -> 400', r.status === 400 && r.body.ok === false, r.body)

const savedGameWords = await readKv(db(), KV_KEYS.gameConfig, {})
check('具体单词已落盘',
  JSON.stringify(savedGameWords.endlessWords) === '["Apple","banana"]', savedGameWords)

r = await call('PUT', '/api/games/config', { endlessListIds: [], endlessWords: [] })
check('清空具体单词 = 范围内全部单词',
  r.body?.ok === true && JSON.stringify(r.body.endlessWords) === '[]', r.body)

// ── 单词游戏结果（错词 / 配对统计） ─────────────────────────────────────

r = await call('POST', '/api/games/results', { gameId: 'monster', results: [] })
check('游戏结果：没有结果 -> 400', r.status === 400 && r.body.ok === false, r.body)

r = await call('POST', '/api/games/results', { results: [{ word: 'apple', outcome: 'wrong' }] })
check('游戏结果：缺 gameId -> 400', r.status === 400 && r.body.ok === false, r.body)

r = await call('POST', '/api/games/results', { gameId: 'monster', results: 'apple' })
check('游戏结果：results 非数组 -> 400', r.status === 400 && r.body.ok === false, r.body)

r = await call('POST', '/api/games/results', {
  gameId: 'monster', mode: 'endless',
  results: [
    { word: ' Grape ', translation: '葡萄', outcome: 'correct' },
    { word: 'grape', translation: '葡萄', outcome: 'wrong' },
    { word: 'peach', translation: '桃子', outcome: 'wrong' },
    { word: '', outcome: 'wrong' },
    { word: 'lemon', outcome: 'unknown' },
  ],
})
check('游戏结果：只记合法条目', r.status === 200 && r.body.recorded === 3, r.body)

r = await call('GET', '/api/games/results')
check('游戏结果：按日期 + 单词聚合', r.status === 200 && Array.isArray(r.body.results), r.body)
const grape = r.body.results.find(row => row.word === 'grape')
check('游戏结果：同一个词对 / 错分开计数',
  grape?.correct === 1 && grape?.wrong === 1
    && grape.display.toLowerCase() === 'grape', grape)
const peach = r.body.results.find(row => row.word === 'peach')
check('游戏结果：错词带中文与游戏来源',
  peach?.wrong === 1 && peach.correct === 0 && peach.translation === '桃子'
    && peach.display === 'peach' && JSON.stringify(peach.games) === '["monster"]', peach)
check('游戏结果：日期是 YYYY-MM-DD', /^\d{4}-\d{2}-\d{2}$/.test(String(grape?.day)), grape)

r = await call('GET', '/api/games/results?days=1')
check('游戏结果：days 过滤仍能读到今天的记录',
  r.status === 200 && r.body.results.some(row => row.word === 'grape'), r.body)

// ── 打印批次记录 + 整批打卡 ────────────────────────────────────────────────

r = await call('POST', '/api/lists', { name: 'Printed' })
const printListId = r.body?.id
r = await call('POST', '/api/lists/' + printListId + '/import', { items: [{ text: 'plum' }, { text: 'fig' }] })
check('打印批次：准备 2 个词', r.body?.added === 2, r.body)

r = await call('POST', '/api/lists/' + printListId + '/start',
  { words: ['plum', 'fig'], startedAt: monday, scope: 'week' })
check('打印批次：2 个词按周开始学习', r.body?.started === 2, r.body)

r = await call('POST', '/api/print-batches', {
  title: 'Printed · 本周批次',
  kind: 'start',
  scope: 'week',
  printedAt: monday,
  groups: [{ listId: printListId, words: ['FIG ', 'plum', 'nope'] }],
})
const printA = r.body?.batch
check('记一次打印：归一化 + 跳过不在列表里的词',
  r.body?.ok === true && printA?.wordCount === 2
  && JSON.stringify(r.body.missing) === '["nope"]', r.body)
check('打印记录带上来源与打印时的粒度',
  printA?.kind === 'start' && printA.scope === 'week' && printA.printedAt === monday, printA)

r = await call('GET', '/api/lists/' + printListId + '/words')
let plum = r.body.find(w => w.word === 'plum')
check('打印本身也记一条打标',
  plum?.markCount === 2
  && (await wordEvents('plum', 'print')).some(e => e.at === monday && e.scope === 'week'), plum)

r = await call('POST', '/api/print-batches', { groups: [{ listId: printListId, words: ['plum'] }] })
const printB = r.body?.batch
check('标题缺省按词数生成', printB?.title === '打印 1 词' && printB.scope === undefined, printB)

r = await call('POST', '/api/print-batches', {
  title: '自由挑选打印',
  kind: 'custom',
  printedAt: monday + 123,
  groups: [{ listId: printListId, words: ['fig'] }],
})
const customPrint = r.body?.batch
check('自由挑选打印使用独立的批次类型', customPrint?.kind === 'custom', customPrint)
r = await call('DELETE', '/api/print-batches/' + customPrint?.id)
check('清理自由挑选打印测试记录', r.body?.ok === true, r.body)

r = await call('POST', '/api/lists', { name: 'Printed Other' })
const otherPrintListId = r.body?.id
r = await call('POST', '/api/lists/' + otherPrintListId + '/import', { items: [{ text: 'pear' }] })
check('打印去重：准备另一个列表的词', r.body?.added === 1, r.body)

r = await call('POST', '/api/print-batches', {
  title: '跨列表旧批次',
  kind: 'custom',
  printedAt: monday + 200,
  groups: [
    { listId: printListId, words: ['plum'] },
    { listId: otherPrintListId, words: ['pear'] },
  ],
})
const oldCrossListPrint = r.body?.batch
r = await call('POST', '/api/print-batches', {
  title: '跨列表最新批次',
  kind: 'review',
  printedAt: monday + 300,
  groups: [
    { listId: otherPrintListId, words: [' PEAR '] },
    { listId: printListId, words: ['PLUM'] },
  ],
})
const latestCrossListPrint = r.body?.batch
check('相同跨列表词组忽略次序和单词格式，只保留最新记录',
  latestCrossListPrint?.id !== oldCrossListPrint?.id, { oldCrossListPrint, latestCrossListPrint })

r = await call('GET', '/api/print-batches')
check('相同词组的旧打印记录已移除，其他批次仍保留',
  r.body?.total === 3
  && !r.body.batches.some(b => b.id === oldCrossListPrint?.id)
  && r.body.batches.some(b => b.id === latestCrossListPrint?.id)
  && r.body.batches.some(b => b.id === printA?.id)
  && r.body.batches.some(b => b.id === printB?.id), r.body)

const dedupedPrints = await readKv(db(), KV_KEYS.prints, { batches: [] })
check('最新的相同词组记录落盘在最前', dedupedPrints.batches[0]?.id === latestCrossListPrint?.id, dedupedPrints)

r = await call('DELETE', '/api/print-batches/' + latestCrossListPrint?.id)
check('清理跨列表打印去重测试记录', r.body?.ok === true, r.body)
r = await call('DELETE', '/api/lists/' + otherPrintListId)
check('清理跨列表打印去重测试列表', r.body?.ok === true, r.body)

r = await call('GET', '/api/print-batches')
check('打印记录新的在前',
  r.body?.total === 2 && r.body.batches[0].id === printB?.id && r.body.batches[1].id === printA?.id, r.body)
check('打印记录带上现算的进度',
  r.body.batches[1].markableCount === 2 && r.body.batches[1].missingCount === 0
  && r.body.batches[1].items.every(i => typeof i.stage === 'number'), r.body?.batches?.[1])

r = await call('POST', '/api/print-batches/' + printA?.id + '/review', { action: 'done' })
check('整批打卡沿用打印时的按周粒度，一次只推进一轮',
  r.body?.ok === true && r.body.updated === 2
  && r.body.items.every(i => i.stage === 1 && i.marks === undefined), r.body)
check('整批打卡回写批次上的打卡信息',
  r.body.batch?.reviewAction === 'done' && r.body.batch.reviewedCount === 2
  && r.body.batch.reviewCount === 1 && typeof r.body.batch.reviewedAt === 'number', r.body?.batch)

const printRetryIds = {}
for (const item of printA.items) {
  // 服务端的 fallback 幂等键取打卡前的状态：stage 0、nextDueAt = 开始当天
  printRetryIds[item.listId + '|' + item.word] = [
    printA.id, item.listId, item.word, 0, monday, 'done', 'week', '',
  ].join('|')
}
r = await call('POST', '/api/print-batches/' + printA?.id + '/review', {
  action: 'done', requestIds: printRetryIds,
})
check('重复提交打印批次不重复统计',
  r.body?.ok === true && r.body.updated === 0 && r.body.batch?.reviewCount === 1
  && r.body.batch?.reviewedCount === 2, r.body)

r = await call('POST', '/api/print-batches/' + printA?.id + '/review', { action: 'nope' })
check('整批打卡非法动作 -> 400', r.status === 400 && r.body.ok === false, r.body)

r = await call('POST', '/api/print-batches/print_0/review', { action: 'done' })
check('批次不存在 -> 404', r.status === 404 && r.body.ok === false, r.body)

r = await call('POST', '/api/print-batches', { groups: [] })
check('打印记录没给分组 -> 400', r.status === 400 && r.body.ok === false, r.body)

r = await call('POST', '/api/print-batches', { groups: [{ listId: printListId, words: ['zzz'] }] })
check('一个词都没对上就不留空记录', r.status === 400 && r.body.ok === false, r.body)

r = await call('DELETE', '/api/lists/' + printListId + '/words/fig')
check('打印之后把词从学习列表里删掉', r.body?.ok === true, r.body)

r = await call('GET', '/api/print-batches')
const afterDrop = r.body?.batches?.find(b => b.id === printA?.id)
check('被移除的词标成 missing 且不参与打卡',
  afterDrop?.missingCount === 1 && afterDrop.markableCount === 1
  && afterDrop.items.find(i => i.word === 'fig')?.missing === true, afterDrop)

const savedPrints = await readKv(db(), KV_KEYS.prints, { batches: [] })
const storedA = savedPrints.batches.find(b => b.id === printA?.id)
check('打印记录已落盘且不含派生字段',
  storedA?.reviewAction === 'done' && storedA.items[0].word === 'fig'
  && storedA.dueCount === undefined && storedA.items[0].state === undefined, storedA)

r = await call('DELETE', '/api/print-batches/' + printA?.id)
check('删掉一条打印记录', r.body?.ok === true, r.body)

r = await call('GET', '/api/print-batches')
check('只剩另一条打印记录', r.body?.total === 1 && r.body.batches[0].id === printB?.id, r.body)

r = await call('GET', '/api/lists/' + printListId + '/words')
plum = r.body.find(w => w.word === 'plum')
check('删记录不动词的学习进度', plum?.stage === 1, plum)

r = await call('DELETE', '/api/lists/' + printListId)
check('清理打印批次测试用的列表', r.body?.ok === true, r.body)

// ── 设置页：查词链路状态（云端没有本地词典） ──────────────────────────────

r = await call('GET', '/api/dict/sources')
check('来源接口报当前不联网', r.body?.network === false, r.body)
check('来源接口报个人词典和外部查词链路',
  Array.isArray(r.body?.external) && r.body.external.length === 2
  && r.body.external[0].id === 'dictionaryapi' && r.body.external[0].needsKey === false
  && r.body.external[1].id === 'baidu' && r.body.external[1].needsKey === true
  && r.body.personal?.id === 'my-words'
  && r.body.personal.file === 'vocab/my_words.csv'
  && r.body.personal.count === 11164
  && !('local' in r.body), r.body)
check('来源接口报缓存条数', typeof r.body?.cache?.total === 'number', r.body)
check('离线模式下外部接口全部不可用',
  r.body.external.every(step => step.available === false), r.body)
check('未配置百度密钥的接口显示为跳过',
  r.body.external[1].hasKey === false && r.body.external[1].hasAppId === false, r.body)

// ── 百度翻译链路（本地 mock，不访问真实网络）──────────────────────────────

console.log('')
console.log('百度翻译链路（mock）')

const baiduCtx = makeContext({
  DICT_NO_NETWORK: '0',
  BAIDU_TRANSLATE_API_KEY: 'test-key-not-real',
  BAIDU_TRANSLATE_APP_ID: 'test-app-id-not-real',
  BAIDU_TRANSLATE_API_URL: 'http://baidu.mock/translate',
  DICT_NETWORK_TIMEOUT_MS: '1000',
})

const oldFetch = globalThis.fetch
const fetchCalls = []
globalThis.fetch = async (url, options = {}) => {
  const target = String(url)
  fetchCalls.push({ url: target, options })
  if (target.includes('dictionaryapi.dev')) {
    const token = decodeURIComponent(target.split('/').pop())
     if (token === 'networkslow') return new Promise(() => {})
    if (token === 'got') {
      return { ok: false, status: 404, async json() { return { title: 'No entry found' } } }
    }
    if (['how', 'are', 'you', "i've", 'a', 'dog'].includes(token)) {
      const phonetics = {
        how: '/haʊ/', are: '/ɑːr/', you: '/juː/',
        "i've": '/aɪv/', a: '/ə/', dog: '/dɔːɡ/',
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return [{ word: token, phonetic: phonetics[token], meanings: [] }]
        },
      }
    }
    return {
      ok: true,
      status: 200,
      async json() {
        return [{
          word: 'kiwi',
          phonetic: '/ˈkiːwi/',
          meanings: [{ partOfSpeech: 'noun', definitions: [{ definition: 'a small fruit' }] }],
        }]
      },
    }
  }
  if (target === 'http://baidu.mock/translate') {
    const payload = JSON.parse(options.body)
    const translation = payload.q === 'kiwi'
      ? '猕猴桃'
      : (payload.q === 'untranslatable' ? 'untranslatable' : '你今天好吗？')
    return {
      ok: true,
      status: 200,
      async json() { return { result: { trans_result: [{ src: payload.q, dst: translation }] } } },
    }
  }
  throw new Error('unexpected mock URL: ' + target)
}

use(baiduCtx)

fetchCalls.length = 0
r = await call('GET', '/api/dict?word=kiwi')
check('云端词典链路调用免费词典 + 百度并返回中文',
  r.body?.translation === '猕猴桃' && r.body?.status === 'ok'
  && fetchCalls.some(c => c.url === 'http://baidu.mock/translate'), r.body)
check('免费词典命中的单词标记为拼写有效', r.body?.spellingStatus === 'valid', r.body)

const kiwiBaiduCall = fetchCalls.find(call => call.url === 'http://baidu.mock/translate')
const kiwiBaiduBody = JSON.parse(kiwiBaiduCall?.options?.body || '{}')
check('百度大模型翻译请求使用 appid/from/to/q 格式',
  kiwiBaiduCall?.options?.headers?.Authorization === 'Bearer test-key-not-real'
  && kiwiBaiduBody.appid === 'test-app-id-not-real'
  && kiwiBaiduBody.from === 'en'
  && kiwiBaiduBody.to === 'zh'
  && kiwiBaiduBody.q === 'kiwi'
  && kiwiBaiduBody.model === undefined, { headers: kiwiBaiduCall?.options?.headers, body: kiwiBaiduBody })
const kiwiCache = await readDictCache(db())
check('百度中文会写入缓存', kiwiCache.kiwi?.translation === '猕猴桃', kiwiCache.kiwi)
check('拼写状态会持久化到缓存', kiwiCache.kiwi?.spellingStatus === 'valid', kiwiCache.kiwi)

fetchCalls.length = 0
r = await call('GET', '/api/dict?word=apple')
check('命中 my_words.csv 时直接返回本地中文词义',
  r.body?.translation?.includes('苹果')
  && r.body?.source === 'my-words'
  && r.body?.phonetic === "/'æpl/"
  && !r.body.translation.includes('\\n')
  && r.body.senses.length >= 2, r.body)
check('命中 my_words.csv 时不调用任何外部词典 API', fetchCalls.length === 0, fetchCalls)

fetchCalls.length = 0
r = await call('GET', '/api/dict?word=APPLE&refresh=1')
check('强制刷新命中 my_words.csv 仍不绕到外部 API',
  r.body?.source === 'my-words' && fetchCalls.length === 0, { body: r.body, fetchCalls })

fetchCalls.length = 0
r = await call('GET', '/api/dict?word=got')
check('免费词典明确 404 时标记为可能拼写错误',
  r.body?.spellingStatus === 'suspect'
  && r.body?.errors?.some(error => error.source === 'dictionaryapi' && error.code === 'not_found'), r.body)
const suspectCache = await readDictCache(db())
check('可能拼写错误状态会持久化到缓存', suspectCache.got?.spellingStatus === 'suspect', suspectCache.got)

fetchCalls.length = 0
r = await call('POST', '/api/dict/search-batch', {
  words: [' Kiwi ', 'untranslatable', 'KIWI', 'apple'],
})
const batchKiwi = r.body?.results?.find(item => item.word === 'kiwi')
const batchMissing = r.body?.results?.find(item => item.word === 'untranslatable')
const batchApple = r.body?.results?.find(item => item.word === 'apple')
check('批量查询归一化去重并复用单条查询结果',
  r.status === 200 && r.body?.total === 3 && batchKiwi?.ok === true
  && batchKiwi.entry.translation === '猕猴桃', r.body)
check('批量查询中一项缺少中文不会使其他项目失败',
  r.body?.succeeded === 2 && r.body?.failed === 1
  && batchMissing?.ok === false && batchMissing?.error?.source === 'baidu'
  && batchApple?.ok === true, r.body)
check('批量失败项仍返回已经取得的部分词典数据',
  batchMissing?.entry?.phonetic === '/ˈkiːwi/'
  && Array.isArray(batchMissing.entry.senses), batchMissing)

r = await call('POST', '/api/dict/search-batch', { words: [] })
check('批量查询没有有效输入 -> 400', r.status === 400 && r.body?.error === 'missing words', r.body)

fetchCalls.length = 0
r = await call('POST', '/api/lists/default/import', {
  items: [{ text: 'We enjoy coding.', translation: '我们喜欢编程。', translationIds: ['baidu#0'] }],
})
await waitForPrefetch()
const importFetchCalls = [...fetchCalls]
const importedSnapshot = await call('GET', '/api/lists/default/words')
check('批量导入立即保存前端中文快照，后台不重新调用百度',
  r.body?.added === 1
  && !importFetchCalls.some(call => call.url === 'http://baidu.mock/translate')
  && importedSnapshot.body?.find(item => item.word === 'we enjoy coding.')?.translation === '我们喜欢编程。',
  { response: r.body, fetchCalls: importFetchCalls, words: importedSnapshot.body })

fetchCalls.length = 0
r = await call('GET', '/api/dict?word=how%20are%20you%3F')
const sentenceBaiduCall = fetchCalls.find(call => call.url === 'http://baidu.mock/translate')
const sentenceBaiduBody = JSON.parse(sentenceBaiduCall?.options?.body || '{}')
check('小写句子查询时以首字母大写形式调用百度翻译',
  sentenceBaiduBody.q === 'How are you?', sentenceBaiduBody)
check('小写英语句子直接调用百度翻译',
  r.body?.translation === '你今天好吗？'
  && r.body?.phonetic === '/haʊ/ /ɑːr/ /juː/?'
  && fetchCalls.some(call => call.url === 'http://baidu.mock/translate')
  && fetchCalls.filter(call => call.url.includes('dictionaryapi.dev')).length === 3, r)
check('英语句子不执行整句拼写校验', r.body?.spellingStatus === 'unchecked', r.body)

fetchCalls.length = 0
r = await call('GET', '/api/dict?word=I%27ve%20got%20a%20dog')
check('句子部分音标失败仍继续百度整句翻译',
  r.body?.translation === '你今天好吗？'
  && r.body?.phonetic?.includes('got')
  && r.body?.phoneticStatus === 'partial'
  && r.body?.errors?.some(error => error.source === 'dictionaryapi' && error.code === 'not_found' && error.target === 'got')
  && fetchCalls.some(call => call.url === 'http://baidu.mock/translate'), r.body)

fetchCalls.length = 0
r = await call('POST', '/api/lists/default/words', {
  text: "I've got a dog", translation: '我有一只狗。',
})
await waitForPrefetch()
check('加入学习立即保存中文，后台只补音标且不重复调用百度',
  r.body?.ok === true && r.body.item.translation === '我有一只狗。'
  && !fetchCalls.some(call => call.url === 'http://baidu.mock/translate'), fetchCalls)
r = await call('GET', '/api/lists/default/words')
check('后台补音标不覆盖加入时保存的中文快照',
  r.body?.find(item => item.word === "i've got a dog")?.translation === '我有一只狗。', r.body)

fetchCalls.length = 0
r = await call('GET', '/api/dict?word=networkslow')
check('免费词典超时后仍能独立完成百度翻译',
  r.body?.translation === '你今天好吗？'
  && r.body?.errors?.some(error => error.source === 'dictionaryapi' && error.code === 'timeout')
  && fetchCalls.some(call => call.url === 'http://baidu.mock/translate'), r.body)
check('免费词典网络异常时不误判为拼写错误', r.body?.spellingStatus === 'unknown', r.body)

fetchCalls.length = 0
r = await call('POST', '/api/dict/batch', { words: ['How are you?'] })
check('批量查询不把已抓齐的句子缓存标为 incomplete',
  r.body?.incomplete?.length === 0, r.body)

// 已有中文但缺句子音标的旧缓存需要重新补齐。
const sentenceCache = await readDictCache(db())
delete sentenceCache['how are you?'].phonetic
writeDictCache(db(), sentenceCache)
fetchCalls.length = 0
r = await call('POST', '/api/dict/batch', { words: ['How are you?'] })
check('批量查询把缺句子音标的缓存标为 incomplete',
  r.body?.incomplete?.includes('how are you?'), r.body)

// 翻译来源不是百度的旧句子缓存不能挡住重新翻译
const staleSentenceCache = await readDictCache(db())
staleSentenceCache['how are you?'] = {
  word: 'how are you?', phonetic: '/old/', translation: '旧中文', senses: [],
  cachedAt: Date.now(), status: 'ok', source: 'api',
}
writeDictCache(db(), staleSentenceCache)
fetchCalls.length = 0
r = await call('GET', '/api/dict?word=How%20are%20you%3F')
check('旧的句子缓存也会更新为百度结果',
  r.body?.translation === '你今天好吗？'
  && r.body?.phonetic === '/haʊ/ /ɑːr/ /juː/?'
  && fetchCalls.some(call => call.url === 'http://baidu.mock/translate')
  && fetchCalls.filter(call => call.url.includes('dictionaryapi.dev')).length === 3, r.body)

r = await call('POST', '/api/lists/default/import', {
  items: [{ text: 'kiwi' }, { text: 'How are you?' }],
})
await waitForPrefetch()
r = await call('GET', '/api/lists/default/words')
check('批量导入词条能同步保存中文翻译',
  r.body?.find(item => item.word === 'kiwi')?.translation === '猕猴桃'
  && r.body?.find(item => item.word === 'how are you?')?.translation === '你今天好吗？', r.body)

// 没配百度密钥时：查词仍能拿到音标释义，但中文标 missing，来源接口显示跳过
const noKeyCtx = makeContext({
  DICT_NO_NETWORK: '0',
  BAIDU_TRANSLATE_API_KEY: '',
  BAIDU_TRANSLATE_APP_ID: '',
  DICT_NETWORK_TIMEOUT_MS: '1000',
})
use(noKeyCtx)
fetchCalls.length = 0
r = await call('GET', '/api/dict?word=mango')
check('未配置百度密钥时中文标 missing 且报 not_configured',
  r.body?.translationStatus === 'missing'
  && r.body?.errors?.some(error => error.source === 'baidu' && error.code === 'not_configured'), r.body)
r = await call('GET', '/api/dict/sources')
check('来源接口反映密钥未配置',
  r.body?.external?.[1]?.hasKey === false && r.body.external[1].hasAppId === false
  && r.body.external[1].available === false, r.body)

use(baiduCtx)
fetchCalls.length = 0
r = await call('GET', '/api/dict?word=mango')
check('配置密钥后查词恢复正常',
  r.body?.translation === '你今天好吗？'
  && fetchCalls.some(call => call.url === 'http://baidu.mock/translate'), r.body)

// ── dict_cache.status 列 + 抓不齐的重试冷却 ────────────────────────────────

console.log('')
console.log('词典缓存列与重试冷却')

use(baiduCtx)

r = await call('GET', '/api/dict?word=untranslatable')
const partialRow = await db().first('SELECT status FROM dict_cache WHERE word = ?', 'untranslatable')
check('没抓齐的词在 status 列记 partial',
  r.body?.status === 'partial' && partialRow?.status === 'partial', { body: r.body?.status, row: partialRow })

const kiwiRow = await db().first('SELECT status FROM dict_cache WHERE word = ?', 'kiwi')
check('抓齐的词在 status 列记 ok', kiwiRow?.status === 'ok', kiwiRow)

// 抓不齐的词以前每次被看到都重打一遍外部接口，冷却期内应当直接用缓存
fetchCalls.length = 0
r = await call('GET', '/api/dict?word=untranslatable')
check('抓不齐的词在冷却期内不再打外部接口',
  fetchCalls.length === 0 && r.body?.status === 'partial', { calls: fetchCalls.length, body: r.body })

fetchCalls.length = 0
r = await call('GET', '/api/dict?word=untranslatable&refresh=1')
check('refresh=1 无视冷却强制重抓',
  fetchCalls.some(call => call.url.includes('dictionaryapi.dev'))
  && fetchCalls.some(call => call.url === 'http://baidu.mock/translate'), fetchCalls.length)

use(noKeyCtx)

// 百度密钥没配是确定性失败：重试结果必然一样，别反复打免费词典
await call('GET', '/api/dict?word=mango')
fetchCalls.length = 0
r = await call('GET', '/api/dict?word=mango')
check('百度密钥未配置时不反复重试',
  fetchCalls.length === 0
  && r.body?.errors?.some(error => error.source === 'baidu' && error.code === 'not_configured'),
  { calls: fetchCalls.length, body: r.body })

// 密钥补上之后失败原因就没了，同一个词应当立刻重新翻译，而不是等冷却结束
noKeyCtx.env.BAIDU_TRANSLATE_API_KEY = 'test-key-not-real'
noKeyCtx.env.BAIDU_TRANSLATE_APP_ID = 'test-app-id-not-real'
noKeyCtx.env.BAIDU_TRANSLATE_API_URL = 'http://baidu.mock/translate'
fetchCalls.length = 0
r = await call('GET', '/api/dict?word=mango')
check('百度密钥补上后同一个词立刻重试翻译',
  fetchCalls.some(call => call.url === 'http://baidu.mock/translate') && !!r.body?.translation, r.body)

// ── 迁移脚本：给已有库补 status 列并回填 ──────────────────────────────────

const migrationSql = fs.readFileSync(path.join(__dirname, '../migrations/001-dict-cache-status.sql'), 'utf8')
const migDb = createShimDb(path.join(dataDir, 'mig-' + Math.random().toString(36).slice(2) + '.sqlite'))
migDb.__sqlite.exec('CREATE TABLE dict_cache (word TEXT PRIMARY KEY, entry_json TEXT NOT NULL) STRICT')
const insertLegacy = migDb.__sqlite.prepare('INSERT INTO dict_cache (word, entry_json) VALUES (?, ?)')
insertLegacy.run('melon', JSON.stringify({ word: 'melon', phonetic: 'ˈmelən', translation: '瓜', senses: [], cachedAt: 1 }))
insertLegacy.run('lemon', JSON.stringify({ word: 'lemon', senses: [{ id: 'noun#0', pos: 'noun', definition: 'x' }], cachedAt: 1 }))
insertLegacy.run('oldok', JSON.stringify({ word: 'oldok', cachedAt: 1, status: 'ok' }))
insertLegacy.run('oldpartial', JSON.stringify({ word: 'oldpartial', phonetic: 'x', translation: 'y', cachedAt: 1, status: 'partial' }))
migDb.__sqlite.exec(migrationSql)
const migrated = Object.fromEntries(
  migDb.__sqlite.prepare('SELECT word, status FROM dict_cache').all().map(row => [row.word, row.status]))
check('迁移回填：有中文+音标的旧词条算抓齐', migrated.melon === 'ok', migrated)
check('迁移回填：缺中文的旧词条算没抓齐', migrated.lemon === 'partial', migrated)
check('迁移回填：词条自带 status 时以它为准',
  migrated.oldok === 'ok' && migrated.oldpartial === 'partial', migrated)
check('迁移建出 status 索引',
  migDb.__sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND name = 'idx_dict_cache_status'").get() !== undefined)

globalThis.fetch = oldFetch

// ── 单词发音（Google TTS，mock 上游，不访问真实网络）──────────────────────

console.log('')
console.log('单词发音')

const ttsCtx = makeContext({
  DICT_NO_NETWORK: '0',
  GOOGLE_TTS_API_KEY: 'tts-test-key',
  GOOGLE_TTS_API_URL: 'http://tts.mock/synthesize',
})
use(ttsCtx)

r = await call('GET', '/api/tts/status')
check('配好密钥后喇叭可用',
  r.status === 200 && r.body?.available === true && r.body?.configured === true
  && r.body?.limit === 160, r.body)

const ttsCalls = []
globalThis.fetch = async (url, options = {}) => {
  const target = String(url)
  ttsCalls.push({ url: target, options })
  if (!target.startsWith('http://tts.mock/synthesize')) throw new Error('unexpected mock URL: ' + target)
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'application/json' }),
    async text() { return JSON.stringify({ audioContent: 'SUQzBAAAAAAA' }) },
  }
}

r = await call('GET', '/api/tts?text=apple')
check('合成接口返回 base64 MP3',
  r.status === 200 && r.body?.audio === 'SUQzBAAAAAAA' && r.body?.mime === 'audio/mpeg'
  && r.body?.cached === false, r.body)
const ttsBody = JSON.parse(ttsCalls[0]?.options?.body || '{}')
check('TTS 请求带文本、英文音色和 MP3 编码',
  ttsBody.input?.text === 'apple' && ttsBody.voice?.languageCode === 'en-US'
  && ttsBody.audioConfig?.audioEncoding === 'MP3', ttsBody)
check('TTS 密钥走查询参数', String(ttsCalls[0]?.url).includes('key=tts-test-key'), ttsCalls[0]?.url)

ttsCalls.length = 0
r = await call('GET', '/api/tts?text=apple')
check('同一个词第二次直接读 D1 缓存，不再打外网',
  r.status === 200 && r.body?.cached === true && ttsCalls.length === 0,
  { body: r.body, calls: ttsCalls.length })

// 句子整句：前端直接指定 Google 语速（0.7），不走相对倍速；同一段文本按语速分开缓存
ttsCalls.length = 0
const sentenceText = 'I like apples'
r = await call('GET', '/api/tts?text=' + encodeURIComponent(sentenceText) + '&speakingRate=0.7')
const sentenceBody = JSON.parse(ttsCalls[0]?.options?.body || '{}')
check('句子整句按指定 speakingRate 0.7 合成',
  r.status === 200 && sentenceBody.audioConfig?.speakingRate === 0.7,
  { body: r.body, tts: sentenceBody })
r = await call('GET', '/api/tts?text=' + encodeURIComponent(sentenceText) + '&speakingRate=0.7')
check('同一句同一语速第二次读缓存',
  r.status === 200 && r.body?.cached === true && ttsCalls.length === 1,
  { body: r.body, calls: ttsCalls.length })
r = await call('GET', '/api/tts?text=' + encodeURIComponent(sentenceText) + '&rate=0.5')
const slowBody = JSON.parse(ttsCalls[1]?.options?.body || '{}')
check('相对倍速档位仍按 0.9 × 0.5 合成，且与句子语速分开缓存',
  r.status === 200 && r.body?.cached === false && slowBody.audioConfig?.speakingRate === 0.45,
  { body: r.body, tts: slowBody, calls: ttsCalls.length })

r = await call('GET', '/api/tts?text=')
check('空文本直接拒绝', r.status === 400, r.body)
r = await call('GET', '/api/tts?text=' + 'a'.repeat(200))
check('超长文本直接拒绝', r.status === 400 && r.body?.limit === 160, r.body)

// 502 只有 Worker 日志能看到完整原因：这里验证 Google 错误、DNS 根因和超时都会落日志
const ttsLogs = []
const oldConsoleError = console.error
const oldConsoleWarn = console.warn
console.error = (...args) => ttsLogs.push(args.map(arg => String(arg)).join(' '))
console.warn = (...args) => ttsLogs.push(args.map(arg => String(arg)).join(' '))

globalThis.fetch = async () => ({
  ok: false,
  status: 403,
  headers: new Headers({
    'content-type': 'application/json',
    'x-goog-request-id': 'tts-request-403',
  }),
  async text() {
    return JSON.stringify({
      error: {
        code: 403,
        status: 'PERMISSION_DENIED',
        message: 'Cloud Text-to-Speech API has not been used in project 123 before or it is disabled.',
        details: [{ reason: 'SERVICE_DISABLED' }],
      },
    })
  },
})
r = await call('GET', '/api/tts?text=permission-test')
check('TTS 上游 403 保留 Google 的具体错误',
  r.status === 502 && r.body?.error?.includes('has not been used in project 123'), r.body)
check('TTS 上游错误写进 server console',
  ttsLogs.some(line => line.includes('[tts] upstream_http_error')
    && line.includes('PERMISSION_DENIED') && line.includes('SERVICE_DISABLED')
    && line.includes('tts-request-403')), ttsLogs)
check('TTS 日志不泄露密钥', ttsLogs.every(line => !line.includes('tts-test-key')), ttsLogs)

ttsLogs.length = 0
globalThis.fetch = async () => {
  const error = new TypeError('fetch failed')
  error.cause = {
    code: 'ENOTFOUND',
    message: 'getaddrinfo ENOTFOUND texttospeech.googleapis.com',
    hostname: 'texttospeech.googleapis.com',
  }
  throw error
}
r = await call('GET', '/api/tts?text=network-test')
check('TTS 网络错误保留 fetch failed',
  r.status === 502 && r.body?.error?.includes('fetch failed'), r.body)
check('TTS 网络错误把 DNS 根因写进 server console',
  ttsLogs.some(line => line.includes('[tts] request_failed')
    && line.includes('ENOTFOUND') && line.includes('texttospeech.googleapis.com')), ttsLogs)

ttsLogs.length = 0
ttsCtx.env.TTS_NETWORK_TIMEOUT_MS = '20'
globalThis.fetch = (url, options = {}) => new Promise((resolve, reject) => {
  options.signal?.addEventListener('abort', () => {
    const error = new Error('The operation was aborted.')
    error.name = 'AbortError'
    reject(error)
  })
})
r = await call('GET', '/api/tts?text=timeout-test')
check('TTS 超时返回 502 timeout', r.status === 502 && r.body?.error === 'tts timeout', r.body)
check('TTS 超时把耗时写进 server console',
  ttsLogs.some(line => line.includes('[tts] timeout') && line.includes('"timeoutMs":20')), ttsLogs)
delete ttsCtx.env.TTS_NETWORK_TIMEOUT_MS

console.error = oldConsoleError
console.warn = oldConsoleWarn

globalThis.fetch = oldFetch

use(makeContext({ DICT_NO_NETWORK: '0' }))
r = await call('GET', '/api/tts/status')
check('没配密钥时喇叭标记为不可用',
  r.status === 200 && r.body?.available === false && r.body?.configured === false, r.body)
r = await call('GET', '/api/tts?text=apple')
check('没配密钥时合成接口回 503', r.status === 503, r.body)

// ── 补充音频：后台预合成队列（mock Google，不访问真实网络）──────────────────

console.log('')
console.log('补充音频')

const ttsPfCtx = makeContext({
  DICT_NO_NETWORK: '0',
  GOOGLE_TTS_API_KEY: 'tts-test-key',
  GOOGLE_TTS_API_URL: 'http://tts.mock/synthesize',
})
use(ttsPfCtx)

r = await call('GET', '/api/tts/missing')
check('空学习列表时缺失音频为空',
  r.status === 200 && Array.isArray(r.body?.items) && r.body.items.length === 0, r.body)
check('缺失接口顺带返回 TTS 状态',
  r.body?.tts?.configured === true && typeof r.body?.tts?.voice === 'string', r.body)

r = await call('POST', '/api/lists', { name: 'TTS-Prefill' })
const ttsListId = r.body?.id
await call('POST', '/api/lists/' + ttsListId + '/words', { text: 'banana', translation: '香蕉' })
await call('POST', '/api/lists/' + ttsListId + '/words', { text: 'cherry', translation: '樱桃' })
await call('POST', '/api/lists/' + ttsListId + '/words', { text: 'i have a cherry', translation: '我有一个樱桃。' })
// 超过 160 字符上限的文本永远无法合成，不应该出现在缺失名单里
await call('POST', '/api/lists/' + ttsListId + '/words', { text: 'x'.repeat(200), translation: '超长' })

r = await call('GET', '/api/tts/missing')
check('无缓存时单词和句子都缺失，超长文本被排除',
  r.status === 200 && r.body.items.length === 3
  && r.body.items.some(item => item.word === 'i have a cherry' && item.type === 'sentence')
  && r.body.items.some(item => item.word === 'banana' && item.type === 'word'), r.body)

const prefillCalls = []
globalThis.fetch = async (url) => {
  prefillCalls.push(String(url))
  return {
    ok: true,
    status: 200,
    headers: new Headers({ 'content-type': 'application/json' }),
    async text() { return JSON.stringify({ audioContent: 'UFJFRklMTA==' }) },
  }
}

r = await call('POST', '/api/tts/prefill', {})
check('入队返回 scanned / queued 与进度形状',
  r.status === 200 && r.body?.ok === true && r.body?.scanned === 3 && r.body?.queued === 3
  && hasProgressShape(r.body), r.body)

await Promise.all(waitUntilPromises.splice(0, waitUntilPromises.length))
// 加词会顺带触发音标补齐队列（打的别的接口），这里只认 TTS mock 的调用
const ttsOnly = prefillCalls.filter(url => url.startsWith('http://tts.mock/synthesize'))
check('队列逐个调用 Google 合成 3 次', ttsOnly.length === 3, ttsOnly)

r = await call('GET', '/api/tts/prefill')
check('队列跑完 done=3 且 finished',
  hasProgressShape(r.body) && r.body?.done === 3 && r.body?.failed === 0
  && r.body?.finished === true, r.body)

r = await call('GET', '/api/tts/missing')
check('合成后缺失名单清空', r.status === 200 && r.body.items.length === 0, r.body)

const ttsCached = await db().all('SELECT text FROM tts_cache')
check('tts_cache 写入 3 条音频',
  ttsCached.length === 3
  && ttsCached.some(row => row.text === 'banana')
  && ttsCached.some(row => row.text === 'i have a cherry'), ttsCached)

// 回归：上一轮执行被平台回收在半路，队列留在 kv 里却没人跑，前端会永远卡在「补充中」。
// 轮询 GET 要把队列接上重新跑完，用户不用刷新页面再来一次。
await db().run(
  'INSERT INTO kv (key, value_json, updated_at) VALUES (?, ?, ?)'
  + ' ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at',
  KV_KEYS.ttsPrefill,
  JSON.stringify({
    queue: [{ text: 'damson' }],
    total: 1, done: 0, failed: 0, errors: [],
    leaseUntil: Date.now() - 1000, leaseOwner: 'dead-run',
  }),
  Date.now(),
)
prefillCalls.length = 0
r = await call('GET', '/api/tts/prefill')
check('租约过期的残留队列算未完成', r.status === 200 && r.body?.finished === false && r.body?.pending === 1, r.body)
await Promise.all(waitUntilPromises.splice(0, waitUntilPromises.length))
check('轮询自动接上残留队列并重新合成', prefillCalls.filter(url => url.startsWith('http://tts.mock/synthesize')).length === 1, prefillCalls)
const resumedState = await readKv(db(), KV_KEYS.ttsPrefill, {})
check('续跑完清空队列并放开租约',
  Array.isArray(resumedState.queue) && resumedState.queue.length === 0
  && resumedState.done === 1 && Number(resumedState.leaseUntil) === 0, resumedState)

// 回归：执行在合成途中被回收，那一条留在 inflight 里——要放回队列重跑，不能丢掉
await db().run(
  'INSERT INTO kv (key, value_json, updated_at) VALUES (?, ?, ?)'
  + ' ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json, updated_at = excluded.updated_at',
  KV_KEYS.ttsPrefill,
  JSON.stringify({
    queue: [], total: 1, done: 0, failed: 0, errors: [],
    leaseUntil: Date.now() - 1000, leaseOwner: 'dead-run', inflight: { text: 'elderberry' },
  }),
  Date.now(),
)
prefillCalls.length = 0
r = await call('GET', '/api/tts/prefill')
check('在途任务也算未完成', r.status === 200 && r.body?.finished === false && r.body?.pending === 1, r.body)
await Promise.all(waitUntilPromises.splice(0, waitUntilPromises.length))
const recoveredState = await readKv(db(), KV_KEYS.ttsPrefill, {})
check('轮询把在途任务放回队列并跑完',
  recoveredState?.inflight === null && recoveredState?.done === 1
  && Array.isArray(recoveredState?.queue) && recoveredState.queue.length === 0, recoveredState)
check('在途任务真的又合成了一次',
  prefillCalls.filter(url => url.startsWith('http://tts.mock/synthesize')).length === 1, prefillCalls)

r = await call('POST', '/api/tts/prefill', {})
check('已齐时再次补充不再入队', r.status === 200 && r.body?.queued === 0, r.body)

prefillCalls.length = 0
r = await call('GET', '/api/tts?text=banana')
check('补充后点喇叭直接命中缓存，不再打外网',
  r.status === 200 && r.body?.cached === true && prefillCalls.length === 0, r.body)

globalThis.fetch = oldFetch

use(makeContext({ DICT_NO_NETWORK: '0' }))
r = await call('POST', '/api/tts/prefill', {})
check('没配密钥时入队接口回 503', r.status === 503, r.body)

// ── 短文学习：严格匹配、保存与批量熟悉度标记 ─────────────────────────────────

console.log('')
console.log('短文学习')

const passageCtx = makeContext()
use(passageCtx)
r = await call('POST', '/api/passages', {
  title: 'Strict matching',
  content: 'Apple, decided to decide while deciding.',
  sourceWords: [
    { word: 'apple', sourceIds: ['a2-key-2020'] },
    { word: 'decide', sourceIds: ['a2-key-2020'] },
    { word: 'journey', sourceIds: [] },
  ],
  groups: [{ id: 'g1', name: '测试组', rule: 'stale', days: 14, count: 3, words: ['apple', 'decide', 'journey'] }],
})
const passage = r.body?.passage
check('短文保存成功并严格匹配完整单词',
  r.status === 201
  && passage?.matchedWords?.map(item => item.word).join(',') === 'apple,decide', passage)

r = await call('GET', '/api/passages')
check('短文列表可读回', r.status === 200 && r.body?.passages?.[0]?.id === passage?.id, r.body)

r = await call('POST', '/api/passages/' + encodeURIComponent(passage.id) + '/mark', { action: 'reading' })
check('短文可以批量标记会读且不需要学习列表', r.status === 200 && r.body?.marked === 2, r.body)
r = await call('POST', '/api/passages/' + encodeURIComponent(passage.id) + '/mark', { action: 'reading' })
check('短文会读标记幂等', r.status === 200 && r.body?.marked === 0, r.body)
r = await call('POST', '/api/passages/' + encodeURIComponent(passage.id) + '/mark', { action: 'meaning' })
check('短文可以批量标记知意', r.status === 200 && r.body?.marked === 2, r.body)
r = await call('GET', '/api/study/achievements')
const passageAchievements = achievementItems(r.body)
const appleAchievement = passageAchievements.find(item => item.word === 'apple')
check('短文标记进入成果统计但不依赖学习列表', appleAchievement?.readingCount === 1 && appleAchievement?.rememberedCount === 1, appleAchievement)

// ── 开始背单词：任务容量、成果填充、会话恢复和卡片幂等 ─────────────────────

console.log('')
console.log('开始背单词')

const reciteCtx = makeContext()
use(reciteCtx)
r = await call('POST', '/api/lists', { name: 'Recite test' })
const reciteListId = r.body?.id
r = await call('POST', '/api/lists/' + reciteListId + '/import', {
  items: [
    { text: 'apple', translation: '苹果' },
    { text: 'banana', translation: '香蕉' },
  ],
})
check('背词任务测试词准备完成', r.body?.added === 2, r.body)
r = await call('POST', '/api/lists/' + reciteListId + '/start', { words: ['banana'], startedAt: Date.now() - 10 * 86400000 })
check('背词成果候选准备完成', r.body?.started === 1, r.body)
r = await call('POST', '/api/lists/' + reciteListId + '/review', { words: ['banana'], action: 'done' })
check('背词成果候选有最近学习时间', r.body?.ok === true, r.body)

r = await call('POST', '/api/recite/preview', {
  perSessionCount: 2,
  sessionCount: 1,
  selections: [{ listId: reciteListId, word: 'apple' }],
})
check('背词任务容量不足从学习成果自动填充',
  r.status === 200 && r.body?.autoFilled?.some(item => item.word === 'banana')
  && r.body?.gap === 0, r.body)

r = await call('PUT', '/api/recite/task', {
  perSessionCount: 2,
  sessionCount: 1,
  selections: [{ listId: reciteListId, word: 'apple' }],
  spellingWords: ['apple'],
})
check('保存背词任务和拼写配置', r.status === 200 && r.body?.task?.words?.length === 2, r.body)
r = await call('GET', '/api/recite/task')
check('背词任务可读回且保存拼写标记',
  r.status === 200 && r.body?.task?.words?.some(item => item.word === 'apple' && item.spellingEnabled), r.body)
const singleWeekStart = r.body?.task?.weekStart

r = await call('GET', '/api/recite/tasks')
check('背词任务列表一次取齐本周任务',
  r.status === 200 && Array.isArray(r.body?.tasks)
  && r.body.tasks.length === 1
  && r.body.tasks[0].weekStart === singleWeekStart
  && r.body.tasks[0].words?.length === 2
  && r.body.tasks[0].completedSessions === 0, r.body)
// 单周读回与列表里的同一周保持一致
const singleWeekTask = (await call('GET', '/api/recite/task?weekStart=' + r.body.tasks[0].weekStart)).body?.task
check('背词任务列表与单周读回一致',
  singleWeekTask?.id === r.body.tasks[0].id && singleWeekTask?.words?.length === 2, singleWeekTask)

// 按周区间只取需要的那几周，不再把历史所有周一起返回
r = await call('GET', '/api/recite/tasks?from=' + singleWeekStart + '&to=' + (singleWeekStart + 12 * 86400000))
check('背词任务列表可按周区间过滤',
  r.status === 200 && r.body.tasks.length === 1 && r.body.tasks[0].weekStart === singleWeekStart, r.body)
r = await call('GET', '/api/recite/tasks?from=' + (singleWeekStart + 7 * 86400000) + '&to=' + (singleWeekStart + 14 * 86400000))
check('区间外的周任务不返回',
  r.status === 200 && Array.isArray(r.body.tasks) && r.body.tasks.length === 0, r.body)

// 删除还没开始的一周：删掉后这一周回到「还没配置」，可以重新选词
const removableWeek = singleWeekStart + 7 * 86400000
await call('PUT', '/api/recite/task', {
  weekStart: removableWeek,
  perSessionCount: 1,
  sessionCount: 1,
  selections: [{ listId: reciteListId, word: 'apple' }],
  spellingWords: [],
})
r = await call('DELETE', '/api/recite/task', { weekStart: removableWeek })
check('未开始的整周任务可以删除', r.status === 200 && r.body?.deleted === true, r.body)
r = await call('GET', '/api/recite/tasks')
check('删除后这一周回到未配置',
  r.status === 200 && !r.body.tasks.some(task => task.weekStart === removableWeek), r.body)

r = await call('POST', '/api/recite/sessions/start')
let recitePayload = r.body
check('背词学习会话直接开始',
  r.status === 200 && recitePayload?.session?.status === 'active' && recitePayload?.card?.id, recitePayload)
// 拼写一定在读之后：每个词的拼写卡都必须紧跟在自己的知意卡后面
const reciteCards = recitePayload?.cards || []
check('拼写卡排在自己那张知意卡后面',
  reciteCards.length === 3
  && reciteCards.every((card, index) => card.cardType !== 'spelling'
    || (reciteCards[index - 1]?.cardType === 'meaning' && reciteCards[index - 1]?.word === card.word)),
  reciteCards)
// 已经开始过的周不能删，避免把已学记录和录音的归属一起删掉
r = await call('DELETE', '/api/recite/task', { weekStart: singleWeekStart })
check('已经开始的整周任务不能删除', r.status === 409 && /不能删除/.test(r.body?.error || ''), r.body)
const firstCardId = recitePayload?.card?.id
const firstRequestId = 'recite-test-' + firstCardId
const firstResult = recitePayload?.card?.cardType === 'spelling' ? 'correct' : 'known'
r = await call('POST', '/api/recite/sessions/' + recitePayload.session.sessionId + '/cards/' + firstCardId + '/' + (firstResult === 'correct' ? 'spelling' : 'result'), {
  result: firstResult,
  answer: firstResult === 'correct' ? recitePayload.card.word : undefined,
  requestId: firstRequestId,
})
check('背词卡片提交成功', r.status === 200 && r.body?.ok === true, r.body)
const duplicateFirst = await call('POST', '/api/recite/sessions/' + recitePayload.session.sessionId + '/cards/' + firstCardId + '/' + (firstResult === 'correct' ? 'spelling' : 'result'), {
  result: firstResult,
  answer: firstResult === 'correct' ? recitePayload.card.word : undefined,
  requestId: firstRequestId,
})
check('背词卡片重复提交幂等', duplicateFirst.status === 200 && duplicateFirst.body?.alreadyProcessed === true, duplicateFirst.body)

while (r.body?.nextCard) {
  const card = r.body.nextCard
  const result = card.cardType === 'spelling' ? 'correct' : 'known'
  r = await call('POST', '/api/recite/sessions/' + recitePayload.session.sessionId + '/cards/' + card.id + '/' + (result === 'correct' ? 'spelling' : 'result'), {
    result,
    answer: result === 'correct' ? card.word : undefined,
    requestId: 'recite-test-' + card.id,
  })
}
check('背词最后一张完成会话', r.status === 200 && r.body?.completed === true && r.body?.summary?.status === 'completed', r.body)

// ── 配置周任务：只填每次词数 / 每周次数，建好任务但不选单词 ──
console.log('')
console.log('配置周任务')

const planCtx = makeContext()
use(planCtx)
r = await call('PUT', '/api/recite/task', { planOnly: true, perSessionCount: 4, sessionCount: 2 })
check('只配置框架就能建出任务且不选单词',
  r.status === 200 && r.body?.task?.perSessionCount === 4 && r.body?.task?.sessionCount === 2
  && Array.isArray(r.body?.task?.words) && r.body.task.words.length === 0, r.body)
const planWeekStart = r.body?.task?.weekStart
r = await call('PUT', '/api/recite/task', {
  planOnly: true,
  weekStart: planWeekStart + 7 * 86400000,
  perSessionCount: 5,
  sessionCount: 3,
})
check('下一周也能只配上框架不选单词',
  r.status === 200 && r.body?.task?.weekStart === planWeekStart + 7 * 86400000
  && r.body?.task?.perSessionCount === 5 && r.body.task.words.length === 0, r.body)
r = await call('GET', '/api/recite/tasks')
check('两周的框架任务都在任务列表里',
  Array.isArray(r.body?.tasks) && r.body.tasks.length === 2
  && r.body.tasks.every(task => task.words.length === 0), r.body)
r = await call('PUT', '/api/recite/task', {
  planOnly: true,
  weekStart: planWeekStart,
  perSessionCount: 6,
  sessionCount: 2,
})
check('再次配置只改框架不动单词',
  r.status === 200 && r.body?.task?.perSessionCount === 6 && r.body?.task?.sessionCount === 2
  && r.body.task.words.length === 0, r.body)
r = await call('PUT', '/api/recite/task', { planOnly: true, perSessionCount: 0, sessionCount: 2 })
check('配置周任务拒绝非法词数', r.status === 400, r.body)

console.log('')
console.log('背词单行改词')

const rowCtx = makeContext()
use(rowCtx)
r = await call('POST', '/api/lists', { name: 'Recite row test' })
const rowListId = r.body?.id
r = await call('POST', '/api/lists/' + rowListId + '/import', {
  items: [
    { text: 'apple', translation: '苹果' },
    { text: 'banana', translation: '香蕉' },
    { text: 'cherry', translation: '樱桃' },
    { text: 'dog', translation: '狗' },
    { text: 'egg', translation: '鸡蛋' },
    { text: 'fish', translation: '鱼' },
  ],
})
check('单行改词词条准备完成', r.body?.added === 6, r.body)
r = await call('PUT', '/api/recite/task', {
  perSessionCount: 2,
  sessionCount: 2,
  selections: ['apple', 'banana', 'cherry', 'dog'].map(word => ({ listId: rowListId, word })),
  spellingWords: [],
})
const rowWeekStart = r.body?.task?.weekStart
check('单行改词任务两行就绪',
  r.status === 200
  && (r.body?.task?.words || []).map(item => item.word).join() === 'apple,banana,cherry,dog', r.body)
check('任务里每次学习都带单词出现顺序',
  Array.isArray(r.body?.task?.wordOrder) && r.body.task.wordOrder.length === 2
  && r.body.task.wordOrder[0].slice().sort().join() === 'apple,banana'
  && r.body.task.wordOrder[1].slice().sort().join() === 'cherry,dog', r.body?.task?.wordOrder)

// 第一次学完 → 整周任务已经开始，第二次还没开始
r = await call('POST', '/api/recite/sessions/start')
const rowSessionId = r.body?.session?.sessionId
const rowCards = r.body?.cards || []
r = await call('POST', '/api/recite/sessions/' + rowSessionId + '/commit', {
  answers: rowCards.map(card => ({ cardId: card.id, result: 'known', requestId: 'recite-row-' + card.id })),
})
check('单行改词第一次学习已完成', r.status === 200 && r.body?.completed === true, r.body)
r = await call('GET', '/api/recite/tasks')
const finishedOrder = r.body?.tasks?.[0]?.wordOrder?.[0] || []
check('已完成的那一次按实际卡片顺序给出序号',
  finishedOrder.join() === rowCards.map(card => card.word).join(), { finishedOrder, cards: rowCards })

r = await call('PUT', '/api/recite/task', {
  weekStart: rowWeekStart,
  perSessionCount: 2,
  sessionCount: 2,
  selections: [{ listId: rowListId, word: 'apple' }],
  spellingWords: [],
})
check('整周已开始后整周保存被拒绝', r.status === 409, r.body)

r = await call('POST', '/api/recite/preview', {
  perSessionCount: 2,
  sessionCount: 1,
  selections: [{ listId: rowListId, word: 'egg' }],
  excludeWords: ['apple', 'banana'],
})
check('单行预览的自动填充避开其他次数的词',
  r.status === 200
  && !(r.body?.autoFilled || []).some(item => item.word === 'apple' || item.word === 'banana'), r.body)

r = await call('PUT', '/api/recite/task', {
  weekStart: rowWeekStart,
  session: 2,
  selections: [
    { listId: rowListId, word: 'apple' },
    { listId: rowListId, word: 'egg' },
  ],
  spellingWords: [],
})
check('单行改词允许和别的次数重复',
  r.status === 200
  && (r.body?.task?.words || []).map(item => item.word).join() === 'apple,banana,apple,egg', r.body)

r = await call('PUT', '/api/recite/task', {
  weekStart: rowWeekStart,
  session: 2,
  selections: [
    { listId: rowListId, word: 'egg' },
    { listId: rowListId, word: 'fish' },
  ],
  spellingWords: ['egg'],
})
const rowWords = (r.body?.task?.words || []).map(item => item.word)
check('整周已开始仍可改没开始的那一次',
  r.status === 200 && rowWords.join() === 'apple,banana,egg,fish', r.body)
check('单行改词后拼写配置落在这一行',
  (r.body?.task?.words || []).some(item => item.word === 'egg' && item.spellingEnabled), r.body)

r = await call('PUT', '/api/recite/task', {
  weekStart: rowWeekStart,
  session: 1,
  selections: [{ listId: rowListId, word: 'cherry' }, { listId: rowListId, word: 'dog' }],
  spellingWords: [],
})
check('已学过的次数不能改词', r.status === 409, r.body)

// 学习中那一次也能改词：保存会把这次会话作废，改完的单词需要重新学
r = await call('POST', '/api/recite/sessions/start')
const learningSessionId = r.body?.session?.sessionId
const learningCards = r.body?.cards || []
check('第二次学习开始', r.status === 200 && r.body?.session?.sessionIndex === 2, r.body)
const learningMeaningCard = learningCards.find(card => card.cardType === 'meaning')
r = await call('POST', '/api/recite/sessions/' + learningSessionId + '/drafts', {
  cardId: learningMeaningCard?.id,
  result: 'known',
  attempts: 0,
})
check('学习中那一次先写了草稿', r.status === 200 && r.body?.counts?.known === 1, r.body)
r = await call('PUT', '/api/recite/task', {
  weekStart: rowWeekStart,
  session: 2,
  selections: [
    { listId: rowListId, word: 'cherry' },
    { listId: rowListId, word: 'dog' },
  ],
  spellingWords: [],
})
check('学习中的那一次也可以改词', r.status === 200 && r.body?.resetSession === true, r.body)
check('改词后这一次回到未开始',
  r.body?.task?.activeSessionIndex === null && r.body?.task?.completedSessions === 1, r.body?.task)
check('改词后这一行的单词已更新',
  (r.body?.task?.words || []).map(item => item.word).join() === 'apple,banana,cherry,dog', r.body?.task)
r = await call('GET', '/api/recite/sessions/active')
check('改词后旧会话已作废', r.status === 200 && r.body?.session === null, r.body)
r = await call('POST', '/api/recite/sessions/start')
check('改词后重新开始拿到新单词',
  r.status === 200 && (r.body?.cards || []).length > 0
  && (r.body?.cards || []).every(card => card.word === 'cherry' || card.word === 'dog'), r.body)

// 复制某一次的单词到新增的一次：已完成的、没开始的都能复制
r = await call('POST', '/api/recite/task/copy', { weekStart: rowWeekStart, session: 1 })
check('已完成的那一次可以复制到新增的一次',
  r.status === 200 && r.body?.task?.sessionCount === 3 && r.body?.sessionIndex === 3
  && r.body?.count === 2
  && (r.body?.task?.words || []).map(item => item.word).join() === 'apple,banana,cherry,dog,apple,banana', r.body)
check('复制出来的新一次排在最后且不影响正在学习的那一次',
  r.body?.task?.completedSessions === 1 && r.body?.task?.activeSessionIndex === 2, r.body?.task)
check('复制出来的新一次单词与源次数一致',
  (r.body?.task?.wordOrder?.[2] || []).slice().sort().join() === 'apple,banana', r.body?.task?.wordOrder)
r = await call('POST', '/api/recite/task/copy', { weekStart: rowWeekStart, session: 3 })
check('还没开始的那一次也能复制',
  r.status === 200 && r.body?.task?.sessionCount === 4 && r.body?.sessionIndex === 4
  && (r.body?.task?.words || []).map(item => item.word).join() === 'apple,banana,cherry,dog,apple,banana,apple,banana', r.body)
r = await call('POST', '/api/recite/task/copy', { weekStart: rowWeekStart, session: 9 })
check('复制不存在的次数被拒绝', r.status === 400, r.body)

// 删除还没开始的一次学习（复制出来的次数就是靠它清理）
r = await call('DELETE', '/api/recite/task/session', { weekStart: rowWeekStart, session: 3 })
check('还没开始的那一次可以删除',
  r.status === 200 && r.body?.task?.sessionCount === 3 && r.body?.removed === 3
  && (r.body?.task?.words || []).map(item => item.word).join() === 'apple,banana,cherry,dog,apple,banana', r.body)
r = await call('DELETE', '/api/recite/task/session', { weekStart: rowWeekStart, session: 3 })
check('删除复制出来的最后一次后只剩两次',
  r.status === 200 && r.body?.task?.sessionCount === 2
  && (r.body?.task?.words || []).map(item => item.word).join() === 'apple,banana,cherry,dog', r.body)
r = await call('DELETE', '/api/recite/task/session', { weekStart: rowWeekStart, session: 2 })
check('正在学习的那一次不能删除', r.status === 400 && /不能删除/.test(r.body?.error || ''), r.body)
r = await call('DELETE', '/api/recite/task/session', { weekStart: rowWeekStart, session: 1 })
check('已经学过的那一次不能删除', r.status === 400, r.body)
r = await call('DELETE', '/api/recite/task/session', { weekStart: rowWeekStart, session: 9 })
check('删除不存在的次数被拒绝', r.status === 400, r.body)

console.log('')
console.log('背词家长确认统一提交')

const commitCtx = makeContext()
use(commitCtx)
r = await call('POST', '/api/lists', { name: 'Recite commit test' })
const commitListId = r.body?.id
r = await call('POST', '/api/lists/' + commitListId + '/import', {
  items: [
    { text: 'apple', translation: '苹果' },
    { text: 'banana', translation: '香蕉' },
  ],
})
check('统一提交词条准备完成', r.body?.added === 2, r.body)
r = await call('PUT', '/api/recite/task', {
  perSessionCount: 2,
  sessionCount: 1,
  selections: [
    { listId: commitListId, word: 'apple' },
    { listId: commitListId, word: 'banana' },
  ],
  spellingWords: [],
})
check('统一提交任务保存完成', r.status === 200 && r.body?.task?.words?.length === 2, r.body)
r = await call('POST', '/api/recite/sessions/start')
const commitSessionId = r.body?.session?.sessionId
const commitCards = r.body?.cards || []
check('统一提交前卡片全部未落库',
  r.status === 200 && Boolean(commitSessionId) && commitCards.length === 2
  && commitCards.every(card => card.status === 'pending'), r.body)
for (const card of commitCards) {
  r = await call('POST', '/api/recite/sessions/' + commitSessionId + '/drafts', {
    cardId: card.id,
    result: 'known',
    attempts: 0,
  })
}
check('点会 / 不会先写服务端草稿',
  r.status === 200 && r.body?.counts?.known === 2, r.body)
r = await call('GET', '/api/recite/sessions/' + commitSessionId + '/drafts')
check('草稿能换设备读回',
  r.status === 200 && r.body?.drafts?.length === 2
  && r.body?.counts?.known === 2, r.body)
r = await call('GET', '/api/recite/sessions/active')
check('家长端能读到当前待确认会话',
  r.status === 200 && r.body?.session?.sessionId === commitSessionId
  && r.body?.drafts?.length === 2, r.body)
r = await call('GET', '/api/study/plan')
const draftPlanApple = (r.body?.items || []).find(item => item.word === 'apple')
check('草稿不推进复习轮次',
  !draftPlanApple || (draftPlanApple.stage === 0 && draftPlanApple.reviewCount === 0), draftPlanApple)
const draftList = (await call('GET', '/api/recite/sessions/' + commitSessionId + '/drafts')).body?.drafts || []
const commitAnswers = draftList.map(draft => ({
  cardId: draft.cardId,
  result: draft.result,
  answer: draft.answer,
  attempts: draft.attempts,
  requestId: 'recite-commit-test|' + draft.cardId,
}))
r = await call('POST', '/api/recite/sessions/' + commitSessionId + '/commit', { answers: commitAnswers })
check('家长确认后一次性提交完成会话',
  r.status === 200 && r.body?.completed === true
  && r.body?.summary?.status === 'completed' && r.body?.summary?.knownCount === 2, r.body)
const repeatCommit = await call('POST', '/api/recite/sessions/' + commitSessionId + '/commit', { answers: commitAnswers })
check('重复确认幂等不重复计数',
  repeatCommit.status === 200 && repeatCommit.body?.summary?.knownCount === 2, repeatCommit.body)
r = await call('GET', '/api/study/plan')
const commitPlanApple = (r.body?.items || []).find(item => item.word === 'apple')
check('统一提交后才推进复习轮次',
  commitPlanApple?.stage === 1 && commitPlanApple?.reviewCount === 1
  && commitPlanApple?.rememberedCount === 1, commitPlanApple)
r = await call('GET', '/api/recite/sessions/' + commitSessionId + '/drafts')
check('确认后清空草稿',
  r.status === 200 && r.body?.drafts?.length === 0, r.body)
r = await call('GET', '/api/recite/history')
check('家长端能看到已保存的背诵记录',
  r.status === 200 && r.body?.records?.[0]?.cards?.length === 2
  && r.body.records[0].cards.every(card => card.result === 'known'), r.body)
check('背诵记录带上周归属',
  r.status === 200 && r.body?.records?.[0]?.weekStart === singleWeekStart, r.body)
r = await call('GET', '/api/recite/sessions/active')
check('保存后不再有待确认会话',
  r.status === 200 && r.body?.session === null, r.body)

// ── 没保存就继续学下一次：两次都待确认，家长能分别保存 ──────────────────

console.log('')
console.log('多次待保存')

const multiCtx = makeContext()
use(multiCtx)
r = await call('POST', '/api/lists', { name: 'Recite multi save test' })
const multiListId = r.body?.id
r = await call('POST', '/api/lists/' + multiListId + '/import', {
  items: [{ text: 'apple', translation: '苹果' }, { text: 'banana', translation: '香蕉' }],
})
check('两次待保存词条准备完成', r.body?.added === 2, r.body)
r = await call('PUT', '/api/recite/task', {
  perSessionCount: 1,
  sessionCount: 2,
  selections: [
    { listId: multiListId, word: 'apple' },
    { listId: multiListId, word: 'banana' },
  ],
  spellingWords: [],
})
check('两次待保存任务配置完成',
  r.status === 200 && r.body?.task?.sessionCount === 2, r.body)
r = await call('POST', '/api/recite/sessions/start')
const multiFirstId = r.body?.session?.sessionId
const multiFirstCards = r.body?.cards || []
for (const card of multiFirstCards) {
  await call('POST', '/api/recite/sessions/' + multiFirstId + '/drafts', {
    cardId: card.id,
    result: 'known',
    attempts: 0,
  })
}
r = await call('POST', '/api/recite/sessions/start')
const multiSecondId = r.body?.session?.sessionId
const multiSecondCards = r.body?.cards || []
check('第一次没保存也能开始第二次学习',
  r.status === 200 && r.body?.session?.sessionIndex === 2
  && Boolean(multiSecondId) && multiSecondId !== multiFirstId, r.body)
for (const card of multiSecondCards) {
  await call('POST', '/api/recite/sessions/' + multiSecondId + '/drafts', {
    cardId: card.id,
    result: 'known',
    attempts: 0,
  })
}
r = await call('GET', '/api/recite/sessions/active')
const multiActives = r.body?.actives || []
const multiActiveIds = multiActives.map(item => item.session?.sessionId)
check('两次待保存都能读回来',
  r.status === 200 && multiActiveIds.length === 2
  && multiActiveIds.includes(multiFirstId) && multiActiveIds.includes(multiSecondId), r.body)
check('两次待保存各自带草稿',
  multiActives.length === 2 && multiActives.every(item =>
    (item.drafts || []).length === (item.cards || []).filter(card => card.status === 'pending').length), r.body)

// 先保存第二次（家长看到的是最近学完的那一次），第一次仍留着可保存
const multiSecondDrafts = multiActives.find(item => item.session?.sessionId === multiSecondId)?.drafts || []
r = await call('POST', '/api/recite/sessions/' + multiSecondId + '/commit', {
  answers: multiSecondDrafts.map(draft => ({
    cardId: draft.cardId,
    result: draft.result,
    answer: draft.answer,
    attempts: draft.attempts,
    requestId: 'recite-multi-test|' + draft.cardId,
  })),
})
check('第二次保存完成', r.status === 200 && r.body?.completed === true, r.body)
r = await call('GET', '/api/recite/sessions/active')
const multiRemainIds = (r.body?.actives || []).map(item => item.session?.sessionId)
check('保存第二次后第一次仍可保存',
  r.status === 200 && multiRemainIds.length === 1 && multiRemainIds[0] === multiFirstId, r.body)

// ── 保存时给单词加的次数：普通卡记知意，拼写卡记会拼 ──────────────────────

console.log('')
console.log('保存时累加次数')

const timesCtx = makeContext()
use(timesCtx)
r = await call('POST', '/api/lists', { name: 'Recite times test' })
const timesListId = r.body?.id
r = await call('POST', '/api/lists/' + timesListId + '/import', {
  items: [{ text: 'apple', translation: '苹果' }],
})
check('次数累加词条准备完成', r.body?.added === 1, r.body)
r = await call('PUT', '/api/recite/task', {
  perSessionCount: 1,
  sessionCount: 1,
  selections: [{ listId: timesListId, word: 'apple' }],
  spellingWords: ['apple'],
})
check('次数累加任务保存完成', r.status === 200 && r.body?.task?.words?.length === 1, r.body)
r = await call('POST', '/api/recite/sessions/start')
const timesSessionId = r.body?.session?.sessionId
const timesCards = r.body?.cards || []
check('一次学习同时有知意卡和拼写卡',
  timesCards.some(card => card.cardType === 'meaning')
  && timesCards.some(card => card.cardType === 'spelling'), timesCards)
const timesAnswers = timesCards.map(card => ({
  cardId: card.id,
  result: card.cardType === 'spelling' ? 'correct' : 'known',
  answer: card.cardType === 'spelling' ? card.word : undefined,
  attempts: 0,
  // 保存抽屉里填的次数：普通卡 3 遍、拼写卡 2 遍
  times: card.cardType === 'spelling' ? 2 : 3,
  requestId: 'recite-times-test|' + card.id,
}))
r = await call('POST', '/api/recite/sessions/' + timesSessionId + '/commit', { answers: timesAnswers })
check('带次数的保存能提交完成会话',
  r.status === 200 && r.body?.completed === true, r.body)
r = await call('GET', '/api/study/plan')
const timesItem = (r.body?.items || []).find(item => item.word === 'apple')
check('普通卡累加知意、拼写卡累加会拼',
  timesItem?.rememberedCount === 4 && timesItem?.spellingCount === 3, timesItem)
const repeatTimes = await call('POST', '/api/recite/sessions/' + timesSessionId + '/commit', { answers: timesAnswers })
check('重复保存不报错', repeatTimes.status === 200, repeatTimes.body)
r = await call('GET', '/api/study/plan')
const repeatTimesItem = (r.body?.items || []).find(item => item.word === 'apple')
check('重复保存不重复累加次数',
  repeatTimesItem?.rememberedCount === 4 && repeatTimesItem?.spellingCount === 3, repeatTimesItem)

// ── 主动推送一批单词：次数 +1、有进行中就拒绝、跨天没学完按不会收尾 ──────

console.log('')
console.log('主动推送')

const pushCtx = makeContext()
use(pushCtx)
r = await call('POST', '/api/lists', { name: 'Recite push test' })
const pushListId = r.body?.id
r = await call('POST', '/api/lists/' + pushListId + '/import', {
  items: [
    { text: 'apple', translation: '苹果' },
    { text: 'banana', translation: '香蕉' },
    { text: 'cherry', translation: '樱桃' },
  ],
})
check('推送词条准备完成', r.body?.added === 3, r.body)
r = await call('PUT', '/api/recite/task', {
  weekStart: singleWeekStart,
  perSessionCount: 2,
  sessionCount: 1,
  selections: [
    { listId: pushListId, word: 'apple' },
    { listId: pushListId, word: 'banana' },
  ],
  spellingWords: [],
})
check('推送任务保存完成', r.status === 200 && r.body?.task?.sessionCount === 1, r.body)
r = await call('POST', '/api/recite/sessions/start')
const plannedSessionId = r.body?.session?.sessionId
check('先把计划的那一次学起来', Boolean(plannedSessionId), r.body)
r = await call('POST', '/api/recite/push', { weekStart: singleWeekStart, selections: [{ listId: pushListId, word: 'cherry' }] })
check('有进行中的学习时不能推送',
  r.status === 409 && /进行中/.test(String(r.body?.error || '')), r.body)
const plannedCards = (await call('GET', '/api/recite/sessions/active')).body?.cards || []
const plannedAnswers = plannedCards.map(card => ({
  cardId: card.id, result: 'known', attempts: 0, requestId: 'push-test|' + card.id,
}))
r = await call('POST', '/api/recite/sessions/' + plannedSessionId + '/commit', { answers: plannedAnswers })
check('计划的那一次提交完成', r.body?.completed === true, r.body)
r = await call('POST', '/api/recite/push', {
  weekStart: singleWeekStart,
  selections: [{ listId: pushListId, word: 'cherry' }, { listId: pushListId, word: 'apple' }],
  spellingWords: ['apple'],
})
check('推送后本周次数 +1 并直接开始',
  r.status === 200 && r.body?.task?.sessionCount === 2
  && r.body?.sessionIndex === 2 && r.body?.count === 3, r.body)
const pushedSessionInfo = r.body?.task?.sessions?.find(item => item.pushed)
check('推送的那一次标成主动推送',
  pushedSessionInfo?.index === 2 && pushedSessionInfo?.status === 'active'
  && pushedSessionInfo?.words?.length === 2
  && pushedSessionInfo?.words?.includes('cherry')
  && pushedSessionInfo?.spellingWords?.[0] === 'apple', pushedSessionInfo)
r = await call('GET', '/api/recite/sessions/active')
const pushedCards = r.body?.cards || []
check('推送后直接进这批词的会话，勾了拼写的词带拼写卡',
  pushedCards.length === 3
  && pushedCards.some(card => card.word === 'cherry' && card.cardType === 'meaning')
  && pushedCards.some(card => card.word === 'apple' && card.cardType === 'spelling'), pushedCards)
r = await call('POST', '/api/recite/push', { weekStart: singleWeekStart, selections: [{ listId: pushListId, word: 'apple' }] })
check('推送出来的会话也挡着新的推送', r.status === 409, r.body)

// 跨天没学完：把推送会话的开始时间拨回两天前，再读一次任务就该自动收尾
await db().run(
  "UPDATE recite_sessions SET started_at = ?, created_at = ? WHERE id LIKE 'recite-push-%'",
  Date.now() - 2 * DAY_MS, Date.now() - 2 * DAY_MS,
)
r = await call('GET', '/api/recite/tasks')
const sweptTask = (r.body?.tasks || []).find(task => task.weekStart === singleWeekStart)
const sweptSession = sweptTask?.sessions?.find(item => item.pushed)
check('跨天没学完的推送自动标成已完成', sweptSession?.status === 'completed', sweptSession)
r = await call('GET', '/api/recite/sessions/active')
check('收尾后不再有进行中的会话', r.body?.session === null, r.body)
r = await call('GET', '/api/recite/history')
const pushedRecord = (r.body?.records || []).find(record => record.sessionId?.startsWith('recite-push-'))
check('没打标的知意卡按不会记录',
  pushedRecord?.cards?.filter(card => card.cardType === 'meaning').every(card => card.result === 'unknown')
  && pushedRecord?.cards?.filter(card => card.cardType === 'meaning').length === 2, pushedRecord)
check('没写的拼写卡按跳过记录',
  pushedRecord?.cards?.filter(card => card.cardType === 'spelling').map(card => card.result).join(',') === 'skipped',
  pushedRecord)

// ── 学完但没点「保存」：判定留着等家长保存，孩子可以直接学下一次 / 推送下一批 ──

console.log('')
console.log('学完未保存不影响下一次')

const judgedCtx = makeContext()
use(judgedCtx)
r = await call('POST', '/api/lists', { name: 'Recite judged test' })
const judgedListId = r.body?.id
r = await call('POST', '/api/lists/' + judgedListId + '/import', {
  items: [
    { text: 'apple', translation: '苹果' },
    { text: 'banana', translation: '香蕉' },
    { text: 'cherry', translation: '樱桃' },
  ],
})
check('学完未保存的词条准备完成', r.body?.added === 3, r.body)
r = await call('PUT', '/api/recite/task', {
  weekStart: singleWeekStart,
  perSessionCount: 2,
  sessionCount: 2,
  selections: [
    { listId: judgedListId, word: 'apple' },
    { listId: judgedListId, word: 'banana' },
    { listId: judgedListId, word: 'cherry' },
  ],
  spellingWords: [],
})
check('学完未保存的任务保存完成', r.status === 200 && r.body?.task?.sessionCount === 2, r.body)
r = await call('POST', '/api/recite/sessions/start')
const judgedSessionId = r.body?.session?.sessionId
const judgedCards = r.body?.cards || []
for (const card of judgedCards) {
  r = await call('POST', '/api/recite/sessions/' + judgedSessionId + '/drafts', {
    cardId: card.id, result: 'known', attempts: 0,
  })
}
check('这一次只写了草稿、还没保存',
  judgedCards.length === 2 && r.body?.drafts?.length === 2, r.body)
r = await call('GET', '/api/recite/task')
check('学完待保存的会话不再算「进行中」',
  r.body?.task?.activeSessionIndex === null
  && r.body?.task?.sessions?.find(item => item.index === 1)?.judged === true, r.body?.task)
r = await call('GET', '/api/recite/history')
check('没点保存时还没进已保存记录',
  !(r.body?.records || []).some(record => record.sessionId === judgedSessionId), r.body)
r = await call('GET', '/api/recite/sessions/active')
check('学完待保存的判定还在，家长可以继续保存',
  r.body?.session?.sessionId === judgedSessionId && r.body?.drafts?.length === 2, r.body)
r = await call('POST', '/api/recite/sessions/start')
const nextSessionId = r.body?.session?.sessionId
const nextCards = r.body?.cards || []
check('孩子可以直接开始下一次学习',
  r.body?.session?.sessionIndex === 2 && nextSessionId !== judgedSessionId, r.body)
check('下一次是计划里的第二组词', nextCards.some(card => card.word === 'cherry'), nextCards)
r = await call('POST', '/api/recite/push', {
  weekStart: singleWeekStart,
  selections: [{ listId: judgedListId, word: 'apple' }],
})
check('正在学下一次时仍然挡着推送', r.status === 409, r.body)
for (const card of nextCards) {
  r = await call('POST', '/api/recite/sessions/' + nextSessionId + '/drafts', {
    cardId: card.id, result: 'known', attempts: 0,
  })
}
check('下一次也学完了（只写草稿）', r.body?.drafts?.length === nextCards.length, r.body)
r = await call('POST', '/api/recite/push', {
  weekStart: singleWeekStart,
  selections: [{ listId: judgedListId, word: 'apple' }],
})
check('两次都学完没保存也能推送下一批',
  r.status === 200 && r.body?.sessionIndex === 3, r.body)
r = await call('GET', '/api/recite/sessions/active')
check('推送后最早那次学完待保存的会话还在等保存',
  r.body?.session?.sessionId === judgedSessionId, r.body)
r = await call('POST', '/api/recite/sessions/' + judgedSessionId + '/commit', {
  answers: judgedCards.map(card => ({
    cardId: card.id, result: 'known', attempts: 0,
    requestId: 'judged-test|' + card.id,
    times: { spelling: 0, reading: 1, meaning: 1 },
  })),
})
check('家长之后仍能保存这一次学习', r.body?.completed === true, r.body)
r = await call('GET', '/api/recite/history')
check('保存后进入已保存记录',
  (r.body?.records || []).some(record => record.sessionId === judgedSessionId), r.body)
r = await call('GET', '/api/recite/sessions/active')
check('保存完一次后，下一次的判定接着等保存',
  r.body?.session?.sessionId === nextSessionId, r.body)

// ── 背词课堂录音：上传、列表、回放与 15 天保留 ────────────────────────────

console.log('')
console.log('背词课堂录音')

const recordCtx = makeContext()
use(recordCtx)
r = await call('POST', '/api/lists', { name: 'Recite record test' })
const recordListId = r.body?.id
r = await call('POST', '/api/lists/' + recordListId + '/import', {
  items: [{ text: 'apple', translation: '苹果' }],
})
check('录音用例词条准备完成', r.body?.added === 1, r.body)
r = await call('PUT', '/api/recite/task', {
  perSessionCount: 1,
  sessionCount: 1,
  selections: [{ listId: recordListId, word: 'apple' }],
  spellingWords: [],
})
check('录音用例任务保存完成', r.status === 200, r.body)
r = await call('POST', '/api/recite/sessions/start')
const recordSessionId = r.body?.session?.sessionId
const recordBytes = Buffer.from('fake-classroom-audio-part-one-and-two')
const recordHalf = Math.ceil(recordBytes.length / 2)
const recordPartA = recordBytes.subarray(0, recordHalf).toString('base64')
const recordPartB = recordBytes.subarray(recordHalf).toString('base64')
r = await call('POST', '/api/recite/recordings', {
  sessionId: recordSessionId,
  mime: 'audio/mp4',
  durationMs: 4200,
  sizeBytes: recordBytes.length,
  partCount: 2,
})
check('录音先建一条上传记录并关联到第几次学习',
  r.status === 201 && r.body?.recording?.status === 'uploading'
  && r.body?.recording?.sessionIndex === 1 && r.body?.recording?.partCount === 2, r.body)
const recordingId = r.body?.recording?.id
// 本地缓存补传：片段带幂等键 + 录制时间 + 序号，同一片段重传不会多出一条
const segmentBody = {
  sessionId: recordSessionId,
  mime: 'audio/mp4',
  durationMs: 1000,
  sizeBytes: 8,
  partCount: 1,
  clientKey: 'recite-segment-key-1',
  recordedAt: 1700000000000,
  segmentIndex: 0,
}
r = await call('POST', '/api/recite/recordings', segmentBody)
const idempotentId = r.body?.recording?.id
check('片段带序号与录制时间入库',
  r.status === 201 && r.body?.recording?.segmentIndex === 0
  && r.body?.recording?.recordedAt === 1700000000000, r.body)
r = await call('POST', '/api/recite/recordings', segmentBody)
check('同一片段重传（clientKey 相同）还是同一条记录',
  r.status === 201 && r.body?.recording?.id === idempotentId, r.body)
r = await call('POST', '/api/recite/recordings', { ...segmentBody, clientKey: 'recite-segment-key-bad', segmentIndex: -1 })
check('片段序号非法拒绝', r.status === 400, r.body)
// 分片还没传齐时不该出现在列表里，也不能播放
r = await call('GET', '/api/recite/recordings')
check('没传完的录音不对外可见', r.status === 200 && r.body?.recordings?.length === 0, r.body)
r = await call('PUT', '/api/recite/recordings/' + recordingId + '/parts/0', { audio: recordPartA })
check('第一片录音上传成功', r.status === 200 && r.body?.index === 0, r.body)
r = await call('POST', '/api/recite/recordings/' + recordingId + '/complete')
check('缺片时不能标成可播放', r.status === 400, r.body)
r = await call('PUT', '/api/recite/recordings/' + recordingId + '/parts/1', { audio: recordPartB })
check('第二片录音上传成功', r.status === 200 && r.body?.index === 1, r.body)
r = await call('PUT', '/api/recite/recordings/' + recordingId + '/parts/1', { audio: recordPartB })
check('同一片重传不报错（重试幂等）', r.status === 200, r.body)
r = await call('PUT', '/api/recite/recordings/' + recordingId + '/parts/9', { audio: recordPartB })
check('越界的分片序号拒绝', r.status === 400, r.body)
r = await call('POST', '/api/recite/recordings/' + recordingId + '/complete')
check('片齐了才标成可播放', r.status === 200 && r.body?.recording?.status === 'ready', r.body)
r = await call('GET', '/api/recite/recordings')
check('配置页能列出最近录音',
  r.status === 200 && r.body?.recordings?.length === 1
  && r.body.recordings[0].id === recordingId, r.body)
r = await call('GET', '/api/recite/recordings/' + recordingId + '/audio')
check('音频按分片顺序拼回原样',
  r.status === 200 && r.body?.audio === recordBytes.toString('base64') && r.body?.mime === 'audio/mp4', r.body)
// 设置页统一删除：只删选中的那条，音频分片一起清掉
r = await call('POST', '/api/recite/recordings', {
  sessionId: recordSessionId,
  mime: 'audio/mp4',
  durationMs: 900,
  sizeBytes: recordBytes.length,
  partCount: 1,
})
const extraRecordingId = r.body?.recording?.id
await call('PUT', '/api/recite/recordings/' + extraRecordingId + '/parts/0', {
  audio: recordBytes.toString('base64'),
})
await call('POST', '/api/recite/recordings/' + extraRecordingId + '/complete')
r = await call('GET', '/api/recite/recordings')
check('两条录音都在列表里', r.status === 200 && r.body?.recordings?.length === 2, r.body)
r = await call('DELETE', '/api/recite/recordings', { ids: [] })
check('没选录音时不执行删除', r.status === 400, r.body)
r = await call('DELETE', '/api/recite/recordings', { ids: [extraRecordingId, 'recite-rec-missing'] })
check('统一删除只删掉选中且存在的录音', r.status === 200 && r.body?.deleted === 1, r.body)
const leftoverChunks = await db().first(
  'SELECT COUNT(*) AS count FROM recite_recording_chunks WHERE recording_id = ?', extraRecordingId,
)
check('删录音时音频分片一起清掉', Number(leftoverChunks?.count || 0) === 0, leftoverChunks)
r = await call('GET', '/api/recite/recordings')
check('删除后列表里只剩另一条',
  r.status === 200 && r.body?.recordings?.length === 1 && r.body.recordings[0].id === recordingId, r.body)
r = await call('GET', '/api/recite/recordings/' + extraRecordingId + '/audio')
check('删掉的录音音频也取不到', r.status === 404, r.body)
r = await call('POST', '/api/recite/recordings', {
  sessionId: 'recite-session-missing',
  mime: 'audio/mp4',
  durationMs: 1000,
  sizeBytes: 10,
  partCount: 1,
})
check('录音必须挂在真实存在的学习记录上', r.status === 400, r.body)
r = await call('POST', '/api/recite/recordings', {
  sessionId: recordSessionId,
  mime: 'text/plain',
  durationMs: 1000,
  sizeBytes: 10,
  partCount: 1,
})
check('非音频格式直接拒绝', r.status === 400, r.body)
// 15 天保留：过期记录在下次读取时连同音频分片一起清掉
await db().run('UPDATE recite_recordings SET created_at = ? WHERE id = ?', Date.now() - 16 * 86400000, recordingId)
r = await call('GET', '/api/recite/recordings')
check('超过 15 天的录音自动清理', r.status === 200 && r.body?.recordings?.length === 0, r.body)
r = await call('GET', '/api/recite/recordings/' + recordingId + '/audio')
check('清理后音频取不到', r.status === 404, r.body)

// ── 跨周没保存：上周那一次学完但没点保存，仍能读回来补保存 ───────────────

console.log('')
console.log('跨周待保存')

const staleCtx = makeContext()
use(staleCtx)
r = await call('POST', '/api/lists', { name: 'Recite stale test' })
const staleListId = r.body?.id
r = await call('POST', '/api/lists/' + staleListId + '/import', {
  items: [{ text: 'apple', translation: '苹果' }, { text: 'banana', translation: '香蕉' }],
})
check('跨周待保存词条准备完成', r.body?.added === 2, r.body)
r = await call('PUT', '/api/recite/task', {
  perSessionCount: 2,
  sessionCount: 1,
  selections: [
    { listId: staleListId, word: 'apple' },
    { listId: staleListId, word: 'banana' },
  ],
  spellingWords: [],
})
const staleTaskId = r.body?.task?.id
const staleWeekStart = r.body?.task?.weekStart
check('跨周待保存任务保存完成', r.status === 200 && Boolean(staleTaskId), r.body)
r = await call('POST', '/api/recite/sessions/start')
const staleSessionId = r.body?.session?.sessionId
const staleCards = r.body?.cards || []
for (const card of staleCards) {
  await call('POST', '/api/recite/sessions/' + staleSessionId + '/drafts', {
    cardId: card.id, result: 'known', attempts: 0,
  })
}
check('这一次学完只写了草稿', staleCards.length === 2, staleCards)
// 把这一周拨到上周：模拟「学完没保存就跨周了」
await db().run(
  'UPDATE recite_tasks SET week_start = ?, week_end = ? WHERE id = ?',
  staleWeekStart - 7 * DAY_MS, staleWeekStart, staleTaskId,
)
r = await call('GET', '/api/recite/sessions/active')
check('跨周后本周接口读不到这一次', r.status === 200 && r.body?.session === null, r.body)
r = await call('GET', '/api/recite/history')
check('没保存时也不在已保存记录里',
  !(r.body?.records || []).some(record => record.sessionId === staleSessionId), r.body)
r = await call('GET', '/api/recite/sessions/pending')
const stalePending = r.body?.sessions || []
check('跨周待保存会话能单独读回来',
  r.status === 200 && stalePending.length === 1
  && stalePending[0]?.session?.sessionId === staleSessionId
  && stalePending[0]?.weekStart === staleWeekStart - 7 * DAY_MS
  && stalePending[0]?.drafts?.length === 2, r.body)
check('跨周待保存带上那一次的卡片与判定',
  (stalePending[0]?.cards || []).filter(card => card.status === 'pending').length === 2
  && (stalePending[0]?.cards || []).every(card => card.cardType === 'meaning'), stalePending[0])
const staleAnswers = (stalePending[0]?.drafts || []).map(draft => ({
  cardId: draft.cardId,
  result: draft.result,
  answer: draft.answer,
  attempts: draft.attempts,
  requestId: 'recite-stale-test|' + draft.cardId,
}))
r = await call('POST', '/api/recite/sessions/' + staleSessionId + '/commit', { answers: staleAnswers })
check('跨周待保存仍然可以保存', r.status === 200 && r.body?.completed === true, r.body)
r = await call('GET', '/api/recite/sessions/pending')
check('保存后不再出现在跨周待保存',
  r.status === 200 && (r.body?.sessions || []).length === 0, r.body)
r = await call('GET', '/api/recite/history')
check('保存后进已保存记录并带上周归属',
  r.body?.records?.[0]?.sessionId === staleSessionId
  && r.body?.records?.[0]?.weekStart === staleWeekStart - 7 * DAY_MS, r.body)

// ── Bearer 鉴权（走真正的 Worker fetch 入口） ─────────────────────────────

console.log('')
console.log('recite_task_words 老库迁移')

// 早期「按周配置」的表主键是 (task_id, word)：同一个词一周只能出现一次。
// 改成按次配置后同一个词可以出现在多次学习里，老库必须先重建表，否则插入第二条
// 会撞主键、接口返回 400。这里造一份老结构，再跑整份 schema.sql 验证迁移。
const legacyRaw = createShimDb(path.join(dataDir, 'legacy-' + Math.random().toString(36).slice(2) + '.sqlite'))
legacyRaw.__sqlite.exec(`
  CREATE TABLE recite_tasks (
    id TEXT PRIMARY KEY, week_start INTEGER NOT NULL UNIQUE, week_end INTEGER NOT NULL,
    per_session_count INTEGER NOT NULL, session_count INTEGER NOT NULL, capacity INTEGER NOT NULL,
    config_version INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'active',
    created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  ) STRICT;
  CREATE TABLE recite_task_words (
    task_id TEXT NOT NULL, word TEXT NOT NULL, list_id TEXT NOT NULL, position INTEGER NOT NULL,
    type TEXT NOT NULL, display_text TEXT, translation TEXT, source_type TEXT NOT NULL,
    source_group TEXT, source_last_at INTEGER, spelling_enabled INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (task_id, word)
  ) STRICT;
  INSERT INTO recite_tasks VALUES ('legacy-task', 1, 2, 2, 2, 4, 1, 'active', 1, 1);
  INSERT INTO recite_task_words VALUES ('legacy-task', 'apple', 'default', 0, 'word', NULL, '苹果', 'selected', NULL, NULL, 0);
  INSERT INTO recite_task_words VALUES ('legacy-task', 'banana', 'default', 1, 'word', NULL, '香蕉', 'selected', NULL, NULL, 0);
`)
applySchema(legacyRaw, schemaSql)
const legacyDb = createDb(legacyRaw)
check('老库迁移后词条不丢', await countRows(legacyDb, 'recite_task_words') === 2)
let legacyInsert = ''
try {
  await legacyRaw.prepare(
    'INSERT INTO recite_task_words (task_id, word, list_id, position, type, source_type, spelling_enabled) VALUES (?, ?, ?, ?, ?, ?, 0)',
  ).bind('legacy-task', 'apple', 'default', 2, 'word', 'selected').run()
  legacyInsert = 'ok'
} catch (error) {
  legacyInsert = error?.message || String(error)
}
check('迁移后同一个词可以出现在多次学习里', legacyInsert === 'ok', legacyInsert)
// 再跑一遍 schema：空转、数据不丢
applySchema(legacyRaw, schemaSql)
check('重复执行 schema 不会弄丢或复制词条', await countRows(legacyDb, 'recite_task_words') === 3)

console.log('')
console.log('Bearer 鉴权')

const authCtx = makeContext()
const workerEnv = () => Object.assign({}, ctx.env, { API_TOKEN: 'secret-token', DB: authCtx.env.DB })
function workerCall(pathname, token) {
  const headers = token ? { Authorization: 'Bearer ' + token } : {}
  return workerIndex.fetch(new Request('http://worker.local' + pathname, { headers }), workerEnv(), { waitUntil: collectWaitUntil })
}

r = await workerCall('/api/health')
check('health 免鉴权', r.status === 200 && (await r.json()).ok === true, r.status)

r = await workerCall('/api/lists')
check('无令牌 -> 401', r.status === 401, r.status)

r = await workerCall('/api/lists', 'wrong-token')
check('错误令牌 -> 401', r.status === 401, r.status)

r = await workerCall('/api/lists', 'secret-token')
const authBody = await r.json()
check('正确令牌 -> 200 且返回列表', r.status === 200 && Array.isArray(authBody), { status: r.status, body: authBody })

r = await workerCall('/api/nothing', 'secret-token')
check('令牌对但路由不存在 -> 404', r.status === 404, r.status)

console.log('')
console.log(pass + ' passed, ' + fail + ' failed')
fs.rmSync(dataDir, { recursive: true, force: true })
process.exit(fail === 0 ? 0 : 1)
