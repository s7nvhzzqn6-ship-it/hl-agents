export { useActiveBot, type ActiveBotState } from "../../core/index.ts";

export function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "string") return error;
  return "操作失败";
}

export function formatTime(value?: string | number): string {
  if (value === undefined || value === null || value === "") return "—";
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return String(value);
  return date.toLocaleString("zh-CN", { hour12: false });
}

export function copyText(text: string): Promise<void> {
  return navigator.clipboard.writeText(text);
}
