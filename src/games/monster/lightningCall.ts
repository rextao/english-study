/**
 * 像素闪电召唤（lightning-call）：和魔法飞弹 / 冰枪同一套接口与画布规格，属于「魔法攻击」特效之一。
 *
 * 视觉参考 pixelfx 的 moves/lightning-call（MIT，https://github.com/patch-gg/pixelfx）：
 * 天空聚电 → 紫白色折线闪电带分叉劈到目标 → 落点电环 + 四散电火花。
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
/** 聚电、劈下后电环 / 火花持续时间（秒） */
const CHARGE = 0.14
const AFTER = 0.7
const TOTAL = CHARGE + AFTER
/** 闪电本体停留多久（秒），之后淡出 */
const BOLT_VISIBLE = 0.42

/** 4×4 有序抖动阈值：半透明像素按格子决定画不画 */
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map(v => (v + 0.5) / 16)

/** 紫电色板：从暗紫到纯白 */
const PALETTE = ['#150a2e', '#3a1a78', '#6a34c8', '#9a5cf0', '#c69bff', '#ecdcff', '#ffffff']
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

interface Point {
  x: number
  y: number
}

/** 一条闪电折线：主干 + 分叉 */
interface BoltShape {
  main: Point[]
  branches: Point[][]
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
  /** 两套随机折线交替显示，让闪电看起来一直在抖动 */
  shapes: BoltShape[]
  particles: Particle[]
  lights: Light[]
}

/** 生成一条从天空劈到目标点的折线闪电（低分辨率坐标），带若干分叉 */
function makeBolt(tx: number, ty: number): BoltShape {
  const start: Point = { x: tx + rand(-16, 16), y: -4 }
  const segments = 7
  const main: Point[] = [start]
  for (let i = 1; i < segments; i += 1) {
    const u = i / segments
    const x = start.x + (tx - start.x) * u + rand(-1, 1) * Math.min(13, 6 + u * 8)
    const y = start.y + (ty - start.y) * u + rand(-4, 4)
    main.push({ x, y })
  }
  main.push({ x: tx, y: ty })

  const branches: Point[][] = []
  for (let b = 0; b < 2; b += 1) {
    const from = main[2 + b * 2] ?? main[main.length - 2]
    const dir = b === 0 ? 1 : -1
    let px = from.x
    let py = from.y
    const branch: Point[] = [{ x: px, y: py }]
    for (let i = 0; i < 4; i += 1) {
      px += rand(2, 7) * dir + rand(-2, 2)
      py += rand(4, 9)
      branch.push({ x: px, y: py })
    }
    branches.push(branch)
  }
  return { main, branches }
}

/** 一个闪电召唤实例，存活时间结束后自动移除 */
export class LightningCallFx {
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

