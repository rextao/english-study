import { pinyin } from 'pinyin-pro'

// 打印卡片：A4 横向双面排版，偶数页按行左右镜像。
// 每组按“单词正面 → 音标与翻译反面”相邻输出，双面打印时奇数页是正面、偶数页是反面。

import { apiFetch } from './apiBase.ts'

export interface FlashCard {
  word: string
  /** 句子卡片的展示文本；词典查询仍使用 word。 */
  displayText?: string
  /** 单词保持单行自动缩放；语句允许换行并使用独立字号 */
  type?: 'word' | 'sentence'
  phonetic?: string
  translation?: string
  /** 卡片右上角显示的词库标签；句子不传 */
  libraryLabels?: string[]
  /** 这一阶段挑中的英文释义。反面现在只印音标 + 中文，字段留着方便以后改回去印释义 */
  senses: string[]
  /** 是否来自词库（sourceIds 非空）；决定卡片上有没有「会拼」格 */
  fromLibrary?: boolean
  /** 打印页中的分组标题；同组题目会连续输出。 */
  groupKey?: string
  groupLabel?: string
}

/** 要印的一张卡：词 + 这一阶段要背的释义 id */
export interface CardRequest {
  word: string
  /** 句子卡片的展示文本；词典查询仍使用 word。 */
  displayText?: string
  type?: 'word' | 'sentence'
  senseIds?: string[]
  /** 加入学习列表时保存的音标快照，优先于词典缓存 */
  phonetic?: string
  /** 加入学习列表时保存的中文快照，优先于词典默认摘要 */
  translation?: string
  /** 已由调用方通过 getLabelById 转成显示文案的词库标签；句子不传 */
  libraryLabels?: string[]
  /** 是否来自词库（sourceIds 非空）；决定卡片上有没有「会拼」格 */
  fromLibrary?: boolean
  groupKey?: string
  groupLabel?: string
}

export interface FlashcardOptions {
  /** 每页列数，1-6，默认 2 */
  cols?: number
  /** 每页行数，1-8，默认 3 */
  rows?: number
  title?: string
  /** 开始学习时间，会印在顶部信息栏里 */
  startedAt?: number
  /** 本次打印的会话 id，renderCardsInto 发的，打印页靠它找回要删的卡片 */
  printId?: number
  /** 打印页控制栏里 4 个数值的初始值，重渲时沿用用户调过的值 */
  wordFontSize?: number
  sentenceFontSize?: number
  translationFontSize?: number
  previewScale?: number
  /** 考试模式：隐藏字母数与拼音开关 */
  hiddenLetters?: number
  showPinyin?: boolean
  /** 打印页打开时停在哪个模式，默认 normal */
  mode?: 'normal' | 'exam'
}

/** 非卡片双页打印：A 页出题，B 页按相同题号给出答案。 */
export interface ABPrintOptions {
  title?: string
  /** sentence = 英文句子作为题面；translate = 中文句子作为中译英题面。 */
  sentencePrompt?: 'sentence' | 'translate'
  printId?: number
  aFontSize?: number
  bFontSize?: number
  /** A/B 页每行列数，目前支持 1 或 2 列。 */
  cols?: 1 | 2
}

/** 周计划 A/B：把当前单词按每周次数与每天词数随机分到各次练习。 */
export interface WeeklyABPrintOptions {
  title?: string
  printId?: number
  frequency?: number
  wordsPerDay?: number
  aFontSize?: number
  bFontSize?: number
  selectedSpelling?: string[]
}

function escHtml(input: unknown): string {
  return String(input ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

/** 给中文翻译逐字标注拼音；非中文字符保留原样，所有内容都经过转义。 */
function rubyTranslation(input: string): string {
  return pinyin(input, { type: 'all', toneType: 'symbol', nonZh: 'consecutive' })
    .map(part => part.isZh && part.pinyin
      ? '<ruby><span>' + escHtml(part.origin) + '</span><rt>' +
        escHtml(part.pinyin) + '</rt></ruby>'
      : '<span class="ruby-non-zh">' + escHtml(part.origin) + '</span>')
    .join('')
}

/** 每行内部左右翻转，让偶数页在双面打印并裁切后与对应单词对齐。 */
export function mirrorRows<T>(arr: T[], cols: number, rows: number): T[] {
  const out: T[] = []
  for (let r = 0; r < rows; r++) {
    const row = arr.slice(r * cols, r * cols + cols)
    row.reverse()
    out.push(...row)
  }
  return out
}

/** 与服务端 normalizeText 一致的归一化，用来对齐缓存 key */
const keyOf = (word: string) => word.trim().replace(/\s+/g, ' ').toLowerCase()

function clamp(value: number, min: number, max: number): number {
  const n = Math.round(value)
  if (!Number.isFinite(n)) return min
  return Math.max(min, Math.min(max, n))
}

interface CachedEntry {
  word?: string
  phonetic?: string
  translation?: string
  senses?: CachedSense[]
  status?: string
}

interface CachedSense {
  id?: string
  pos?: string
  definition?: string
}

interface BatchReply {
  entries: Record<string, CachedEntry>
  missing: string[]
  /** 有缓存但没抓齐的词，打印前顺手补一次 */
  incomplete?: string[]
}

/** 一次把本地缓存里已有的释义全捞出来 */
async function fetchCached(words: string[]): Promise<BatchReply | null> {
  try {
    const res = await apiFetch('/api/dict/batch', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ words }),
    })
    const data = await res.json() as BatchReply
    if (!data || typeof data.entries !== 'object' || !Array.isArray(data.missing)) return null
    return data
  } catch {
    return null
  }
}

/** 缺释义的词现查一次，服务端会顺手写进缓存 */
async function fetchOne(word: string): Promise<CachedEntry> {
  try {
    const res = await apiFetch('/api/dict?word=' + encodeURIComponent(word))
    return await res.json() as CachedEntry
  } catch {
    return {}
  }
}

/** 卡片反面只印音标 + 中文，这两样齐了就没必要再抓一次（英文释义缺不缺都不影响打印） */
function printable(entry: CachedEntry | undefined): boolean {
  if (!entry) return false
  return !!entry.phonetic && !!entry.translation
}

/**
 * 把音标统一成 /.../：加入学习列表时的旧快照可能没有首尾斜杠，直接显示不像音标；
 * 本身已带斜杠的（含句子逐词拼接出的音标）原样保留。
 */
function normalizePhonetic(value: string | undefined): string | undefined {
  const text = String(value ?? '').trim()
  if (!text) return undefined
  return text.includes('/') ? text : '/' + text + '/'
}

/** 自动挑释义时最多印几条，印太多卡片就看不清了 */
const AUTO_SENSE_LIMIT = 3

/**
 * 卡片反面要印的英文释义：
 * 勾了就按勾的顺序取；没勾（或勾的 id 因为重抓而失效）就每个词性取第一条。
 */
export function pickSenses(
  entry: { senses?: CachedSense[] } | null | undefined,
  senseIds?: string[],
): string[] {
  const senses = entry?.senses ?? []
  if (senses.length === 0) return []

  if (senseIds && senseIds.length > 0) {
    const picked: string[] = []
    for (const id of senseIds) {
      const text = senses.find((sense) => sense.id === id)?.definition?.trim()
      if (text) picked.push(text)
    }
    if (picked.length > 0) return picked
  }

  const auto: string[] = []
  const seenPos = new Set<string>()
  for (const sense of senses) {
    if (auto.length >= AUTO_SENSE_LIMIT) break
    const pos = sense.pos ?? ''
    if (seenPos.has(pos)) continue
    const text = sense.definition?.trim()
    if (!text) continue
    seenPos.add(pos)
    auto.push(text)
  }
  return auto
}

/**
 * 取卡片正反面内容：先批量读缓存，缺的（含缺音标的）用 4 个并发现查。
 * 返回结果与传入顺序一一对应，正面显示的词沿用调用方给的原文。
 */
export async function fetchCards(
  items: CardRequest[],
  onProgress?: (done: number, total: number) => void,
): Promise<FlashCard[]> {
  // 快照已经同时有音标和中文时，卡片可以直接生成，不需要再查词典。
  // 只有旧数据或快照缺一项时才读取缓存 / 补齐词典。
  const words = items
    .filter(item => !item.phonetic || !item.translation)
    .map(item => item.word)
  const found = new Map<string, CachedEntry>()
  let missing: string[] = []

  if (words.length > 0) {
    const cached = await fetchCached(words)
    if (cached) {
      for (const key of Object.keys(cached.entries)) found.set(key, cached.entries[key])
      missing = cached.missing.slice()
      // 有缓存但音标 / 中文 / 释义缺一块的，趁打印这一趟一起补回来；
      // 该印的三样都齐了就跳过，否则每次打印都要白等一轮网络请求
      for (const key of cached.incomplete ?? []) {
        if (printable(found.get(key))) continue
        if (!missing.includes(key)) missing.push(key)
      }
    } else {
      // 批量接口不可用（老版本服务端）时退回逐个查
      for (const word of words) {
        const key = keyOf(word)
        if (key && !missing.includes(key)) missing.push(key)
      }
    }
  }

  const total = missing.length
  if (total > 0) {
    onProgress?.(0, total)
    let cursor = 0
    let done = 0
    const worker = async () => {
      while (cursor < missing.length) {
        const key = missing[cursor++]
        found.set(key, await fetchOne(key))
        done++
        onProgress?.(done, total)
      }
    }
    await Promise.all(Array.from({ length: Math.min(4, total) }, worker))
  }

  return items.map(item => {
    const entry = found.get(keyOf(item.word))
    return {
      word: item.word.trim() || item.word,
      displayText: item.type === 'sentence' && item.displayText?.trim()
        ? item.displayText.trim()
        : undefined,
      type: item.type,
      phonetic: normalizePhonetic(item.phonetic || entry?.phonetic),
      translation: item.translation || entry?.translation,
      libraryLabels: item.libraryLabels
        ?.map(label => label.trim())
        .filter((label, index, labels) => label.length > 0 && labels.indexOf(label) === index),
      // 调用方没显式传时，用词库标签有无兜底
      fromLibrary: item.fromLibrary ?? (Array.isArray(item.libraryLabels) && item.libraryLabels.length > 0),
      groupKey: item.groupKey,
      groupLabel: item.groupLabel,
      senses: pickSenses(entry, item.senseIds),
    }
  })
}

