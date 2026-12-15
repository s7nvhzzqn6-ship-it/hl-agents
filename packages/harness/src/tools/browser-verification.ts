/**
 * 浏览器人机验证（「Verify you are human」复选框）的自动识别与点击。
 *
 * 桌面共享浏览器（Electron CDP）与无头运行时（Playwright）共用这里的页面探测脚本
 * 和结果解析；两边只负责把 probe 返回的坐标交给真实鼠标事件并等待验证通过。
 * 只处理复选框/页面级验证；滑块、图片点选等仍需调用 browser_handoff 请用户完成。
 */

export interface BrowserVerificationInfo {
  detected: boolean;
  solved: boolean;
  attempts: number;
  kind?: string;
  method?: string;
  reason?: string;
}

export interface BrowserVerificationClickTarget {
  x: number;
  y: number;
  source: string;
}

export interface BrowserVerificationProbe {
  detected: boolean;
  kind?: string;
  reason?: string;
  clickTargets: BrowserVerificationClickTarget[];
}

/**
 * 在页面主世界执行：识别 Cloudflare / hCaptcha / 通用「验证您是真人」验证页，
 * 返回探测结果与候选点击点（viewport CSS 像素，坐标相对可视区域左上角）。
 */
export const VERIFICATION_PROBE_EXPRESSION = `(() => {
  const norm = (value) => String(value || "").replace(/\\s+/g, " ").trim();
  const title = norm(document.title);
  const bodyText = document.body ? String(document.body.innerText || "") : "";
  const titleLower = title.toLowerCase();
  const bodyLower = bodyText.toLowerCase();
  const strongTitleMarkers = [
    "just a moment",
    "checking your browser",
    "正在进行安全验证",
    "verify you are human",
    "attention required",
    "ddos-guard",
    "human verification",
  ];
  const weakTitleMarkers = ["please wait", "请稍候", "安全验证"];
  const bodyMarkers = [
    "verify you are human",
    "verifying you are human",
    "confirm you are human",
    "checking your browser",
    "just a moment",
    "正在进行安全验证",
    "请完成安全验证",
    "确认您是真人",
    "验证您是真人",
    "请验证您是人类",
    "请验证您是真人",
    "i'm not a robot",
    "i am not a robot",
    "我不是机器人",
    "人机验证",
  ];
  const strongTitleHit = strongTitleMarkers.some((marker) => titleLower.indexOf(marker) >= 0);
  const weakTitleHit = weakTitleMarkers.some((marker) => titleLower.indexOf(marker) >= 0);
  const bodyHit = bodyMarkers.some((marker) => bodyLower.indexOf(marker) >= 0) && bodyText.length < 4000;

  const domSelectors = [
    "#challenge-stage",
    "#challenge-form",
    ".cf-turnstile",
    "#cf-chl-widget",
    "#turnstile-wrapper",
  ];
  let domHit = false;
  for (const selector of domSelectors) {
    try {
      if (document.querySelector(selector)) {
        domHit = true;
        break;
      }
    } catch (error) {
      // 忽略非法选择器
    }
  }

  const challengeFrameRe = /(challenges\\.cloudflare\\.com|challenge-platform|turnstile|hcaptcha\\.com|recaptcha|geetest|arkoselabs|funcaptcha)/i;
  const iframes = [];
  const seen = new Set();
  const collect = (root) => {
    if (!root || !root.querySelectorAll || iframes.length >= 24) return;
    const found = root.querySelectorAll("iframe");
    for (const frame of found) {
      if (!seen.has(frame) && iframes.length < 24) {
        seen.add(frame);
        iframes.push(frame);
      }
    }
    let all = [];
    try {
      all = root.querySelectorAll("*");
    } catch (error) {
      all = [];
    }
    for (const el of all) {
      if (el && el.shadowRoot) collect(el.shadowRoot);
    }
  };
  collect(document);

  const frames = [];
  for (const frame of iframes) {
    let src = "";
    let titleAttr = "";
    let nameAttr = "";
    let className = "";
    try {
      src = String(frame.getAttribute("src") || "");
      titleAttr = String(frame.getAttribute("title") || "");
      nameAttr = String(frame.getAttribute("name") || "");
      className = String(frame.className || "");
    } catch (error) {
      // 忽略
    }
    const marker = [src, titleAttr, nameAttr, frame.id, className].join(" ").toLowerCase();
    if (!challengeFrameRe.test(marker)) continue;
    let rect;
    try {
      rect = frame.getBoundingClientRect();
    } catch (error) {
      continue;
    }
    if (!rect || rect.width < 20 || rect.height < 16) continue;
    const visible =
      rect.bottom > 0 &&
      rect.right > 0 &&
      rect.top < (window.innerHeight || 10000) &&
      rect.left < (window.innerWidth || 10000);
    const srcKind = /cloudflare|turnstile/.test(marker)
      ? "turnstile"
      : /hcaptcha/.test(marker)
        ? "hcaptcha"
        : /recaptcha/.test(marker)
          ? "recaptcha"
          : "challenge";
    frames.push({
      left: rect.left,
      top: rect.top,
      width: rect.width,
      height: rect.height,
      visible,
      srcKind,
    });
  }

  const titleHit = strongTitleHit || weakTitleHit;
  // 「请稍候 / please wait」这类标题在普通页面加载时也会出现，必须同时有验证特征才算命中。
  const detected =
    frames.length > 0 ||
    bodyHit ||
    domHit ||
    strongTitleHit ||
    (weakTitleHit && (bodyHit || domHit || frames.length > 0));

  const targets = [];
  const humanRe = /(verify|human|robot|captcha|challenge|确认您是?真人|验证您是?真人|请验证|我不是机器人|人机验证|安全验证)/i;
  if (detected) {
    const directSelector = 'input[type="checkbox"], [role="checkbox"], button, [role="button"], label';
    let directCount = 0;
    try {
      for (const el of document.querySelectorAll(directSelector)) {
        if (directCount >= 4) break;
        let rect;
        try {
          rect = el.getBoundingClientRect();
        } catch (error) {
          continue;
        }
        if (!rect || rect.width < 4 || rect.height < 4) continue;
        if (
          rect.bottom < 0 ||
          rect.right < 0 ||
          rect.top > (window.innerHeight || 10000) ||
          rect.left > (window.innerWidth || 10000)
        ) {
          continue;
        }
        const label = norm(
          [
            el.getAttribute("aria-label"),
            el.getAttribute("title"),
            el.getAttribute("value"),
            el.textContent,
            el.id,
            el.className,
          ].join(" "),
        );
        if (!humanRe.test(label)) continue;
        targets.push({
          x: Math.round((rect.left + rect.width / 2) * 10) / 10,
          y: Math.round((rect.top + rect.height / 2) * 10) / 10,
          source: "page-checkbox",
        });
        directCount++;
      }
    } catch (error) {
      // 忽略
    }

    for (const frame of frames) {
      if (!frame.visible) continue;
      // 常见验证组件（Turnstile / hCaptcha / reCAPTCHA）的复选框都在 iframe 左侧垂直居中附近；
      // 第一次点标准位置，重试时依次点更靠右/居中的候选点。
      const x0 = frame.left + Math.min(28, Math.max(16, frame.width * 0.085));
      const y0 = frame.top + frame.height * 0.5;
      targets.push({
        x: Math.round(x0 * 10) / 10,
        y: Math.round(y0 * 10) / 10,
        source: "iframe-checkbox:" + frame.srcKind,
      });
      targets.push({
        x: Math.round((frame.left + Math.min(frame.width * 0.3, 46)) * 10) / 10,
        y: Math.round(y0 * 10) / 10,
        source: "iframe-checkbox-alt:" + frame.srcKind,
      });
      targets.push({
        x: Math.round((frame.left + frame.width * 0.5) * 10) / 10,
        y: Math.round((frame.top + frame.height * 0.5) * 10) / 10,
        source: "iframe-center:" + frame.srcKind,
      });
    }
  }

  let kind = "challenge";
  if (frames.some((frame) => frame.srcKind === "turnstile")) kind = "turnstile";
  else if (frames.length > 0) kind = frames[0].srcKind;
  else if (targets.length > 0) kind = "checkbox";

  const reasons = [];
  if (titleHit) reasons.push("title");
  if (bodyHit) reasons.push("text");
  if (frames.length > 0) reasons.push("iframe");
  if (domHit) reasons.push("dom");

  return {
    detected: detected,
    kind: kind,
    reason: reasons.join(","),
    clickTargets: targets.slice(0, 10),
  };
})()`;

