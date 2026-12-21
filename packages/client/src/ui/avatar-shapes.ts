/**
 * 创建 Bot 时可选的体形轮廓。
 *
 * 上游 GrokBot 的体形只是「圆角矩形」，在 32px 下几乎分辨不出差异。
 * 这里改用封闭曲线路径：花瓣、云朵、水滴、叶片、宝石、星形等，
 * 路径坐标系与引擎一致（中心 114.2705，半径约 100），眼睛仍由引擎裁剪进身体。
 */

import type { BotAvatarShape } from "@hl/contracts";
import type { GrokShape } from "./grokbot/data.js";

export type AvatarShape = GrokShape & { path: string };

const CENTER = 114.2705;
const RADIUS = 100;

type Point = readonly [number, number];

function fmt(value: number): string {
  const rounded = Math.round(value * 100) / 100;
  return Object.is(rounded, -0) ? "0" : String(rounded);
}

function toAbsolute([x, y]: Point): Point {
  return [CENTER + x * RADIUS, CENTER + y * RADIUS];
}

/** 闭合 Catmull-Rom → 三次贝塞尔，得到连续光滑的有机轮廓 */
function smooth(points: readonly Point[]): string {
  const absolute = points.map(toAbsolute);
  const count = absolute.length;
  if (count < 3) return "";
  const first = absolute[0]!;
  let path = `M ${fmt(first[0])} ${fmt(first[1])}`;
  for (let index = 0; index < count; index += 1) {
    const p0 = absolute[(index - 1 + count) % count]!;
    const p1 = absolute[index]!;
    const p2 = absolute[(index + 1) % count]!;
    const p3 = absolute[(index + 2) % count]!;
    const c1x = p1[0] + (p2[0] - p0[0]) / 6;
    const c1y = p1[1] + (p2[1] - p0[1]) / 6;
    const c2x = p2[0] - (p3[0] - p1[0]) / 6;
    const c2y = p2[1] - (p3[1] - p1[1]) / 6;
    path +=
      ` C ${fmt(c1x)} ${fmt(c1y)} ${fmt(c2x)} ${fmt(c2y)} ` +
      `${fmt(p2[0])} ${fmt(p2[1])}`;
  }
  return path + " Z";
}

/** 圆角多边形：顶点用二次贝塞尔收圆，适合宝石、星形、六边形 */
function roundedPolygon(points: readonly Point[], radius: number): string {
  const absolute = points.map(toAbsolute);
  const count = absolute.length;
  const limit = radius * RADIUS;
  let path = "";
  for (let index = 0; index < count; index += 1) {
    const prev = absolute[(index - 1 + count) % count]!;
    const current = absolute[index]!;
    const next = absolute[(index + 1) % count]!;
    const inLength = Math.hypot(prev[0] - current[0], prev[1] - current[1]) || 1;
    const outLength = Math.hypot(next[0] - current[0], next[1] - current[1]) || 1;
    const corner = Math.min(limit, inLength * 0.45, outLength * 0.45);
    const enterX = current[0] + ((prev[0] - current[0]) / inLength) * corner;
    const enterY = current[1] + ((prev[1] - current[1]) / inLength) * corner;
    const exitX = current[0] + ((next[0] - current[0]) / outLength) * corner;
    const exitY = current[1] + ((next[1] - current[1]) / outLength) * corner;
    path +=
      (index === 0
        ? `M ${fmt(enterX)} ${fmt(enterY)}`
        : ` L ${fmt(enterX)} ${fmt(enterY)}`) +
      ` Q ${fmt(current[0])} ${fmt(current[1])} ${fmt(exitX)} ${fmt(exitY)}`;
  }
  return path + " Z";
}

function polar(
  count: number,
  radius: (angle: number) => number,
  scaleX = 1,
  scaleY = 1,
): Point[] {
  const points: Point[] = [];
  for (let index = 0; index < count; index += 1) {
    const angle = (index / count) * Math.PI * 2;
    const distance = radius(angle);
    points.push([Math.cos(angle) * distance * scaleX, Math.sin(angle) * distance * scaleY]);
  }
  return points;
}

function superellipse(count: number, exponent: number): Point[] {
  const points: Point[] = [];
  for (let index = 0; index < count; index += 1) {
    const angle = (index / count) * Math.PI * 2;
    const cos = Math.cos(angle);
    const sin = Math.sin(angle);
    points.push([
      Math.sign(cos) * Math.pow(Math.abs(cos), 2 / exponent),
      Math.sign(sin) * Math.pow(Math.abs(sin), 2 / exponent),
    ]);
  }
  return points;
}

function make(path: string, overrides: Partial<GrokShape> = {}): AvatarShape {
  return {
    faceX: -32,
    faceY: 48,
    faceScaleX: 0.88,
    faceScaleY: 0.88,
    eyeScale: 1.08,
    squashOnTurn: false,
    radius: "50%",
    aspectX: 1,
    aspectY: 1,
    ...overrides,
    path,
  };
}