/** 打印样式：A4 横向、虚线裁切格、正反面各自成页 */
const PRINT_CSS = [
  '* { margin: 0; padding: 0; box-sizing: border-box; }',
  "body { font-family: 'Georgia', 'Times New Roman', serif; background: #f0f0f0; }",
  '#controls {',
  '  position: fixed; top: 0; left: 0; right: 0;',
  '  background: #2c3e50; color: #fff;',
  '  padding: 10px 20px; display: flex; align-items: center;',
  '  gap: 16px; z-index: 9999; flex-wrap: wrap; font-family: sans-serif;',
  '}',
  '#controls h2 { font-size: 14px; font-weight: bold; color: #f39c12; }',
  '#controls button {',
  '  padding: 7px 18px; border-radius: 5px; border: none;',
  '  cursor: pointer; font-size: 13px; font-weight: bold;',
  '}',
  '#btn-print { background: #27ae60; color: #fff; }',
  '.mode-switch { display: inline-flex; padding: 2px; border-radius: 6px; background: #1d2b38; }',
  '.mode-switch button { padding: 5px 10px !important; background: transparent; color: #b8c3cc; }',
  '.mode-switch button.active { background: #fff; color: #263746; }',
  '.font-control { display: inline-flex; align-items: center; gap: 6px; white-space: nowrap; }',
  '.font-control span { font-size: 11px; color: #dfe6e9; }',
'.font-control input {',
'  width: 58px; height: 29px; padding: 3px 4px; border: 1px solid #718093;',
'  border-radius: 4px; background: #fff; color: #2c3e50; font-size: 12px;',
'}',
'.font-control input[type="number"] { appearance: auto; -webkit-appearance: auto; }',
'.font-control input[type="number"]::-webkit-inner-spin-button,',
'.font-control input[type="number"]::-webkit-outer-spin-button {',
'  display: block; opacity: 1; -webkit-appearance: inner-spin-button;',
'}',
'.preview-scale input { width: 66px; }',
  '.exam-controls { display: inline-flex; align-items: center; gap: 14px; }',
  '.exam-controls[hidden] { display: none !important; }',
  '.exam-toggle {',
  '  display: inline-flex; align-items: center; gap: 6px; color: #dfe6e9;',
  '  font-size: 11px; white-space: nowrap; cursor: pointer;',
  '}',
  '.exam-toggle input { width: 15px; height: 15px; accent-color: #27ae60; cursor: pointer; }',
  '.flip-hint {',
  '  padding: 4px 9px; border: 1px solid rgba(243,156,18,.55); border-radius: 999px;',
  '  color: #f8c471; font-size: 11px; font-weight: bold; white-space: nowrap;',
  '}',
  '#print-area {',
  '  margin-top: var(--controls-height, 62px); padding: 16px; display: flex; flex-wrap: wrap;',
  '  align-items: flex-start; justify-content: center; gap: 16px;',
  '}',
  '.sheet-set { display: contents; }',
  '.sheet-set[hidden] { display: none !important; }',
  '.sheet-preview { zoom: var(--preview-scale, .35); }',
  '.sheet-label {',
  '  width: 297mm; margin: 0 0 3px; font-size: 11px; color: #888;',
  '  text-align: right; padding-right: 4mm; font-family: sans-serif;',
  '}',
  '.a4-sheet {',
  '  width: 297mm; height: 210mm; margin: 0; background: #fff;',
  '  border: 1px solid #bbb; box-shadow: 0 2px 8px rgba(0,0,0,.15);',
  '  padding: 0; display: grid; gap: 0;',
  '}',
  '.card {',
  '  border: 1px dashed #c8c8c8; display: flex; flex-direction: column;',
  '  justify-content: center; align-items: center; text-align: center;',
  '  padding: 10px; overflow: hidden; position: relative;',
  '}',
  '.card.empty { border-color: #eee; }',
  '.card-remove {',
  '  position: absolute; inset: 0; z-index: 2; padding: 0; border: none;',
  '  appearance: none; -webkit-appearance: none;',
  '  background: rgba(231,76,60,.18); color: #c0392b; cursor: pointer;',
  '  opacity: 0; transition: opacity .12s;',
  '  display: flex; align-items: center; justify-content: center;',
  '}',
  '.card-remove svg { width: 68%; height: 68%; fill: none; stroke: currentColor; stroke-width: 2.2; stroke-linecap: round; }',
  '.card:hover .card-remove, .card:focus-within .card-remove { opacity: 1; }',
  '.card-remove:hover { background: rgba(231,76,60,.38); }',
  '.card.front .word {',
  '  max-width: 100%; font-weight: bold; color: #1a1a2e;',
  '  letter-spacing: .5px; line-height: 1.15;',
  '}',
  '.card.front .word[data-kind="word"] { white-space: nowrap; word-break: normal; }',
  '.card.front .word[data-kind="sentence"] { white-space: normal; word-break: normal; overflow-wrap: break-word; }',
  '.card.front .card-num {',
  '  position: absolute; top: 10px; left: 10px;',
  '  font-size: 9px; color: #ccc; font-family: sans-serif;',
  '}',
  '.card.front .library-labels {',
  '  position: absolute; top: 0; right: 0; width: 62px; height: 62px;',
  '  overflow: hidden; background: #000;',
  '  clip-path: polygon(100% 0, 100% 100%, 0 0); font-family: sans-serif;',
  '  -webkit-print-color-adjust: exact; print-color-adjust: exact;',
  '}',
  '.card.front .library-label {',
  '  position: absolute; top: 10px; right: 1px; width: 39px; color: #fff;',
  '  font-size: 10px; font-weight: bold; line-height: 1; text-align: center;',
  '  transform: rotate(45deg); transform-origin: center; white-space: nowrap;',
  '}',
  // 反面：右上角一栏，第一行音标、第二行中文翻译，右对齐
  '.card.back {',
  '  justify-content: flex-start; align-items: flex-end; text-align: right;',
  '}',
  '.card.back .phonetic {',
  '  width: auto; max-width: 100%; color: #555; line-height: 1.12;',
  '  margin-bottom: 7px; font-style: italic; white-space: nowrap;',
  '}',
  '.card.back .translation {',
  '  position: static; max-width: 100%;',
  '  text-align: right; font-weight: bold; color: #1a1a1a;',
  '  line-height: 1.12; word-break: normal; overflow-wrap: break-word;',
  '}',
  '.card.back .tally {',
  '  position: absolute; bottom: 10px; right: 10px;',
  '  font-family: sans-serif; font-size: 20px; color: #444;',
  '  white-space: nowrap; text-align: right;',
  '}',
  '.card.exam { justify-content: space-evenly; padding: 10px 16px; font-family: sans-serif; }',
  '.exam-translation {',
  '  width: 100%; height: 45%; display: flex; align-items: center; justify-content: center;',
  '  color: #161616; font-weight: bold; line-height: 1.2; white-space: pre-wrap;',
  '  word-break: normal; overflow-wrap: break-word;',
  '}',
  '.exam-translation ruby { ruby-position: over; ruby-align: center; margin: 0 .035em; }',
  '.exam-translation rt { font-size: .3em; line-height: 1; font-weight: normal; letter-spacing: 0; }',
  '.hide-exam-pinyin .exam-translation rt { display: none; }',
  '.writing-guide {',
  '  position: relative; width: 92%; height: 42%; display: flex;',
  '  align-items: center; justify-content: center; overflow: hidden;',
  '  border-top: 1px solid #686868; border-bottom: 1px solid #686868;',
  '  background-image: linear-gradient(to bottom,',
  '    transparent calc(33.333% - .5px), #8a8a8a calc(33.333% - .5px),',
  '    #8a8a8a calc(33.333% + .5px), transparent calc(33.333% + .5px),',
  '    transparent calc(66.666% - .5px), #8a8a8a calc(66.666% - .5px),',
  '    #8a8a8a calc(66.666% + .5px), transparent calc(66.666% + .5px));',
  '}',
  '.exam-word {',
  '  position: relative; z-index: 1; height: 100%; padding: 0 6px; color: #222;',
  '  display: inline-flex; align-items: stretch; white-space: pre; letter-spacing: 0;',
  "  font-family: 'Comic Sans MS', 'Trebuchet MS', sans-serif; line-height: 1;",
  '}',
  '.exam-letter {',
  '  position: relative; display: inline-block; width: .64em; height: 100%; flex: 0 0 .64em;',
  '}',
  '.exam-letter--space { width: .42em; flex-basis: .42em; }',
  '.exam-glyph {',
  '  position: absolute; left: 50%; display: flex; align-items: center; justify-content: center;',
  '  width: 100%; transform: translateX(-50%); font-weight: normal;',
  '}',
  '.exam-letter--middle .exam-glyph, .exam-letter--punctuation .exam-glyph {',
  '  top: 33.333%; height: 33.333%; font-size: .72em;',
  '}',
  '.exam-letter--ascender .exam-glyph {',
  '  top: 0; height: 66.666%; align-items: flex-end; font-size: 1.08em;',
  '}',
  '.exam-letter--descender .exam-glyph {',
  '  top: 33.333%; height: 66.667%; align-items: flex-start; font-size: 1.08em;',
  '}',
  '.exam-letter--blank .exam-glyph {',
  '  top: 33.333%; height: 33.333%; align-items: flex-end; font-family: Arial, sans-serif;',
  '  font-size: .78em; font-weight: normal;',
  '}',
  '@media print {',
  '  @page { size: A4 landscape; margin: 0; }',
  '  body { background: #fff; }',
  '  #controls { display: none !important; }',
  '  #print-area { margin-top: 0; padding: 0; display: block; }',
  '  .sheet-preview { zoom: 1; break-after: page; page-break-after: always; }',
  '  .sheet-preview:last-child { break-after: auto; page-break-after: auto; }',
  '  .sheet-label { display: none; }',
  '  .a4-sheet {',
  '    margin: 0; border: none; box-shadow: none;',
  '    width: 297mm; height: 210mm; padding: 0;',
  '    page-break-after: auto; break-after: auto;',
  '  }',
  '  .card { border-color: #aaa; }',
  '  .card-remove { display: none !important; }',
  '  .card.front .library-labels { background: #000 !important; }',
  '}',
].join('\n')

