/**
 * 像素星落（star-fall）：和魔法飞弹 / 冰枪 / 闪电召唤 / 核爆同一套接口与画布规格，属于「魔法攻击」特效之一。
 *
 * 视觉参考 pixelfx 的 arcane/star-fall（MIT，https://github.com/patch-gg/pixelfx）：
 * 多颗金色星芒拖着紫光尾迹从天空沿弧线接连落下，落点溅出星屑、小光环与闪光，最后一颗大星砸中目标。
 * 项目约定不新增运行时依赖，所以这里用低分辨率画布重写同一套像素风，不引入 pixelfx 包。
 */

import type { MissileImpact, MissileLaunch } from './magicMissile'

type Color = number

interface Frame {
  w: number
  h: number
  color: Uint32Array
  light: Uint32Array
}

const TAU = Math.PI * 2
/** 星星落点前的聚光、整段特效持续（秒） */
const CHARGE = 0.1
const AFTER = 1.45
const TOTAL = CHARGE + AFTER

/** 4×4 有序抖动阈值：半透明像素按格子决定画不画 */
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map(v => (v + 0.5) / 16)

/** 奥术星落色板：暗紫 → 亮紫，星芒金色 → 白色 */
const PALETTE = ['#170f30', '#35235f', '#5b3fb5', '#8a63e8', '#c2a0ff', '#ffd166', '#ffe9a8', '#ffffff']
const C = PALETTE.map(hex)
const WHITE = C[7]

const clamp = (value: number, min = 0, max = 1) => Math.min(max, Math.max(min, value))
const easeOutCubic = (t: number) => 1 - Math.pow(1 - t, 3)

function rgb(r: number, g: number, b: number): Color {
  return ((255 << 24) | ((b & 255) << 16) | ((g & 255) << 8) | (r & 255)) >>> 0
}

function hex(value: string): Color {
  const text = value.replace('#', '')
  const n = parseInt(text.slice(0, 6), 16)
  return rgb((n >> 16) & 255, (n >> 8) & 255, n & 255)
}

function rand(min: number, max: number) {
  return min + Math.random() * (max - min)
}

class Painter {
  private frame: Frame

  constructor(frame: Frame) {
    this.frame = frame
  }

  /** 画一个像素，alpha 用有序抖动表现 */
  dot(x: number, y: number, color: Color, alpha = 1) {
    if (!color || alpha <= 0) return
    const px = Math.floor(x)
    const py = Math.floor(y)
    if (alpha < 1 && alpha <= BAYER[((py & 3) << 2) | (px & 3)]) return
    if (px < 0 || py < 0 || px >= this.frame.w || py >= this.frame.h) return
    this.frame.color[py * this.frame.w + px] = color
  }

  /** 加一点光：最终叠到颜色上 */
  add(x: number, y: number, color: Color, k: number) {
    if (k <= 0.004) return
    const px = Math.floor(x)
    const py = Math.floor(y)
    if (px < 0 || py < 0 || px >= this.frame.w || py >= this.frame.h) return
    const index = py * this.frame.w + px
    const old = this.frame.light[index]
    const r = Math.min(255, (old & 255) + (color & 255) * k) | 0
    const g = Math.min(255, ((old >>> 8) & 255) + ((color >>> 8) & 255) * k) | 0
    const b = Math.min(255, ((old >>> 16) & 255) + ((color >>> 16) & 255) * k) | 0
    this.frame.light[index] = ((255 << 24) | (b << 16) | (g << 8) | r) >>> 0
  }

  /** 径向光晕，中心最亮，到 r 处消失 */
  glow(x: number, y: number, radius: number, color: Color, k = 0.5) {
    if (radius < 1 || k <= 0.004) return
    const x0 = Math.floor(x - radius)
    const x1 = Math.ceil(x + radius)
    const y0 = Math.floor(y - radius)
    const y1 = Math.ceil(y + radius)
    for (let py = y0; py <= y1; py += 1) {
      const dy = (py + 0.5 - y) / radius
      for (let px = x0; px <= x1; px += 1) {
        const dx = (px + 0.5 - x) / radius
        const distance = dx * dx + dy * dy
        if (distance >= 1) continue
        const falloff = 1 - Math.sqrt(distance)
        this.add(px, py, color, falloff * falloff * k)
      }
    }
  }

