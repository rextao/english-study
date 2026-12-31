/**
 * 像素核爆（nuke）：和魔法飞弹 / 冰枪 / 闪电召唤同一套接口与画布规格，属于「魔法攻击」特效之一。
 *
 * 视觉参考 pixelfx 的 explosions/nuke（MIT，https://github.com/patch-gg/pixelfx）：
 * 落点闪光 → 火球蘑菇云（火球 + 云盖 + 烟柱）→ 冲击环 + 飞散火星 / 碎屑 / 烟团。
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
/** 起爆前的极短聚光、爆炸后特效持续（秒） */
const CHARGE = 0.08
const AFTER = 1.42
const TOTAL = CHARGE + AFTER

/** 4×4 有序抖动阈值：半透明像素按格子决定画不画 */
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map(v => (v + 0.5) / 16)

/** 核爆色板：暗红 → 橙黄 → 白；后几项给烟尘和碎屑 */
const PALETTE = [
  '#1a0a0a',
  '#4a1208',
  '#8f240b',
  '#d94a12',
  '#ff8a1f',
  '#ffd15c',
  '#fff3b0',
  '#ffffff',
  '#2b2422',
  '#4a3f3a',
  '#6e6058',
]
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

type ParticleKind = 'ember' | 'debris' | 'smoke'

interface Particle {
  x: number
  y: number
  vx: number
  vy: number
  life: number
  max: number
  size: number
  color: Color
  kind: ParticleKind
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
  /** 每个烟团的随机相位，让烟云轮廓不规则 */
  seed: number
  particles: Particle[]
  lights: Light[]
}

/** 低分辨率画布上的蘑菇云尺寸 */
const FIRE_RADIUS = 24
const STEM_HEIGHT = 16
const CAP_HEIGHT = 14

/** 一个核爆实例，存活时间结束后自动移除 */
export class NukeFx {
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

  /** 在目标点引爆；画布没准备好时返回 false，调用方可直接结算伤害 */
  fire(launch: MissileLaunch): boolean {
    if (!this.frame || !this.cssW || !this.cssH) return false
    this.shots.push({
      x1: launch.x1 / this.scale,
      y1: launch.y1 / this.scale,
      cssX1: launch.x1,
      cssY1: launch.y1,
      damage: launch.damage,
      t: 0,
      impacted: false,
      seed: Math.random() * 1000,
      particles: [],
      lights: [],
    })
    this.dirty = true
    return true
  }

  /** 推进所有核爆，返回这一帧命中的目标（命中伤害由调用方结算） */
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

  /** 把当前核爆画到画布上；没有核爆时只清一次 */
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

  /** 清掉所有核爆并立刻擦干净画布 */
  reset() {
    this.shots = []
    if (this.ctx && this.imageData) {
      this.imageData.data.fill(0)
      this.ctx.putImageData(this.imageData, 0, 0)
    }
    this.dirty = true
  }