/** 打印页内按卡片空间缩小文字：输入值是目标字号，内容放不下时才自动缩小。 */
const FIT_TEXT_SCRIPT = [
  '(function () {',
  "  var wordInput = document.getElementById('word-font-size');",
  "  var sentenceInput = document.getElementById('sentence-font-size');",
  "  var translationInput = document.getElementById('translation-font-size');",
  "  var scaleInput = document.getElementById('preview-scale');",
  "  var hiddenInput = document.getElementById('hidden-letter-count');",
  "  var pinyinInput = document.getElementById('show-pinyin');",
  "  var normalSheets = document.getElementById('normal-sheets');",
  "  var examSheets = document.getElementById('exam-sheets');",
  "  var flipHint = document.querySelector('.flip-hint');",
  "  var examControls = document.getElementById('exam-controls');",
  '  function numberValue(input, fallback) {',
  '    var value = Number(input && input.value);',
  '    return Number.isFinite(value) ? value : fallback;',
  '  }',
  '  function fitText(el, maximum, minimum) {',
  '    var card = el.parentElement;',
  '    if (!card) return;',
  '    var availableWidth = Math.max(1, card.clientWidth - 20);',
  '    var availableHeight = Math.max(1, card.clientHeight - 20);',
  '    var low = minimum;',
  '    var high = Math.max(minimum, Math.round(maximum));',
  '    var best = minimum;',
  '    while (low <= high) {',
  '      var size = Math.floor((low + high) / 2);',
  "      el.style.fontSize = size + 'px';",
  '      var rect = el.getBoundingClientRect();',
  '      var fits = el.scrollWidth <= availableWidth + 1 &&',
  '        el.scrollHeight <= availableHeight + 1 &&',
  '        rect.width <= availableWidth + 1 && rect.height <= availableHeight + 1;',
  '      if (fits) { best = size; low = size + 1; } else { high = size - 1; }',
  '    }',
  "    el.style.fontSize = best + 'px';",
  '  }',
  '  function fitBack(card, maximum) {',
  "    var phonetic = card.querySelector('.phonetic');",
  "    var translation = card.querySelector('.translation');",
  '    if (!translation) return;',
  '    var availableWidth = Math.max(1, card.clientWidth - 20);',
  '    // 音标 + 翻译排在右上角一栏，可用高度限制在约一半卡片内，避免与右下角的记录栏重叠',
  '    var availableHeight = Math.max(1, Math.round(card.clientHeight * 0.55));',
  '    var low = 10;',
  '    var high = Math.max(10, Math.round(maximum));',
  '    var best = 10;',
  '    while (low <= high) {',
  '      var size = Math.floor((low + high) / 2);',
  "      translation.style.fontSize = size + 'px';",
  "      if (phonetic) phonetic.style.fontSize = Math.max(12, Math.round(size * 0.42)) + 'px';",
  '      var translationRect = translation.getBoundingClientRect();',
  '      var phoneticRect = phonetic ? phonetic.getBoundingClientRect() : null;',
  '      var totalHeight = translationRect.height + (phoneticRect ? phoneticRect.height + 7 : 0);',
  '      var fitsWidth = translation.scrollWidth <= availableWidth + 1 &&',
  '        (!phonetic || phonetic.scrollWidth <= availableWidth + 1);',
  '      var fits = fitsWidth && translation.scrollHeight <= availableHeight + 1 &&',
  '        totalHeight <= availableHeight + 1;',
  '      if (fits) { best = size; low = size + 1; } else { high = size - 1; }',
  '    }',
  "    translation.style.fontSize = best + 'px';",
  "    if (phonetic) phonetic.style.fontSize = Math.max(12, Math.round(best * 0.42)) + 'px';",
  '  }',
  '  function fitExamTranslation(el, maximum) {',
  '    var availableWidth = Math.max(1, el.clientWidth);',
  '    var availableHeight = Math.max(1, el.clientHeight);',
  '    var low = 12;',
  '    var high = Math.max(12, Math.round(maximum));',
  '    var best = 12;',
  '    while (low <= high) {',
  '      var size = Math.floor((low + high) / 2);',
  "      el.style.fontSize = size + 'px';",
  '      var fits = el.scrollWidth <= availableWidth + 1 && el.scrollHeight <= availableHeight + 1;',
  '      if (fits) { best = size; low = size + 1; } else { high = size - 1; }',
  '    }',
  "    el.style.fontSize = best + 'px';",
  '  }',
  '  function fitExamWord(el, maximum) {',
  '    var guide = el.parentElement;',
  '    if (!guide) return;',
  '    var availableWidth = Math.max(1, guide.clientWidth - 12);',
  '    var low = 16;',
  '    var high = Math.max(16, Math.round(maximum));',
  '    var best = 16;',
  '    while (low <= high) {',
  '      var size = Math.floor((low + high) / 2);',
  "      el.style.fontSize = size + 'px';",
  '      if (el.scrollWidth <= availableWidth + 1) { best = size; low = size + 1; }',
  '      else { high = size - 1; }',
  '    }',
  "    el.style.fontSize = best + 'px';",
  '  }',
  '  function fitAll() {',
  '    var wordSize = numberValue(wordInput, 96);',
  '    var sentenceSize = numberValue(sentenceInput, 52);',
  '    var translationSize = numberValue(translationInput, 54);',
  "    document.querySelectorAll('.word[data-kind=\"word\"]').forEach(function (el) {",
  '      fitText(el, wordSize, 10);',
  '    });',
  "    document.querySelectorAll('.word[data-kind=\"sentence\"]').forEach(function (el) {",
  '      fitText(el, sentenceSize, 12);',
  '    });',
  "    document.querySelectorAll('.card.back').forEach(function (card) {",
  '      fitBack(card, translationSize);',
  '    });',
  "    document.querySelectorAll('#exam-sheets .exam-translation').forEach(function (el) {",
  '      fitExamTranslation(el, translationSize);',
  '    });',
  "    document.querySelectorAll('#exam-sheets .exam-word').forEach(function (el) {",
  '      fitExamWord(el, 48);',
  '    });',
  '  }',
  '  function maskWord(word, count) {',
  "    var letters = (word.match(/[A-Za-z]/g) || []).length;",
  '    var remaining = Math.max(0, Math.min(letters, Math.floor(count)));',
  '    if (!remaining) return word;',
  "    return Array.from(word).reverse().map(function (char) {",
  "      if (remaining > 0 && /[A-Za-z]/.test(char)) { remaining--; return '_'; }",
  "      return char;",
  "    }).reverse().join('');",
  '  }',
  '  function letterKind(char) {',
  "    if (char === '_') return 'blank';",
  "    if (/\\s/.test(char)) return 'space';",
  "    if (/[A-Zbdfhklt]/.test(char)) return 'ascender';",
  "    if (/[gjpqy]/.test(char)) return 'descender';",
  "    if (/[a-z]/.test(char)) return 'middle';",
  "    return 'punctuation';",
  '  }',
  '  function renderGuidedWord(el, text) {',
  "    el.textContent = '';",
  '    Array.from(text).forEach(function (char) {',
  '      var kind = letterKind(char);',
  "      var slot = document.createElement('span');",
  "      slot.className = 'exam-letter exam-letter--' + kind;",
  "      slot.setAttribute('aria-hidden', 'true');",
  "      if (kind !== 'space') {",
  "        var glyph = document.createElement('span');",
  "        glyph.className = 'exam-glyph';",
  '        glyph.textContent = char;',
  '        slot.appendChild(glyph);',
  '      }',
  '      el.appendChild(slot);',
  '    });',
  "    el.setAttribute('aria-label', text);",
  '  }',
  '  function updateExamWords() {',
  '    var count = Math.max(0, numberValue(hiddenInput, 0));',
  "    document.querySelectorAll('#exam-sheets .exam-word').forEach(function (el) {",
  "      renderGuidedWord(el, maskWord(el.getAttribute('data-word') || '', count));",
  '    });',
  '    fitAll();',
  '  }',
  '  function updatePinyin() {',
  '    var show = !pinyinInput || pinyinInput.checked;',
  "    document.documentElement.classList.toggle('hide-exam-pinyin', !show);",
  '    fitAll();',
  '  }',
  '  function syncControlsHeight() {',
  "    var controls = document.getElementById('controls');",
  "    if (controls) document.documentElement.style.setProperty('--controls-height', controls.offsetHeight + 12 + 'px');",
  '  }',
  '  function setMode(mode) {',
  "    var exam = mode === 'exam';",
  '    if (normalSheets) normalSheets.hidden = exam;',
  '    if (examSheets) examSheets.hidden = !exam;',
  '    if (flipHint) flipHint.hidden = exam;',
  '    if (examControls) examControls.hidden = !exam;',
  "    document.querySelectorAll('.mode-switch button').forEach(function (button) {",
  "      button.classList.toggle('active', button.getAttribute('data-mode') === mode);",
  '    });',
  '    syncControlsHeight();',
  '    window.requestAnimationFrame(fitAll);',
  '  }',
  '  function updateScale() {',
  '    var scale = Math.max(20, Math.min(100, numberValue(scaleInput, 35)));',
  "    document.documentElement.style.setProperty('--preview-scale', String(scale / 100));",
  '  }',
  "  if (wordInput) wordInput.addEventListener('input', fitAll);",
  "  if (sentenceInput) sentenceInput.addEventListener('input', fitAll);",
  "  if (translationInput) translationInput.addEventListener('input', fitAll);",
  "  if (scaleInput) scaleInput.addEventListener('input', updateScale);",
  "  if (hiddenInput) hiddenInput.addEventListener('input', updateExamWords);",
  "  if (pinyinInput) pinyinInput.addEventListener('change', updatePinyin);",
  "  document.querySelectorAll('.mode-switch button').forEach(function (button) {",
  "    button.addEventListener('click', function () { setMode(button.getAttribute('data-mode')); });",
  '  });',
  "  window.addEventListener('resize', function () { syncControlsHeight(); fitAll(); });",
  "  window.addEventListener('beforeprint', fitAll);",
  '  updateScale();',
  '  updateExamWords();',
  '  updatePinyin();',
  "  setMode('normal');",
  "  if (document.fonts && document.fonts.ready) document.fonts.ready.then(fitAll);",
  '}());',
].join('\n')

/** 卡片右上角的删除按钮：把这个词从本次打印里摘掉，不动学习状态与打印留档 */
const CARD_REMOVE_BUTTON = '<button type="button" class="card-remove" title="移出本次打印" aria-label="移出本次打印">' +
  '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 4l16 16M20 4L4 20"/></svg></button>'

