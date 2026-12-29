import { useCallback, useState } from "react";
import { DirectoryPickerModal, type PickerEnv } from "../DirectoryPickerModal.tsx";

interface PickerState {
  env: PickerEnv;
  platform?: string;
  initialPath: string;
  connectionId?: string;
  onPick: (path: string) => void;
  onCancel: () => void;
}

/** Web 目录选择：通过宿主 /api/directories 列目录。 */
export function useDirectoryPicker() {
  const [webPicker, setWebPicker] = useState<PickerState | null>(null);

  const pickDirectory = useCallback(
    (
      env: PickerEnv,
      initialPath: string,
      platform?: string,
      connectionId?: string,
    ): Promise<string | null> =>
      new Promise<string | null>((resolve) => {
        setWebPicker({
          env,
          platform,
          initialPath,
          connectionId,
          onPick: (path) => {
            setWebPicker(null);
            resolve(path);
          },
          onCancel: () => {
            setWebPicker(null);
            resolve(null);
          },
        });
      }),
    [],
  );

  const pickerDialog = webPicker ? (
    <DirectoryPickerModal
      env={webPicker.env}
      platform={webPicker.platform}
      initialPath={webPicker.initialPath}
      connectionId={webPicker.connectionId}
      onClose={webPicker.onCancel}
      onPick={webPicker.onPick}
    />
  ) : null;

  return { pickDirectory, pickerDialog };
}
