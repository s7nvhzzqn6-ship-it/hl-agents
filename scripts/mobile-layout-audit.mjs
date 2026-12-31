/**
 * 手机端布局审计（Chromium 移动仿真 + 本地 Host）：
 *  - 竖屏 390x844 / 横屏 844x390（pointer: coarse）统一走移动端布局
 *  - 聊天 Markdown 字号、代码块复制按钮不与 <pre> 重叠且始终可见
 *  - 9 个主要页面无横向溢出；页头标题不被截断
 *  - 移动端 PageHeader（根页面无关闭/返回、非根页面有返回、触控按钮 ≥40px）
 *  - 设置页 Tab 换行且容器无横向滚动
 *  - 能力首页 HubCard 在移动端为紧凑横向行
 *  - theme-color 唯一且为浅色画布色 #f9f8f6
 *  - 横屏不显示 268px 桌面侧栏，侧栏按钮以抽屉（Modal）打开/关闭
 *  - 全程无未捕获 pageerror
 *
 * 需要先构建产物：pnpm web:build
 * 用法：pnpm mobile:audit（即 pnpm web:build && pnpm mobile:audit）
 */
import assert from "node:assert/strict";
import { cp, mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright";
import { startWebServer } from "@hl/host";
import { FakeProvider } from "../tests/fixtures/fake-provider.ts";

const IPHONE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1";

const HEADER_ACTION_LABELS = ["展开侧栏", "收起侧栏", "更多操作", "返回"];
const ROOT_FORBIDDEN_LABELS = ["关闭窗口", "关闭页面", "返回"];
const AUDIT_ROUTES = [
  "/chats",
  "/today",
  "/agents",
  "/connections",
  "/capabilities",
  "/library",
  "/routines",
  "/plugins",
  "/settings",
];

const LONG_QUESTION =
  "请用中文详细说明手机端布局优化的关键点：为什么横屏手机也不能显示桌面侧栏，页头在窄屏下如何保持标题完整、如何安排次要操作，以及聊天正文、代码块和表格在小屏幕上怎样保证可读性和可操作性？";
const MARKDOWN_REPLY = [
  "## 手机端布局核查",
  "",
  "下面列出本次核查覆盖的内容：",
  "",
  "- 移动端判定同时覆盖窄屏与横屏触控设备",
  "- 聊天正文与代码块在小屏上保持可读",
  "- 表格在窄屏内横向滚动而不撑破页面",
  "",
  "| 区域 | 竖屏宽度 | 横屏宽度 | 处理方式 |",
  "| --- | --- | --- | --- |",
  "| 聊天正文 | 390px | 844px | 字号不小于 15px 并占满可用宽度 |",
  "| 侧边栏 | 抽屉 | 抽屉 | 不显示 268px 桌面固定侧栏 |",
  "| 数据表格 | 横向滚动 | 横向滚动 | 外层滚动容器避免页面溢出 |",
  "| 页头操作 | 第二行 | 第二行 | 次要控件收纳到 mobileActions 区域 |",
  "",
  "```ts",
  'export const mobileLayoutAuditExample = "这是一行很长的 TypeScript 代码，用来验证代码块在窄屏上可以横向滚动，并且复制按钮固定显示在代码块顶部的标题条中，不会遮挡代码内容。";',
  "```",
  "",
  "以上为示例回复。",
].join("\n");

const workspace = await mkdtemp(path.join(os.tmpdir(), "hl-mobile-audit-"));
const distDir = path.join(workspace, "dist");

const failures = [];
function check(name, ok, detail = "") {
  if (ok) console.log("✔", name, detail);
  else {
    console.log("✖", name, detail);
    failures.push(name + (detail ? ` (${detail})` : ""));
  }
}

const makeTurn = (text) => [
  { type: "text", delta: text },
  { type: "usage", usage: { inputTokens: 8, outputTokens: 4 } },
  { type: "done", stopReason: "end" },
];

let server;
let browser;

async function apiCreateTurn(input, clientTurnId) {
  const res = await fetch(server.url + "/api/bots/main/turns", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ input, clientTurnId }),
  });
  assert.equal(res.status, 202, "create turn should return 202");
  const body = await res.json();
  assert.ok(body.turnId, "turnId should be returned");
  return body.turnId;
}

