import type {
  HostEvent,
  SkillInstallPreviewView,
  SkillInstallResultView,
  SkillLibraryView,
  SkillSummaryView,
  SkillUpdateView,
  SkillView,
} from "@hl/protocol";
import { SkillLibrary, SkillLibraryError } from "../skills.ts";
import { HttpError } from "./errors.ts";

interface Ctx {
  skills: SkillLibrary;
  rebuildAllRuntimes(): void;
  broadcastHost(event: HostEvent): void;
  withSkillCounts(view: SkillLibraryView): SkillLibraryView;
  skillEnabledCounts(): Map<string, number>;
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
  /** 技能库视图（全局 Skills 页） */
  async skillsView(this: Ctx): Promise<SkillLibraryView> {
    return this.withSkillCounts(await this.skills.view());
  },

  async skillDetail(this: Ctx, name: string): Promise<SkillView> {
    try {
      return await this.skills.detail(name);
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
        this.rebuildAllRuntimes();
        this.broadcastHost({ type: "skill.changed", action: "installed" });
      }
      return result;
    } catch (error) {
      return mapSkillError(error);
    }
  },

  async skillAddLocalDir(this: Ctx, value: unknown): Promise<SkillLibraryView> {
    if (typeof value !== "string" || !value.trim()) {
      throw new HttpError(422, "INVALID_INPUT", "path is required");
    }
    try {
      const view = await this.skills.addLocalDir(value);
      this.rebuildAllRuntimes();
      this.broadcastHost({ type: "skill.changed", action: "refreshed" });
      return this.withSkillCounts(view);
    } catch (error) {
      return mapSkillError(error);
    }
  },

  async skillRemoveLocalDir(this: Ctx, value: unknown): Promise<SkillLibraryView> {
    if (typeof value !== "string" || !value.trim()) {
      throw new HttpError(422, "INVALID_INPUT", "path is required");
    }
    try {
      const view = await this.skills.removeLocalDir(value);
      this.rebuildAllRuntimes();
      this.broadcastHost({ type: "skill.changed", action: "refreshed" });
      return this.withSkillCounts(view);
    } catch (error) {
      return mapSkillError(error);
    }
  },

  async skillRefresh(this: Ctx): Promise<SkillLibraryView> {
    const view = await this.skills.refresh();
    this.rebuildAllRuntimes();
    this.broadcastHost({ type: "skill.changed", action: "refreshed" });
    return this.withSkillCounts(view);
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
      this.rebuildAllRuntimes();
      this.broadcastHost({ type: "skill.changed", id: name, action: "updated" });
      return { ...skill, enabledBots: this.skillEnabledCounts().get(name) ?? 0 };
    } catch (error) {
      return mapSkillError(error);
    }
  },

  async skillRollback(this: Ctx, name: string): Promise<SkillSummaryView> {
    try {
      const skill = await this.skills.rollback(name);
      this.rebuildAllRuntimes();
      this.broadcastHost({ type: "skill.changed", id: name, action: "updated" });
      return { ...skill, enabledBots: this.skillEnabledCounts().get(name) ?? 0 };
    } catch (error) {
      return mapSkillError(error);
    }
  },

  async skillUninstall(this: Ctx, name: string): Promise<void> {
    try {
      await this.skills.uninstall(name);
      this.rebuildAllRuntimes();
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
      this.rebuildAllRuntimes();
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
