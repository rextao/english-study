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
  create(): PixelAttackFx
}

/** 魔法特效图库：randomPickMagicEffect 从这里随机挑 */
export const MAGIC_EFFECTS: MagicEffectDef[] = [
  { id: 'missile', label: '魔法飞弹', create: () => new MagicMissileFx() },
  { id: 'ice-lance', label: '冰枪', create: () => new IceLanceFx() },
  { id: 'lightning-call', label: '闪电召唤', create: () => new LightningCallFx() },
  { id: 'nuke', label: '核爆', create: () => new NukeFx() },
  { id: 'star-fall', label: '星落', create: () => new StarFallFx() },
  { id: 'shadow-tendrils', label: '暗影触须', create: () => new ShadowTendrilsFx() },
]

/** 随机抽一个魔法特效；传了上一次的 id 时会避开它，连续两次不重样（只有一种时除外） */
export function pickMagicEffect(previousId?: string): MagicEffectDef {
  if (MAGIC_EFFECTS.length <= 1) return MAGIC_EFFECTS[0]
  const pool = MAGIC_EFFECTS.filter(effect => effect.id !== previousId)
  return pool[Math.floor(Math.random() * pool.length)]
}
