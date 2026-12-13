import type {
  HostEvent,
  SkillInstallPreviewView,
  SkillInstallResultView,
  SkillLibrariesView,
  SkillLibraryView,
  SkillSummaryView,
  SkillUpdateView,
  SkillView,
  WorkspaceEnvironment,
} from "@hl/protocol";
import { SkillLibrary, SkillLibraryError } from "../skills.ts";
import { wslDistro } from "@hl/harness";
import { HttpError } from "./errors.ts";

interface Ctx {
  skills: SkillLibrary;
  /** 远端技能库视图（按连接缓存，未配置连接时为空视图） */
  remoteSkillsView(): SkillLibraryView;
  skillsView(): Promise<SkillLibrariesView>;
  rebuildRuntimesFor(botIds: Iterable<string>): Promise<void>;
  botsAffectedBySkill(name?: string, env?: WorkspaceEnvironment): string[];
  broadcastHost(event: HostEvent): void;
  withSkillCounts(view: SkillLibraryView, env: WorkspaceEnvironment): SkillLibraryView;
  skillEnabledCounts(env: WorkspaceEnvironment): Map<string, number>;
}

function normalizeEnv(value: unknown): WorkspaceEnvironment {
  if (value === "remote") return "remote";
  if (process.platform !== "win32") return "windows";
  return value === "wsl" ? "wsl" : "windows";
}

/** 空技能库视图：远端未配置或扫描失败时返回 */
export function emptySkillLibraryView(): SkillLibraryView {
  return {
    skills: [],
    localDirs: [],
    warnings: [],
    scannedAt: new Date(0).toISOString(),
  };
}

function mapSkillError(error: unknown): never {
  if (error instanceof SkillLibraryError) {
    const status =
      error.code === "SKILL_NOT_FOUND"
        ? 404
        : error.code === "SKILL_CONFLICT" || error.code === "SKILL_LOCAL_CHANGES"
          ? 409
          : error.code === "SKILL_READONLY"
            ? 403
            : error.code === "SKILL_UPDATE_FAILED"
              ? 502
              : 422;
    throw new HttpError(status, error.code, error.message);
  }
  throw error;
}

