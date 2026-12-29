import { useEffect, useState } from "react";
import {
  BOT_AVATAR_COLORS,
  BOT_AVATAR_SHAPES,
  type BotAvatarColor,
  type BotAvatarShape,
  type BotSettingsView,
} from "@hl/contracts";
import { Avatar, Badge, Button, Card, CardContent, CardHeader, CardTitle, FieldLabel, Select } from "../../../ui/kit/index.ts";
import type { UpdateBotSettingsInput } from "../hooks/useBotData.ts";
import { defaultAvatar } from "../helpers/avatar.ts";

export function IdentityAvatarCard({
  botId,
  settings,
  patch,
  saving,
}: {
  botId: string;
  settings: BotSettingsView;
  patch: (input: UpdateBotSettingsInput, successMessage?: string) => Promise<BotSettingsView | null>;
  saving: boolean;
}) {
  const fallback = defaultAvatar(botId);
  const [shape, setShape] = useState<BotAvatarShape>(settings.avatar?.shape ?? fallback.shape);
  const [color, setColor] = useState<BotAvatarColor>(settings.avatar?.color ?? fallback.color);

  useEffect(() => {
    setShape(settings.avatar?.shape ?? fallback.shape);
    setColor(settings.avatar?.color ?? fallback.color);
  }, [settings.avatar?.shape, settings.avatar?.color, fallback.shape, fallback.color]);

  const avatarDirty = shape !== (settings.avatar?.shape ?? fallback.shape) || color !== (settings.avatar?.color ?? fallback.color);
  const uiColor = settings.ui?.color ?? "";

  return (
    <Card>
      <CardHeader className="flex-wrap gap-y-1">
        <CardTitle className="min-w-0">头像与身份色</CardTitle>
        {settings.avatar ? <Badge tone="outline">自定义头像</Badge> : <Badge tone="neutral">默认头像</Badge>}
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex flex-wrap items-center gap-4">
          <span
            className="inline-flex rounded-2xl p-1"
            style={{ backgroundColor: color }}
            aria-hidden="true"
          >
            <Avatar name={settings.name || botId} seed={botId} size={52} square={shape !== "circle"} />
          </span>
          <div className="min-w-0 flex-1">
            <div className="text-[12px] font-medium text-[var(--text-2)]">当前身份</div>
            <div className="mt-0.5 font-mono text-[11.5px] text-[var(--text-3)]">
              {shape} · {color}
            </div>
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <Button
                size="sm"
                variant="secondary"
                loading={saving}
                disabled={!avatarDirty}
                onClick={() => void patch({ avatar: { shape, color } }, "头像已保存")}
              >
                保存头像
              </Button>
              {settings.avatar ? (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={saving}
                  onClick={() => void patch({ avatar: null }, "已恢复默认头像")}
                >
                  恢复默认
                </Button>
              ) : null}
            </div>
          </div>
        </div>

        <div className="grid gap-3 border-t border-[var(--hairline)] pt-3 sm:grid-cols-2">
          <div>
            <FieldLabel htmlFor="bot-avatar-shape">头像形状</FieldLabel>
            <Select
              id="bot-avatar-shape"
              value={shape}
              disabled={saving}
              onChange={(event) => setShape(event.target.value as BotAvatarShape)}
            >
              {BOT_AVATAR_SHAPES.map((item) => (
                <option key={item} value={item}>
                  {item}
                </option>
              ))}
            </Select>
          </div>
          <div>
            <div className="mb-1 block text-[12px] font-medium text-[var(--text-2)]">头像颜色</div>
            <div className="flex flex-wrap gap-1.5">
              {BOT_AVATAR_COLORS.map((item) => (
                <button
                  key={item}
                  type="button"
                  aria-label={`头像颜色 ${item}`}
                  aria-pressed={color === item}
                  disabled={saving}
                  onClick={() => setColor(item)}
                  className={
                    "h-8 w-8 rounded-full ring-2 ring-offset-2 ring-offset-[var(--surface-1)] transition disabled:opacity-50 sm:h-6 sm:w-6 " +
                    (color === item ? "ring-[var(--accent)]" : "ring-transparent hover:ring-[var(--hairline-strong)]")
                  }
                  style={{ backgroundColor: item }}
                />
              ))}
            </div>
          </div>
        </div>

        <div className="border-t border-[var(--hairline)] pt-3">
          <div className="text-[12px] font-medium text-[var(--text-2)]">身份色（覆盖默认头像底色）</div>
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            {BOT_AVATAR_COLORS.map((item) => (
              <button
                key={item}
                type="button"
                aria-label={`身份色 ${item}`}
                aria-pressed={uiColor === item}
                disabled={saving}
                onClick={() =>
                  void patch(
                    { ui: { ...(settings.ui ?? {}), color: item } },
                    "身份色已保存",
                  )
                }
                className={
                  "h-8 w-8 rounded-full ring-2 ring-offset-2 ring-offset-[var(--surface-1)] transition disabled:opacity-50 sm:h-6 sm:w-6 " +
                  (uiColor === item ? "ring-[var(--accent)]" : "ring-transparent hover:ring-[var(--hairline-strong)]")
                }
                style={{ backgroundColor: item }}
              />
            ))}
            {uiColor ? (
              <Button
                size="xs"
                variant="ghost"
                disabled={saving}
                onClick={() => {
                  const rest = { ...(settings.ui ?? {}) };
                  delete rest.color;
                  void patch(
                    { ui: Object.keys(rest).length > 0 ? rest : null },
                    "已恢复默认身份色",
                  );
                }}
              >
                恢复默认
              </Button>
            ) : null}
          </div>
        </div>
      </CardContent>
    </Card>
  );
}