  /** 1 像素宽的线（Bresenham） */
  line(x0: number, y0: number, x1: number, y1: number, color: Color, alpha = 1) {
    let px = Math.floor(x0)
    let py = Math.floor(y0)
    const ex = Math.floor(x1)
    const ey = Math.floor(y1)
    const dx = Math.abs(ex - px)
    const dy = -Math.abs(ey - py)
    const stepX = px < ex ? 1 : -1
    const stepY = py < ey ? 1 : -1
    let error = dx + dy
    for (;;) {
      this.dot(px, py, color, alpha)
      if (px === ex && py === ey) break
      const e2 = 2 * error
      if (e2 >= dy) {
        error += dy
        px += stepX
      }
      if (e2 <= dx) {
        error += dx
        py += stepY
      }
    }
  }

  /** 圆环，宽度向内 */
  ring(cx: number, cy: number, radius: number, width: number, color: Color, alpha = 1) {
    const inner = Math.max(0, radius - width)
    const x0 = Math.floor(cx - radius)
    const x1 = Math.ceil(cx + radius)
    const y0 = Math.floor(cy - radius)
    const y1 = Math.ceil(cy + radius)
    for (let py = y0; py <= y1; py += 1) {
      for (let px = x0; px <= x1; px += 1) {
        const dx = px + 0.5 - cx
        const dy = py + 0.5 - cy
        const distance = dx * dx + dy * dy
        if (distance <= radius * radius && distance >= inner * inner) this.dot(px, py, color, alpha)
      }
    }
  }

  /** 四向星芒：十字长臂 + 斜向短臂，中心白点 */
  sparkle(x: number, y: number, arm: number, color: Color, tip: Color, alpha = 1) {
    const length = Math.round(arm)
    if (length < 1) return
    const px = Math.floor(x)
    const py = Math.floor(y)
    for (let d = 1; d <= length; d += 1) {
      const c = d > length * 0.62 ? tip : color
      this.dot(px + d, py, c, alpha)
      this.dot(px - d, py, c, alpha)
      this.dot(px, py + d, c, alpha)
      this.dot(px, py - d, c, alpha)
    }
    if (length >= 2) {
      this.dot(px + 1, py + 1, color, alpha * 0.8)
      this.dot(px - 1, py + 1, color, alpha * 0.8)
      this.dot(px + 1, py - 1, color, alpha * 0.8)
      this.dot(px - 1, py - 1, color, alpha * 0.8)
    }
    this.dot(px, py, WHITE, alpha)
  }
}

interface Star {
  /** 起点（天空）/ 终点（落点），低分辨率坐标 */
  sx: number
  sy: number
  tx: number
  ty: number
  /** 贝塞尔弧线的控制点偏移 */
  bend: number
  /** 出发延迟 / 飞行时长（秒） */
  delay: number
  flight: number
  /** 是不是最后一颗砸中目标的大星（伤害在这一下结算） */
  main: boolean
  /** 大小倍率 */
  size: number
  t: number
  done: boolean
}

interface Particle {
  x: number
  y: number
  vx: number
  vy: number
  life: number
  max: number
  size: number
  color: Color
  star: boolean
}

interface Light {
  x: number
  y: number
  radius: number
  color: Color
  k: number
  life: number
  max: number
}

interface Ring {
  x: number
  y: number
  t: number
  size: number
  color: Color
}

interface Shot {
  x1: number
  y1: number
  cssX1: number
  cssY1: number
  damage: number
  t: number
  impacted: boolean
  stars: Star[]
  particles: Particle[]
  lights: Light[]
  rings: Ring[]
}

/** 每颗星出发前在上方横向散开的最大距离（低分辨率像素） */
const SPREAD = 34
/** 落点横向偏移（除主星外） */
const LAND_SPREAD = 9

