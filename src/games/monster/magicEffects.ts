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

/** 随机抽一个魔法特效；传了上一次的 id 时会避开它，连续两次不重样（只有一种时除外） */
export function pickMagicEffect(previousId?: string): MagicEffectDef {
  if (MAGIC_EFFECTS.length <= 1) return MAGIC_EFFECTS[0]
  const pool = MAGIC_EFFECTS.filter(effect => effect.id !== previousId)
  return pool[Math.floor(Math.random() * pool.length)]
}
