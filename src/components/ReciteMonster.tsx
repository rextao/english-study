/**
 * ReciteMonster — 背词页左上角的小怪兽（调试面板的「怪兽模式」）。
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
export interface AttackOrigin {
  x: number
  y: number
}

/** 攻击方式：magic = 随机魔法（点「会」，从 MAGIC_EFFECTS 里随机抽），bolt = 闪电劈击（点「不会」） */
export type AttackKind = 'magic' | 'bolt'

interface ReciteMonsterProps {
  /** 每次 +1 触发一次攻击；0 表示还没攻击过 */
  attackSeq: number
  /** 飞弹 / 闪电出发的位置（视口坐标）；不传就从画面正中间打出 */
  attackOrigin?: AttackOrigin | null
  /** 攻击特效类型，默认是随机魔法 */
  attackKind?: AttackKind
}

export function ReciteMonster({ attackSeq, attackOrigin, attackKind = 'magic' }: ReciteMonsterProps) {
  // 每次进页面按轮换顺序换下一只，7 只轮完从头再开始（和 games/monster 共用同一套图库与轮换）
  const [sheet] = useState(nextMonsterSheet)
  const [hit, setHit] = useState(false)
  const [fx, setFx] = useState(false)
  // 闪电劈击的折线路径（视口坐标）；null 表示没有闪电
  const [bolt, setBolt] = useState<{ key: number; d: string } | null>(null)
  const monsterRef = useRef<HTMLDivElement | null>(null)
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

  // 特效画布铺满视口：窗口变化时按新尺寸重建当前特效的缓冲
  useEffect(() => {
    const resize = () => fxRef.current?.resize(window.innerWidth, window.innerHeight)
    window.addEventListener('resize', resize)
    return () => {
      window.removeEventListener('resize', resize)
      window.cancelAnimationFrame(rafRef.current)
      fxRef.current?.reset()
    }
  }, [])

  /** 命中反馈：受击帧 + 抖动 / 闪红 + 命中爆点 */
  function triggerHit() {
    setHit(true)
    setFx(true)
    window.clearTimeout(hitTimer.current)
    window.clearTimeout(fxTimer.current)
    hitTimer.current = window.setTimeout(() => setHit(false), HIT_MS)
    fxTimer.current = window.setTimeout(() => setFx(false), FX_MS)
  }

  /** 命中点飘出红色伤害数字（和常规模式的伤害飘字一致） */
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
    const rect = monsterRef.current?.getBoundingClientRect()
    if (!canvas || !rect) return false
    const def = pickMagicEffect(lastMagicId.current)
    lastMagicId.current = def.id
    let engine = fxRef.current
    if (!engine || fxIdRef.current !== def.id) {
      engine = def.create()
      engine.attach(canvas)
      engine.resize(window.innerWidth, window.innerHeight)
      fxRef.current = engine
      fxIdRef.current = def.id
    }
    const target = {
      x: rect.left + rect.width / 2,
      y: rect.top + rect.height * 0.45,
    }
    const from = attackOrigin ?? { x: window.innerWidth / 2, y: window.innerHeight / 2 }
    const fired = engine.fire({
      x0: from.x,
      y0: from.y,
      x1: target.x,
      y1: target.y,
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

  /** 闪电劈击：从出发点折线劈到小怪兽身上，稍顿一下再结算受击 */
  function strikeBolt(): boolean {
    const rect = monsterRef.current?.getBoundingClientRect()
    if (!rect) return false
    const target = { x: rect.left + rect.width / 2, y: rect.top + rect.height * 0.45 }
    const from = attackOrigin ?? { x: window.innerWidth / 2, y: window.innerHeight / 2 }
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
        const rect = monsterRef.current?.getBoundingClientRect()
        triggerHit()
        if (rect) floatDamage(rect.left + rect.width / 2, rect.top + rect.height * 0.45, HIT_DAMAGE)
      }
      return
    }
    if (reduce || !fireMagic()) {
      // 不能播特效时直接结算这一下，反馈不会丢
      const rect = monsterRef.current?.getBoundingClientRect()
      triggerHit()
      if (rect) floatDamage(rect.left + rect.width / 2, rect.top + rect.height * 0.45, HIT_DAMAGE)
    }
    // 只在攻击序号变化时发射；出发点和攻击类型是点击那一刻定好的
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [attackSeq])

  useEffect(() => () => {
    window.clearTimeout(hitTimer.current)
    window.clearTimeout(fxTimer.current)
    window.clearTimeout(boltTimer.current)
    window.cancelAnimationFrame(rafRef.current)
  }, [])

  const scale = FACE_H / (sheet.artBottomY - sheet.artTopY)
  const frame = sheet.frames[hit ? 1 : 0] ?? sheet.frames[0]
  const faceW = Math.round((frame.toX - frame.fromX) * scale)

  return (
    <>
      <div
        ref={monsterRef}
        className={'recite-monster' + (hit ? ' is-hit' : '')}
        aria-hidden="true"
      >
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
      {/* 飞弹画布与伤害飘字层：铺满视口，不吃点击 */}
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
