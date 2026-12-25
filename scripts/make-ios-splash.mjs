/**
 * 生成 iOS 主屏 PWA 启动图（apple-touch-startup-image）到 apps/web/public/splash/。
 * 用法：node scripts/make-ios-splash.mjs
 * 修改设备清单后重新运行，并同步 apps/web/index.html 里的 <link rel="apple-touch-startup-image">。
 */
import { mkdir, readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(root, "apps/web/public/splash");
const iconPath = path.join(root, "apps/web/public/icons/icon-512.png");

// 逻辑尺寸（CSS px）+ 像素倍率，覆盖常见 iPhone 主屏竖屏尺寸。
const devices = [
  { w: 440, h: 956, scale: 3 },
  { w: 430, h: 932, scale: 3 },
  { w: 428, h: 926, scale: 3 },
  { w: 414, h: 896, scale: 3 },
  { w: 414, h: 896, scale: 2 },
  { w: 414, h: 736, scale: 3 },
  { w: 402, h: 874, scale: 3 },
  { w: 393, h: 852, scale: 3 },
  { w: 390, h: 844, scale: 3 },
  { w: 375, h: 812, scale: 3 },
  { w: 375, h: 667, scale: 2 },
  { w: 360, h: 780, scale: 3 },
];

const themes = {
  light: { bg: "#f9f8f6", fg: "#1f1e1c" },
  dark: { bg: "#141413", fg: "#f0eee8" },
};

const iconBase64 = (await readFile(iconPath)).toString("base64");
await mkdir(outDir, { recursive: true });

const browser = await chromium.launch();
try {
  for (const device of devices) {
    const width = device.w * device.scale;
    const height = device.h * device.scale;
    const iconCss = Math.round(device.w * 0.22);
    const titleCss = Math.round(device.w * 0.048);
    for (const [themeName, theme] of Object.entries(themes)) {
      const page = await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 1 });
      await page.setContent(
        `<!doctype html><html><head><style>
          html, body { margin: 0; width: 100%; height: 100%; overflow: hidden; background: ${theme.bg}; }
          body { display: flex; align-items: center; justify-content: center; }
          .wrap { display: flex; flex-direction: column; align-items: center; gap: 18px; }
          img { width: ${iconCss}px; height: ${iconCss}px; border-radius: 22%; display: block; }
          .title { font-family: -apple-system, "SF Pro Display", system-ui, sans-serif; font-size: ${titleCss}px;
                   font-weight: 600; letter-spacing: 0.02em; color: ${theme.fg}; }
        </style></head><body><div class="wrap">
          <img src="data:image/png;base64,${iconBase64}" alt="">
          <div class="title">HL Agents</div>
        </div></body></html>`,
      );
      const file = path.join(outDir, `${width}x${height}-${themeName}.png`);
      await page.screenshot({ path: file, type: "png" });
      await page.close();
      console.log("generated", path.relative(root, file));
    }
  }
} finally {
  await browser.close();
}
