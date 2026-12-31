/**
 * ReciteMonster — 背词页左上角的怪兽区域（调试面板的「怪兽模式」）。
 * 左上角划出一块固定的「战斗区域」：小怪兽在区域正中，魔法 / 闪电 / 伤害数字都以它为落点。
 * 指向性特效（飞弹 / 冰枪 / 闪电）从点击的「下一个」按钮处出发；范围型魔法从怪兽附近或天空展开。
 * 样式与 games/monster 常规模式的怪兽一致：同一份精灵图、同一套四帧状态裁剪；
 * 点「会」从 MAGIC_EFFECTS 里随机抽一种魔法特效（魔法飞弹 / 冰枪…，见 magicEffects.ts），
 * 点「不会」用闪电劈击；命中后小怪兽换成受击帧并抖动 / 闪红，同时飘出伤害数字。
 */

import { useEffect, useRef, useState } from 'react'
import { pickMagicEffect } from '../games/monster/magicEffects'
import type { PixelAttackFx } from '../games/monster/magicEffects'
import { nextMonsterSheet } from '../games/monster/sheets'
import hitUrl from '../games/monster/images/hit-fx.png'
import './ReciteMonster.css'

/** 左上角显示时的本体高度 */
const FACE_H = 120
/** 受击反馈时长（毫秒）：抖动 / 闪红与游戏里的 420ms 对齐，痛苦表情多留一会 */
const HIT_MS = 480
/** 命中爆点图播完就收掉 */
const FX_MS = 620
/** 每次攻击造成的伤害（与常规模式一次配对相同） */
const HIT_DAMAGE = 100
/** 背词页小怪兽的血量：5 下打空，和常规模式一样按血量切四格状态 */
const HP_MAX = HIT_DAMAGE * 5
/** 残血阈值：血量不高于 40% 时切到「残血虚弱」 */
const WEAK_RATIO = 0.4
/** 战败后躺一会儿再换下一只怪兽满血登场（毫秒） */
const REVIVE_MS = 1200
/** 精灵图从左到右四格状态：满血待机 / 受击痛苦 / 残血虚弱 / 最后关头（战败） */
const MOOD_IDLE = 0
const MOOD_HIT = 1
const MOOD_WEAK = 2
const MOOD_DEFEATED = 3
/** 像素特效每个像素占 2 个 CSS 像素，画面更舒展 */
const FX_SCALE = 2
/** 命中点在区域里的纵向位置：和小怪兽身体中心对齐 */
const TARGET_RATIO = 0.5
export interface AttackOrigin {
  x: number
  y: number
}

/** 攻击方式：magic = 随机魔法（点「会」，从 MAGIC_EFFECTS 里随机抽），bolt = 闪电劈击（点「不会」） */
export type AttackKind = 'magic' | 'bolt'

interface ReciteMonsterProps {
  /** 每次 +1 触发一次攻击；0 表示还没攻击过 */
  attackSeq: number
  /** 指向性特效（飞弹 / 冰枪 / 闪电）的出发点（视口坐标），一般是「下一个」按钮中心；不传则从怪兽区域出发 */
  attackOrigin?: AttackOrigin | null
  /** 攻击特效类型，默认是随机魔法 */
  attackKind?: AttackKind
}