function circlePath(): string {
  const left = fmt(CENTER - RADIUS);
  const right = fmt(CENTER + RADIUS);
  const center = fmt(CENTER);
  return (
    `M ${left} ${center} A ${RADIUS} ${RADIUS} 0 1 1 ${right} ${center} ` +
    `A ${RADIUS} ${RADIUS} 0 1 1 ${left} ${center} Z`
  );
}

export const AVATAR_SHAPES: Record<BotAvatarShape, AvatarShape> = {
  // 正圆：最基础的头像
  circle: make(circlePath(), { faceScaleX: 0.9, faceScaleY: 0.9 }),
  // 六瓣花：创建弹窗的大预览，也是主 Bot 的新脸
  blob: make(
    smooth(polar(72, (angle) => 0.86 + 0.14 * Math.cos(6 * (angle - Math.PI / 2)))),
    { faceScaleX: 0.86, faceScaleY: 0.86 },
  ),
  // 鹅卵石：横向略扁的圆润轮廓
  pebble: make(
    smooth(polar(64, (angle) => 0.94 + 0.05 * Math.cos(3 * angle), 1, 0.78)),
    { faceScaleX: 0.9, faceScaleY: 0.74 },
  ),
  // 豆子：一侧收腰的斜向豆形
  bean: make(
    smooth([
      [0, -0.92],
      [0.6, -0.68],
      [0.9, 0],
      [0.62, 0.6],
      [0.05, 0.9],
      [-0.45, 0.72],
      [-0.78, 0.25],
      [-0.62, -0.25],
      [-0.2, -0.42],
      [-0.05, -0.8],
    ]),
    { faceScaleX: 0.78, faceScaleY: 0.84 },
  ),
  // 超椭圆：介于圆和方之间的柔和方块
  squircle: make(smooth(superellipse(64, 3.2)), { faceScaleX: 0.9, faceScaleY: 0.9 }),
  // 六边形
  hex: make(
    roundedPolygon(
      [
        [0, -0.96],
        [0.84, -0.48],
        [0.84, 0.48],
        [0, 0.96],
        [-0.84, 0.48],
        [-0.84, -0.48],
      ],
      0.16,
    ),
  ),
  // 宝石：上尖下宽的多面体轮廓
  gem: make(
    roundedPolygon(
      [
        [0, -0.95],
        [0.78, -0.3],
        [0.58, 0.72],
        [0, 0.96],
        [-0.58, 0.72],
        [-0.78, -0.3],
      ],
      0.14,
    ),
    { faceScaleX: 0.74, faceScaleY: 0.8 },
  ),
  // 云朵：三个圆瓣，底部更宽
  cloud: make(
    smooth(polar(72, (angle) => 0.82 + 0.18 * Math.cos(3 * (angle - Math.PI / 2)), 1.04, 0.9)),
    { faceScaleX: 0.84, faceScaleY: 0.78 },
  ),
  // 水滴：上方收尖，底部圆润
  teardrop: make(
    smooth([
      [0, -1],
      [0.42, -0.58],
      [0.78, 0.02],
      [0.6, 0.58],
      [0, 0.94],
      [-0.6, 0.58],
      [-0.78, 0.02],
      [-0.42, -0.58],
    ]),
    { faceY: 44, faceScaleX: 0.76, faceScaleY: 0.8 },
  ),
  // 叶片：两头尖、中间鼓
  leaf: make(
    smooth([
      [0, -1],
      [0.55, -0.48],
      [0.68, 0.1],
      [0.42, 0.68],
      [0, 1],
      [-0.42, 0.68],
      [-0.68, 0.1],
      [-0.55, -0.48],
    ]),
    { faceScaleX: 0.72, faceScaleY: 0.85 },
  ),
  // 竖长胶囊
  tablet: make(
    roundedPolygon(
      [
        [-0.58, -0.96],
        [0.58, -0.96],
        [0.58, 0.96],
        [-0.58, 0.96],
      ],
      0.26,
    ),
    { faceScaleX: 0.55, faceScaleY: 0.9 },
  ),
  // 横长胶囊
  capsule: make(
    roundedPolygon(
      [
        [-0.96, -0.52],
        [0.96, -0.52],
        [0.96, 0.52],
        [-0.96, 0.52],
      ],
      0.5,
    ),
    { faceScaleX: 0.9, faceScaleY: 0.55, eyeScale: 0.9 },
  ),
  // 圆角楔形
  wedge: make(
    roundedPolygon(
      [
        [-0.9, 0.72],
        [0.9, 0.52],
        [0.12, -0.96],
      ],
      0.22,
    ),
    { faceY: 52, faceScaleX: 0.7, faceScaleY: 0.7 },
  ),
  // 拱形：平底圆顶
  arch: make(
    roundedPolygon(
      [
        [-0.82, 0.78],
        [-0.82, -0.02],
        [-0.56, -0.7],
        [0.56, -0.7],
        [0.82, -0.02],
        [0.82, 0.78],
      ],
      0.14,
    ),
    { faceY: 46, faceScaleX: 0.78, faceScaleY: 0.82 },
  ),
};
