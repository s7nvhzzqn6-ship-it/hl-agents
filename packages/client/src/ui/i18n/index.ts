/**
 * 轻量 i18n 文案层（预留架构，本轮只提供 zh-CN）。
 *
 * 设计：t(key) 查当前语言的字典，缺失时回退到 zh-CN，再回退到 key 本身。
 * 后续加语言只需新增一个字典并注册，无需改组件调用点。
 */
export type Locale = "zh-CN" | (string & {});

type Dict = Record<string, string>;

/** 简体中文（基准字典）。 */
const zhCN: Dict = {
  "common.cancel": "取消",
  "common.confirm": "确认",
  "common.save": "保存",
  "common.saving": "保存中",
  "common.close": "关闭",
  "common.retry": "重试",
  "common.delete": "删除",
  "common.create": "创建",
  "common.loading": "正在加载…",
  "common.noData": "暂无数据",
  "common.search": "搜索",
  "common.all": "全部",
  "common.enabled": "已启用",
  "common.disabled": "已禁用",
  "settings.title": "设置",
  "settings.search": "搜索设置…",
  "settings.noMatch": "没有匹配的设置项",
  "checkpoint.title": "检查点",
  "checkpoint.create": "创建检查点",
  "checkpoint.restore": "恢复",
  "checkpoint.confirmRestore": "确认恢复",
  "dialog.back": "对话",
};

const dictionaries: Record<string, Dict> = { "zh-CN": zhCN };

let currentLocale: Locale = "zh-CN";
const listeners = new Set<() => void>();

export function t(key: string): string {
  const dict = dictionaries[currentLocale] ?? dictionaries["zh-CN"]!;
  return dict[key] ?? zhCN[key] ?? key;
}

export function getLocale(): Locale {
  return currentLocale;
}

export function setLocale(locale: Locale): void {
  if (!dictionaries[locale]) return;
  currentLocale = locale;
  for (const listener of listeners) listener();
}

export function registerDictionary(locale: string, dict: Dict): void {
  dictionaries[locale] = { ...(dictionaries[locale] ?? {}), ...dict };
  for (const listener of listeners) listener();
}

export function subscribeLocale(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}