/** 生成可直接打印的整页 HTML */
export function buildFlashcardsHtml(cards: FlashCard[], options: FlashcardOptions = {}): string {
  const cols    = clamp(options.cols ?? 2, 1, 6)
  const rows    = clamp(options.rows ?? 3, 1, 8)
  const perPage = cols * rows
  const title   = options.title || '单词卡'
  const printId = options.printId
  const mode: 'normal' | 'exam' = options.mode === 'exam' ? 'exam' : 'normal'
  const wordFontSize        = clamp(options.wordFontSize ?? 96, 10, 180)
  const sentenceFontSize    = clamp(options.sentenceFontSize ?? 52, 12, 96)
  const translationFontSize = clamp(options.translationFontSize ?? 54, 10, 220)
  const previewScale        = clamp(options.previewScale ?? 35, 20, 100)
  const hiddenLetters       = Math.max(0, options.hiddenLetters ?? 0)
  const showPinyin          = options.showPinyin !== false
  // 初始模式写进 fit 脚本末尾那次 setMode，重渲时沿用用户当前选的模式
  const fitScript = FIT_TEXT_SCRIPT.replace("  setMode('normal');", "  setMode('" + mode + "');")

  const pages: FlashCard[][] = []
  for (let i = 0; i < cards.length; i += perPage) pages.push(cards.slice(i, i + perPage))
  if (pages.length === 0) pages.push([])

  const grid = ' style="grid-template-columns: repeat(' + cols +
    ', 1fr); grid-template-rows: repeat(' + rows + ', 1fr)"'
  // 每组正反面紧邻：第 1/3/5... 页是单词，第 2/4/6... 页是对应音标与翻译。
  const normalSheets: string[] = []
  const examSheets: string[] = []

  pages.forEach((group, gi) => {
    const padded: (FlashCard | null)[] = group.slice()
    while (padded.length < perPage) padded.push(null)

    const frontPage = gi * 2 + 1
    const backPage = frontPage + 1
    normalSheets.push('<div class="sheet-preview"><div class="sheet-label">第 ' + frontPage +
      ' 页 · Group ' + (gi + 1) + ' FRONT</div>')
    normalSheets.push('<div class="a4-sheet"' + grid + '>')
    padded.forEach((card, idx) => {
      if (!card) { normalSheets.push('<div class="card front empty"></div>'); return }
      const cardText = card.type === 'sentence' && card.displayText?.trim()
        ? card.displayText.trim()
        : card.word
      const labels = card.type !== 'sentence' && card.libraryLabels?.[0]
        ? '<span class="library-labels"><span class="library-label">' +
          escHtml(card.libraryLabels[0]) + '</span></span>'
        : ''
      const kind = card.type === 'sentence' ? 'sentence' : 'word'
      normalSheets.push('<div class="card front" data-word="' + escHtml(card.word) + '">' +
        CARD_REMOVE_BUTTON + '<span class="card-num">' + (gi * perPage + idx + 1) +
        '</span>' + labels + '<div class="word" data-kind="' + kind + '">' +
        escHtml(cardText) + '</div></div>')
    })
    normalSheets.push('</div></div>')

    normalSheets.push('<div class="sheet-preview"><div class="sheet-label">第 ' + backPage +
      ' 页 · Group ' + (gi + 1) + ' BACK</div>')
    normalSheets.push('<div class="a4-sheet"' + grid + '>')
    // 偶数页逐行左右镜像，不改变行的上下顺序。
    mirrorRows(padded, cols, rows).forEach(card => {
      if (!card) { normalSheets.push('<div class="card back empty"></div>'); return }
      const phonetic = card.phonetic
        ? '<div class="phonetic">' + escHtml(card.phonetic) + '</div>'
        : ''
      // 反面只印音标 + 中文那一行，英文释义不上卡片
      // 手写记录栏：词库单词卡有「会拼」格，其他卡只有「会读 / 知意」
      const tally = card.type !== 'sentence' && card.fromLibrary
        ? '<div class="tally">会拼: &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;|&nbsp; 会读: &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;|&nbsp; 知意: &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;</div>'
        : '<div class="tally">会读: &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;|&nbsp; 知意: &nbsp;&nbsp;&nbsp;&nbsp;&nbsp;</div>'
      normalSheets.push('<div class="card back" data-word="' + escHtml(card.word) + '">' +
        CARD_REMOVE_BUTTON + phonetic + '<div class="translation">' +
        escHtml(card.translation || '—') + '</div>' + tally + '</div>')
    })
    normalSheets.push('</div></div>')

    examSheets.push('<div class="sheet-preview"><div class="sheet-label">第 ' + (gi + 1) +
      ' 页 · Group ' + (gi + 1) + ' EXAM</div>')
    examSheets.push('<div class="a4-sheet"' + grid + '>')
    padded.forEach((card, idx) => {
      if (!card) { examSheets.push('<div class="card front exam empty"></div>'); return }
      const cardText = card.type === 'sentence' && card.displayText?.trim()
        ? card.displayText.trim()
        : card.word
      const labels = card.type !== 'sentence' && card.libraryLabels?.[0]
        ? '<span class="library-labels"><span class="library-label">' +
          escHtml(card.libraryLabels[0]) + '</span></span>'
        : ''
      examSheets.push('<div class="card front exam" data-word="' + escHtml(card.word) + '">' +
        CARD_REMOVE_BUTTON + '<span class="card-num">' +
        (gi * perPage + idx + 1) + '</span>' + labels + '<div class="exam-translation">' +
        rubyTranslation(card.translation || '—') + '</div><div class="writing-guide">' +
        '<span class="exam-word" data-word="' + escHtml(cardText) + '">' +
        escHtml(cardText) + '</span></div></div>')
    })
    examSheets.push('</div></div>')
  })

  return [
    '<!DOCTYPE html>',
    '<html lang="zh-CN" data-print-id="' + String(printId ?? '') + '">',
    '<head>',
    '<meta charset="UTF-8">',
    '<title>' + escHtml(title) + '</title>',
    '<style>',
    PRINT_CSS,
    '</style>',
    '</head>',
    '<body>',
    '<div id="controls">',
    '<h2>单词卡</h2>',
    '<button id="btn-print" onclick="window.print()">打 印</button>',
    '<button type="button" onclick="window.opener && window.opener.__switchPrintMode && window.opener.__switchPrintMode(Number(document.documentElement.getAttribute(\'data-print-id\')), \'ab\')">A/B 模式</button>',
    '<span class="flip-hint">短边翻转</span>',
    '<span class="mode-switch"><button type="button"' + (mode === 'normal' ? ' class="active"' : '') +
      ' data-mode="normal">普通模式</button><button type="button"' +
      (mode === 'exam' ? ' class="active"' : '') + ' data-mode="exam">考试模式</button></span>',
    '<label class="font-control"><span>单词字号</span>' +
      '<input id="word-font-size" type="number" min="10" max="180" step="2" value="' + wordFontSize + '"></label>',
    '<label class="font-control"><span>语句字号</span>' +
      '<input id="sentence-font-size" type="number" min="12" max="96" step="2" value="' + sentenceFontSize + '"></label>',
    '<label class="font-control"><span>翻译字号</span>' +
      '<input id="translation-font-size" type="number" min="10" max="220" step="2" value="' + translationFontSize + '"></label>',
    '<label class="font-control preview-scale"><span>预览缩放</span>' +
      '<input id="preview-scale" type="number" min="20" max="100" step="5" value="' + previewScale + '">%</label>',
    '<span class="exam-controls" id="exam-controls" hidden>' +
      '<label class="font-control"><span>隐藏字母数</span>' +
      '<input id="hidden-letter-count" type="number" min="0" step="1" value="' + hiddenLetters + '"></label>' +
      '<label class="exam-toggle"><input id="show-pinyin" type="checkbox"' + (showPinyin ? ' checked' : '') + '>' +
      '<span>显示拼音</span></label></span>',
    '</div>',
    '<div id="print-area">',
    '<div class="sheet-set" id="normal-sheets">' + normalSheets.join('\n') + '</div>',
    '<div class="sheet-set" id="exam-sheets" hidden>' + examSheets.join('\n') + '</div>',
    '</div>',
    '<script>',
    fitScript,
    REMOVE_CARD_SCRIPT,
    '</script>',
    '</body>',
    '</html>',
  ].join('\n')
}

const AB_PRINT_CSS = [
  '* { box-sizing: border-box; }',
  ':root { --ab-a-font-size: 40px; --ab-b-font-size: 28px; }',
  'html, body { margin: 0; padding: 0; background: #e9edf2; color: #1f2937; font-family: Arial, "Microsoft YaHei", sans-serif; }',
  '#ab-controls { position: sticky; top: 0; z-index: 2; display: flex; gap: 12px; align-items: center; padding: 8px 12px; background: #243447; color: #fff; }',
  '#ab-controls button { border: 0; border-radius: 5px; padding: 7px 18px; background: #27ae60; color: #fff; font-weight: 700; cursor: pointer; }',
  '#ab-controls label { display: inline-flex; align-items: center; gap: 5px; font-size: 12px; color: #d5dde5; }',
  '#ab-controls input { width: 52px; padding: 5px 4px; border: 1px solid #94a3b8; border-radius: 4px; background: #fff; color: #243447; }',
  '#ab-pages { display: flex; flex-direction: column; align-items: center; gap: 12px; padding: 8px; }',
  '#ab-source { position: absolute; left: -100000px; top: 0; width: 200mm; visibility: hidden; pointer-events: none; }',
  '.ab-page { width: 210mm; height: 297mm; min-height: 297mm; padding: 2mm 5mm 4mm; background: #fff; box-shadow: 0 2px 8px rgba(0,0,0,.15); page-break-after: always; display: flex; flex-direction: column; overflow: hidden; }',
  '.ab-page:last-child { page-break-after: auto; }',
  '.ab-page__body { flex: 1; min-height: 0; display: grid; grid-template-columns: repeat(var(--ab-cols, 2), minmax(0, 1fr)); column-gap: 8mm; align-content: start; align-items: start; grid-auto-rows: max-content; }',
  '.ab-page--answer .ab-page__body { align-content: start; }',
  '.ab-group { grid-column: 1 / -1; display: flex; align-items: center; gap: 4mm; min-height: 9mm; margin-top: 2mm; padding: 1mm 2mm 1.5mm; break-after: avoid; }',
  '.ab-group__label { flex: 1; min-width: 0; min-height: 5mm; border: 0; border-bottom: 1px solid #64748b; outline: 0; background: transparent; font-size: 13px; color: #1f2937; }',
  '.ab-group__label::placeholder { color: transparent; }',
  '.ab-group__history { width: 34mm; height: 6mm; border: 1px solid #cbd5e1; border-radius: 3px; background: #fff; color: #475569; font-size: 10px; }',
  '.ab-group__random { border: 1px solid #94a3b8; border-radius: 4px; padding: 1mm 3mm; background: #fff; color: #334155; cursor: pointer; font-size: 11px; }',
  '.ab-row { display: grid; grid-template-columns: 8mm minmax(0, 1fr); gap: 2mm; min-width: 0; min-height: 0; padding: 1.6mm 0; align-items: start; break-inside: avoid; }',
  '.ab-number { display: flex; align-items: center; align-self: stretch; color: #64748b; font-size: calc(var(--ab-a-font-size) * .35); line-height: 1.25; font-weight: 700; }',
  '.ab-question { min-width: 0; font-size: var(--ab-a-font-size); line-height: 1.15; font-weight: 700; overflow-wrap: anywhere; word-break: break-word; }',
  '.ab-row--sentence { grid-column: 1 / -1; }',
  '.ab-answer { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 2mm; min-width: 0; align-items: start; }',
  '.ab-answer__main { min-width: 0; }',
  '.ab-word { min-width: 0; font-size: var(--ab-b-font-size); font-weight: 700; overflow-wrap: anywhere; word-break: break-word; }',
  '.ab-phonetic { margin-top: .8mm; font-size: calc(var(--ab-b-font-size) * .6); color: #475569; font-family: Georgia, serif; }',
  '.ab-translation { margin-top: .8mm; min-width: 0; font-size: calc(var(--ab-b-font-size) * .5); color: #334155; overflow-wrap: anywhere; word-break: break-word; }',
  '.ab-circles { display: flex; gap: 1.5mm; align-items: center; }',
  '.ab-complete { display: inline-block; width: 6mm; height: 6mm; border: 1.2px solid #334155; border-radius: 1mm; background: #fff; }',
  '.weekly-page { width: 210mm; min-height: 297mm; padding: 10mm 12mm; background: #fff; box-shadow: 0 2px 8px rgba(0,0,0,.15); page-break-after: always; }',
  '.weekly-page:last-child { page-break-after: auto; }',
  '.weekly-plan { display: flex; flex-direction: column; gap: 7mm; }',
  '.weekly-week { display: flex; flex-direction: column; break-inside: avoid; padding-bottom: 6mm; margin-bottom: 1mm; border-bottom: 1.2px solid #64748b; }',
  '.weekly-week:last-child { border-bottom: 0; }',
  '.weekly-week__label { display: none; }',
  '.weekly-group { display: flex; flex-direction: column; gap: 3mm; min-width: 0; padding: 4mm 0; }',
  '.weekly-group + .weekly-group { border-top: 1px dashed #cbd5e1; }',
  '.weekly-group__title { display: flex; align-items: center; gap: 2mm; margin: 0; padding: 1mm 0 0; color: #1f2937; font-size: 16px; line-height: 1.25; }',
  '.weekly-group__title::before { content: ""; display: block; width: 3mm; height: 3mm; flex: 0 0 3mm; border-radius: 50%; background: #2563eb; }',
  '.weekly-module { width: 100%; min-width: 0; min-height: 0; margin: 0; padding: 0; background: transparent; }',
  '.weekly-module__title { display: flex; align-items: baseline; gap: 2mm; margin: 0 0 2mm; color: #475569; font-size: 11px; font-weight: 700; letter-spacing: .08em; }',
  '.weekly-module__title::after { content: ""; height: 1px; flex: 1; background: #e2e8f0; }',
  '.weekly-reading-words { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 2mm 5mm; align-content: start; }',
  '.weekly-sentences { display: flex; flex-direction: column; gap: 2mm; margin-top: 3mm; }',
  '.weekly-word { display: grid; grid-template-columns: 8mm minmax(0, 1fr); column-gap: 2mm; align-items: baseline; max-width: 100%; border: 0; border-radius: 0; padding: 1mm 0; background: transparent; color: #1f2937; font: inherit; font-size: var(--weekly-word-size, 20px); font-weight: 600; line-height: 1.25; text-align: left; overflow-wrap: anywhere; word-break: break-word; white-space: normal; cursor: pointer; }',
  '.weekly-word--sentence { display: block; }',
  '.weekly-index { color: #94a3b8; font-weight: 400; font-size: .8em; }',
  '.weekly-answer__head { display: flex; align-items: baseline; gap: 2mm; }',
  '.weekly-answer-item .weekly-index { color: #64748b; font-size: 13px; }',
  '.weekly-word.is-spelling { color: #1d4ed8; }',
  '.weekly-spelling-list { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 2mm 4mm; min-height: 8mm; }',
  '.weekly-spelling-item { min-height: 7mm; color: #1f2937; font-size: 17px; font-weight: 600; line-height: 1.25; }',
  '.weekly-spelling-empty { color: #94a3b8; font-size: 12px; }',
  '.weekly-answer .weekly-module { background: transparent; }',
  '.weekly-answer-item { display: grid; grid-template-columns: minmax(0, 1fr); gap: .5mm; padding: 1mm 0; border-bottom: 0; font-size: 12px; line-height: 1.2; }',
  '.weekly-answer-item strong { font-size: 17px; }',
  '.weekly-answer-item span { color: #475569; }',
  '@media print { html, body { background: #fff; } #ab-controls { display: none; } #ab-pages { display: block; padding: 0; } .weekly-page { width: 210mm; min-height: 297mm; padding: 10mm 12mm; box-shadow: none; } .weekly-word { border: 0; padding: 1mm 0; background: transparent; color: #1f2937; text-align: left; } .weekly-word.is-spelling { color: #1f2937; background: transparent; } .weekly-spelling-empty { display: none; } }',
  '@media print { @page { size: A4 portrait; margin: 0; } body { background: #fff; } #ab-controls { display: none; } #ab-pages { display: block; padding: 0; } .ab-page { width: 210mm; height: 297mm; min-height: 297mm; padding: 2mm 5mm 4mm; box-shadow: none; } .ab-group__random, .ab-group__history { display: none; } }',
].join('\n')

