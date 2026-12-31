/**
 * ReciteMonster — 背词页左上角的小怪兽（调试面板的「怪兽模式」）。
 * 样式与 games/monster 常规模式的怪兽一致：同一份精灵图、同一套四帧状态裁剪，
 * 平时显示待机帧，攻击时换成受击帧并抖动 / 闪红，同时弹出命中爆点图。
 */

import { useEffect, useRef, useState } from 'react'
import monsterUrl from '../games/monster/images/monster1.png'
import hitUrl from '../games/monster/images/hit-fx.png'
import './ReciteMonster.css'

/** monster1 精灵图规格（与 MonsterGame 的 MONSTER_SHEETS[0] 一致）：横排四格，本体竖直带 218–682 */
const SHEET = {
  url: monsterUrl,
  sheetW: 1774,
  sheetH: 887,
  artTopY: 218,
  artBottomY: 682,
  frames: [
    { fromX: 28, toX: 399 },
    { fromX: 426, toX: 828 },
  ],
}
/** 左上角显示时的本体高度 */
const FACE_H = 58
/** 受击反馈时长（毫秒）：抖动 / 闪红与游戏里的 420ms 对齐，痛苦表情多留一会 */
const HIT_MS = 480
/** 命中爆点图播完就收掉 */
const FX_MS = 620

interface ReciteMonsterProps {
  /** 每次 +1 触发一次受击；0 表示还没攻击过 */
  attackSeq: number
}

export function ReciteMonster({ attackSeq }: ReciteMonsterProps) {
  const [hit, setHit] = useState(false)
  const [fx, setFx] = useState(false)
  const hitTimer = useRef(0)
  const fxTimer = useRef(0)

  useEffect(() => {
    if (attackSeq <= 0) return
    setHit(true)
    setFx(true)
    window.clearTimeout(hitTimer.current)
    window.clearTimeout(fxTimer.current)
    hitTimer.current = window.setTimeout(() => setHit(false), HIT_MS)
    fxTimer.current = window.setTimeout(() => setFx(false), FX_MS)
    return () => {
      window.clearTimeout(hitTimer.current)
      window.clearTimeout(fxTimer.current)
    }
  }, [attackSeq])

  const scale = FACE_H / (SHEET.artBottomY - SHEET.artTopY)
  const frame = SHEET.frames[hit ? 1 : 0]
  const faceW = Math.round((frame.toX - frame.fromX) * scale)

  return (
    <div className={'recite-monster' + (hit ? ' is-hit' : '')} aria-hidden="true">
      <div
        className={'recite-monster__face' + (hit ? ' is-flash' : '')}
        style={{
          width: faceW,
          height: FACE_H,
          backgroundImage: 'url(' + SHEET.url + ')',
          backgroundSize: SHEET.sheetW * scale + 'px ' + SHEET.sheetH * scale + 'px',
          backgroundPosition: '-' + frame.fromX * scale + 'px -' + SHEET.artTopY * scale + 'px',
        }}
      />
      {fx && <img className="recite-monster__fx" src={hitUrl} alt="" />}
    </div>
  )
}
