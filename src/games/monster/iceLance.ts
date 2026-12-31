/**
 * 像素冰枪（ice-lance）：和魔法飞弹同一套接口与画布规格，属于「魔法攻击」特效之一。
 *
 * 视觉参考 pixelfx 的 moves/ice-lance-throw（MIT，https://github.com/patch-gg/pixelfx）：
 * 蓄力冰晶 → 笔直飞出的细长冰枪 + 霜雾拖尾 → 命中冰环 / 冰晶碎片 / 雪花飞散。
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
/** 蓄力、飞行、命中三段时长（秒） */
const CHARGE = 0.1
const FLY = 0.34
const BURST = 0.5
const TOTAL = CHARGE + FLY + BURST

/** 4×4 有序抖动阈值：半透明像素按格子决定画不画，得到像素画特有的颗粒淡出 */
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map(v => (v + 0.5) / 16)

/** 冰蓝色板：从深海蓝到纯白 */
const PALETTE = ['#0a1830', '#163a66', '#2b6ca8', '#5aa9e0', '#9fd8ff', '#d8f3ff', '#ffffff']
const C = PALETTE.map(hex)
const WHITE = C[6]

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
  shard: boolean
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

interface TrailPoint {
  x: number
  y: number
  t: number
}

interface Shot {
  x0: number
  y0: number
  x1: number
  y1: number
  cssX1: number
  cssY1: number
  ux: number
  uy: number
  nx: number
  ny: number
  length: number
  damage: number
  t: number
  impacted: boolean
  trail: TrailPoint[]
  particles: Particle[]
  lights: Light[]
}

/** 一个冰枪实例，存活时间结束后自动移除 */
export class IceLanceFx {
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

  /** 从出发点射出冰枪；画布还没准备好时返回 false，调用方可直接结算伤害 */
  fire(launch: MissileLaunch): boolean {
    if (!this.frame || !this.cssW || !this.cssH) return false
    const x0 = launch.x0 / this.scale
    const y0 = launch.y0 / this.scale
    const x1 = launch.x1 / this.scale
    const y1 = launch.y1 / this.scale
    const dx = x1 - x0
    const dy = y1 - y0
    const length = Math.hypot(dx, dy) || 1
    const ux = dx / length
    const uy = dy / length
    this.shots.push({
      x0,
      y0,
      x1,
      y1,
      cssX1: launch.x1,
      cssY1: launch.y1,
      ux,
      uy,
      nx: -uy,
      ny: ux,
      length,
      damage: launch.damage,
      t: 0,
      impacted: false,
      trail: [],
      particles: [],
      lights: [],
    })
    this.dirty = true
    return true
  }

  /** 推进所有冰枪，返回这一帧命中的目标（命中伤害由调用方结算） */
  update(dt: number): MissileImpact[] {
    if (dt <= 0) return []
    const impacts: MissileImpact[] = []
    for (const shot of this.shots) {
      this.stepShot(shot, dt, impacts)
    }
    this.shots = this.shots.filter(shot => shot.t < TOTAL)
    if (this.shots.length > 0) this.dirty = true
    return impacts
  }

  /** 把当前冰枪画到画布上；没有冰枪时只清一次 */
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

  /** 清掉所有冰枪并立刻擦干净画布 */
  reset() {
    this.shots = []
    if (this.ctx && this.imageData) {
      this.imageData.data.fill(0)
      this.ctx.putImageData(this.imageData, 0, 0)
    }
    this.dirty = true
  }