export const skillsApi = {
  /** 技能库视图（全局 Skills 页）：按宿主本机 / WSL 分组 */
  async skillsView(this: Ctx): Promise<SkillLibrariesView> {
    return {
      windows: this.withSkillCounts(await this.skills.view(), "windows"),
      wsl: this.withSkillCounts(await this.skills.viewWsl(), "wsl"),
      remote: this.remoteSkillsView(),
      hostPlatform: process.platform,
      wslSupported: this.skills.wslSupported(),
      wslDistro: this.skills.wslSupported() ? wslDistro() : undefined,
      remoteSupported: true,
    };
  },

  async skillDetail(
    this: Ctx,
    name: string,
    env: unknown = "windows",
    connectionId?: string,
  ): Promise<SkillView> {
    try {
      const normalized = normalizeEnv(env);
      if (normalized === "remote") return await this.skills.detailRemote(name, connectionId);
      return normalized === "wsl"
        ? await this.skills.detailWsl(name)
        : await this.skills.detail(name);
    } catch (error) {
      return mapSkillError(error);
    }
  },

  async skillInstall(
    this: Ctx,
    input: {
      url?: unknown;
      ref?: unknown;
      subdir?: unknown;
      confirm?: unknown;
    },
  ): Promise<SkillInstallPreviewView | SkillInstallResultView> {
    if (typeof input.url !== "string" || !input.url.trim()) {
      throw new HttpError(422, "INVALID_INPUT", "url is required");
    }
    try {
      const result = await this.skills.install({
        url: input.url,
        ref: typeof input.ref === "string" ? input.ref : undefined,
        subdir: typeof input.subdir === "string" ? input.subdir : undefined,
        confirm: input.confirm === true,
      });
      if ("installed" in result) {
        await this.rebuildRuntimesFor(this.botsAffectedBySkill(undefined, "windows"));
        this.broadcastHost({ type: "skill.changed", action: "installed" });
      }
      return result;
    } catch (error) {
      return mapSkillError(error);
    }
  },

  async skillAddLocalDir(this: Ctx, value: unknown, env: unknown = "windows"): Promise<SkillLibrariesView> {
    if (typeof value !== "string" || !value.trim()) {
      throw new HttpError(422, "INVALID_INPUT", "path is required");
    }
    try {
      const target = normalizeEnv(env);
      if (target === "wsl") await this.skills.addWslLocalDir(value);
      else await this.skills.addLocalDir(value);
      await this.rebuildRuntimesFor(this.botsAffectedBySkill(undefined, target));
      this.broadcastHost({ type: "skill.changed", action: "refreshed" });
      return await this.skillsView();
    } catch (error) {
      return mapSkillError(error);
    }
  },

  async skillRemoveLocalDir(this: Ctx, value: unknown, env: unknown = "windows"): Promise<SkillLibrariesView> {
    if (typeof value !== "string" || !value.trim()) {
      throw new HttpError(422, "INVALID_INPUT", "path is required");
    }
    try {
      const target = normalizeEnv(env);
      if (target === "wsl") await this.skills.removeWslLocalDir(value);
      else await this.skills.removeLocalDir(value);
      await this.rebuildRuntimesFor(this.botsAffectedBySkill(undefined, target));
      this.broadcastHost({ type: "skill.changed", action: "refreshed" });
      return await this.skillsView();
    } catch (error) {
      return mapSkillError(error);
    }
  },

  async skillRefresh(this: Ctx): Promise<SkillLibrariesView> {
    await this.skills.refresh();
    await this.rebuildRuntimesFor(this.botsAffectedBySkill());
    this.broadcastHost({ type: "skill.changed", action: "refreshed" });
    return await this.skillsView();
  },

  async skillCheckUpdates(this: Ctx): Promise<SkillUpdateView[]> {
    try {
      return await this.skills.checkUpdates();
    } catch (error) {
      return mapSkillError(error);
    }
  },

  async skillUpdate(this: Ctx, name: string, force: unknown): Promise<SkillSummaryView> {
    try {
      const skill = await this.skills.update(name, force === true);
      await this.rebuildRuntimesFor(this.botsAffectedBySkill(name, "windows"));
      this.broadcastHost({ type: "skill.changed", id: name, action: "updated" });
      return { ...skill, enabledBots: this.skillEnabledCounts("windows").get(name) ?? 0 };
    } catch (error) {
      return mapSkillError(error);
    }
  },

  async skillRollback(this: Ctx, name: string): Promise<SkillSummaryView> {
    try {
      const skill = await this.skills.rollback(name);
      await this.rebuildRuntimesFor(this.botsAffectedBySkill(name, "windows"));
      this.broadcastHost({ type: "skill.changed", id: name, action: "updated" });
      return { ...skill, enabledBots: this.skillEnabledCounts("windows").get(name) ?? 0 };
    } catch (error) {
      return mapSkillError(error);
    }
  },

  async skillUninstall(this: Ctx, name: string): Promise<void> {
    try {
      await this.skills.uninstall(name);
      await this.rebuildRuntimesFor(this.botsAffectedBySkill(name, "windows"));
      this.broadcastHost({ type: "skill.changed", id: name, action: "removed" });
    } catch (error) {
      return mapSkillError(error);
    }
  },

  async skillWriteContent(this: Ctx, name: string, content: unknown): Promise<SkillView> {
    if (typeof content !== "string") {
      throw new HttpError(422, "INVALID_INPUT", "content must be a string");
    }
    try {
      const view = await this.skills.writeContent(name, content);
      await this.rebuildRuntimesFor(this.botsAffectedBySkill(name, "windows"));
      this.broadcastHost({ type: "skill.changed", id: name, action: "updated" });
      return view;
    } catch (error) {
      return mapSkillError(error);
    }
  },
};

export type SkillsApi = {
  [K in keyof typeof skillsApi]: (...args: Parameters<(typeof skillsApi)[K]>) => ReturnType<(typeof skillsApi)[K]>;
};