export function ReciteMonster({ attackSeq, attackOrigin, attackKind = 'magic' }: ReciteMonsterProps) {
  // 每次进页面按轮换顺序换下一只，7 只轮完从头再开始（和 games/monster 共用同一套图库与轮换）
  // 每次进页面按轮换顺序换下一只，7 只轮完从头再开始（和 games/monster 共用同一套图库与轮换）；
  // 战败后换下一只重新登场，所以用 state 存图库
  const [sheet, setSheet] = useState(nextMonsterSheet)
  // 当前显示哪一格状态（0 满血待机 / 1 受击痛苦 / 2 残血虚弱 / 3 战败），和 games/monster 的四格一致
  const [mood, setMood] = useState(MOOD_IDLE)
  // 当前剩余血量，只用来决定切哪一格状态
  const hpRef = useRef(HP_MAX)
  const [hit, setHit] = useState(false)
  const [fx, setFx] = useState(false)
  // 闪电劈击的折线路径（区域坐标）；null 表示没有闪电
  const [bolt, setBolt] = useState<{ key: number; d: string } | null>(null)
  const arenaRef = useRef<HTMLDivElement | null>(null)
  const canvasRef = useRef<HTMLCanvasElement | null>(null)
  const dmgLayerRef = useRef<HTMLDivElement | null>(null)
  // 当前正在用的像素攻击特效（魔法飞弹 / 冰枪…）：按抽到的特效现建，共用同一块画布
  const fxRef = useRef<PixelAttackFx | null>(null)
  const fxIdRef = useRef('')
  // 上一次抽到的魔法 id：随机时避开它，连续两次不重样
  const lastMagicId = useRef<string | undefined>(undefined)
  const rafRef = useRef(0)
  const hitTimer = useRef(0)
  const fxTimer = useRef(0)
  const boltTimer = useRef(0)
  const moodTimer = useRef(0)
  const reviveTimer = useRef(0)

  useEffect(() => () => {
    window.cancelAnimationFrame(rafRef.current)
    fxRef.current?.reset()
  }, [])

  /** 怪兽区域的位置与目标点（视口坐标，特效画布铺满视口） */
  function arenaTarget() {
    const rect = arenaRef.current?.getBoundingClientRect()
    if (!rect || !rect.width || !rect.height) return null
    return {
      left: rect.left,
      top: rect.top,
      w: rect.width,
      h: rect.height,
      x: rect.left + rect.width / 2,
      y: rect.top + rect.height * TARGET_RATIO,
    }
  }

  /**
   * 命中反馈：受击帧 + 抖动 / 闪红 + 命中爆点，同时扣血并在受击表情播完后按血量切格子：
   * 血量见底 → 战败，等一会儿换下一只怪兽满血登场；血量不高于 40% → 残血虚弱；否则回满血待机。
   */
  function triggerHit() {
    setHit(true)
    setFx(true)
    setMood(MOOD_HIT)
    hpRef.current = Math.max(0, hpRef.current - HIT_DAMAGE)
    window.clearTimeout(hitTimer.current)
    window.clearTimeout(fxTimer.current)
    window.clearTimeout(moodTimer.current)
    window.clearTimeout(reviveTimer.current)
    hitTimer.current = window.setTimeout(() => setHit(false), HIT_MS)
    fxTimer.current = window.setTimeout(() => setFx(false), FX_MS)
    moodTimer.current = window.setTimeout(() => {
      const hp = hpRef.current
      if (hp <= 0) {
        setMood(MOOD_DEFEATED)
        reviveTimer.current = window.setTimeout(() => {
          hpRef.current = HP_MAX
          setSheet(nextMonsterSheet())
          setMood(MOOD_IDLE)
        }, REVIVE_MS)
        return
      }
      setMood(hp <= HP_MAX * WEAK_RATIO ? MOOD_WEAK : MOOD_IDLE)
    }, HIT_MS)
  }

  /** 命中点飘出红色伤害数字（坐标相对怪兽区域，和常规模式的伤害飘字一致） */
  function floatDamage(x: number, y: number, amount: number) {
    const layer = dmgLayerRef.current
    if (!layer) return
    const el = document.createElement('span')
    el.className = 'recite-monster__dmg'
    el.textContent = '-' + amount
    el.style.left = x + 'px'
    el.style.top = y + 'px'
    layer.appendChild(el)
    const remove = () => el.remove()
    el.addEventListener('animationend', remove, { once: true })
    // 兜底：动画被打断或系统没触发 animationend 时，到点也得清掉
    window.setTimeout(remove, 1200)
  }

  /**
   * 随机抽一种魔法特效发射，命中时再结算受击反馈；返回 false 表示不能播（调用方直接结算）。
   * 新增魔法只要往 MAGIC_EFFECTS 里加条目，这里不用改。
   */
  function fireMagic(): boolean {
    const canvas = canvasRef.current
    const arena = arenaTarget()
    if (!canvas || !arena) return false
    const def = pickMagicEffect(lastMagicId.current)
    lastMagicId.current = def.id
    let engine = fxRef.current
    if (!engine || fxIdRef.current !== def.id) {
      engine = def.create(FX_SCALE)
      engine.attach(canvas)
      fxRef.current = engine
      fxIdRef.current = def.id
    }
    engine.reset()
    engine.resize(window.innerWidth, window.innerHeight)
    // 指向性魔法从「下一个」按钮出发打向怪兽；没有按钮位置时从区域右下角出发
    const from = attackOrigin ?? { x: arena.left + arena.w - 14, y: arena.top + arena.h - 12 }
    const fired = engine.fire({
      x0: from.x,
      y0: from.y,
      x1: arena.x,
      y1: arena.y,
      damage: HIT_DAMAGE,
    })
    if (!fired) return false

    // 特效自己的时间轴：每帧推进，命中那一刻才触发受击
    window.cancelAnimationFrame(rafRef.current)
    let last = performance.now()
    const endAt = last + engine.duration * 1000 + 200
    const loop = (now: number) => {
      const dt = Math.min(0.05, Math.max(0, (now - last) / 1000))
      last = now
      for (const impact of engine.update(dt)) {
        triggerHit()
        floatDamage(impact.x, impact.y, impact.damage)
      }
      engine.render()
      if (now < endAt) {
        rafRef.current = window.requestAnimationFrame(loop)
      } else {
        engine.reset()
      }
    }
    rafRef.current = window.requestAnimationFrame(loop)
    return true
  }

  /** 闪电劈击：从区域顶部折线劈到区域正中的小怪兽身上，稍顿一下再结算受击 */
  function strikeBolt(): boolean {
    const arena = arenaTarget()
    if (!arena) return false
    const target = { x: arena.x, y: arena.y }
    // 闪电也从「下一个」按钮（或区域顶部）劈向怪兽
    const from = attackOrigin ?? { x: arena.left + arena.w * 0.62, y: arena.top + 4 }
    const dx = target.x - from.x
    const dy = target.y - from.y
    const length = Math.hypot(dx, dy) || 1
    const nx = -dy / length
    const ny = dx / length
    const steps = 4
    let d = 'M ' + from.x + ' ' + from.y
    for (let i = 1; i < steps; i += 1) {
      const t = i / steps
      const offset = (Math.random() - 0.5) * Math.min(70, length * 0.18)
      d += ' L ' + (from.x + dx * t + nx * offset) + ' ' + (from.y + dy * t + ny * offset)
    }
    d += ' L ' + target.x + ' ' + target.y
    setBolt({ key: attackSeq, d })
    window.clearTimeout(boltTimer.current)
    boltTimer.current = window.setTimeout(() => setBolt(null), 420)
    // 电弧先落下，再出现受击反馈和伤害数字
    window.clearTimeout(hitTimer.current)
    hitTimer.current = window.setTimeout(() => {
      triggerHit()
      floatDamage(target.x, target.y, HIT_DAMAGE)
    }, 110)
    return true
  }

  useEffect(() => {
    if (attackSeq <= 0) return
    const reduce = Boolean(window.matchMedia?.('(prefers-reduced-motion: reduce)').matches)
    if (attackKind === 'bolt') {
      if (reduce || !strikeBolt()) {
        const arena = arenaTarget()
        triggerHit()
        if (arena) floatDamage(arena.x, arena.y, HIT_DAMAGE)
      }
      return
    }
    if (reduce || !fireMagic()) {
      // 不能播特效时直接结算这一下，反馈不会丢
      const arena = arenaTarget()
      triggerHit()
      if (arena) floatDamage(arena.x, arena.y, HIT_DAMAGE)
    }
    // 只在攻击序号变化时发射；攻击类型是点击那一刻定好的
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attackSeq])

  useEffect(() => () => {
    window.clearTimeout(hitTimer.current)
    window.clearTimeout(fxTimer.current)
    window.clearTimeout(boltTimer.current)
    window.clearTimeout(moodTimer.current)
    window.clearTimeout(reviveTimer.current)
    window.cancelAnimationFrame(rafRef.current)
  }, [])

  const scale = FACE_H / (sheet.artBottomY - sheet.artTopY)
  // 四格状态图：满血待机 / 受击痛苦 / 残血虚弱 / 战败，和 games/monster 用同一组裁剪
  const frame = sheet.frames[mood] ?? sheet.frames[0]
  const faceW = Math.round((frame.toX - frame.fromX) * scale)

  return (
    <>
      <div ref={arenaRef} className="recite-arena" aria-hidden="true">
        <div className={'recite-monster' + (hit ? ' is-hit' : '')}>
          <div
            className={'recite-monster__face' + (hit ? ' is-flash' : '')}
            style={{
              width: faceW,
              height: FACE_H,
              backgroundImage: 'url(' + sheet.url + ')',
              backgroundSize: sheet.sheetW * scale + 'px ' + sheet.sheetH * scale + 'px',
              backgroundPosition: '-' + frame.fromX * scale + 'px -' + sheet.artTopY * scale + 'px',
            }}
          />
          {fx && <img className="recite-monster__fx" src={hitUrl} alt="" />}
        </div>
      </div>
      {/* 特效画布与伤害飘字层铺满视口：指向性魔法要从「下一个」按钮飞到左上角怪兽；不吃点击 */}
      <canvas ref={canvasRef} className="recite-monster__missile" aria-hidden="true" />
      {bolt && (
        <svg key={bolt.key} className="recite-monster__bolt" aria-hidden="true">
          <path className="recite-monster__bolt-glow" d={bolt.d} />
          <path className="recite-monster__bolt-core" d={bolt.d} />
        </svg>
      )}
      <div ref={dmgLayerRef} className="recite-monster__dmg-layer" aria-hidden="true" />
    </>
  )
}