/** 在打印页按实际渲染高度分页；A/B 共用同一组分页断点。 */
function abDynamicPaginationScript(cols: number): string {
  return `(function () {
  var area = document.getElementById('ab-pages');
  var source = document.getElementById('ab-source');
  var questionSource = document.getElementById('ab-question-source');
  var answerSource = document.getElementById('ab-answer-source');
  if (!area || !source || !questionSource || !answerSource) return;
  var root = document.documentElement;
  var a = document.getElementById('ab-a-font');
  var b = document.getElementById('ab-b-font');
  var titleKey = 'english-study-print-titles';
  var currentQuestionPages = [];
  var currentAnswerPages = [];
  function setVar(el, name, fallback, min, max) {
    var value = Number(el && el.value);
    if (!Number.isFinite(value)) value = fallback;
    value = Math.max(min, Math.min(max, Math.round(value)));
    root.style.setProperty(name, value + 'px');
  }
  function readTitles() {
    try {
      var value = JSON.parse(localStorage.getItem(titleKey) || '[]');
      return Array.isArray(value) ? value.filter(function (item) { return typeof item === 'string' && item.trim(); }) : [];
    } catch (_) { return []; }
  }
  function saveTitle(value) {
    var text = String(value || '').trim();
    if (!text) return;
    var list = readTitles().filter(function (item) { return item !== text; });
    list.unshift(text);
    try { localStorage.setItem(titleKey, JSON.stringify(list.slice(0, 30))); } catch (_) {}
  }
  function fillHistory() {
    var list = readTitles();
    area.querySelectorAll('.ab-group__history').forEach(function (select) {
      select.innerHTML = '<option value="">历史标题</option>';
      list.forEach(function (text) {
        var option = document.createElement('option');
        option.value = text;
        option.textContent = text;
        select.appendChild(option);
      });
    });
  }
  function collectTitles() {
    var result = {};
    area.querySelectorAll('.ab-group').forEach(function (group) {
      var input = group.querySelector('.ab-group__label');
      if (input && typeof input.value === 'string' && group.dataset.group) result[group.dataset.group] = input.value;
    });
    return result;
  }
  function makePage(kind) {
    var page = document.createElement('section');
    page.className = 'ab-page ab-page--' + kind;
    page.style.setProperty('--ab-cols', '${cols}');
    var body = document.createElement('div');
    body.className = 'ab-page__body';
    page.appendChild(body);
    return { page: page, body: body };
  }
  function overflows(page) {
    return page.body.scrollHeight > page.body.clientHeight + 1;
  }
  function paginateTokens(tokens, kind) {
    var pages = [];
    var pair = makePage(kind);
    pages.push(pair);
    area.appendChild(pair.page);
    var hasContent = false;
    for (var i = 0; i < tokens.length; i++) {
      var token = tokens[i].cloneNode(true);
      var bundle = [token];
      if (token.classList.contains('ab-group') && tokens[i + 1]) bundle.push(tokens[i + 1].cloneNode(true));
      bundle.forEach(function (item) { pair.body.appendChild(item); });
      if (overflows(pair) && hasContent) {
        bundle.forEach(function (item) { pair.body.removeChild(item); });
        pair = makePage(kind);
        pages.push(pair);
        area.appendChild(pair.page);
        bundle.forEach(function (item) { pair.body.appendChild(item); });
      }
      hasContent = true;
      if (bundle.length === 2) i++;
    }
    return pages;
  }
  function syncTitles(questionPages, answerPages) {
    var titles = {};
    questionPages.forEach(function (page) {
      page.page.querySelectorAll('.ab-group').forEach(function (group) {
        var input = group.querySelector('.ab-group__label');
        if (input && group.dataset.group) titles[group.dataset.group] = input.value;
      });
    });
    answerPages.forEach(function (page) {
      page.page.querySelectorAll('.ab-group').forEach(function (group) {
        var label = group.querySelector('.ab-group__label');
        var text = group.dataset.group ? (titles[group.dataset.group] || '') : '';
        if (label) label.textContent = text;
      });
    });
  }
  function syncVisibleTitles() {
    var titles = {};
    currentQuestionPages.forEach(function (page) {
      page.page.querySelectorAll('.ab-group').forEach(function (group) {
        var input = group.querySelector('.ab-group__label');
        if (input && group.dataset.group) titles[group.dataset.group] = input.value;
      });
    });
    currentAnswerPages.forEach(function (page) {
      page.page.querySelectorAll('.ab-group').forEach(function (group) {
        var label = group.querySelector('.ab-group__label');
        if (label && group.dataset.group) label.textContent = titles[group.dataset.group] || '';
      });
    });
  }
  function paginate() {
    var titles = collectTitles();
    area.innerHTML = '';
    var qTokens = Array.prototype.slice.call(questionSource.children);
    var aTokens = Array.prototype.slice.call(answerSource.children);
    var questionPages = paginateTokens(qTokens, 'question');
    var answerPages = paginateTokens(aTokens, 'answer');
    currentQuestionPages = questionPages;
    currentAnswerPages = answerPages;
    area.querySelectorAll('.ab-group').forEach(function (group) {
      var input = group.querySelector('.ab-group__label');
      if (input && titles[group.dataset.group] != null) input.value = titles[group.dataset.group];
    });
    syncTitles(questionPages, answerPages);
    fillHistory();
  }
  function updateFonts() {
    setVar(a, '--ab-a-font-size', 40, 18, 90);
    setVar(b, '--ab-b-font-size', 28, 14, 60);
    paginate();
  }
  function fontState() {
    return { aFontSize: Number(a && a.value), bFontSize: Number(b && b.value) };
  }
  if (a) a.addEventListener('input', updateFonts);
  if (b) b.addEventListener('input', updateFonts);
  area.addEventListener('input', function (event) {
    var input = event.target && event.target.closest ? event.target.closest('.ab-group__label') : null;
    if (input) syncVisibleTitles();
  });
  area.addEventListener('change', function (event) {
    var select = event.target && event.target.closest ? event.target.closest('.ab-group__history') : null;
    if (!select) return;
    var input = select.parentElement && select.parentElement.querySelector('.ab-group__label');
    if (input) input.value = select.value;
    syncVisibleTitles();
  });
  area.addEventListener('blur', function (event) {
    var input = event.target && event.target.closest ? event.target.closest('.ab-group__label') : null;
    if (input) saveTitle(input.value);
  }, true);
  area.addEventListener('keydown', function (event) {
    if (event.key !== 'Enter') return;
    var input = event.target && event.target.closest ? event.target.closest('.ab-group__label') : null;
    if (!input) return;
    event.preventDefault();
    saveTitle(input.value);
    input.blur();
  });
  area.addEventListener('click', function (event) {
    var button = event.target && event.target.closest ? event.target.closest('.ab-group__random') : null;
    if (!button) return;
    try {
      if (window.opener && window.opener.__randomPrintGroup) {
        window.opener.__randomPrintGroup(Number(document.documentElement.dataset.printId), button.getAttribute('data-group'), fontState());
      }
    } catch (_) {}
  });
  setVar(a, '--ab-a-font-size', 40, 18, 90);
  setVar(b, '--ab-b-font-size', 28, 14, 60);
  paginate();
}());`
}