function makeStars(tx: number, ty: number): Star[] {
  const count = 9
  const stars: Star[] = []
  for (let i = 0; i < count; i += 1) {
    const main = i === count - 1
    const delay = main ? 0.68 : 0.08 + i * 0.072
    const flight = main ? 0.3 : rand(0.24, 0.32)
    const sx = tx + rand(-SPREAD, SPREAD)
    const tx2 = main ? tx : tx + rand(-LAND_SPREAD, LAND_SPREAD)
    stars.push({
      sx,
      sy: -3,
      tx: tx2,
      ty: main ? ty : ty + rand(-5, 5),
      bend: rand(-9, 9),
      delay,
      flight,
      main,
      size: main ? 1.5 : rand(0.65, 1),
      t: 0,
      done: false,
    })
  }
  return stars
}

/** 二次贝塞尔曲线上 u 处的点 */
function starPoint(star: Star, u: number) {
  const mx = (star.sx + star.tx) / 2 - (star.ty - star.sy) * 0.0
  const my = (star.sy + star.ty) / 2 + star.bend
  const cx = mx
  const cy = my
  const v = 1 - u
  return {
    x: v * v * star.sx + 2 * v * u * cx + u * u * star.tx,
    y: v * v * star.sy + 2 * v * u * cy + u * u * star.ty,
  }
}

/** 一个星落实例，存活时间结束后自动移除 */
export class StarFallFx {
  /** 整段特效时长（秒），调用方按它决定动画循环何时结束 */
  readonly duration = TOTAL
  private scale: number
  private canvas: HTMLCanvasElement | null = null
  private ctx: CanvasRenderingContext2D | null = null
  private frame: Frame | null = null
  private imageData: ImageData | null = null
  private cssW = 0
  private cssH = 0
  private shots: Shot[] = []
  private dirty = false

  constructor(scale = 3) {
    this.scale = scale
  }

  attach(canvas: HTMLCanvasElement) {
    if (this.canvas === canvas && this.ctx) return
    this.canvas = canvas
    this.ctx = canvas.getContext('2d')
    if (this.ctx) this.ctx.imageSmoothingEnabled = false
    this.rebuild()
  }

  resize(cssW: number, cssH: number) {
    if (!cssW || !cssH) return
    if (Math.abs(cssW - this.cssW) < 0.5 && Math.abs(cssH - this.cssH) < 0.5) return
    this.cssW = cssW
    this.cssH = cssH
    this.shots = []
    this.rebuild()
  }

  private rebuild() {
    if (this.cssW <= 0 || this.cssH <= 0) return
    const w = Math.max(1, Math.ceil(this.cssW / this.scale))
    const h = Math.max(1, Math.ceil(this.cssH / this.scale))
    if (this.canvas) {
      this.canvas.width = w
      this.canvas.height = h
    }
    this.frame = {
      w,
      h,
      color: new Uint32Array(w * h),
      light: new Uint32Array(w * h),
    }
    this.imageData = this.ctx ? this.ctx.createImageData(w, h) : null
    this.dirty = true
  }

  /** 在目标区域降下星落；画布没准备好时返回 false，调用方可直接结算伤害 */
  fire(launch: MissileLaunch): boolean {
    if (!this.frame || !this.cssW || !this.cssH) return false
    const x1 = launch.x1 / this.scale
    const y1 = launch.y1 / this.scale
    this.shots.push({
      x1,
      y1,
      cssX1: launch.x1,
      cssY1: launch.y1,
      damage: launch.damage,
      t: 0,
      impacted: false,
      stars: makeStars(x1, y1),
      particles: [],
      lights: [],
      rings: [],
    })
    this.dirty = true
    return true
  }

