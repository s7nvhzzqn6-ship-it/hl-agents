// 已迁至 @hl/domain-bots，此处显式重导出保持 host 引用兼容。
export {
  SkillLibraryError,
  parseSkillSource,
  SkillLibrary,
} from "@hl/domain-bots";
export type {
  SkillLibraryErrorCode,
  ManagedSkillRecord,
  SkillSnapshotRecord,
  SkillManifest,
  SkillSourceSpec,
  SkillLibraryOptions,
} from "@hl/domain-bots";