  private stepShot(shot: Shot, dt: number, impacts: MissileImpact[]) {
    shot.t += dt
    if (shot.t < CHARGE) {
      // 蓄力：冰晶碎屑从四周收进起点
      if (Math.random() < Math.min(1, 60 * dt)) {
        const angle = rand(0, TAU)
        const distance = rand(8, 18)
        this.addParticle(shot, 'mote', shot.x0 + Math.cos(angle) * distance, shot.y0 + Math.sin(angle) * distance,
          -Math.cos(angle) * distance * 5, -Math.sin(angle) * distance * 5, rand(0.1, 0.18), rand(0.5, 1), C[4])
      }
    } else if (shot.t < CHARGE + FLY) {
      // 飞行：笔直前进，留下霜雾拖尾
      const u = (shot.t - CHARGE) / FLY
      const px = shot.x0 + shot.ux * shot.length * u
      const py = shot.y0 + shot.uy * shot.length * u
      shot.trail.push({ x: px, y: py, t: shot.t })
      if (Math.random() < Math.min(1, 45 * dt)) {
        this.addParticle(shot, 'mote',
          px + rand(-2, 2) - shot.ux * rand(1, 4),
          py + rand(-2, 2) - shot.uy * rand(1, 4),
          rand(-22, 22) - shot.ux * 20,
          rand(-22, 22) - shot.uy * 20,
          rand(0.18, 0.34), rand(0.5, 1.1), C[Math.random() < 0.35 ? 5 : 3])
      }
    } else if (!shot.impacted) {
      // 命中：冰环 + 冰晶碎片 + 雪花
      shot.impacted = true
      shot.lights.push({ x: shot.x1, y: shot.y1, radius: 50, color: C[3], k: 0.95, life: 0.5, max: 0.5 })
      shot.lights.push({ x: shot.x1, y: shot.y1, radius: 22, color: C[5], k: 0.85, life: 0.22, max: 0.22 })
      for (let i = 0; i < 18; i += 1) {
        const angle = (i / 18) * TAU + rand(-0.15, 0.15)
        const speed = rand(50, 130) * (1 - 0.4 * Math.max(0, Math.sin(angle)))
        this.addParticle(shot, i % 2 ? 'shard' : 'mote', shot.x1, shot.y1,
          Math.cos(angle) * speed, Math.sin(angle) * speed, rand(0.18, 0.36), rand(0.7, 1.5), C[i % 2 ? 5 : 4])
      }
      for (let i = 0; i < 12; i += 1) {
        const angle = rand(0, TAU)
        const speed = rand(14, 46)
        this.addParticle(shot, 'mote', shot.x1 + rand(-4, 4), shot.y1 + rand(-4, 4),
          Math.cos(angle) * speed, Math.sin(angle) * speed - 12, rand(0.35, 0.62), rand(0.4, 0.9), C[5])
      }
      impacts.push({ x: shot.cssX1, y: shot.cssY1, damage: shot.damage })
    }
    // 拖尾只留最近 0.22 秒
    if (shot.trail.length > 0) {
      shot.trail = shot.trail.filter(point => shot.t - point.t < 0.22)
    }
    this.stepParticles(shot.particles, dt)
    for (let i = shot.lights.length - 1; i >= 0; i -= 1) {
      shot.lights[i].life -= dt
      if (shot.lights[i].life <= 0) shot.lights.splice(i, 1)
    }
  }

  private addParticle(shot: Shot, kind: 'mote' | 'shard', x: number, y: number, vx: number, vy: number, life: number, size: number, color: Color) {
    shot.particles.push({ x, y, vx, vy, life, max: life, size, color, shard: kind === 'shard' })
  }

  private stepParticles(particles: Particle[], dt: number) {
    for (let i = particles.length - 1; i >= 0; i -= 1) {
      const p = particles[i]
      p.life -= dt
      if (p.life <= 0) {
        particles.splice(i, 1)
        continue
      }
      const drag = p.shard ? 1.4 : 0.8
      p.vx -= p.vx * drag * dt
      p.vy -= p.vy * drag * dt
      if (!p.shard) p.vy += 26 * dt
      p.x += p.vx * dt
      p.y += p.vy * dt
    }
  }