  /** 在目标点召下一道闪电（出发点参数不用，闪电从天空劈到目标）；画布没准备好时返回 false */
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
      shapes: [makeBolt(x1, y1), makeBolt(x1, y1)],
      particles: [],
      lights: [],
    })
    this.dirty = true
    return true
  }

  /** 推进所有闪电，返回这一帧命中的目标（命中伤害由调用方结算） */
  update(dt: number): MissileImpact[] {
    if (dt <= 0) return []
    const impacts: MissileImpact[] = []
    for (const shot of this.shots) {
      shot.t += dt
      if (!shot.impacted && shot.t >= CHARGE) {
        shot.impacted = true
        this.impact(shot)
        impacts.push({ x: shot.cssX1, y: shot.cssY1, damage: shot.damage })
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

  /** 把当前闪电画到画布上；没有闪电时只清一次 */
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

  /** 清掉所有闪电并立刻擦干净画布 */
  reset() {
    this.shots = []
    if (this.ctx && this.imageData) {
      this.imageData.data.fill(0)
      this.ctx.putImageData(this.imageData, 0, 0)
    }
    this.dirty = true
  }

  /** 落点结算：电环、闪光、四散电火花、飘落的小电弧 */
  private impact(shot: Shot) {
    shot.lights.push({ x: shot.x1, y: shot.y1, radius: 56, color: C[4], k: 1, life: 0.5, max: 0.5 })
    shot.lights.push({ x: shot.x1, y: shot.y1, radius: 24, color: WHITE, k: 0.9, life: 0.16, max: 0.16 })
    for (let i = 0; i < 20; i += 1) {
      const angle = rand(0, TAU)
      const speed = rand(60, 150) * (1 - 0.55 * Math.max(0, Math.sin(angle)))
      shot.particles.push({
        x: shot.x1,
        y: shot.y1,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed,
        life: rand(0.18, 0.4),
        max: 0.4,
        size: rand(0.8, 1.6),
        color: C[Math.random() < 0.4 ? 5 : 4],
      })
    }
    for (let i = 0; i < 10; i += 1) {
      const angle = rand(0, TAU)
      const speed = rand(12, 40)
      shot.particles.push({
        x: shot.x1 + rand(-5, 5),
        y: shot.y1 + rand(-5, 5),
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - 16,
        life: rand(0.35, 0.65),
        max: 0.65,
        size: rand(0.4, 0.9),
        color: C[3],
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
      p.vx -= p.vx * 1.8 * dt
      p.vy -= p.vy * 1.8 * dt
      p.vy += 60 * dt
      p.x += p.vx * dt
      p.y += p.vy * dt
    }
  }

  private drawShot(painter: Painter, shot: Shot) {
    const t = shot.t
    if (t < CHARGE) {
      // 聚电：目标上方先亮起一小团电光
      const k = t / CHARGE
      painter.glow(shot.x1, shot.y1, 26 * k, C[3], 0.45 * k)
      painter.glow(shot.x1, shot.y1, 10 * k, C[5], 0.55 * k)
      return
    }
    // 闪电本体：两套折线交替闪动，留一会儿后淡出
    const since = t - CHARGE
    if (since < BOLT_VISIBLE) {
      const fade = 1 - clamp((since - BOLT_VISIBLE * 0.65) / (BOLT_VISIBLE * 0.35))
      const flicker = since < 0.3 && Math.floor(since * 26) % 2 === 1 ? 0.55 : 1
      const alpha = fade * flicker
      const shape = shot.shapes[Math.floor(since * 22) % shot.shapes.length] ?? shot.shapes[0]
      this.drawBolt(painter, shape.main, alpha, 2.6)
      for (const branch of shape.branches) this.drawBolt(painter, branch, alpha * 0.75, 1.6)
      painter.glow(shot.x1, shot.y1, 30, C[4], 0.55 * alpha)
    }
    // 落点电环
    if (since >= 0 && since < 0.5) {
      const e = since / 0.5
      const alpha = Math.min(1, (1 - e) * 1.7)
      painter.ring(shot.x1, shot.y1, 4 + 24 * easeOutCubic(e), Math.max(1, 2.4 * (1 - e)), e < 0.35 ? WHITE : C[4], alpha)
      painter.ring(shot.x1, shot.y1, 2 + 14 * easeOutCubic(e), Math.max(1, 1.4 * (1 - e)), C[5], alpha * 0.8)
    }
    // 电火花 / 飘落小电光
    for (const p of shot.particles) {
      const k = clamp(p.life / p.max)
      const speed = Math.hypot(p.vx, p.vy) || 1
      const ux = p.vx / speed
      const uy = p.vy / speed
      const len = Math.min(8, 1.2 + speed * 0.035) * p.size
      painter.line(p.x - ux * len, p.y - uy * len, p.x, p.y, p.color, k > 0.3 ? 1 : k / 0.3)
      painter.dot(p.x, p.y, WHITE, k > 0.4 ? 1 : k / 0.4)
      painter.glow(p.x, p.y, 3 + p.size * 2, p.color, 0.4 * k)
    }
    for (const light of shot.lights) {
      const k = light.life / light.max
      painter.glow(light.x, light.y, light.radius * (0.55 + 0.45 * k), light.color, light.k * k * k)
    }
  }

  /** 画一条折线闪电：外层紫光 + 白色亮芯，拐点补一点光晕 */
  private drawBolt(painter: Painter, points: Point[], alpha: number, width: number) {
    if (points.length < 2 || alpha <= 0) return
    for (let i = 1; i < points.length; i += 1) {
      const a = points[i - 1]
      const b = points[i]
      // 外层紫光：同一段多画几遍稍偏移的线，模拟像素宽描边
      painter.line(a.x + 1, a.y, b.x + 1, b.y, C[3], alpha * 0.65)
      painter.line(a.x - 1, a.y, b.x - 1, b.y, C[3], alpha * 0.65)
      painter.line(a.x, a.y, b.x, b.y, C[4], alpha * 0.85)
      painter.line(a.x, a.y, b.x, b.y, WHITE, alpha)
      const steps = Math.max(1, Math.ceil(Math.hypot(b.x - a.x, b.y - a.y) / 4))
      for (let s = 1; s < steps; s += 1) {
        const u = s / steps
        painter.glow(a.x + (b.x - a.x) * u, a.y + (b.y - a.y) * u, width, C[4], 0.35 * alpha)
      }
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
