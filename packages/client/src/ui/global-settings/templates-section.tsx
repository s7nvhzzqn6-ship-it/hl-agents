/**
 * 全局设置 → 模板：两个 Tab（Bot 模板 / 部署模板）。
 * Bot 模板来自"从 Bot 另存"或导入；部署模板可新建/编辑；两者都支持 zip 导出/导入。
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  BotTemplate, RemoteBotTemplate, RemoteBotCapability, TemplateImportPreview, TemplateImportResult,
} from "@hl/contracts";
import { REMOTE_BOT_CAPABILITIES } from "@hl/contracts";
import { api, ApiError } from "../../core/index.ts";

const CAP_LABELS: Record<RemoteBotCapability, string> = {
  tools: "工具（命令执行）", skills: "Skills", mcp: "MCP", connectors: "连接器",
  codeAgent: "编码助手", computer: "电脑操作", remoteHost: "远程主机", learning: "自学习",
};

const inputCls = "h-9 w-full rounded-lg border border-black/[0.08] bg-white px-2 text-[12px] text-zinc-900 outline-none focus:border-black/30";
const btnCls = "h-9 shrink-0 rounded-lg bg-zinc-900 px-3 text-[12px] font-medium text-white transition hover:bg-zinc-700 disabled:opacity-40";
const ghostBtnCls = "h-9 shrink-0 rounded-lg border border-black/[0.08] bg-white px-3 text-[12px] text-zinc-700 transition hover:bg-black/[0.04] disabled:opacity-40";

function msg(e: unknown): string {
  if (e instanceof ApiError) return e.code === "FORBIDDEN" ? "需要管理员权限" : e.message;
  return e instanceof Error ? e.message : "操作失败";
}

export function TemplatesSection() {
  const [tab, setTab] = useState<"bot" | "deploy">("bot");
  const [botTemplates, setBotTemplates] = useState<BotTemplate[]>([]);
  const [deployTemplates, setDeployTemplates] = useState<RemoteBotTemplate[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [canManage, setCanManage] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [editing, setEditing] = useState<RemoteBotTemplate | null>(null);
  const [formName, setFormName] = useState("");
  const [formDesc, setFormDesc] = useState("");
  const [formCaps, setFormCaps] = useState<RemoteBotCapability[]>(["tools"]);
  const [preview, setPreview] = useState<TemplateImportPreview | null>(null);
  const [importBytes, setImportBytes] = useState<ArrayBuffer | null>(null);
  const [importConflict, setImportConflict] = useState<"skip" | "overwrite">("skip");
  const [exportSecrets, setExportSecrets] = useState(false);
  const [exportResources, setExportResources] = useState(true);
  const fileRef = useRef<HTMLInputElement | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const me = await api.me();
      setCanManage(me.principal?.role === "owner" || me.principal?.role === "admin");
      const [bots, deploys] = await Promise.all([
        api.botTemplates().catch(() => ({ templates: [] as BotTemplate[] })),
        api.remoteBotTemplates().catch(() => ({ templates: [] as RemoteBotTemplate[] })),
      ]);
      setBotTemplates(bots.templates);
      setDeployTemplates(deploys.templates);
    } catch (e) { setError(msg(e)); }
    finally { setLoading(false); }
  }, []);
  useEffect(() => { void load(); }, [load]);

  function download(blob: Blob, name: string) {
    const href = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = href;
    anchor.download = name;
    anchor.click();
    window.setTimeout(() => URL.revokeObjectURL(href), 1000);
  }

  async function doExport(kind: "bot" | "deploy", id: string, name: string) {
    setBusy("export-" + id); setError(null); setNotice(null);
    try {
      const blob = kind === "bot"
        ? await api.exportBotTemplate(id, { resources: exportResources, secrets: exportSecrets })
        : await api.exportRemoteBotTemplate(id, { secrets: exportSecrets });
      download(blob, name + ".hltemplate.zip");
      setNotice("已导出模板包");
    } catch (e) { setError(msg(e)); }
    finally { setBusy(null); }
  }

  async function onPickFile(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    event.target.value = "";
    if (!file) return;
    setError(null); setNotice(null);
    setBusy("preview");
    try {
      const bytes = await file.arrayBuffer();
      const result = await api.previewTemplateImport(bytes);
      setImportBytes(bytes);
      setPreview(result);
    } catch (e) { setError(msg(e)); }
    finally { setBusy(null); }
  }

  async function doImport() {
    if (!importBytes || !preview) return;
    setBusy("import"); setError(null); setNotice(null);
    try {
      const result = await api.importTemplate(importBytes, importConflict);
      setNotice("导入完成：" + result.templateId + "（技能 " + result.imported.skills.length + " / 连接器 " + result.imported.connectors.length + " / MCP " + result.imported.mcpServers.length + "）");
      setPreview(null); setImportBytes(null);
      await load();
    } catch (e) { setError(msg(e)); }
    finally { setBusy(null); }
  }

  function openEditor(template?: RemoteBotTemplate) {
    setEditing(template ?? null);
    setFormName(template?.name ?? "");
    setFormDesc(template?.description ?? "");
    setFormCaps(template?.capabilities ?? ["tools"]);
    setError(null); setNotice(null);
  }

  async function saveDeployTemplate() {
    setBusy("save-template"); setError(null); setNotice(null);
    try {
      await api.saveRemoteBotTemplate({ id: editing?.id, name: formName, description: formDesc, capabilities: formCaps });
      setEditing(null);
      setNotice("部署模板已保存");
      await load();
    } catch (e) { setError(msg(e)); }
    finally { setBusy(null); }
  }

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <div className="flex gap-1 rounded-xl bg-black/[0.05] p-1">
          <button type="button" onClick={() => setTab("bot")} className={"h-8 rounded-lg px-3 text-[12px] " + (tab === "bot" ? "bg-white font-medium text-zinc-900" : "text-zinc-500")}>Bot 模板</button>
          <button type="button" onClick={() => setTab("deploy")} className={"h-8 rounded-lg px-3 text-[12px] " + (tab === "deploy" ? "bg-white font-medium text-zinc-900" : "text-zinc-500")}>部署模板</button>
        </div>
        <div className="flex items-center gap-2">
          {tab === "deploy" && canManage ? <button type="button" onClick={() => openEditor()} className={btnCls}>新建</button> : null}
          <button type="button" onClick={() => fileRef.current?.click()} disabled={busy !== null} className={ghostBtnCls}>导入</button>
          <input ref={fileRef} type="file" accept=".zip" className="hidden" onChange={(e) => void onPickFile(e)} />
        </div>
      </div>

      {error ? <p className="text-[12px] text-red-600">{error}</p> : null}
      {notice ? <p className="text-[12px] text-emerald-700">{notice}</p> : null}
      {loading ? <p className="text-[12px] text-zinc-500">加载中…</p> : null}

      {tab === "bot" ? (
        <section className="rounded-2xl bg-black/[0.04] p-4">
          <p className="text-[12px] leading-5 text-zinc-500">Bot 模板在创建 Bot 时选择，用于套用模型、工具、Skills、MCP、连接器、人格等配置。可从 Bot 设置 → 基本 →「另存为 Bot 模板」创建。</p>
          {botTemplates.length === 0 ? <p className="mt-3 text-[12px] text-zinc-500">还没有 Bot 模板。</p> : (
            <div className="mt-3 space-y-2">
              {botTemplates.map((t) => (
                <div key={t.id} className="flex items-start gap-3 rounded-xl border border-black/[0.08] bg-white p-3">
                  <div className="min-w-0 flex-1">
                    <div className="text-[13px] font-medium text-zinc-900">{t.name}</div>
                    {t.description ? <p className="mt-0.5 text-[11px] text-zinc-500">{t.description}</p> : null}
                    <p className="mt-1 text-[11px] text-zinc-500">模型 {t.config.model ?? "沿用当前"} · {Object.keys(t.config).length} 项配置</p>
                  </div>
                  <button type="button" onClick={() => void doExport("bot", t.id, t.name)} disabled={busy !== null} className={ghostBtnCls + " h-8"}>导出</button>
                  <button type="button" onClick={async () => { try { await api.deleteBotTemplate(t.id); await load(); } catch (e) { setError(msg(e)); } }} className={ghostBtnCls + " h-8"}>删除</button>
                </div>
              ))}
            </div>
          )}
        </section>
      ) : (
        <section className="rounded-2xl bg-black/[0.04] p-4">
          <p className="text-[12px] leading-5 text-zinc-500">部署模板声明远端 Bot 实例启用哪些能力，部署时随 worker 下发。当前仅「工具」开关即时生效，其余为能力声明。</p>
          {!canManage ? <p className="mt-3 text-[12px] text-amber-700">仅所有者和管理员可以管理部署模板。</p> : null}
          {deployTemplates.length === 0 ? <p className="mt-3 text-[12px] text-zinc-500">还没有部署模板。</p> : (
            <div className="mt-3 space-y-2">
              {deployTemplates.map((t) => (
                <div key={t.id} className="flex items-start gap-3 rounded-xl border border-black/[0.08] bg-white p-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex items-center gap-2">
                      <span className="text-[13px] font-medium text-zinc-900">{t.name}</span>
                      {t.builtin ? <span className="rounded bg-black/[0.05] px-1.5 py-0.5 text-[10px] text-zinc-500">内置</span> : null}
                    </div>
                    {t.description ? <p className="mt-0.5 text-[11px] text-zinc-500">{t.description}</p> : null}
                    <p className="mt-1 text-[11px] text-zinc-500">{t.capabilities.map((c) => CAP_LABELS[c]).join(" · ")}</p>
                  </div>
                  <button type="button" onClick={() => void doExport("deploy", t.id, t.name)} disabled={busy !== null} className={ghostBtnCls + " h-8"}>导出</button>
                  {!t.builtin ? <>
                    <button type="button" onClick={() => openEditor(t)} className={ghostBtnCls + " h-8"}>编辑</button>
                    <button type="button" onClick={async () => { try { await api.deleteRemoteBotTemplate(t.id); await load(); } catch (e) { setError(msg(e)); } }} className={ghostBtnCls + " h-8"}>删除</button>
                  </> : null}
                </div>
              ))}
            </div>
          )}
        </section>
      )}

      {editing ? (
        <section className="rounded-2xl bg-black/[0.04] p-4">
          <div className="text-[13px] font-medium text-zinc-900">编辑部署模板</div>
          <label className="mt-3 block text-[12px] text-zinc-600" htmlFor="tpl-name">名称</label>
          <input id="tpl-name" value={formName} onChange={(e) => setFormName(e.target.value)} className={inputCls} />
          <label className="mt-2 block text-[12px] text-zinc-600" htmlFor="tpl-desc">说明</label>
          <input id="tpl-desc" value={formDesc} onChange={(e) => setFormDesc(e.target.value)} className={inputCls} />
          <div className="mt-3 grid grid-cols-2 gap-2">
            {REMOTE_BOT_CAPABILITIES.map((cap) => (
              <label key={cap} className="flex items-center gap-2 text-[12px] text-zinc-700">
                <input type="checkbox" checked={formCaps.includes(cap)} onChange={(e) => setFormCaps((prev) => e.target.checked ? [...prev, cap] : prev.filter((c) => c !== cap))} />
                {CAP_LABELS[cap]}
              </label>
            ))}
          </div>
          <div className="mt-3 flex gap-2">
            <button type="button" onClick={() => void saveDeployTemplate()} disabled={!formName.trim() || formCaps.length === 0 || busy !== null} className={btnCls}>保存</button>
            <button type="button" onClick={() => setEditing(null)} className={ghostBtnCls}>取消</button>
          </div>
        </section>
      ) : null}

      <section className="rounded-2xl bg-black/[0.04] p-4">
        <div className="text-[13px] font-medium text-zinc-900">导出选项</div>
        <label className="mt-2 block text-[12px] text-zinc-700"><input type="checkbox" checked={exportResources} onChange={(e) => setExportResources(e.target.checked)} /> 打包引用的 Skills / 连接器 / MCP 本地脚本</label>
        <label className="mt-1 block text-[12px] text-zinc-700"><input type="checkbox" checked={exportSecrets} onChange={(e) => setExportSecrets(e.target.checked)} /> 包含 MCP 明文环境变量/请求头（默认脱敏）</label>
      </section>

      {preview ? (
        <section className="rounded-2xl bg-black/[0.04] p-4">
          <div className="text-[13px] font-medium text-zinc-900">导入预览：{preview.name}</div>
          <p className="mt-1 text-[12px] text-zinc-600">{preview.summary}</p>
          <p className="mt-1 text-[11px] text-zinc-500">技能 {preview.resources.skills.length} · 连接器 {preview.resources.connectors.length} · MCP {preview.resources.mcpServers.length}</p>
          {preview.conflicts.length ? <p className="mt-2 text-[12px] text-amber-700">冲突：{preview.conflicts.map((c) => c.name).join("、")}</p> : null}
          {preview.warnings.length ? <p className="mt-2 text-[11px] text-amber-700">{preview.warnings.slice(0, 5).join("；")}</p> : null}
          <div className="mt-3 flex items-center gap-2">
            <select value={importConflict} onChange={(e) => setImportConflict(e.target.value as "skip" | "overwrite")} className={inputCls + " w-40"}>
              <option value="skip">跳过已有资源</option>
              <option value="overwrite">覆盖已有资源</option>
            </select>
            <button type="button" onClick={() => void doImport()} disabled={busy !== null} className={btnCls}>确认导入</button>
            <button type="button" onClick={() => { setPreview(null); setImportBytes(null); }} className={ghostBtnCls}>取消</button>
          </div>
          <p className="mt-2 text-[11px] text-zinc-500">导入只创建模板与安装资源，不会自动创建 Bot 或执行脚本；连接器与 MCP 默认停用。</p>
        </section>
      ) : null}
    </div>
  );
}
