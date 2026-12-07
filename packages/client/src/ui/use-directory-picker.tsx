import { useCallback, useState } from "react";
import { desktopBridge } from "./desktop-bridge.ts";
import { DirectoryPickerDialog } from "./directory-picker-dialog.tsx";

export type PickerEnv = "windows" | "wsl";

/** 统一目录选择：桌面端用系统原生对话框，浏览器端用后端列目录弹窗 */
export function useDirectoryPicker() {
  const [webPicker, setWebPicker] = useState<{
    env: PickerEnv;
    platform?: string;
    initialPath: string;
    onPick: (path: string) => void;
    onCancel: () => void;
  } | null>(null);

  const pickDirectory = useCallback(
    async (env: PickerEnv, initialPath: string, platform?: string): Promise<string | null> => {
      const bridge = desktopBridge();
      if (bridge?.selectDirectory) {
        try {
          const result = await bridge.selectDirectory(env);
          if (result.ok && !result.canceled && result.path) return result.path;
          if (!result.ok && result.error) throw new Error(result.error);
          return null;
        } catch {
          // 原生弹窗失败时降级到 Web 弹窗
        }
      }
      return await new Promise<string | null>((resolve) => {
        setWebPicker({
          env,
          platform,
          initialPath,
          onPick: (path) => {
            setWebPicker(null);
            resolve(path);
          },
          onCancel: () => {
            setWebPicker(null);
            resolve(null);
          },
        });
      });
    },
    [],
  );

  const pickerDialog = webPicker ? (
    <DirectoryPickerDialog
      env={webPicker.env}
      platform={webPicker.platform}
      initialPath={webPicker.initialPath}
      onClose={webPicker.onCancel}
      onPick={webPicker.onPick}
    />
  ) : null;

  return { pickDirectory, pickerDialog };
}