async function waitTurnDone(turnId) {
  const started = Date.now();
  while (Date.now() - started < 10_000) {
    const res = await fetch(server.url + "/api/bots/main/conversation");
    const body = await res.json();
    const turn = body.turns?.find((entry) => entry.id === turnId);
    if (turn && turn.status === "done") return turn;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("turn did not finish in time: " + turnId);
}

async function visit(page, route) {
  await page.goto(server.url + route, { waitUntil: "domcontentloaded" });
  await page.locator("header").first().waitFor({ state: "visible", timeout: 15_000 });
  await page.waitForTimeout(250);
}

async function markdownFontSize(page) {
  return page.evaluate(() => {
    const visible = [...document.querySelectorAll(".markdown")].filter((el) => {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
    });
    const target = visible.find((el) => el.querySelector("pre") || el.querySelector("table")) ?? visible[0];
    if (!target) return null;
    return parseFloat(getComputedStyle(target).fontSize);
  });
}

async function codeBlockState(page) {
  return page.evaluate(() => {
    const buttons = [...document.querySelectorAll('button[aria-label="复制代码"]')].filter((btn) => {
      const rect = btn.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    });
    const button = buttons[0];
    if (!button) return { missing: "copy button" };
    let container = button.parentElement;
    let pre = null;
    for (let depth = 0; depth < 4 && container; depth += 1) {
      pre = container.querySelector("pre");
      if (pre) break;
      container = container.parentElement;
    }
    pre ??= document.querySelector(".markdown pre");
    if (!pre) return { missing: "pre" };
    const b = button.getBoundingClientRect();
    const p = pre.getBoundingClientRect();
    const intersects = !(
      b.right <= p.left + 1 ||
      b.left >= p.right - 1 ||
      b.bottom <= p.top + 1 ||
      b.top >= p.bottom - 1
    );
    return {
      opacity: parseFloat(getComputedStyle(button).opacity),
      intersects,
      button: { left: b.left, top: b.top, right: b.right, bottom: b.bottom },
      pre: { left: p.left, top: p.top, right: p.right, bottom: p.bottom },
    };
  });
}

async function pageOverflow(page) {
  return page.evaluate(() => ({
    scrollWidth: document.documentElement.scrollWidth,
    innerWidth: window.innerWidth,
  }));
}

async function headerTitleState(page) {
  return page.evaluate(() => {
    const h1 = document.querySelector("header h1");
    if (!h1) return null;
    return {
      text: h1.textContent?.trim() ?? "",
      scrollWidth: h1.scrollWidth,
      clientWidth: h1.clientWidth,
    };
  });
}

async function visibleButtonLabels(page, labels) {
  return page.evaluate((wanted) => {
    const set = new Set(wanted);
    return [...document.querySelectorAll("button[aria-label]")]
      .filter((btn) => {
        const rect = btn.getBoundingClientRect();
        const style = getComputedStyle(btn);
        return (
          rect.width > 0 &&
          rect.height > 0 &&
          style.display !== "none" &&
          style.visibility !== "hidden" &&
          set.has(btn.getAttribute("aria-label") ?? "")
        );
      })
      .map((btn) => btn.getAttribute("aria-label"));
  }, labels);
}

async function headerActionButtons(page) {
  return page.evaluate((wanted) => {
    const set = new Set(wanted);
    return [...document.querySelectorAll("header button[aria-label]")]
      .filter((btn) => {
        const rect = btn.getBoundingClientRect();
        const style = getComputedStyle(btn);
        return (
          rect.width > 0 &&
          rect.height > 0 &&
          style.display !== "none" &&
          style.visibility !== "hidden" &&
          set.has(btn.getAttribute("aria-label") ?? "")
        );
      })
      .map((btn) => {
        const rect = btn.getBoundingClientRect();
        return {
          label: btn.getAttribute("aria-label"),
          width: Math.round(rect.width * 10) / 10,
          height: Math.round(rect.height * 10) / 10,
        };
      });
  }, HEADER_ACTION_LABELS);
}

async function settingsTabsState(page) {
  return page.evaluate(() => {
    const visible = (el) => {
      const rect = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return rect.width > 0 && rect.height > 0 && style.display !== "none" && style.visibility !== "hidden";
    };
    const tabs = [...document.querySelectorAll('[role="tab"]')].filter(visible);
    const tablist = document.querySelector('[role="tablist"]');
    const box = (el) => ({
      scrollWidth: el.scrollWidth,
      clientWidth: el.clientWidth,
      overflowX: getComputedStyle(el).overflowX,
    });
    const parent = tablist?.parentElement ?? null;
    let scrollContainer = null;
    let cursor = parent;
    while (cursor && cursor !== document.body) {
      const overflowX = getComputedStyle(cursor).overflowX;
      if (overflowX === "auto" || overflowX === "scroll") {
        scrollContainer = box(cursor);
        break;
      }
      cursor = cursor.parentElement;
    }
    return {
      innerWidth: window.innerWidth,
      tabs: tabs.map((tab) => {
        const rect = tab.getBoundingClientRect();
        return { text: tab.textContent?.trim() ?? "", left: rect.left, right: rect.right };
      }),
      tablist: tablist ? box(tablist) : null,
      parent: parent ? box(parent) : null,
      scrollContainer,
    };
  });
}

async function hubCardState(page) {
  return page.evaluate(() => {
    const exact = [...document.querySelectorAll("main h2, main a, main button")].find(
      (el) => el.textContent?.trim() === "技能库",
    );
    let node = exact;
    if (!node) {
      node = [...document.querySelectorAll("main *")].find((el) =>
        [...el.childNodes].some((child) => child.nodeType === 3 && child.textContent?.trim() === "技能库"),
      );
    }
    if (!node) return null;
    const card = node.closest("a, button") ?? node;
    const rect = card.getBoundingClientRect();
    return { tag: card.tagName, width: rect.width, height: rect.height };
  });
}

async function themeColorState(page) {
  return page.evaluate(() => {
    const metas = [...document.querySelectorAll('meta[name="theme-color"]')];
    return {
      count: metas.length,
      contents: metas.map((meta) => meta.getAttribute("content") ?? ""),
      bodyBackground: getComputedStyle(document.body).backgroundColor,
    };
  });
}

async function landscapeLayoutState(page) {
  return page.evaluate(() => {
    const visibleAsides = [...document.querySelectorAll("aside")]
      .filter((el) => {
        const rect = el.getBoundingClientRect();
        const style = getComputedStyle(el);
        return (
          rect.width > 0 &&
          rect.height > 0 &&
          style.display !== "none" &&
          style.visibility !== "hidden" &&
          rect.right > 0 &&
          rect.left < window.innerWidth
        );
      })
      .map((el) => {
        const rect = el.getBoundingClientRect();
        return { width: Math.round(rect.width * 10) / 10, role: el.getAttribute("role") };
      });
    const main = document.querySelector("main");
    return {
      innerWidth: window.innerWidth,
      asides: visibleAsides,
      mainWidth: main ? Math.round(main.getBoundingClientRect().width * 10) / 10 : null,
    };
  });
}

async function checkHeaderTouchTargets(page, label) {
  const buttons = await headerActionButtons(page);
  const tooSmall = buttons.filter((btn) => btn.width < 40 - 0.01 || btn.height < 40 - 0.01);
  check(
    `${label}页头触控按钮 ≥40px`,
    buttons.length > 0 && tooSmall.length === 0,
    buttons.length === 0
      ? "未找到侧栏/更多/返回按钮"
      : tooSmall.length > 0
        ? `过小: ${JSON.stringify(tooSmall)}`
        : JSON.stringify(buttons),
  );
}

try {
  await cp(path.resolve("apps/web/dist"), distDir, { recursive: true });
  server = await startWebServer({
    config: {
      apiKey: "fake",
      baseUrl: "http://fake",
      model: "fake",
      workspace: path.join(workspace, "workspace"),
      maxSteps: 4,
      maxToolCalls: 4,
      configPath: null,
    },
    provider: new FakeProvider([
      makeTurn(MARKDOWN_REPLY),
      makeTurn("第二条回复：用于确认多回合对话在手机端正常排布。"),
    ]),
    allowBash: false,
    dataDir: path.join(workspace, "web"),
    botsDir: path.join(workspace, "bots-registry"),
    skillsDir: path.join(workspace, "skills"),
    skillLocalDirs: [],
    port: 0,
    staticDir: distDir,
  });

  // 预置两个回合：长中文提问 + 含标题/列表/4 列表格/长行代码块的 Markdown 回复
  const turn1 = await apiCreateTurn(LONG_QUESTION, "ct-mobile-1");
  await waitTurnDone(turn1);
  const turn2 = await apiCreateTurn("再补一条简短回复，方便检查多回合排布。", "ct-mobile-2");
  await waitTurnDone(turn2);

  browser = await chromium.launch({ headless: true });
  const pageErrors = [];

  // —— 竖屏 iPhone（390x844@2）——
  const portrait = await browser.newContext({
    viewport: { width: 390, height: 844 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    userAgent: IPHONE_UA,
  });
  const page = await portrait.newPage();
  page.on("pageerror", (error) => pageErrors.push(`portrait: ${error.message}`));
  await page.goto(server.url + "/chats", { waitUntil: "domcontentloaded" });
  await page.getByTestId("composer-input").waitFor({ timeout: 15_000 });
  await page
    .locator('button[aria-label="复制代码"]')
    .first()
    .waitFor({ state: "visible", timeout: 15_000 })
    .catch(() => undefined);
  await page.waitForTimeout(250);

  // 1) Markdown 正文字号
  const fontSize = await markdownFontSize(page);
  check(
    "聊天 Markdown 正文字号 ≥15px",
    typeof fontSize === "number" && fontSize >= 15,
    `fontSize=${fontSize}`,
  );

  // 2) 代码块复制按钮：不遮挡 <pre> 且始终可见
  const codeState = await codeBlockState(page);
  check(
    "代码块复制按钮不与 <pre> 重叠",
    !codeState.missing && codeState.intersects === false,
    codeState.missing ? `缺少元素: ${codeState.missing}` : JSON.stringify(codeState),
  );
  check(
    "代码块复制按钮始终可见（opacity ≥0.9）",
    !codeState.missing && typeof codeState.opacity === "number" && codeState.opacity >= 0.9,
    codeState.missing ? `缺少元素: ${codeState.missing}` : `opacity=${codeState.opacity}`,
  );

  // 3) 根页面 /chats：无关闭/返回按钮
  const rootForbidden = await visibleButtonLabels(page, ROOT_FORBIDDEN_LABELS);
  check(
    "/chats 根页面没有关闭窗口/关闭页面/返回按钮",
    rootForbidden.length === 0,
    rootForbidden.length > 0 ? `发现: ${rootForbidden.join(", ")}` : "",
  );

  // 4) 根页面页头按钮触控尺寸
  await checkHeaderTouchTargets(page, "/chats ");

  // 5) theme-color 单标签且为浅色画布色
  const themeState = await themeColorState(page);
  const themeContent = (themeState.contents[0] ?? "").trim().toLowerCase();
  check(
    "theme-color 仅一个标签且内容为 #f9f8f6",
    themeState.count === 1 && themeContent === "#f9f8f6",
    `count=${themeState.count} contents=${JSON.stringify(themeState.contents)} bodyBackground=${themeState.bodyBackground}`,
  );

  // 6) 9 个页面无横向溢出，并顺带检查各页面专项
  for (const route of AUDIT_ROUTES) {
    await visit(page, route);
    const overflow = await pageOverflow(page);
    check(
      `${route} 无页面横向溢出`,
      overflow.scrollWidth <= overflow.innerWidth + 1,
      `scrollWidth=${overflow.scrollWidth} innerWidth=${overflow.innerWidth}`,
    );

    if (route === "/plugins" || route === "/today") {
      const title = await headerTitleState(page);
      check(
        `${route} 页头标题未被截断`,
        Boolean(title) && title.scrollWidth <= title.clientWidth + 1,
        title ? `${JSON.stringify(title)}` : "缺少 header h1",
      );
    }

    if (route === "/settings") {
      const backButtons = await visibleButtonLabels(page, ["返回"]);
      check(
        "/settings 非根页面显示返回按钮",
        backButtons.length > 0,
        backButtons.length > 0 ? "" : "未找到 aria-label=返回 的可见按钮",
      );
      await checkHeaderTouchTargets(page, "/settings ");

      await page
        .locator('[role="tab"]')
        .first()
        .waitFor({ state: "visible", timeout: 10_000 })
        .catch(() => undefined);
      const tabs = await settingsTabsState(page);
      const tabsInside =
        tabs.tabs.length > 0 &&
        tabs.tabs.every((tab) => tab.left >= -1 && tab.right <= tabs.innerWidth + 1);
      check(
        "设置页 Tab 换行后全部位于视口内",
        tabsInside,
        `innerWidth=${tabs.innerWidth} tabs=${JSON.stringify(tabs.tabs)}`,
      );
      const parentFits = Boolean(tabs.parent) && tabs.parent.scrollWidth <= tabs.parent.clientWidth + 1;
      const scrollFits =
        !tabs.scrollContainer ||
        tabs.scrollContainer.scrollWidth <= tabs.scrollContainer.clientWidth + 1;
      check(
        "设置页 Tab 容器无横向滚动溢出",
        parentFits && scrollFits,
        `parent=${JSON.stringify(tabs.parent)} scrollContainer=${JSON.stringify(tabs.scrollContainer)}`,
      );
    }

    if (route === "/capabilities") {
      await page
        .getByText("技能库", { exact: true })
        .first()
        .waitFor({ state: "visible", timeout: 10_000 })
        .catch(() => undefined);
      await page.waitForTimeout(250);
      const card = await hubCardState(page);
      check(
        "能力首页 HubCard 移动端为紧凑横向行（高度 ≤120px）",
        Boolean(card) && card.height <= 120,
        card ? JSON.stringify(card) : "未找到“技能库”HubCard",
      );
    }
  }

  // —— 横屏 iPhone（844x390，coarse pointer）——
  const landscape = await browser.newContext({
    viewport: { width: 844, height: 390 },
    deviceScaleFactor: 2,
    isMobile: true,
    hasTouch: true,
    userAgent: IPHONE_UA,
  });
  const landscapePage = await landscape.newPage();
  landscapePage.on("pageerror", (error) => pageErrors.push(`landscape: ${error.message}`));
  await landscapePage.goto(server.url + "/chats", { waitUntil: "domcontentloaded" });
  await landscapePage.getByTestId("composer-input").waitFor({ timeout: 15_000 });
  await landscapePage
    .locator(".markdown")
    .first()
    .waitFor({ state: "visible", timeout: 15_000 })
    .catch(() => undefined);
  await landscapePage.waitForTimeout(250);

  // 7) 横屏不显示桌面侧栏，主内容占满宽度
  const landscapeLayout = await landscapeLayoutState(landscapePage);
  const wideAsides = landscapeLayout.asides.filter((aside) => aside.width >= 200);
  check(
    "横屏不显示桌面侧栏（无宽度 ≥200px 的可见 aside）",
    wideAsides.length === 0,
    JSON.stringify(landscapeLayout.asides),
  );
  check(
    "横屏主内容区宽度 ≥800px",
    typeof landscapeLayout.mainWidth === "number" && landscapeLayout.mainWidth >= 800,
    `mainWidth=${landscapeLayout.mainWidth} innerWidth=${landscapeLayout.innerWidth}`,
  );

  // 8) 横屏页头仍为移动端行为：根页面无关闭/返回，侧栏按钮打开抽屉
  const landscapeForbidden = await visibleButtonLabels(landscapePage, ROOT_FORBIDDEN_LABELS);
  check(
    "横屏 /chats 根页面没有关闭窗口/关闭页面/返回按钮",
    landscapeForbidden.length === 0,
    landscapeForbidden.length > 0 ? `发现: ${landscapeForbidden.join(", ")}` : "",
  );
  const toggle = landscapePage
    .locator('header button[aria-label="展开侧栏"], header button[aria-label="收起侧栏"]')
    .first();
  const toggleVisible = await toggle.isVisible().catch(() => false);
  let dialogOpened = false;
  let dialogClosed = false;
  if (toggleVisible) {
    await toggle.click().catch(() => undefined);
    const dialog = landscapePage.locator('[role="dialog"][aria-label="侧栏"]');
    dialogOpened = await dialog
      .waitFor({ state: "visible", timeout: 3000 })
      .then(() => true)
      .catch(() => false);
    if (dialogOpened) {
      await landscapePage.keyboard.press("Escape");
      dialogClosed = await dialog
        .waitFor({ state: "hidden", timeout: 3000 })
        .then(() => true)
        .catch(() => false);
    }
  }
  check(
    "横屏点击侧栏按钮打开抽屉（Modal）",
    toggleVisible && dialogOpened,
    toggleVisible ? `dialogOpened=${dialogOpened}` : "未找到可见的侧栏按钮",
  );
  check(
    "横屏按 Escape 关闭侧栏抽屉",
    dialogClosed,
    dialogOpened ? `dialogClosed=${dialogClosed}` : "抽屉未打开",
  );

  // 9) 横屏聊天正文仍可读且不横向溢出
  const landscapeFontSize = await markdownFontSize(landscapePage);
  check(
    "横屏聊天 Markdown 正文字号 ≥15px",
    typeof landscapeFontSize === "number" && landscapeFontSize >= 15,
    `fontSize=${landscapeFontSize}`,
  );
  const landscapeOverflow = await pageOverflow(landscapePage);
  check(
    "横屏 /chats 无页面横向溢出",
    landscapeOverflow.scrollWidth <= landscapeOverflow.innerWidth + 1,
    `scrollWidth=${landscapeOverflow.scrollWidth} innerWidth=${landscapeOverflow.innerWidth}`,
  );

  check("页面无未捕获 JS 错误", pageErrors.length === 0, pageErrors.join(" | "));
} finally {
  await browser?.close().catch(() => undefined);
  await server?.close().catch(() => undefined);
  await rm(workspace, { recursive: true, force: true });
}

if (failures.length > 0) {
  console.error("mobile:audit failed:", failures.join("; "));
  process.exit(1);
}
console.log("mobile:audit passed");