  /** 推进所有星落，返回这一帧命中的目标（命中伤害由调用方结算） */
  update(dt: number): MissileImpact[] {
    if (dt <= 0) return []
    const impacts: MissileImpact[] = []
    for (const shot of this.shots) {
      shot.t += dt
      for (const star of shot.stars) {
        if (star.done || shot.t < CHARGE + star.delay) continue
        // 星星自己的飞行时间不受出发延迟影响，从 0 开始累计
        star.t += dt
        if (star.t >= star.flight) {
          star.done = true
          this.land(shot, star)
          if (star.main && !shot.impacted) {
            shot.impacted = true
            impacts.push({ x: shot.cssX1, y: shot.cssY1, damage: shot.damage })
          }
        }
      }
      this.stepParticles(shot.particles, dt)
      for (let i = shot.lights.length - 1; i >= 0; i -= 1) {
        shot.lights[i].life -= dt
        if (shot.lights[i].life <= 0) shot.lights.splice(i, 1)
      }
      for (let i = shot.rings.length - 1; i >= 0; i -= 1) {
        shot.rings[i].t += dt
        if (shot.rings[i].t > 0.45) shot.rings.splice(i, 1)
      }
    }
    this.shots = this.shots.filter(shot => shot.t < TOTAL)
    if (this.shots.length > 0) this.dirty = true
    return impacts
  }

  /** 把当前星落画到画布上；没有星落时只清一次 */
  render() {
    if (!this.ctx || !this.frame || !this.imageData) return
    if (this.shots.length === 0 && !this.dirty) return
    this.frame.color.fill(0)
    this.frame.light.fill(0)
    const painter = new Painter(this.frame)
    for (const shot of this.shots) this.drawShot(painter, shot)
    composite(this.frame, this.imageData.data)
    this.ctx.putImageData(this.imageData, 0, 0)
    this.dirty = this.shots.length > 0
  }

  /** 清掉所有星落并立刻擦干净画布 */
  reset() {
    this.shots = []
    if (this.ctx && this.imageData) {
      this.imageData.data.fill(0)
      this.ctx.putImageData(this.imageData, 0, 0)
    }
    this.dirty = true
  }

  /** 一颗星落地：小光环 + 闪光 + 星屑溅射 */
  private land(shot: Shot, star: Star) {
    const strength = star.size
    shot.lights.push({ x: star.tx, y: star.ty, radius: 26 * strength, color: C[5], k: 0.85 * strength, life: 0.34, max: 0.34 })
    shot.lights.push({ x: star.tx, y: star.ty, radius: 12 * strength, color: WHITE, k: 0.8 * strength, life: 0.14, max: 0.14 })
    shot.rings.push({ x: star.tx, y: star.ty, t: 0, size: strength, color: star.main ? C[6] : C[4] })
    const count = star.main ? 14 : 6
    for (let i = 0; i < count; i += 1) {
      const angle = rand(0, TAU)
      const speed = rand(18, 62) * strength
      shot.particles.push({
        x: star.tx,
        y: star.ty,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - 12,
        life: rand(0.25, 0.55),
        max: 0.55,
        size: rand(0.5, 1.1) * strength,
        color: C[Math.random() < 0.5 ? 5 : 4],
        star: Math.random() < 0.45,
      })
    }
  }

  private stepParticles(particles: Particle[], dt: number) {
    for (let i = particles.length - 1; i >= 0; i -= 1) {
      const p = particles[i]
      p.life -= dt
      if (p.life <= 0) {
        particles.splice(i, 1)
        continue
      }
      p.vx -= p.vx * 1.3 * dt
      p.vy -= p.vy * 1.3 * dt
      p.vy += 34 * dt
      p.x += p.vx * dt
      p.y += p.vy * dt
    }
  }

