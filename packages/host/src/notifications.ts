import type { ConnectorCallInput } from "./connector-library.ts";
import type {
  NotificationChannel,
  NotificationDeliveryView,
  NotificationEvent,
} from "@hl/contracts";

const MAX_TITLE = 120;
const MAX_MESSAGE = 2_000;
const CHANNEL_TIMEOUT_MS = 10_000;

export interface NotificationContext {
  callConnector(input: ConnectorCallInput): Promise<{ ok: boolean; error?: { message: string } }>;
  resolveSecret(ref: string): Promise<string | null>;
  startSkill(botId: string, prompt: string): Promise<unknown>;
  logger?: (event: Record<string, unknown>) => void;
}

const VARIABLES = (event: NotificationEvent): Record<string, string> => ({
  "event.kind": event.kind,
  "task.name": event.taskName ?? "",
  "run.status": event.status ?? "",
  "run.summary": event.summary ?? "",
  "run.error": event.error ?? "",
  "workflow.name": event.workflowName ?? "",
  "step.label": event.stepLabel ?? "",
  title: event.title,
  message: event.message,
});

/** 纯字符串替换；不执行表达式，也不会读取任意上下文。 */
export function renderNotificationTemplate(template: string, event: NotificationEvent): string {
  const variables = VARIABLES(event);
  return template.replace(/\{\{([a-zA-Z0-9._]+)\}\}/g, (match, key: string) =>
    key in variables ? variables[key]! : match,
  );
}

function withTimeout<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("NOTIFICATION_TIMEOUT")), ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** 把一次运行终态派发到用户配置的通道；任一通道失败都不影响任务终态。 */
export class NotificationDispatcher {
  async dispatch(
    event: NotificationEvent,
    channels: readonly NotificationChannel[] | undefined,
    context: NotificationContext,
  ): Promise<NotificationDeliveryView[]> {
    if (!channels || channels.length === 0) return [];
    const deliveries: NotificationDeliveryView[] = [];
    for (const channel of channels) {
      const label =
        channel.type === "connector" ? `connector:${channel.connectorId}/${channel.tool}` : channel.type;
      const at = Date.now();
      try {
        if (channel.type === "desktop") {
          deliveries.push({ channel: label, ok: true, at });
          continue;
        }
        if (channel.type === "connector") {
          const input: Record<string, string> = { ...(channel.input ?? {}) };
          for (const key of channel.secrets ?? []) {
            const value = input[key];
            if (typeof value !== "string" || !value.startsWith("vault://")) continue;
            const resolved = await context.resolveSecret(value);
            if (resolved === null) throw new Error("SECRET_RESOLUTION_FAILED: " + key);
            input[key] = resolved;
          }
          const title = renderNotificationTemplate(channel.titleTemplate ?? event.title, event).slice(
            0,
            MAX_TITLE,
          );
          const message = renderNotificationTemplate(
            channel.messageTemplate ?? event.message,
            event,
          ).slice(0, MAX_MESSAGE);
          const result = await withTimeout(
            context.callConnector({
              connectorId: channel.connectorId,
              tool: channel.tool,
              input: { ...input, title, message },
            }),
            CHANNEL_TIMEOUT_MS,
          );
          if (!result.ok) throw new Error(result.error?.message ?? "CONNECTOR_FAILED");
          deliveries.push({ channel: label, ok: true, at: Date.now() });
          continue;
        }
        const prompt = renderNotificationTemplate(channel.promptTemplate, event).slice(0, MAX_MESSAGE);
        await withTimeout(
          context.startSkill(channel.botId, `使用技能 ${channel.skillName} 完成通知：\n${prompt}`),
          CHANNEL_TIMEOUT_MS,
        );
        deliveries.push({ channel: label, ok: true, at: Date.now() });
      } catch (caught) {
        const message = caught instanceof Error ? caught.message : String(caught);
        context.logger?.({ event: "web.notification.failed", channel: label, error: message.slice(0, 200) });
        deliveries.push({ channel: label, ok: false, at: Date.now(), error: message.slice(0, 200) });
      }
    }
    return deliveries;
  }
}
