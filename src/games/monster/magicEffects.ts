/**
 * 魔法攻击特效注册表：点「会」后的攻击从这些魔法里随机抽一个。
 * 新增一种魔法只要实现 PixelAttackFx 接口（attach / resize / fire / update / render / reset + duration），
 * 再往 MAGIC_EFFECTS 里加一条即可。
 */

import { MagicMissileFx } from './magicMissile'
import type { MissileImpact, MissileLaunch } from './magicMissile'
import { IceLanceFx } from './iceLance'
import { LightningCallFx } from './lightningCall'
import { NukeFx } from './nuke'
import { StarFallFx } from './starFall'
import { ShadowTendrilsFx } from './shadowTendrils'

/** 所有像素攻击特效的统一接口（魔法飞弹 / 冰枪都实现它） */
export interface PixelAttackFx {
  /** 整段特效时长（秒），调用方按它决定动画循环何时结束 */
  readonly duration: number
  attach(canvas: HTMLCanvasElement): void
  resize(cssW: number, cssH: number): void
  /** 打出一发；画布没准备好时返回 false，调用方可直接结算伤害 */
  fire(launch: MissileLaunch): boolean
  /** 推进一帧，返回这一帧命中的目标 */
  update(dt: number): MissileImpact[]
  render(): void
  reset(): void
}

export interface MagicEffectDef {
  id: string
  label: string
  /** scale = 每个像素占多少 CSS 像素，默认 3；背词页怪兽区域更小时可传 2 */
  create(scale?: number): PixelAttackFx
}

/** 魔法特效图库：randomPickMagicEffect 从这里随机挑 */
export const MAGIC_EFFECTS: MagicEffectDef[] = [
  { id: 'missile', label: '魔法飞弹', create: scale => new MagicMissileFx(scale) },
  { id: 'ice-lance', label: '冰枪', create: scale => new IceLanceFx(scale) },
  { id: 'lightning-call', label: '闪电召唤', create: scale => new LightningCallFx(scale) },
  { id: 'nuke', label: '核爆', create: scale => new NukeFx(scale) },
  { id: 'star-fall', label: '星落', create: scale => new StarFallFx(scale) },
  { id: 'shadow-tendrils', label: '暗影触须', create: scale => new ShadowTendrilsFx(scale) },
]

/** 洗牌牌堆：一轮里每种魔法各出一次，顺序随机；一轮抽完再重新洗牌开下一轮 */
let magicBag: MagicEffectDef[] = []
/** 上一次抽到的魔法 id：新一轮先手避开它，两轮交界也不连续重复 */
let lastMagicId: string | undefined

function refillMagicBag() {
  const pool = [...MAGIC_EFFECTS]
  for (let i = pool.length - 1; i > 0; i -= 1) {
    const j = Math.floor(Math.random() * (i + 1))
    ;[pool[i], pool[j]] = [pool[j], pool[i]]
  }
  // 新一轮的第一个不能和上一轮最后一个相同（只有一种时除外）
  if (pool.length > 1 && pool[0].id === lastMagicId) {
    const swap = 1 + Math.floor(Math.random() * (pool.length - 1))
    ;[pool[0], pool[swap]] = [pool[swap], pool[0]]
  }
  magicBag = pool
}

/** 随机抽一个魔法特效：一轮内把所有魔法各抽一次（随机顺序），抽完自动开下一轮 */
export function pickMagicEffect(previousId?: string): MagicEffectDef {
  if (MAGIC_EFFECTS.length <= 1) return MAGIC_EFFECTS[0]
  if (previousId && lastMagicId === undefined) lastMagicId = previousId
  if (magicBag.length === 0) refillMagicBag()
  const picked = magicBag.shift() as MagicEffectDef
  lastMagicId = picked.id
  return picked
}