  private drawShot(painter: Painter, shot: Shot) {
    const t = shot.t
    if (t < CHARGE) {
      // 蓄力冰晶：小小的十字闪光，越聚越亮
      const k = t / CHARGE
      const r = 1 + 3 * k
      painter.glow(shot.x0, shot.y0, 16, C[3], 0.5 * k)
      painter.line(shot.x0 - r, shot.y0, shot.x0 + r, shot.y0, C[5], k)
      painter.line(shot.x0, shot.y0 - r, shot.x0, shot.y0 + r, C[5], k)
      painter.dot(shot.x0, shot.y0, WHITE, 1)
      return
    }
    if (t < CHARGE + FLY) {
      const u = (t - CHARGE) / FLY
      const px = shot.x0 + shot.ux * shot.length * u
      const py = shot.y0 + shot.uy * shot.length * u
      // 霜雾拖尾：越靠近枪身越亮
      for (let i = 1; i < shot.trail.length; i += 1) {
        const a = shot.trail[i - 1]
        const b = shot.trail[i]
        const k = 1 - (t - b.t) / 0.22
        if (k <= 0) continue
        painter.line(a.x, a.y, b.x, b.y, C[k > 0.6 ? 4 : 2], Math.min(1, k * 1.3))
      }
      // 冰枪本体：沿飞行方向的细长菱形，白芯 + 冰蓝边
      const len = Math.min(18, shot.length * 0.45)
      const halfW = 2.4
      const tx = px - shot.ux * len
      const ty = py - shot.uy * len
      const tipX = px + shot.ux * 7
      const tipY = py + shot.uy * 7
      const leftX = px - shot.ux * len * 0.45 + shot.nx * halfW
      const leftY = py - shot.uy * len * 0.45 + shot.ny * halfW
      const rightX = px - shot.ux * len * 0.45 - shot.nx * halfW
      const rightY = py - shot.uy * len * 0.45 - shot.ny * halfW
      painter.line(tipX, tipY, leftX, leftY, C[3])
      painter.line(tipX, tipY, rightX, rightY, C[3])
      painter.line(tx, ty, leftX, leftY, C[2])
      painter.line(tx, ty, rightX, rightY, C[2])
      painter.line(tx, ty, px, py, C[5])
      painter.line(px, py, tipX, tipY, WHITE)
      painter.glow(px, py, 12, C[3], 0.65)
      painter.glow(px, py, 5, C[5], 0.5)
      return
    }
    // 命中后的冰环
    const q = t - CHARGE - FLY
    if (q >= 0 && q < BURST) {
      const e = q / BURST
      const alpha = Math.min(1, (1 - e) * 1.6)
      painter.ring(shot.x1, shot.y1, 3 + 22 * easeOutCubic(e), Math.max(1, 2.4 * (1 - e)), e < 0.35 ? C[5] : C[3], alpha)
      if (e < 0.3) {
        painter.glow(shot.x1, shot.y1, 24 * (1 - e * 2) + 4, C[4], (1 - e * 2) * 0.7)
      }
    }
    // 冰晶碎片 / 雪花
    for (const p of shot.particles) {
      const k = clamp(p.life / p.max)
      if (p.shard) {
        const speed = Math.hypot(p.vx, p.vy) || 1
        const ux = p.vx / speed
        const uy = p.vy / speed
        const len = Math.min(7, 1.5 + speed * 0.03) * p.size
        painter.line(p.x - ux * len, p.y - uy * len, p.x, p.y, C[5], k > 0.3 ? 1 : k / 0.3)
        painter.dot(p.x, p.y, WHITE, k > 0.4 ? 1 : k / 0.4)
        painter.glow(p.x, p.y, 3, C[4], 0.45 * k)
      } else {
        const twinkle = 0.55 + 0.45 * Math.sin(t * 22 + p.x * 0.3)
        painter.dot(p.x, p.y, twinkle > 0.75 ? WHITE : p.color, k)
        painter.glow(p.x, p.y, 2.5 + p.size, p.color, 0.32 * k * twinkle)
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
