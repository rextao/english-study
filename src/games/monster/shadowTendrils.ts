/**
 * 像素暗影触须（shadow-tendrils）：和前面几种魔法同一套接口与画布规格，属于「魔法攻击」特效之一。
 *
 * 视觉参考 pixelfx 的 shadow/shadow-tendrils（MIT，https://github.com/patch-gg/pixelfx）：
 * 目标四周的地面冒出一簇黑紫色扭曲触须，甩动着收紧缠住目标，带紫光尖端、暗影飞絮和落点光爆。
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
/** 起手聚暗、整段特效持续（秒） */
const CHARGE = 0.08
const AFTER = 1.22
const TOTAL = CHARGE + AFTER
/** 触须长到目标所需时间（秒） */
const GROW = 0.34
/** 触须收紧并结算伤害的时间点（相对 CHARGE，秒） */
const HIT_AT = 0.26

/** 4×4 有序抖动阈值：半透明像素按格子决定画不画 */
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map(v => (v + 0.5) / 16)

/** 暗影色板：近黑紫 → 深紫 → 亮紫，末端带一点淡紫光 */
const PALETTE = ['#080510', '#140b24', '#241238', '#3a1f5c', '#5a348f', '#8a5fd0', '#c4a0ff', '#ffffff']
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

  /** 实心圆 */
  circle(cx: number, cy: number, radius: number, color: Color, alpha = 1) {
    if (radius < 0.6) {
      this.dot(cx, cy, color, alpha)
      return
    }
    const x0 = Math.floor(cx - radius)
    const x1 = Math.ceil(cx + radius)
    const y0 = Math.floor(cy - radius)
    const y1 = Math.ceil(cy + radius)
    for (let py = y0; py <= y1; py += 1) {
      for (let px = x0; px <= x1; px += 1) {
        const dx = px + 0.5 - cx
        const dy = py + 0.5 - cy
        if (dx * dx + dy * dy <= radius * radius) this.dot(px, py, color, alpha)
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
}

interface Tendril {
  /** 起点（地面 / 四周）与终点（目标附近），三次贝塞尔的控制点 */
  x0: number
  y0: number
  cx1: number
  cy1: number
  cx2: number
  cy2: number
  x1: number
  y1: number
  /** 出发延迟 / 摆动相位 / 粗细 */
  delay: number
  phase: number
  width: number
  /** 摆动幅度 */
  sway: number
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
  wisp: boolean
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

interface Shot {
  x1: number
  y1: number
  cssX1: number
  cssY1: number
  damage: number
  t: number
  impacted: boolean
  tendrils: Tendril[]
  particles: Particle[]
  lights: Light[]
}

/** 每根触须从目标周围哪个方向长出来（弧度）：集中在下半圈，像从地底冒出来 */
const START_ANGLES = [0.12, 0.3, 0.48, 0.64, 0.78, 0.9]

function makeTendrils(tx: number, ty: number): Tendril[] {
  return START_ANGLES.map((ratio, index) => {
    const angle = Math.PI * ratio + rand(-0.1, 0.1)
    const distance = rand(18, 32)
    const x0 = tx + Math.cos(angle) * distance
    const y0 = ty + Math.sin(angle) * distance
    const x1 = tx + rand(-5, 5)
    const y1 = ty + rand(-7, 5)
    const dx = x1 - x0
    const dy = y1 - y0
    const nx = -dy
    const ny = dx
    const len = Math.hypot(dx, dy) || 1
    const kx = (nx / len) * rand(-9, 9)
    const ky = (ny / len) * rand(-9, 9)
    return {
      x0,
      y0,
      cx1: x0 + dx * 0.3 + kx,
      cy1: y0 + dy * 0.3 + ky,
      cx2: x0 + dx * 0.68 - kx * 0.8,
      cy2: y0 + dy * 0.68 - ky * 0.8,
      x1,
      y1,
      delay: index * 0.035 + rand(0, 0.03),
      phase: rand(0, TAU),
      width: rand(1.6, 2.8),
      sway: rand(2.5, 5),
    }
  })
}

/** 三次贝塞尔曲线上的点 */
function bezier(t: Tendril, u: number) {
  const v = 1 - u
  return {
    x: v * v * v * t.x0 + 3 * v * v * u * t.cx1 + 3 * v * u * u * t.cx2 + u * u * u * t.x1,
    y: v * v * v * t.y0 + 3 * v * v * u * t.cy1 + 3 * v * u * u * t.cy2 + u * u * u * t.y1,
  }
}

/** 一个暗影触须实例，存活时间结束后自动移除 */
export class ShadowTendrilsFx {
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

  /** 在目标点召出暗影触须；画布没准备好时返回 false，调用方可直接结算伤害 */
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
      tendrils: makeTendrils(x1, y1),
      particles: [],
      lights: [],
    })
    this.dirty = true
    return true
  }

  /** 推进所有触须，返回这一帧命中的目标（命中伤害由调用方结算） */
  update(dt: number): MissileImpact[] {
    if (dt <= 0) return []
    const impacts: MissileImpact[] = []
    for (const shot of this.shots) {
      shot.t += dt
      const since = shot.t - CHARGE
      // 触须收紧那一刻结算伤害，同时炸出紫光和暗影飞絮
      if (!shot.impacted && since >= HIT_AT) {
        shot.impacted = true
        this.impact(shot)
        impacts.push({ x: shot.cssX1, y: shot.cssY1, damage: shot.damage })
      }
      // 触须还在甩动时不断有暗影飞絮往上飘
      if (since > 0 && since < 0.9 && Math.random() < 0.35) {
        const angle = rand(0, TAU)
        const distance = rand(4, 20)
        shot.particles.push({
          x: shot.x1 + Math.cos(angle) * distance,
          y: shot.y1 + Math.sin(angle) * distance,
          vx: rand(-10, 10),
          vy: rand(-26, -8),
          life: rand(0.3, 0.6),
          max: 0.6,
          size: rand(0.8, 1.6),
          color: C[Math.random() < 0.5 ? 5 : 4],
          wisp: true,
        })
      }
      this.stepParticles(shot.particles, dt)
      for (let i = shot.lights.length - 1; i >= 0; i -= 1) {
        shot.lights[i].life -= dt
        if (shot.lights[i].life <= 0) shot.lights.splice(i, 1)
      }
    }
    this.shots = this.shots.filter(shot => shot.t < TOTAL)
    if (this.shots.length > 0) this.dirty = true
    return impacts
  }

  /** 把当前触须画到画布上；没有触须时只清一次 */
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

  /** 清掉所有触须并立刻擦干净画布 */
  reset() {
    this.shots = []
    if (this.ctx && this.imageData) {
      this.imageData.data.fill(0)
      this.ctx.putImageData(this.imageData, 0, 0)
    }
    this.dirty = true
  }

  /** 触须收紧的瞬间：紫光爆闪 + 电环 + 四散暗影火星 */
  private impact(shot: Shot) {
    shot.lights.push({ x: shot.x1, y: shot.y1, radius: 50, color: C[5], k: 0.95, life: 0.45, max: 0.45 })
    shot.lights.push({ x: shot.x1, y: shot.y1, radius: 22, color: C[6], k: 0.75, life: 0.16, max: 0.16 })
    for (let i = 0; i < 16; i += 1) {
      const angle = rand(0, TAU)
      const speed = rand(30, 90)
      shot.particles.push({
        x: shot.x1,
        y: shot.y1,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - 12,
        life: rand(0.2, 0.45),
        max: 0.45,
        size: rand(0.7, 1.4),
        color: C[Math.random() < 0.5 ? 6 : 5],
        wisp: false,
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
      if (p.wisp) {
        p.vx -= p.vx * 0.8 * dt
        p.vy -= p.vy * 0.5 * dt + 4 * dt
      } else {
        p.vx -= p.vx * 1.8 * dt
        p.vy -= p.vy * 1.8 * dt
        p.vy += 40 * dt
      }
      p.x += p.vx * dt
      p.y += p.vy * dt
    }
  }

  private drawShot(painter: Painter, shot: Shot) {
    const t = shot.t
    if (t < CHARGE) {
      // 起手聚暗：目标处的暗影微微鼓动
      const k = t / CHARGE
      painter.glow(shot.x1, shot.y1, 20 * k, C[4], 0.45 * k)
      painter.circle(shot.x1, shot.y1, 4 * k, C[1], k)
      return
    }
    const since = t - CHARGE
    const fade = 1 - clamp((since - 0.7) / (AFTER - 0.7))

    // 地底阴影：触须根部的深色暗影团
    painter.glow(shot.x1, shot.y1, 26, C[2], 0.35 * fade)
    painter.circle(shot.x1, shot.y1 + 6, 10 * fade + 4, C[1], 0.55 * fade)

    // 触须：贝塞尔曲线按进度逐段长出，末端带紫色亮尖
    for (const tendril of shot.tendrils) {
      if (since < tendril.delay) continue
      const grow = easeOutCubic(clamp((since - tendril.delay) / GROW))
      if (grow <= 0.01) continue
      const steps = 26
      const maxU = grow
      let prevX = tendril.x0
      let prevY = tendril.y0
      for (let i = 1; i <= steps; i += 1) {
        const u = (i / steps) * maxU
        const point = bezier(tendril, u)
        // 甩动：越靠末端摆得越明显
        const sway = Math.sin(since * 7 + tendril.phase + u * 4.5) * tendril.sway * u
        const depth = (i / steps) * maxU
        const px = point.x + sway * 0.75
        const py = point.y + sway * 0.35
        const radius = Math.max(0.5, tendril.width * (1 - depth * 0.8))
        const alpha = fade
        // 外层黑紫 → 内层亮紫
        painter.circle(px, py, radius + 0.8, C[2], alpha * 0.9)
        painter.circle(px, py, radius, C[3], alpha)
        painter.line(prevX, prevY, px, py, C[3], alpha)
        if (depth > 0.55) {
          painter.circle(px, py, radius * 0.5, C[4], alpha)
        }
        // 尖端亮紫光点
        if (i === steps) {
          painter.circle(px, py, radius + 0.4, C[5], alpha)
          painter.dot(px, py, C[6], alpha)
          painter.glow(px, py, 7 + tendril.width * 2, C[4], 0.55 * alpha)
        }
        prevX = px
        prevY = py
      }
    }

    // 收紧瞬间的能量环
    if (since >= HIT_AT && since < HIT_AT + 0.45) {
      const e = (since - HIT_AT) / 0.45
      const alpha = Math.min(1, (1 - e) * 1.6)
      painter.ring(shot.x1, shot.y1, 4 + 22 * easeOutCubic(e), Math.max(1, 2.2 * (1 - e)), e < 0.35 ? C[6] : C[5], alpha)
    }

    // 暗影飞絮 / 紫火星
    for (const p of shot.particles) {
      const k = clamp(p.life / p.max)
      if (p.wisp) {
        // 飞絮：一条细长的暗影扭线
        painter.line(p.x - p.vx * 0.08, p.y - p.vy * 0.08, p.x, p.y, C[3], k * 0.8)
        painter.circle(p.x, p.y, p.size * 0.6, p.color, k * 0.9)
        painter.glow(p.x, p.y, 2.5 + p.size * 2, C[4], 0.3 * k)
      } else {
        const speed = Math.hypot(p.vx, p.vy) || 1
        const ux = p.vx / speed
        const uy = p.vy / speed
        const len = Math.min(6, 1 + speed * 0.04) * p.size
        painter.line(p.x - ux * len, p.y - uy * len, p.x, p.y, p.color, k > 0.3 ? 1 : k / 0.3)
        painter.dot(p.x, p.y, WHITE, k > 0.4 ? 1 : k / 0.4)
        painter.glow(p.x, p.y, 3 + p.size * 2, p.color, 0.35 * k)
      }
    }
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