  private drawShot(painter: Painter, shot: Shot) {
    const t = shot.t
    if (t < CHARGE) {
      // 起落前的聚光点
      const k = t / CHARGE
      painter.glow(shot.x1, shot.y1, 16 * k, C[4], 0.5 * k)
      painter.sparkle(shot.x1, shot.y1, 2 * k + 1, C[5], C[6], k)
      return
    }
    for (const star of shot.stars) {
      if (shot.t < CHARGE + star.delay || star.done) continue
      const u = clamp(star.t / star.flight)
      const u1 = clamp((star.t - 0.11) / star.flight)
      const head = starPoint(star, u)
      const tail = starPoint(star, u1)
      const alpha = 1 - clamp((u - 0.85) / 0.15)
      // 尾迹：紫光 → 金色 → 白芯
      painter.line(tail.x, tail.y, head.x, head.y, C[2], alpha * 0.6)
      painter.line((tail.x + head.x) / 2, (tail.y + head.y) / 2, head.x, head.y, C[3], alpha * 0.85)
      painter.line((tail.x * 0.7 + head.x * 0.3), (tail.y * 0.7 + head.y * 0.3), head.x, head.y, C[5], alpha)
      painter.line((tail.x * 0.85 + head.x * 0.15), (tail.y * 0.85 + head.y * 0.15), head.x, head.y, WHITE, alpha)
      // 星芒头部
      const arm = (2.2 + star.size * 2.4) * (0.7 + 0.3 * alpha)
      painter.sparkle(head.x, head.y, arm, C[5], C[6], alpha)
      painter.sparkle(head.x, head.y, arm * 0.55, C[6], WHITE, alpha)
      painter.glow(head.x, head.y, 8 + star.size * 6, C[4], 0.55 * alpha)
      // 一路掉下的小星尘
      if (Math.random() < 0.35) {
        shot.particles.push({
          x: head.x + rand(-2, 2),
          y: head.y + rand(-2, 2),
          vx: rand(-12, 12),
          vy: rand(-14, 6),
          life: rand(0.18, 0.36),
          max: 0.36,
          size: rand(0.4, 0.9),
          color: C[Math.random() < 0.5 ? 5 : 4],
          star: false,
        })
      }
    }
    // 落点光环
    for (const ring of shot.rings) {
      const e = ring.t / 0.45
      const alpha = Math.min(1, (1 - e) * 1.6)
      painter.ring(ring.x, ring.y, 2 + 14 * ring.size * easeOutCubic(e), Math.max(1, 1.8 * ring.size * (1 - e)), ring.color, alpha)
    }
    // 星屑
    for (const p of shot.particles) {
      const k = clamp(p.life / p.max)
      if (p.star) {
        const twinkle = 0.6 + 0.4 * Math.sin(t * 20 + p.x * 0.4)
        painter.sparkle(p.x, p.y, Math.max(1, 2.2 * p.size * twinkle), p.color, C[6], k > 0.3 ? 1 : k / 0.3)
        painter.glow(p.x, p.y, 3 + p.size * 2, p.color, 0.4 * k)
      } else {
        painter.dot(p.x, p.y, p.color, k > 0.35 ? 1 : k / 0.35)
        painter.glow(p.x, p.y, 2 + p.size * 2, p.color, 0.32 * k)
      }
    }
    // 落点闪光
    for (const light of shot.lights) {
      const k = light.life / light.max
      painter.glow(light.x, light.y, light.radius * (0.55 + 0.45 * k), light.color, light.k * k * k)
    }
  }
}

/** 颜色 + 光叠加成 RGBA 字节；透明背景按光的亮度提升 alpha */
function composite(frame: Frame, out: Uint8ClampedArray) {
  const length = frame.w * frame.h
  for (let i = 0; i < length; i += 1) {
    const color = frame.color[i]
    const light = frame.light[i] & 0xffffff
    const alpha = color >>> 24
    let r = color & 255
    let g = (color >>> 8) & 255
    let b = (color >>> 16) & 255
    let a = alpha
    if (light) {
      const lr = light & 255
      const lg = (light >>> 8) & 255
      const lb = (light >>> 16) & 255
      if (a < 255) {
        const pa = a / 255
        const pr = r * pa + lr
        const pg = g * pa + lg
        const pb = b * pa + lb
        const na = Math.min(1, Math.max(pa, Math.max(lr, lg, lb) / 255))
        if (na > 0) {
          r = Math.min(255, pr / na)
          g = Math.min(255, pg / na)
          b = Math.min(255, pb / na)
          a = na * 255
        }
      } else {
        r = Math.min(255, r + lr)
        g = Math.min(255, g + lg)
        b = Math.min(255, b + lb)
      }
    }
    const index = i * 4
    out[index] = r
    out[index + 1] = g
    out[index + 2] = b
    out[index + 3] = a
  }
}
