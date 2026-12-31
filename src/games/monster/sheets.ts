/**
 * 怪兽图库与轮换：normal 模式的单词打怪兽和背词页左上角的小怪兽共用这一份。
 * 按列表顺序轮流出场（每次进页面 / 再玩一次都换下一只），全部轮完从头再开始。
 */

import monster1Url from './images/monster1.png'
import monster2Url from './images/monster2.png'
import monster3Url from './images/monster3.png'
import monster4Url from './images/monster4.png'
import monster5Url from './images/monster5.png'
import monster6Url from './images/monster6.png'
import monster7Url from './images/monster7-cutout.png'

/** 一张怪兽精灵图的规格：横排若干格状态图，本体在格内上下方向有留白 */
export interface MonsterSheet {
  url: string
  sheetW: number
  sheetH: number
  /** 四格状态共用的本体竖直带（源图像素）：渲染时只保留这段，裁掉格内上下空白 */
  artTopY: number
  artBottomY: number
  /** 各状态帧在源图里的横向范围（像素），从左到右对应 MOOD_* 四种状态 */
  frames: { fromX: number; toX: number }[]
}

/**
 * 怪兽图库：按列表顺序轮流出场（刷新页面 / 再玩一次都换下一只）。加新图只要往这儿加一条，
 * 按源图像素量好四帧本体的横向范围（fromX / toX）与共用的竖直带即可。
 * monster1.png 的四格并不等宽，逐帧量范围才不会把下一格的脚带进来。
 * monster2–7 都是 2608×912 的 2x 图，但每只的作画位置 / 体型不一样，
 * 套用同一组帧范围会裁掉耳朵或脚，所以每张都按透明像素单独量过。
 * 底部 746–878 那条是图上的 AI 水印，不属于本体，竖直带一律避开。
 * monster7 用的是抠掉白色棋盘底后的 images/monster7-cutout.png。
 */
export const MONSTER_SHEETS: MonsterSheet[] = [
  {
    url: monster1Url,
    sheetW: 1774,
    sheetH: 887,
    artTopY: 218,
    artBottomY: 682,
    frames: [
      { fromX: 28, toX: 399 },
      { fromX: 426, toX: 828 },
      { fromX: 859, toX: 1298 },
      { fromX: 1301, toX: 1759 },
    ],
  },
  {
    url: monster2Url,
    sheetW: 2608,
    sheetH: 912,
    artTopY: 78,
    artBottomY: 614,
    frames: [
      { fromX: 33, toX: 669 },
      { fromX: 697, toX: 1278 },
      { fromX: 1337, toX: 1860 },
      { fromX: 1894, toX: 2575 },
    ],
  },
  {
    url: monster3Url,
    sheetW: 2608,
    sheetH: 912,
    artTopY: 37,
    artBottomY: 661,
    frames: [
      { fromX: 34, toX: 575 },
      { fromX: 659, toX: 1270 },
      { fromX: 1354, toX: 1867 },
      { fromX: 1953, toX: 2587 },
    ],
  },
  {
    url: monster4Url,
    sheetW: 2608,
    sheetH: 912,
    artTopY: 20,
    artBottomY: 623,
    frames: [
      { fromX: 13, toX: 623 },
      { fromX: 691, toX: 1276 },
      { fromX: 1346, toX: 1917 },
      { fromX: 1978, toX: 2587 },
    ],
  },
  {
    url: monster5Url,
    sheetW: 2608,
    sheetH: 912,
    artTopY: 117,
    artBottomY: 633,
    frames: [
      { fromX: 27, toX: 625 },
      { fromX: 707, toX: 1272 },
      { fromX: 1349, toX: 1849 },
      { fromX: 1916, toX: 2576 },
    ],
  },
  {
    url: monster6Url,
    sheetW: 2608,
    sheetH: 912,
    artTopY: 48,
    artBottomY: 602,
    frames: [
      { fromX: 44, toX: 587 },
      { fromX: 712, toX: 1224 },
      { fromX: 1358, toX: 1921 },
      { fromX: 1983, toX: 2580 },
    ],
  },
  {
    url: monster7Url,
    sheetW: 2608,
    sheetH: 912,
    artTopY: 54,
    artBottomY: 600,
    frames: [
      { fromX: 78, toX: 612 },
      { fromX: 704, toX: 1265 },
      { fromX: 1369, toX: 1882 },
      { fromX: 1989, toX: 2574 },
    ],
  },
]

/**
 * 怪兽轮换：不再纯随机——按列表顺序一只轮一只，
 * 刷新页面进来换下一只，点「再玩一次」也换下一只，
 * 开始页预览的那只就是等会儿要打的，不会进了游戏变脸。
 */
const MONSTER_TURN_KEY = 'es-monster-turn'
/** 当次页面加载里缓存轮到哪只，防止重复前进 */
let turnIndexCache: number | null = null

function readStoredTurn(): number {
  if (turnIndexCache !== null) return turnIndexCache
  const stored = Number(localStorage.getItem(MONSTER_TURN_KEY))
  return Number.isFinite(stored) && stored >= 0 ? stored : -1
}

/** 写入本轮轮次并返回它，顺带带回索引，省得外面再判一次 null */
function writeStoredTurn(index: number): number {
  turnIndexCache = index
  try {
    localStorage.setItem(MONSTER_TURN_KEY, String(index))
  } catch {
    // 无痕 / 隐私模式存不进：本轮内照常轮换，下次进来从第一只重新数
  }
  return index
}

/** 本轮该出哪只怪兽：每次进页面（含刷新）前进一格，轮完从头再开始 */
export function currentMonsterSheet(): MonsterSheet {
  if (turnIndexCache === null) {
    return MONSTER_SHEETS[writeStoredTurn((readStoredTurn() + 1) % MONSTER_SHEETS.length)]
  }
  return MONSTER_SHEETS[turnIndexCache]
}

/** 重新开局时前进一格：连着玩也会换下一只，不会盯着同一只打 */
export function nextMonsterSheet(): MonsterSheet {
  return MONSTER_SHEETS[writeStoredTurn((readStoredTurn() + 1) % MONSTER_SHEETS.length)]
}
