/**
 * 浏览器登录/人机验证辅助：按页面文本与截图场景分类，决定由 Agent 自动处理
 * 还是暂停并交给用户接管。识别本身不绕过行为风控；静态图片验证码由模型看截图填写。
 */
export type BrowserAuthChallengeKind =
  | "none"
  | "password"
  | "static_captcha"
  | "otp"
  | "qr_login"
  | "slider_captcha"
  | "human_takeover";

export interface BrowserAuthSignals {
  url?: string;
  title?: string;
  text?: string;
  hasPasswordInput?: boolean;
  hasCaptchaImage?: boolean;
  hasQrCode?: boolean;
  hasSlider?: boolean;
}

export interface BrowserAuthDetection {
  kind: BrowserAuthChallengeKind;
  autoSolvable: boolean;
  needsHuman: boolean;
  needsCode: boolean;
  /** 给模型的下一步动作建议 */
  guidance: string;
  matched: string[];
}

const SLIDER_PATTERNS = [
  /滑块/,
  /拖动.*(?:滑|验证|拼图)/,
  /向右滑|滑动验证|按住.*拖/,
  /slide\s+(?:to|the)\s+(?:right|verify|unlock)/i,
  /drag\s+(?:the\s+)?(?:slider|puzzle)/i,
  /rotate\s+(?:the\s+)?(?:image|puzzle)/i,
  /旋转验证|点选验证|请依次点击|按顺序点击/,
];

const QR_PATTERNS = [/扫码登录/, /二维码登录/, /scan\s+(?:the\s+)?qr/i, /qr\s*code\s+login/i, /使用.*(?:app|手机).*扫码/];

const STATIC_CAPTCHA_PATTERNS = [
  /图形验证码|图片验证码|字符验证码|图形码|验证码图片/,
  /captcha/i,
  /security\s+code/i,
  /输入.*验证码.*(?:图片|字符)/,
];

const OTP_PATTERNS = [
  /短信验证码|邮箱验证码|邮件验证码|动态验证码|一次性验证码/,
  /verification\s+code|one[- ]time\s+(?:code|password)|otp/i,
  /发送验证码|获取验证码|code\s+sent/i,
];

const PASSWORD_PATTERNS = [/密码登录/, /输入密码/, /password/i];

function normalizeText(signals: BrowserAuthSignals): string {
  return [signals.title ?? "", signals.text ?? ""].join("\n");
}

function matches(patterns: RegExp[], text: string): string[] {
  const out: string[] = [];
  for (const pattern of patterns) {
    const match = pattern.exec(text);
    if (match) out.push(match[0]);
  }
  return out;
}

export function detectBrowserAuthChallenge(signals: BrowserAuthSignals): BrowserAuthDetection {
  const text = normalizeText(signals);
  const slider = signals.hasSlider === true || matches(SLIDER_PATTERNS, text).length > 0;
  if (slider) {
    return {
      kind: "slider_captcha",
      autoSolvable: false,
      needsHuman: true,
      needsCode: false,
      guidance: "检测到滑块/点选/旋转/行为验证：暂停当前步骤并请求人工接管同一个浏览器会话，完成后继续原步骤。",
      matched: matches(SLIDER_PATTERNS, text),
    };
  }
  const qr = signals.hasQrCode === true || matches(QR_PATTERNS, text).length > 0;
  if (qr) {
    return {
      kind: "qr_login",
      autoSolvable: false,
      needsHuman: true,
      needsCode: false,
      guidance: "检测到扫码登录：截取二维码或把当前页面交给用户扫码，登录成功后继续当前步骤。",
      matched: matches(QR_PATTERNS, text),
    };
  }
  const staticCaptcha = signals.hasCaptchaImage === true || matches(STATIC_CAPTCHA_PATTERNS, text).length > 0;
  if (staticCaptcha) {
    return {
      kind: "static_captcha",
      autoSolvable: true,
      needsHuman: false,
      needsCode: true,
      guidance: "检测到图片/文本验证码：截图后识别图片中的字符并填入验证码输入框提交；失败可刷新重试 1-2 次。",
      matched: matches(STATIC_CAPTCHA_PATTERNS, text),
    };
  }
  const otp = matches(OTP_PATTERNS, text);
  if (otp.length > 0 && (signals.hasPasswordInput !== true || /验证码|code|otp/i.test(text))) {
    return {
      kind: "otp",
      autoSolvable: false,
      needsHuman: true,
      needsCode: true,
      guidance: "检测到短信/邮箱/动态验证码：若有授权的邮箱/TOTP 来源则自动获取并填写；否则提示用户在手机/桌面输入验证码，不写入聊天上下文。",
      matched: otp,
    };
  }
  if (signals.hasPasswordInput === true || matches(PASSWORD_PATTERNS, text).length > 0) {
    return {
      kind: "password",
      autoSolvable: true,
      needsHuman: false,
      needsCode: false,
      guidance: "检测到密码登录表单：从站点账号/Vault 注入用户名密码并提交，随后重新检查页面状态。",
      matched: matches(PASSWORD_PATTERNS, text),
    };
  }
  return {
    kind: "none",
    autoSolvable: true,
    needsHuman: false,
    needsCode: false,
    guidance: "未检测到登录或验证码挑战，继续当前操作。",
    matched: [],
  };
}