  /** 起爆：强闪光 + 火星 / 碎屑 / 烟团 */
  private impact(shot: Shot) {
    shot.lights.push({ x: shot.x1, y: shot.y1, radius: 78, color: C[6], k: 1.2, life: 0.6, max: 0.6 })
    shot.lights.push({ x: shot.x1, y: shot.y1, radius: 34, color: WHITE, k: 1, life: 0.18, max: 0.18 })
    // 火星：向上、向四周飞散
    for (let i = 0; i < 26; i += 1) {
      const angle = rand(0, TAU)
      const speed = rand(50, 140) * (1 - 0.45 * Math.max(0, Math.sin(angle)))
      shot.particles.push({
        x: shot.x1,
        y: shot.y1,
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - 20,
        life: rand(0.25, 0.7),
        max: 0.7,
        size: rand(0.8, 1.6),
        color: C[Math.random() < 0.4 ? 6 : 4],
        kind: 'ember',
      })
    }
    // 深色碎屑：带重力往下掉
    for (let i = 0; i < 18; i += 1) {
      const angle = rand(0, TAU)
      const speed = rand(40, 120)
      shot.particles.push({
        x: shot.x1 + rand(-3, 3),
        y: shot.y1 + rand(-3, 3),
        vx: Math.cos(angle) * speed,
        vy: Math.sin(angle) * speed - 30,
        life: rand(0.5, 1),
        max: 1,
        size: rand(0.6, 1.3),
        color: C[Math.random() < 0.5 ? 8 : 9],
        kind: 'debris',
      })
    }
    // 烟团：从火球位置往上飘，越飘越大
    for (let i = 0; i < 16; i += 1) {
      const angle = rand(0, TAU)
      const distance = rand(2, 10)
      shot.particles.push({
        x: shot.x1 + Math.cos(angle) * distance,
        y: shot.y1 - STEM_HEIGHT * 0.6 + Math.sin(angle) * distance,
        vx: rand(-14, 14),
        vy: rand(-38, -14),
        life: rand(0.7, 1.3),
        max: 1.3,
        size: rand(3, 6),
        color: C[Math.random() < 0.45 ? 10 : 9],
        kind: 'smoke',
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
      if (p.kind === 'smoke') {
        p.vx -= p.vx * 0.6 * dt
        p.vy -= p.vy * 0.4 * dt + 10 * dt
      } else {
        p.vx -= p.vx * 1.2 * dt
        p.vy -= p.vy * 1.2 * dt
        p.vy += (p.kind === 'debris' ? 150 : 60) * dt
      }
      p.x += p.vx * dt
      p.y += p.vy * dt
    }
  }

  private drawShot(painter: Painter, shot: Shot) {
    const t = shot.t
    if (t < CHARGE) {
      // 起爆前极短的聚光点
      const k = t / CHARGE
      painter.glow(shot.x1, shot.y1, 14 * k, C[5], 0.7 * k)
      painter.circle(shot.x1, shot.y1, 1.5 * k, WHITE, k)
      return
    }
    const age = t - CHARGE
    const fade = 1 - clamp((age - AFTER * 0.7) / (AFTER * 0.3))

    // 第一下强闪光
    if (age < 0.16) {
      const k = 1 - age / 0.16
      painter.glow(shot.x1, shot.y1, 60 * k + 20, C[6], 0.9 * k)
      painter.circle(shot.x1, shot.y1, 10 * k + 2, WHITE, k)
    }

    // 冲击环：一圈快速扩散的火环
    if (age < 0.55) {
      const e = age / 0.55
      const alpha = Math.min(1, (1 - e) * 1.6)
      painter.ring(shot.x1, shot.y1, 6 + 42 * easeOutCubic(e), Math.max(1, 3 * (1 - e)), e < 0.3 ? C[5] : C[3], alpha)
    }

    // 烟柱：从落点往上撑起，越老越偏烟灰色
    const grow = easeOutCubic(clamp(age / 0.45))
    const stemH = STEM_HEIGHT * grow
    if (stemH > 0.5) {
      const stemTop = shot.y1 - stemH
      for (let y = shot.y1; y >= stemTop; y -= 1) {
        const u = clamp((shot.y1 - y) / stemH)
        const width = 2.2 + 3 * u * grow
        const color = age < 0.35 ? C[4] : age < 0.75 ? C[3] : C[9]
        painter.circle(shot.x1 + Math.sin(y * 0.7 + shot.seed) * 0.8, y, width, color, fade * (0.9 - 0.25 * u))
        painter.circle(shot.x1 + Math.sin(y * 0.7 + shot.seed) * 0.8, y, width * 0.55, age < 0.3 ? C[5] : C[10], fade * 0.8)
      }
    }

    // 蘑菇云盖 + 火球：先猛的火球，随后转为烟云
    const fireAge = clamp(age / 0.5)
    const radius = FIRE_RADIUS * easeOutCubic(fireAge)
    if (radius > 0.5) {
      const capY = shot.y1 - Math.max(stemH, CAP_HEIGHT * grow)
      // 云盖（火球顶部）：偏大一圈的深橙 / 烟灰
      painter.circle(shot.x1, capY, radius, age < 0.5 ? C[3] : C[9], fade * 0.92)
      painter.circle(shot.x1, capY, radius * 0.78, age < 0.4 ? C[4] : C[10], fade * 0.92)
      if (age < 0.35) {
        painter.circle(shot.x1, capY, radius * 0.52, C[5], fade)
        painter.circle(shot.x1, capY, radius * 0.3, C[6], fade)
        painter.circle(shot.x1, capY, radius * 0.14, WHITE, fade)
      } else {
        // 火球冷却：云盖里透出残余火光
        const glowK = clamp(1 - (age - 0.35) / 0.5)
        painter.circle(shot.x1, capY, radius * 0.5, C[4], fade * glowK)
        painter.circle(shot.x1, capY, radius * 0.25, C[5], fade * glowK)
      }
      painter.glow(shot.x1, capY, radius * 1.5, C[4], 0.55 * fade * clamp(1 - age / 0.8))
    }

    // 飞散粒子
    for (const p of shot.particles) {
      const k = clamp(p.life / p.max)
      if (p.kind === 'smoke') {
        const r = p.size * (1 + (1 - k) * 1.6)
        painter.circle(p.x, p.y, r, p.color, k * 0.5)
        continue
      }
      const speed = Math.hypot(p.vx, p.vy) || 1
      const ux = p.vx / speed
      const uy = p.vy / speed
      if (p.kind === 'ember') {
        const len = Math.min(8, 1.5 + speed * 0.035) * p.size
        painter.line(p.x - ux * len, p.y - uy * len, p.x, p.y, p.color, k > 0.3 ? 1 : k / 0.3)
        painter.dot(p.x, p.y, WHITE, k > 0.4 ? 1 : k / 0.4)
        painter.glow(p.x, p.y, 3 + p.size * 2, p.color, 0.4 * k)
      } else {
        painter.dot(p.x, p.y, p.color, k > 0.3 ? 1 : k / 0.3)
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
