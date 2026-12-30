import { describe, expect, it } from "vitest";
import {
  detectWorkspaceLanguage,
  loadLanguageExtension,
  workspaceFileExtension,
  workspaceLanguageIdOf,
} from "./workspaceLanguage.ts";

describe("workspaceFileExtension", () => {
  it("extracts lowercase extensions from unix and windows paths", () => {
    expect(workspaceFileExtension("src/app.tsx")).toBe("tsx");
    expect(workspaceFileExtension("C:\\repo\\README.MD")).toBe("md");
    expect(workspaceFileExtension("dir/file.test.spec.js?v=1#hash")).toBe("js");
  });

  it("returns empty for extensionless files and dotfiles", () => {
    expect(workspaceFileExtension("Makefile")).toBe("");
    expect(workspaceFileExtension(".gitignore")).toBe("");
    expect(workspaceFileExtension("folder/")).toBe("");
  });
});

describe("detectWorkspaceLanguage", () => {
  it.each([
    ["ts", "javascript", true, false],
    ["mts", "javascript", true, false],
    ["cts", "javascript", true, false],
    ["tsx", "javascript", true, true],
    ["js", "javascript", false, true],
    ["jsx", "javascript", false, true],
    ["mjs", "javascript", false, false],
    ["cjs", "javascript", false, false],
  ] as const)("maps %s to javascript(%s, ts=%s, jsx=%s)", (extension, id, typescript, jsx) => {
    const info = detectWorkspaceLanguage(`src/file.${extension}`);
    expect(info).toEqual({ id, extension, typescript, jsx });
  });

  it.each([
    ["data.json", "json"],
    ["tsconfig.jsonc", "json"],
    ["README.md", "markdown"],
    ["notes.markdown", "markdown"],
    ["doc.mdx", "markdown"],
    ["index.html", "html"],
    ["page.htm", "html"],
    ["styles.css", "css"],
    ["theme.scss", "css"],
    ["vars.less", "css"],
    ["main.py", "python"],
    ["icon.svg", "xml"],
    ["layout.xml", "xml"],
    ["config.yaml", "yaml"],
    ["config.yml", "yaml"],
    ["query.sql", "sql"],
  ] as const)("maps %s to %s", (path, id) => {
    expect(workspaceLanguageIdOf(path)).toBe(id);
    const info = detectWorkspaceLanguage(path);
    expect(info?.id).toBe(id);
    expect(info?.typescript).toBe(false);
    expect(info?.jsx).toBe(false);
  });

  it("returns null for unknown or missing extensions", () => {
    expect(detectWorkspaceLanguage("README")).toBeNull();
    expect(detectWorkspaceLanguage("notes.txt")).toBeNull();
    expect(detectWorkspaceLanguage("archive.bin")).toBeNull();
    expect(workspaceLanguageIdOf("LICENSE")).toBeNull();
  });
});

describe("loadLanguageExtension", () => {
  it("resolves null for unknown extensions", async () => {
    await expect(loadLanguageExtension("notes.txt")).resolves.toBeNull();
    await expect(loadLanguageExtension("Makefile")).resolves.toBeNull();
  });
});
