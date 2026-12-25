import type { ReactNode } from "react";

export interface IssuedNodeToken {
  instanceId: string;
  token: string;
}

export function RemoteBotTokenPanel({
  issuedToken,
  tokenOpen,
  tokenInstance,
  onTokenInstance,
  tokenBusy,
  onIssue,
  onOpen,
  className = "",
}: {
  issuedToken: IssuedNodeToken | null;
  tokenOpen: boolean;
  tokenInstance: string;
  onTokenInstance: (value: string) => void;
  tokenBusy: boolean;
  onIssue: () => void;
  onOpen: () => void;
  className?: string;
}): ReactNode {
  return (
    <div className={`rounded-xl bg-black/[0.03] px-3 py-2 ${className}`}>
      {issuedToken ? (
        <div className="space-y-1">
          <div className="text-[11.5px] font-medium text-zinc-600">接入凭证（仅显示一次）</div>
          <div className="break-all font-mono text-[11px] text-zinc-800">
            HL_NODE_INSTANCE_ID={issuedToken.instanceId}
          </div>
          <div className="break-all font-mono text-[11px] text-zinc-800">
            HL_NODE_CREDENTIAL={issuedToken.token}
          </div>
          <div className="text-[11px] leading-4 text-zinc-500">
            在远端实例配置以上环境变量并启动后，会自动出现在实例列表里。
          </div>
        </div>
      ) : tokenOpen ? (
        <div className="flex gap-2">
          <input
            value={tokenInstance}
            onChange={(event) => onTokenInstance(event.target.value)}
            placeholder="远端实例 ID，如 node-mybot"
            aria-label="远端实例 ID"
            spellCheck={false}
            className="h-8 min-w-0 flex-1 rounded-lg border border-black/[0.06] bg-white px-2 font-mono text-[12px] text-zinc-800 focus:border-black/[0.16] focus:outline-none"
          />
          <button
            type="button"
            disabled={tokenBusy || !tokenInstance.trim()}
            onClick={onIssue}
            className="h-8 shrink-0 rounded-lg bg-zinc-900 px-3 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40"
          >
            {tokenBusy ? "生成中…" : "生成"}
          </button>
        </div>
      ) : (
        <button
          type="button"
          onClick={onOpen}
          className="text-[11.5px] text-zinc-600 underline decoration-black/20 underline-offset-2 transition hover:text-zinc-900"
        >
          还没有远端 Bot？生成接入凭证
        </button>
      )}
    </div>
  );
}