/** 生成非卡片式 A/B 双页打印稿；每个 B 页与前一个 A 页共享题号和顺序。 */
export function buildABPrintHtml(cards: FlashCard[], options: ABPrintOptions = {}): string {
  const title = options.title || '英语背诵练习'
  const sentencePrompt = options.sentencePrompt === 'translate' ? 'translate' : 'sentence'
  const rawAFontSize = Number(options.aFontSize ?? 40)
  const rawBFontSize = Number(options.bFontSize ?? 28)
  const aFontSize = Math.max(18, Math.min(90, Math.round(Number.isFinite(rawAFontSize) ? rawAFontSize : 40)))
  const bFontSize = Math.max(14, Math.min(60, Math.round(Number.isFinite(rawBFontSize) ? rawBFontSize : 28)))
  const cols = options.cols === 1 ? 1 : 2
  const grouped = new Map<string, FlashCard[]>()
  cards.forEach(card => {
    const key = card.groupKey || '__default__'
    const bucket = grouped.get(key)
    if (bucket) bucket.push(card)
    else grouped.set(key, [card])
  })
  const orderedGroups = Array.from(grouped.values())
  if (orderedGroups.length === 0) orderedGroups.push([])
  orderedGroups.forEach(group => {
    group.sort((a, b) => Number(a.type === 'sentence') - Number(b.type === 'sentence'))
  })

  const renderGroups = (group: FlashCard[], offset: number, answer: boolean): string => {
    const chunks: string[] = []
    let currentKey = ''
    group.forEach((card, index) => {
      const key = card.groupKey || '__default__'
      if (key !== currentKey) {
        currentKey = key
        const groupLabel = card.groupLabel || ''
        chunks.push(answer
          ? '<div class="ab-group" data-group="' + escHtml(key) + '"><span class="ab-group__label">' + escHtml(groupLabel) + '</span></div>'
          : '<div class="ab-group" data-group="' + escHtml(key) + '"><input class="ab-group__label" type="text" value="' + escHtml(groupLabel) + '" placeholder="" aria-label="分组标题"><select class="ab-group__history" aria-label="选择历史标题"><option value="">历史标题</option></select><button type="button" class="ab-group__random" data-group="' + escHtml(key) + '">随机</button></div>')
      }
      const text = card.type === 'sentence' && sentencePrompt === 'translate'
        ? (card.translation || '—')
        : (card.type === 'sentence' && card.displayText?.trim() ? card.displayText.trim() : card.word)
      const rowClass = card.type === 'sentence' ? ' ab-row--sentence' : ''
      if (answer) {
      const word = card.type === 'sentence' && card.displayText?.trim() ? card.displayText.trim() : card.word
      chunks.push('<div class="ab-row' + rowClass + '"><div class="ab-number">' + (offset + index + 1) + '</div><div class="ab-answer"><div class="ab-answer__main"><div class="ab-word">' + escHtml(word) + '</div>' +
        '<div class="ab-phonetic">' + escHtml(card.phonetic || '—') + '</div>' +
        '<div class="ab-translation">' + escHtml(card.translation || '—') + '</div></div><div class="ab-circles" aria-label="完成 3 次"><span class="ab-complete"></span><span class="ab-complete"></span><span class="ab-complete"></span></div></div></div>')
      } else chunks.push('<div class="ab-row' + rowClass + '"><div class="ab-number">' + (offset + index + 1) + '</div><div class="ab-question">' + escHtml(text) + '</div></div>')
    })
    return chunks.join('')
  }
  const allCards = orderedGroups.flat()
  const questionSource = renderGroups(allCards, 0, false)
  const answerSource = renderGroups(allCards, 0, true)
  const pageHtml: string[] = []

  const printId = options.printId ?? ''
  // 句子题面 / 列数在打印页里调：改完回调主窗口按新设置重渲整页
  const abApply = "var g=function(i){return document.getElementById(i)};window.opener&&window.opener.__updateABPrint&&window.opener.__updateABPrint(Number(document.documentElement.dataset.printId),g('ab-sentence-prompt').value,Number(g('ab-cols').value),{aFontSize:Number(g('ab-a-font').value),bFontSize:Number(g('ab-b-font').value)})"
  const abOptionControls =
    '<label>句子题面 <select id="ab-sentence-prompt" onchange="' + abApply + '">' +
    '<option value="sentence"' + (sentencePrompt === 'sentence' ? ' selected' : '') + '>英文句子</option>' +
    '<option value="translate"' + (sentencePrompt === 'translate' ? ' selected' : '') + '>中译英句子</option></select></label>' +
    '<label>列数 <select id="ab-cols" onchange="' + abApply + '">' +
    '<option value="1"' + (cols === 1 ? ' selected' : '') + '>1 列</option>' +
    '<option value="2"' + (cols === 2 ? ' selected' : '') + '>2 列</option></select></label>'
  const dynamicHtml = '<!DOCTYPE html><html lang="zh-CN" data-print-id="' + escHtml(printId) + '"><head><meta charset="UTF-8"><title>' + escHtml(title) + '</title><style>' + AB_PRINT_CSS + '</style></head><body>' +
    '<div id="ab-controls"><button type="button" onclick="window.print()">打印</button><button type="button" onclick="window.opener && window.opener.__switchPrintMode && window.opener.__switchPrintMode(Number(document.documentElement.dataset.printId), \'card\')">卡片模式</button><button type="button" onclick="window.opener && window.opener.__switchPrintMode && window.opener.__switchPrintMode(Number(document.documentElement.dataset.printId), \'weekly\')">周计划 A/B</button><label>A页字号 <input id="ab-a-font" type="number" min="18" max="90" value="' + aFontSize + '"></label><label>B页字号 <input id="ab-b-font" type="number" min="14" max="60" value="' + bFontSize + '"></label>' + abOptionControls + '</div><main id="ab-pages"></main><div id="ab-source" aria-hidden="true"><div id="ab-question-source" class="ab-page__body" style="--ab-cols:' + cols + '">' + questionSource + '</div><div id="ab-answer-source" class="ab-page__body" style="--ab-cols:' + cols + '">' + answerSource + '</div></div><script>' + abDynamicPaginationScript(cols) + '</script></body></html>'
  return dynamicHtml

  return '<!DOCTYPE html><html lang="zh-CN" data-print-id="' + escHtml(printId) + '"><head><meta charset="UTF-8"><title>' + escHtml(title) + '</title><style>' + AB_PRINT_CSS + '</style></head><body>' +
    '<div id="ab-controls"><button type="button" onclick="window.print()">打印</button><button type="button" onclick="window.opener && window.opener.__switchPrintMode && window.opener.__switchPrintMode(Number(document.documentElement.dataset.printId), \'card\')">卡片模式</button><label>A页字号 <input id="ab-a-font" type="number" min="18" max="90" value="' + aFontSize + '"></label><label>B页字号 <input id="ab-b-font" type="number" min="14" max="60" value="' + bFontSize + '"></label></div><main id="ab-pages">' + pageHtml.join('') + '</main><script>(function(){var area=document.getElementById(\'ab-pages\');if(!area)return;var root=document.documentElement;var a=document.getElementById(\'ab-a-font\');var b=document.getElementById(\'ab-b-font\');function setVar(el,name,fallback,min,max){var value=Number(el&&el.value);if(!Number.isFinite(value))value=fallback;value=Math.max(min,Math.min(max,Math.round(value)));root.style.setProperty(name,value+\'px\');}function updateFonts(){setVar(a,\'--ab-a-font-size\',40,18,90);setVar(b,\'--ab-b-font-size\',28,14,60);}function fontState(){return {aFontSize:Number(a&&a.value),bFontSize:Number(b&&b.value)};}if(a)a.addEventListener(\'input\',updateFonts);if(b)b.addEventListener(\'input\',updateFonts);updateFonts();var key=\'english-study-print-titles\';function read(){try{var v=JSON.parse(localStorage.getItem(key)||\'[]\');return Array.isArray(v)?v.filter(function(x){return typeof x===\'string\'&&x.trim();}):[];}catch(_){return [];}}function write(value){var text=String(value||\'\').trim();if(!text)return;var list=read().filter(function(x){return x!==text;});list.unshift(text);try{localStorage.setItem(key,JSON.stringify(list.slice(0,30)));}catch(_){}}function fill(){var list=read();area.querySelectorAll(\'.ab-group__history\').forEach(function(select){select.innerHTML=\'<option value="">历史标题</option>\';list.forEach(function(text){var option=document.createElement(\'option\');option.value=text;option.textContent=text;select.appendChild(option);});});}fill();area.addEventListener(\'change\',function(e){var select=e.target&&e.target.closest?e.target.closest(\'.ab-group__history\'):null;if(!select)return;var input=select.parentElement&&select.parentElement.querySelector(\'.ab-group__label\');if(input)input.value=select.value;});area.addEventListener(\'blur\',function(e){var input=e.target&&e.target.closest?e.target.closest(\'.ab-group__label\'):null;if(input){write(input.value);fill();}},true);area.addEventListener(\'keydown\',function(e){if(e.key!==\'Enter\')return;var input=e.target&&e.target.closest?e.target.closest(\'.ab-group__label\'):null;if(!input)return;e.preventDefault();write(input.value);fill();input.focus();});area.addEventListener(\'click\',function(e){var button=e.target&&e.target.closest?e.target.closest(\'.ab-group__random\'):null;if(!button)return;try{if(window.opener&&window.opener.__randomPrintGroup)window.opener.__randomPrintGroup(Number(document.documentElement.dataset.printId),button.getAttribute(\'data-group\'),fontState());}catch(_){}});})();</script></body></html>'
}

function shuffleCards(cards: FlashCard[]): FlashCard[] {
  const result = cards.slice()
  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1))
    const current = result[i]
    result[i] = result[j]
    result[j] = current
  }
  return result
}