/** 校验并规范化页面探测脚本的返回值；不是合法结构时返回 null。 */
export function parseVerificationProbe(value: unknown): BrowserVerificationProbe | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (typeof record.detected !== "boolean") return null;
  const clickTargets: BrowserVerificationClickTarget[] = [];
  if (Array.isArray(record.clickTargets)) {
    for (const item of record.clickTargets) {
      if (!item || typeof item !== "object" || Array.isArray(item)) continue;
      const entry = item as Record<string, unknown>;
      const x = Number(entry.x);
      const y = Number(entry.y);
      if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || y < 0) continue;
      clickTargets.push({
        x,
        y,
        source: typeof entry.source === "string" ? entry.source.slice(0, 80) : "unknown",
      });
      if (clickTargets.length >= 10) break;
    }
  }
  return {
    detected: record.detected,
    ...(typeof record.kind === "string" ? { kind: record.kind.slice(0, 40) } : {}),
    ...(typeof record.reason === "string" ? { reason: record.reason.slice(0, 80) } : {}),
    clickTargets,
  };
}

/** 给工具结果附加的人机验证说明；未检测到验证页时返回空字符串。 */
export function verificationSummary(info: BrowserVerificationInfo | undefined): string {
  if (!info?.detected) return "";
  const kind = info.kind ? `（${info.kind}）` : "";
  if (info.solved) {
    return `检测到人机验证${kind}，已自动点击「验证您是真人」复选框并等待通过（尝试 ${info.attempts} 次）。`;
  }
  return `检测到人机验证${kind}，自动点击复选框后仍未通过（已尝试 ${info.attempts} 次）。若页面是滑块、图片点选等验证，请调用 browser_handoff 请用户操作，不要反复点击。`;
}
