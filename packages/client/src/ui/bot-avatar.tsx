/**
 * 像素头像（BotPixel 风格）：名字哈希 → 确定性像素脸，同名永远同脸。
 * working（Bot 有活跃 Turn）时加动画，模拟「工作时变身」。
 */

function hashName(name: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < name.length; index += 1) {
    hash ^= name.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

function nextBits(bits: number): number {
  let value = bits;
  value = (value ^ (value << 13)) >>> 0;
  value = (value ^ (value >>> 7)) >>> 0;
  value = (value ^ (value << 17)) >>> 0;
  return value;
}

/** 6×6 左右对称网格 + 眼睛/嘴，完全由名字决定 */
function buildGrid(name: string): boolean[][] {
  let bits = hashName(name) || 1;
  const half: boolean[][] = [];
  for (let row = 0; row < 6; row += 1) {
    const line: boolean[] = [];
    for (let col = 0; col < 3; col += 1) {
      bits = nextBits(bits);
      line.push(bits % 2 === 1);
    }
    half.push(line);
  }
  const grid = half.map((line) => [line[0], line[1], line[2], line[2], line[1], line[0]]);
  // 眼睛（第 2 行）与嘴（第 5 行）固定，保证像一张脸
  grid[1] = [false, true, false, false, true, false];
  grid[4] = [false, false, true, true, false, false];
  return grid;
}

export function BotAvatar({
  name,
  size = 32,
  working = false,
  className = "",
}: {
  name: string;
  size?: number;
  working?: boolean;
  className?: string;
}) {
  const hue = hashName(name) % 360;
  const grid = buildGrid(name);
  const body = `hsl(${hue} 72% 62%)`;
  const face = `hsl(${hue} 45% 16%)`;
  const background = `hsl(${hue} 32% 18%)`;
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 6 6"
      aria-hidden="true"
      className={"bot-avatar block " + (working ? "bot-avatar-working " : "") + className}
    >
      <rect width="6" height="6" fill={background} />
      {grid.flatMap((line, row) =>
        line.map((filled, col) =>
          filled ? (
            <rect key={row + "-" + col} x={col} y={row} width="1" height="1" fill={body} />
          ) : null,
        ),
      )}
      {/* 眼睛与嘴用深色覆盖，呈现「脸」 */}
      <rect x="1" y="1" width="1" height="1" fill={face} />
      <rect x="4" y="1" width="1" height="1" fill={face} />
      <rect x="2" y="4" width="2" height="1" fill={face} />
    </svg>
  );
}