/** 生成按周分组的 A/B 打印稿；A 页可点击单词决定哪些词需要拼写。 */
export function buildWeeklyABPrintHtml(cards: FlashCard[], options: WeeklyABPrintOptions = {}): string {
  const title = options.title || '每周英语练习'
  const frequency = clamp(options.frequency ?? 3, 1, 7)
  const wordsPerDay = clamp(options.wordsPerDay ?? 15, 1, 100)
  const selected = new Set((options.selectedSpelling ?? []).map(keyOf))
  // 先分别打乱，再把单词放在句子前面，避免打印页出现“单词、句子、单词”的交错顺序。
  const pool = shuffleCards(cards.filter(card => card.type !== 'sentence'))
    .concat(shuffleCards(cards.filter(card => card.type === 'sentence')))
  const ordinalNames = ['一', '二', '三', '四', '五', '六', '七']
  const cardLabel = (card: FlashCard) => card.displayText || card.word
  const groups: { key: string; label: string; cards: FlashCard[] }[] = []
  const distribute = <T,>(items: T[], index: number): T[] => {
    const result: T[] = []
    for (let itemIndex = index; itemIndex < items.length; itemIndex += frequency) {
      result.push(items[itemIndex])
    }
    return result
  }
  const wordsPerWeek = frequency * wordsPerDay
  for (let start = 0, week = 1; start < pool.length || (start === 0 && pool.length === 0); start += wordsPerWeek, week++) {
    const weekCards = pool.slice(start, start + wordsPerWeek)
    const weekWords = weekCards.filter(card => card.type !== 'sentence')
    const weekSentences = weekCards.filter(card => card.type === 'sentence')
    for (let day = 0; day < frequency; day++) {
      // 单词和句子分别均匀分配；每次内部仍先显示单词，再显示句子。
      const dayCards = distribute(weekWords, day).concat(distribute(weekSentences, day))
      if (dayCards.length > 0 || pool.length === 0) {
        groups.push({ key: 'week-' + week + '-day-' + day, label: '本周第' + ordinalNames[day] + '次', cards: dayCards })
      }
    }
    if (pool.length === 0) break
  }

  const renderAnswers = (group: { key: string; label: string; cards: FlashCard[] }, spelling: boolean) => group.cards
    .filter(card => !spelling || selected.has(keyOf(card.word)))
    .map(card => '<div class="weekly-answer-item" data-weekly-answer="' + escHtml(card.word) + '"><strong>' + escHtml(cardLabel(card)) + '</strong><span>' + escHtml(card.phonetic || '—') + '</span><span>' + escHtml(card.translation || '—') + '</span></div>')
    .join('')

  const renderGroup = (group: { key: string; label: string; cards: FlashCard[] }, answer: boolean) => {
    // 单词带序号排两列；句子单独一列整行显示，避免长短句把两列网格撑乱。
    const wordCards = group.cards.filter(card => card.type !== 'sentence')
    const sentenceCards = group.cards.filter(card => card.type === 'sentence')
    const readingWords = wordCards.map((card, index) => answer
      ? '<div class="weekly-answer-item"><div class="weekly-answer__head"><span class="weekly-index">' + (index + 1) + '</span><strong>' + escHtml(cardLabel(card)) + '</strong></div><span>' + escHtml(card.phonetic || '—') + '</span><span>' + escHtml(card.translation || '—') + '</span></div>'
      : '<button type="button" class="weekly-word' + (selected.has(keyOf(card.word)) ? ' is-spelling' : '') + '" data-weekly-word="' + escHtml(card.word) + '" data-weekly-label="' + escHtml(cardLabel(card)) + '" data-weekly-phonetic="' + escHtml(card.phonetic || '—') + '" data-weekly-translation="' + escHtml(card.translation || '—') + '"><span class="weekly-index">' + (index + 1) + '</span>' + escHtml(cardLabel(card)) + '</button>').join('')
    const readingSentences = sentenceCards.map(card => answer
      ? '<div class="weekly-answer-item"><strong>' + escHtml(cardLabel(card)) + '</strong><span>' + escHtml(card.phonetic || '—') + '</span><span>' + escHtml(card.translation || '—') + '</span></div>'
      : '<button type="button" class="weekly-word weekly-word--sentence' + (selected.has(keyOf(card.word)) ? ' is-spelling' : '') + '" data-weekly-word="' + escHtml(card.word) + '" data-weekly-label="' + escHtml(cardLabel(card)) + '" data-weekly-phonetic="' + escHtml(card.phonetic || '—') + '" data-weekly-translation="' + escHtml(card.translation || '—') + '">' + escHtml(cardLabel(card)) + '</button>').join('')
    const reading = '<div class="weekly-reading-words' + (answer ? ' weekly-answer' : '') + '">' + readingWords + '</div>' + (readingSentences ? '<div class="weekly-sentences' + (answer ? ' weekly-answer' : '') + '">' + readingSentences + '</div>' : '')
    const spelling = answer
      ? renderAnswers(group, true)
      : group.cards.filter(card => selected.has(keyOf(card.word)))
        .map(card => '<div class="weekly-spelling-item">' + escHtml(cardLabel(card)) + '</div>').join('')
    return '<section class="weekly-group" data-weekly-group="' + escHtml(group.key) + '">' +
      '<h2 class="weekly-group__title">' + escHtml(group.label) + '</h2>' +
      '<div class="weekly-module"><h3 class="weekly-module__title">会读</h3>' + reading + '</div>' +
      '<div class="weekly-module"><h3 class="weekly-module__title">学习拼写</h3><div class="weekly-spelling-list' + (answer ? ' weekly-answer' : '') + '" data-weekly-spelling-list>' + spelling + (spelling ? '' : '<span class="weekly-spelling-empty">点击上面的单词加入拼写练习</span>') + '</div></div>' +
      '</section>'
  }

  const weeks: { week: number; groups: typeof groups }[] = []
  for (const group of groups) {
    const match = /^week-(\d+)-/.exec(group.key)
    const week = Number(match?.[1] || 1)
    let current = weeks.find(item => item.week === week)
    if (!current) {
      current = { week, groups: [] }
      weeks.push(current)
    }
    current.groups.push(group)
  }

  const renderWeek = (week: { week: number; groups: typeof groups }, answer: boolean) =>
    '<section class="weekly-week" style="--weekly-frequency:' + frequency + '">' +
    week.groups.map(group => renderGroup(group, answer)).join('') + '</section>'

  const renderPage = (pageWeeks: typeof weeks, answer: boolean) =>
    '<section class="weekly-page ' + (answer ? 'weekly-answer' : 'weekly-question') + '"><div class="weekly-plan">' +
    pageWeeks.map(week => renderWeek(week, answer)).join('') + '</div></section>'

  // 每页保留完整周行，避免同一周被拆到两页。
  const pageWeeks: typeof weeks[] = []
  for (let i = 0; i < weeks.length; i += 3) pageWeeks.push(weeks.slice(i, i + 3))
  if (pageWeeks.length === 0) pageWeeks.push([])
  const pages = pageWeeks.map(page => renderPage(page, false) + renderPage(page, true)).join('')
  const printId = options.printId ?? ''
  const selectedJson = JSON.stringify([...selected]).replace(/</g, '\\u003c')
  const dynamicScript = `(function(){
    var root=document;
    var printId=Number(document.documentElement.dataset.printId);
    var selected=new Set(${selectedJson});
    function key(value){return String(value||'').trim().replace(/\\s+/g,' ').toLowerCase();}
    function sync(){
      root.querySelectorAll('.weekly-question [data-weekly-group]').forEach(function(group){
        var words=[];
        group.querySelectorAll('.weekly-word.is-spelling').forEach(function(button){words.push({key:button.getAttribute('data-weekly-word')||'',label:button.getAttribute('data-weekly-label')||''});});
        var list=group.querySelector('[data-weekly-spelling-list]');
        if(!list)return;
        list.innerHTML='';
        if(words.length===0)list.innerHTML='<span class="weekly-spelling-empty">点击上面的单词加入拼写练习</span>';
        words.forEach(function(word){var item=document.createElement('div');item.className='weekly-spelling-item';item.textContent=word.label;list.appendChild(item);});
        var answerGroup=Array.from(root.querySelectorAll('.weekly-answer [data-weekly-group]')).find(function(item){return item.getAttribute('data-weekly-group')===group.getAttribute('data-weekly-group');});
        var answerList=answerGroup&&answerGroup.querySelector('[data-weekly-spelling-list]');
        if(!answerList)return;
        answerList.innerHTML='';
        words.forEach(function(word){
          var source=Array.from(group.querySelectorAll('.weekly-word')).find(function(button){return (button.getAttribute('data-weekly-word')||'')===word.key;});
          if(!source)return;
          var answer=document.createElement('div');answer.className='weekly-answer-item';
          answer.innerHTML='<strong>'+word.label.replace(/&/g,'&amp;').replace(/</g,'&lt;')+'</strong><span>'+String(source.getAttribute('data-weekly-phonetic')||'—').replace(/&/g,'&amp;').replace(/</g,'&lt;')+'</span><span>'+String(source.getAttribute('data-weekly-translation')||'—').replace(/&/g,'&amp;').replace(/</g,'&lt;')+'</span>';
          answerList.appendChild(answer);
        });
      });
    }
    root.addEventListener('click',function(event){
      var button=event.target&&event.target.closest?event.target.closest('.weekly-word'):null;
      if(!button)return;
      var word=button.getAttribute('data-weekly-word')||'';var k=key(word);
      if(selected.has(k)){selected.delete(k);button.classList.remove('is-spelling');}else{selected.add(k);button.classList.add('is-spelling');}
      sync();
    });
    var apply=root.getElementById('weekly-apply');
    if(apply)apply.addEventListener('click',function(){
      var frequency=Number(root.getElementById('weekly-frequency').value)||3;
      var words=Number(root.getElementById('weekly-words-per-day').value)||15;
      try{if(window.opener&&window.opener.__updateWeeklyPrint)window.opener.__updateWeeklyPrint(printId,frequency,words,[...selected]);}catch(_){}
    });
    sync();
  }());`
  return '<!DOCTYPE html><html lang="zh-CN" data-print-id="' + escHtml(printId) + '"><head><meta charset="UTF-8"><title>' + escHtml(title) + '</title><style>' + AB_PRINT_CSS + '</style></head><body>' +
    '<div id="ab-controls"><button type="button" onclick="window.print()">打印</button><button type="button" onclick="window.opener && window.opener.__switchPrintMode && window.opener.__switchPrintMode(Number(document.documentElement.dataset.printId), \'ab\')">普通 A/B 模式</button><button type="button" class="active">周计划 A/B</button><label>每周次数 <input id="weekly-frequency" type="number" min="1" max="7" value="' + frequency + '"></label><label>每天词数 <input id="weekly-words-per-day" type="number" min="1" max="100" value="' + wordsPerDay + '"></label><button type="button" id="weekly-apply">重新分组</button></div><main id="ab-pages">' + pages + '</main><script>' + dynamicScript + '</script></body></html>'
}

/** 把 A/B 双页打印稿渲进已打开的打印窗口。 */
export function renderABPrintInto(win: CardWindow, cards: FlashCard[], options: ABPrintOptions = {}): void {
  win.render(buildABPrintHtml(cards, options))
}

// ── 先开页、后填内容 ─────────────────────────────────────────────────────

/** 加载页上进度那行字的 id，后面要按 id 改文案 */
const BOOT_PROGRESS_ID = 'boot-progress'

/** 加载页 / 失败页的样式，配色跟卡片页顶部那条控制栏一致 */
const BOOT_CSS = [
  '* { margin: 0; padding: 0; box-sizing: border-box; }',
  'body {',
  '  min-height: 100vh; padding: 24px; background: #2c3e50; color: #ecf0f1;',
  '  font-family: sans-serif; display: flex; align-items: center; justify-content: center;',
  '}',
  '.boot { max-width: 420px; text-align: center; }',
  '.boot__spin {',
  '  width: 34px; height: 34px; margin: 0 auto 18px; border-radius: 50%;',
  '  border: 3px solid rgba(255,255,255,.22); border-top-color: #f39c12;',
  '  animation: boot-spin .8s linear infinite;',
  '}',
  '@keyframes boot-spin { to { transform: rotate(360deg); } }',
  '.boot__title { font-size: 17px; font-weight: bold; color: #f39c12; }',
  '.boot__name { margin-top: 6px; font-size: 13px; color: #bdc3c7; }',
  '.boot__progress { margin-top: 14px; font-size: 13px; }',
  '.boot__hint { margin-top: 12px; font-size: 12px; line-height: 1.6; color: #95a5a6; }',
  '.boot--error .boot__title { color: #e74c3c; }',
].join('\n')

function bootShell(title: string, inner: string[]): string {
  return [
    '<!DOCTYPE html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="UTF-8">',
    '<title>' + escHtml(title) + '</title>',
    '<style>',
    BOOT_CSS,
    '</style>',
    '</head>',
    '<body>',
    ...inner,
    '</body>',
    '</html>',
  ].join('\n')
}

function bootHtml(title: string): string {
  return bootShell(title, [
    '<div class="boot">',
    '<div class="boot__spin"></div>',
    '<p class="boot__title">正在生成单词卡</p>',
    '<p class="boot__name">' + escHtml(title) + '</p>',
    '<p class="boot__progress" id="' + BOOT_PROGRESS_ID + '">正在读取本地词典缓存...</p>',
    '<p class="boot__hint">没查过的词要现抓音标和释义，词多时会慢一点。抓完这一页会自动变成卡片，不用刷新。</p>',
    '</div>',
  ])
}

function bootErrorHtml(title: string, message: string): string {
  return bootShell(title, [
    '<div class="boot boot--error">',
    '<p class="boot__title">卡片生成失败</p>',
    '<p class="boot__hint">' + escHtml(message) + '</p>',
    '</div>',
  ])
}

/** 已经开出来的卡片标签页：内容先是进度，等释义查完再换成卡片 */
export interface CardWindow {
  /** 用户是不是已经把这个标签页关掉了 */
  readonly closed: boolean
  /** 刷新加载页上的进度文案 */
  progress(done: number, total: number): void
  /** 换成正式卡片内容 */
  render(html: string): void
  /** 换成一句失败提示 */
  fail(message: string): void
  /** 当前的滚动位置，重渲之后好还原 */
  scrollY(): number
  /** 重渲完滚回原来的位置 */
  scrollTo(top: number): void
}

function writeDoc(win: Window, html: string): void {
  win.document.open()
  win.document.write(html)
  win.document.close()
}

/**
 * 立刻开一个标签页显示进度，等释义查完再把内容替换成卡片。
 * 必须在点击事件里同步调用：先 await 再 open 会被浏览器当成弹窗拦掉。
 * 被拦时返回 null。
 */
export function openCardWindow(title: string): CardWindow | null {
  const win = window.open('/print.html', '_blank')
  if (!win) return null
  writeDoc(win, bootHtml(title))
  return {
    get closed() { return win.closed },
    progress(done: number, total: number) {
      if (win.closed) return
      const el = win.document.getElementById(BOOT_PROGRESS_ID)
      if (!el) return
      el.textContent = total > 0
        ? '正在补音标和释义 ' + done + ' / ' + total + '...'
        : '正在读取本地词典缓存...'
    },
    render(html: string) {
      if (win.closed) return
      const id = printIdFromHtml(html)
      if (id !== null) {
        savePrintHtml(id, html)
        if (win.location.pathname !== '/print.html' || win.location.search !== '?printId=' + id) {
          win.location.replace('/print.html?printId=' + id)
          return
        }
      }
      writeDoc(win, html)
    },
    fail(message: string) { if (!win.closed) writeDoc(win, bootErrorHtml(title, message)) },
    scrollY() { return win.closed ? 0 : (win.scrollY || 0) },
    scrollTo(top: number) { if (!win.closed) win.scrollTo(0, Math.max(0, top)) },
  }
}
// ── 打印页里的删除按钮（✕）──────────────────────────────────────────────────

/** 打印页点 ✕ 时把当前控制栏设置回传给主窗口，重渲时沿用，避免字号 / 模式被重置 */
export interface PrintControls {
  wordFontSize?: number
  sentenceFontSize?: number
  translationFontSize?: number
  previewScale?: number
  hiddenLetters?: number
  showPinyin?: boolean
  mode?: 'normal' | 'exam'
}

/** 主窗口处理「把这个词从本次打印里删掉」的回调，true = 已重新渲染 */
export type RemoveCardHandler = (printId: number, word: string, controls: PrintControls) => boolean
type ABPrintHandler = (printId: number, sentencePrompt: string, cols: number, fonts?: { aFontSize?: number; bFontSize?: number }) => boolean
type PrintModeHandler = (printId: number, mode: 'card' | 'ab' | 'weekly') => boolean
type WeeklyPrintHandler = (printId: number, frequency: number, wordsPerDay: number, selectedSpelling: string[]) => boolean
type RandomPrintGroupHandler = (
  printId: number,
  groupKey: string,
  fonts?: { aFontSize?: number; bFontSize?: number },
) => boolean

interface PrintSession {
  cards: FlashCard[]
  options: FlashcardOptions
  win: CardWindow
  sentencePrompt?: 'sentence' | 'translate'
}

function printIdFromHtml(html: string): number | null {
  const match = /data-print-id="(\d+)"/.exec(html)
  if (!match) return null
  const id = Number(match[1])
  return Number.isFinite(id) ? id : null
}

function savePrintHtml(id: number, html: string): void {
  try { window.localStorage.setItem('english-study-print-' + id, html) } catch { /* 存储不可用时仍可正常打印 */ }
}

let printSeq = 0
let removeHandlerInstalled = false
const printSessions = new Map<number, PrintSession>()

/**
 * 打印页里的 ✕：把这一张卡摘掉，只影响这个窗口的这次打印；
 * 学习状态、开始学习、打印留档都不动（留档用的是用户最初选中的列表）。
 */
const REMOVE_CARD_SCRIPT = [
  '(function () {',
  "  var area = document.getElementById('print-area');",
  '  if (!area) return;',
  '  function readControls() {',
  '    function num(id, fallback) {',
  '      var el = document.getElementById(id);',
  '      var value = Number(el && el.value);',
  '      return Number.isFinite(value) ? value : fallback;',
  '    }',
  '    function checked(id, fallback) {',
  '      var el = document.getElementById(id);',
  '      return el && typeof el.checked === "boolean" ? el.checked : fallback;',
  '    }',
  "    var active = document.querySelector('.mode-switch button.active');",
  '    return {',
  "      wordFontSize: num('word-font-size', 96),",
  "      sentenceFontSize: num('sentence-font-size', 52),",
  "      translationFontSize: num('translation-font-size', 54),",
  "      previewScale: num('preview-scale', 35),",
  "      hiddenLetters: num('hidden-letter-count', 0),",
  "      showPinyin: checked('show-pinyin', true),",
  "      mode: active && active.getAttribute('data-mode') === 'exam' ? 'exam' : 'normal'",
  '    };',
  '  }',
  '  // 主窗口不可用（被关掉 / 跨页 / 老版本）时就地清空这一张，保证点了一定能删掉',
  '  function hideInPlace(word) {',
  "    var cards = document.querySelectorAll('.card');",
  '    for (var i = 0; i < cards.length; i++) {',
  "      if (cards[i].getAttribute('data-word') === word) {",
  "        cards[i].className = 'card empty';",
  "        cards[i].textContent = '';",
  '      }',
  '    }',
  '  }',
  "  area.addEventListener('click', function (event) {",
  '    var target = event.target;',
  "    var btn = target && target.closest ? target.closest('.card-remove') : null;",
  '    if (!btn) return;',
  "    var card = btn.closest('.card');",
  "    var word = card ? card.getAttribute('data-word') : '';",
  '    if (!word) return;',
  "    var id = Number(document.documentElement.getAttribute('data-print-id'));",
  '    var controls = readControls();',
  '    var removed = false;',
  '    try {',
  '      if (window.opener && window.opener.__removePrintCard) {',
  '        removed = !!window.opener.__removePrintCard(id, word, controls);',
  '      }',
  '    } catch (err) { removed = false; }',
  '    if (!removed) hideInPlace(word);',
  '  });',
  '}());',
].join('\n')

/** 删词回调只挂一次：按会话 id 找到这次打印，过滤掉这个词后整页重渲 */
function installRemoveCardHandler(): void {
  if (removeHandlerInstalled) return
  removeHandlerInstalled = true
  const opener = window as Window & {
    __removePrintCard?: RemoveCardHandler
    __switchPrintMode?: PrintModeHandler
    __updateWeeklyPrint?: WeeklyPrintHandler
    __updateABPrint?: ABPrintHandler
    __randomPrintGroup?: RandomPrintGroupHandler
  }
  opener.__updateABPrint = (printId, sentencePrompt, cols, fonts): boolean => {
    const session = printSessions.get(printId)
    if (!session || session.win.closed) return false
    session.sentencePrompt = sentencePrompt === 'translate' ? 'translate' : 'sentence'
    session.options = { ...session.options, cols: cols === 1 ? 1 : 2 }
    const top = session.win.scrollY()
    session.win.render(buildABPrintHtml(session.cards, {
      title: session.options.title,
      sentencePrompt: session.sentencePrompt,
      cols: session.options.cols === 1 ? 1 : 2,
      printId,
      aFontSize: fonts?.aFontSize,
      bFontSize: fonts?.bFontSize,
    }))
    session.win.scrollTo(top)
    return true
  }
  opener.__removePrintCard = (printId: number, word: string, controls: PrintControls): boolean => {
    const session = printSessions.get(printId)
    if (!session || session.win.closed) return false
    const key = keyOf(word)
    const remaining = session.cards.filter(card => keyOf(card.word) !== key)
    if (remaining.length === session.cards.length) return false
    session.cards = remaining
    const top = session.win.scrollY()
    session.win.render(buildFlashcardsHtml(remaining, { ...session.options, ...controls, printId }))
    session.win.scrollTo(top)
    return true
  }
  opener.__switchPrintMode = (printId: number, mode: 'card' | 'ab' | 'weekly'): boolean => {
    const session = printSessions.get(printId)
    if (!session || session.win.closed) return false
    const top = session.win.scrollY()
    if (mode === 'card') session.win.render(buildFlashcardsHtml(session.cards, { ...session.options, printId }))
    else if (mode === 'weekly') session.win.render(buildWeeklyABPrintHtml(session.cards, { title: session.options.title, printId }))
    else session.win.render(buildABPrintHtml(session.cards, { title: session.options.title, sentencePrompt: session.sentencePrompt, cols: session.options.cols === 1 ? 1 : 2, printId }))
    session.win.scrollTo(top)
    return true
  }
  opener.__updateWeeklyPrint = (
    printId: number,
    frequency: number,
    wordsPerDay: number,
    selectedSpelling: string[],
  ): boolean => {
    const session = printSessions.get(printId)
    if (!session || session.win.closed) return false
    const top = session.win.scrollY()
    session.win.render(buildWeeklyABPrintHtml(session.cards, {
      title: session.options.title,
      printId,
      frequency,
      wordsPerDay,
      selectedSpelling,
    }))
    session.win.scrollTo(top)
    return true
  }
  opener.__randomPrintGroup = (
    printId: number,
    groupKey: string,
    fonts?: { aFontSize?: number; bFontSize?: number },
  ): boolean => {
    const session = printSessions.get(printId)
    if (!session || session.win.closed) return false
    const group = session.cards.filter(card => (card.groupKey || '__default__') === groupKey)
    if (group.length < 2) return true
    const words = group.filter(card => card.type !== 'sentence').sort(() => Math.random() - 0.5)
    const sentences = group.filter(card => card.type === 'sentence').sort(() => Math.random() - 0.5)
    let wordCursor = 0
    let sentenceCursor = 0
    session.cards = session.cards.map(card => {
      if ((card.groupKey || '__default__') !== groupKey) return card
      return card.type === 'sentence' ? sentences[sentenceCursor++] : words[wordCursor++]
    })
    const top = session.win.scrollY()
    session.win.render(buildABPrintHtml(session.cards, {
      title: session.options.title,
      sentencePrompt: session.sentencePrompt,
      cols: session.options.cols === 1 ? 1 : 2,
      printId,
      aFontSize: fonts?.aFontSize,
      bFontSize: fonts?.bFontSize,
    }))
    session.win.scrollTo(top)
    return true
  }
}

/**
 * 把卡片渲进打印窗口并登记一个会话，打印页里的 ✕ 才能回来删词。
 * 删除只作用于这个窗口的这次打印，学习状态与留档都不受影响。
 */
export function renderCardsInto(win: CardWindow, cards: FlashCard[], options: FlashcardOptions = {}): void {
  const printId = ++printSeq
  // 顺手清掉已经关掉的窗口，会话不累积
  for (const [id, session] of printSessions) {
    if (session.win.closed) printSessions.delete(id)
  }
  printSessions.set(printId, { cards, options, win })
  installRemoveCardHandler()
  win.render(buildFlashcardsHtml(cards, { ...options, printId }))
}

/** 打印落地页默认显示 A/B 模式，并可在页面内切换到原有卡片模式。 */
export function renderPrintLandingInto(
  win: CardWindow,
  cards: FlashCard[],
  options: FlashcardOptions = {},
  sentencePrompt: 'sentence' | 'translate' = 'sentence',
  initialMode: 'card' | 'ab' | 'weekly' = 'weekly',
): void {
  const printId = ++printSeq
  for (const [id, session] of printSessions) {
    if (session.win.closed) printSessions.delete(id)
  }
  printSessions.set(printId, { cards: cards.slice(), options, win, sentencePrompt })
  installRemoveCardHandler()
  if (initialMode === 'card') win.render(buildFlashcardsHtml(cards, { ...options, printId }))
  else if (initialMode === 'weekly') win.render(buildWeeklyABPrintHtml(cards, { title: options.title, printId }))
  else win.render(buildABPrintHtml(cards, { title: options.title, sentencePrompt, cols: options.cols === 1 ? 1 : 2, printId }))
}
