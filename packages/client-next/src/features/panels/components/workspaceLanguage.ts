import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import type { Extension } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { tags as t } from "@lezer/highlight";

export type WorkspaceLanguageId =
  | "javascript"
  | "json"
  | "markdown"
  | "html"
  | "css"
  | "python"
  | "xml"
  | "yaml"
  | "sql";

export interface WorkspaceLanguageInfo {
  id: WorkspaceLanguageId;
  /** Normalized lowercase file extension (without the dot). */
  extension: string;
  /** Only meaningful for javascript. */
  typescript: boolean;
  /** Only meaningful for javascript. */
  jsx: boolean;
}

const JS_TS_EXTENSIONS = new Set(["ts", "mts", "cts"]);
const JS_TSX_EXTENSIONS = new Set(["tsx"]);
const JS_EXTENSIONS = new Set(["js", "mjs", "cjs"]);
const JS_JSX_EXTENSIONS = new Set(["jsx"]);

const EXTENSION_LANGUAGE: Record<string, WorkspaceLanguageId> = {
  json: "json",
  jsonc: "json",
  md: "markdown",
  markdown: "markdown",
  mdx: "markdown",
  html: "html",
  htm: "html",
  css: "css",
  scss: "css",
  less: "css",
  py: "python",
  xml: "xml",
  svg: "xml",
  yaml: "yaml",
  yml: "yaml",
  sql: "sql",
};

/** Extract the lowercase extension from a workspace path (handles both / and \\). */
export function workspaceFileExtension(path: string): string {
  const withoutQuery = path.split(/[?#]/, 1)[0] ?? "";
  const name = withoutQuery.replace(/\\/g, "/").split("/").pop() ?? "";
  const dot = name.lastIndexOf(".");
  if (dot <= 0 || dot === name.length - 1) return "";
  return name.slice(dot + 1).toLowerCase();
}

/**
 * Pure path -> language mapping. Returns null for unknown or extensionless
 * files so the editor falls back to a plain-text experience.
 */
export function detectWorkspaceLanguage(path: string): WorkspaceLanguageInfo | null {
  const extension = workspaceFileExtension(path);
  if (!extension) return null;
  if (JS_TS_EXTENSIONS.has(extension)) {
    return { id: "javascript", extension, typescript: true, jsx: false };
  }
  if (JS_TSX_EXTENSIONS.has(extension)) {
    return { id: "javascript", extension, typescript: true, jsx: true };
  }
  if (JS_EXTENSIONS.has(extension)) {
    // `.js` may contain JSX in React projects; mjs/cjs stay plain scripts.
    return { id: "javascript", extension, typescript: false, jsx: extension === "js" };
  }
  if (JS_JSX_EXTENSIONS.has(extension)) {
    return { id: "javascript", extension, typescript: false, jsx: true };
  }
  const id = EXTENSION_LANGUAGE[extension];
  if (!id) return null;
  return { id, extension, typescript: false, jsx: false };
}

export function workspaceLanguageIdOf(path: string): WorkspaceLanguageId | null {
  return detectWorkspaceLanguage(path)?.id ?? null;
}

const languageCache = new Map<string, Promise<Extension>>();

async function loadLanguage(info: WorkspaceLanguageInfo): Promise<Extension> {
  switch (info.id) {
    case "javascript": {
      const { javascript } = await import("@codemirror/lang-javascript");
      return javascript({ typescript: info.typescript, jsx: info.jsx });
    }
    case "json": {
      const { json } = await import("@codemirror/lang-json");
      return json();
    }
    case "markdown": {
      const { markdown } = await import("@codemirror/lang-markdown");
      return markdown();
    }
    case "html": {
      const { html } = await import("@codemirror/lang-html");
      return html();
    }
    case "css": {
      const { css } = await import("@codemirror/lang-css");
      return css();
    }
    case "python": {
      const { python } = await import("@codemirror/lang-python");
      return python();
    }
    case "xml": {
      const { xml } = await import("@codemirror/lang-xml");
      return xml();
    }
    case "yaml": {
      const { yaml } = await import("@codemirror/lang-yaml");
      return yaml();
    }
    case "sql": {
      const { sql } = await import("@codemirror/lang-sql");
      return sql();
    }
  }
}

function languageCacheKey(info: WorkspaceLanguageInfo): string {
  if (info.id === "javascript") {
    return `${info.id}:${info.typescript ? "ts" : "js"}:${info.jsx ? "jsx" : "plain"}`;
  }
  return info.id;
}

/**
 * Dynamically import and construct the language support extension for a path.
 * Promises are cached per language variant; unknown extensions resolve to null.
 */
export async function loadLanguageExtension(path: string): Promise<Extension | null> {
  const info = detectWorkspaceLanguage(path);
  if (!info) return null;
  const key = languageCacheKey(info);
  let pending = languageCache.get(key);
  if (!pending) {
    pending = loadLanguage(info);
    languageCache.set(key, pending);
    // Drop failed loads from the cache so a later attempt can retry.
    void pending.catch(() => {
      if (languageCache.get(key) === pending) languageCache.delete(key);
    });
  }
  return pending;
}

const workspaceHighlightStyle = HighlightStyle.define([
  {
    tag: [
      t.keyword,
      t.modifier,
      t.controlKeyword,
      t.definitionKeyword,
      t.moduleKeyword,
      t.operatorKeyword,
      t.self,
    ],
    color: "var(--syntax-keyword)",
  },
  {
    tag: [t.string, t.special(t.string), t.character, t.attributeValue, t.regexp, t.url, t.escape],
    color: "var(--syntax-string)",
  },
  {
    tag: [t.number, t.integer, t.float, t.bool, t.null, t.atom, t.unit, t.color, t.literal],
    color: "var(--syntax-number)",
  },
  {
    tag: [t.comment, t.lineComment, t.blockComment, t.docComment, t.quote],
    color: "var(--syntax-comment)",
    fontStyle: "italic",
  },
  {
    tag: [t.function(t.variableName), t.function(t.propertyName), t.function(t.definition(t.variableName)), t.labelName],
    color: "var(--syntax-function)",
  },
  {
    tag: [t.typeName, t.className, t.namespace, t.tagName, t.definition(t.typeName), t.standard(t.typeName)],
    color: "var(--syntax-type)",
  },
  {
    tag: [t.variableName, t.propertyName, t.attributeName, t.definition(t.variableName), t.definition(t.propertyName)],
    color: "var(--syntax-variable)",
  },
  {
    tag: [t.operator, t.derefOperator, t.arithmeticOperator, t.logicOperator, t.bitwiseOperator, t.compareOperator, t.updateOperator, t.definitionOperator, t.typeOperator, t.controlOperator],
    color: "var(--syntax-operator)",
  },
  {
    tag: [t.meta, t.annotation, t.processingInstruction, t.documentMeta, t.contentSeparator],
    color: "var(--syntax-meta)",
  },
  {
    tag: [t.heading, t.strong],
    color: "var(--syntax-keyword)",
    fontWeight: "600",
  },
  {
    tag: [t.emphasis],
    color: "var(--syntax-variable)",
    fontStyle: "italic",
  },
  {
    tag: [t.link],
    color: "var(--syntax-string)",
    textDecoration: "underline",
  },
  {
    tag: t.invalid,
    color: "var(--syntax-invalid)",
  },
]);

const editorTheme = EditorView.theme({
  "&": {
    height: "100%",
    width: "100%",
    color: "var(--text-1)",
    backgroundColor: "var(--surface-1)",
    fontSize: "12px",
  },
  "&.cm-focused": {
    outline: "none",
  },
  ".cm-scroller": {
    fontFamily: "var(--font-mono)",
    lineHeight: "1.6",
    overflow: "auto",
  },
  ".cm-content": {
    caretColor: "var(--accent)",
    padding: "8px 0",
  },
  ".cm-line": {
    padding: "0 12px 0 6px",
  },
  ".cm-gutters": {
    backgroundColor: "var(--surface-1)",
    color: "var(--editor-gutter)",
    border: "none",
    borderRight: "1px solid var(--hairline)",
  },
  ".cm-lineNumbers .cm-gutterElement": {
    minWidth: "32px",
    padding: "0 8px 0 12px",
  },
  ".cm-activeLine": {
    backgroundColor: "var(--editor-active-line)",
  },
  ".cm-activeLineGutter": {
    backgroundColor: "var(--editor-active-line)",
    color: "var(--text-1)",
  },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
    backgroundColor: "var(--editor-selection)",
  },
  ".cm-cursor, .cm-dropCursor": {
    borderLeftColor: "var(--accent)",
  },
  ".cm-matchingBracket, &.cm-focused .cm-matchingBracket": {
    backgroundColor: "var(--editor-match)",
    outline: "1px solid var(--hairline-strong)",
  },
  ".cm-nonmatchingBracket": {
    color: "var(--syntax-invalid)",
  },
  ".cm-selectionMatch": {
    backgroundColor: "var(--editor-match)",
  },
  ".cm-searchMatch": {
    backgroundColor: "var(--editor-match)",
    outline: "1px solid var(--hairline-strong)",
  },
  ".cm-searchMatch.cm-searchMatch-selected": {
    backgroundColor: "var(--accent)",
    color: "var(--accent-text)",
  },
  ".cm-panels": {
    backgroundColor: "var(--surface-2)",
    color: "var(--text-1)",
    borderColor: "var(--hairline)",
  },
  ".cm-panels.cm-panels-top": {
    borderBottom: "1px solid var(--hairline)",
  },
  ".cm-panels.cm-panels-bottom": {
    borderTop: "1px solid var(--hairline)",
  },
  ".cm-search": {
    fontFamily: "var(--font-ui)",
    fontSize: "11.5px",
  },
  ".cm-textfield": {
    backgroundColor: "var(--surface-1)",
    color: "var(--text-1)",
    border: "1px solid var(--hairline-strong)",
    borderRadius: "4px",
  },
  ".cm-textfield:focus": {
    borderColor: "var(--focus)",
    outline: "1px solid var(--focus)",
    outlineOffset: "-1px",
  },
  ".cm-button": {
    backgroundImage: "none",
    backgroundColor: "var(--surface-1)",
    color: "var(--text-1)",
    border: "1px solid var(--hairline-strong)",
    borderRadius: "4px",
  },
  ".cm-button:hover": {
    backgroundColor: "var(--surface-3)",
  },
  ".cm-tooltip": {
    backgroundColor: "var(--elevated)",
    color: "var(--text-1)",
    border: "1px solid var(--hairline-strong)",
    borderRadius: "var(--radius-sm)",
    boxShadow: "var(--shadow-2)",
    fontFamily: "var(--font-ui)",
    fontSize: "12px",
  },
  ".cm-tooltip-autocomplete > ul": {
    fontFamily: "var(--font-mono)",
    maxHeight: "220px",
  },
  ".cm-tooltip-autocomplete > ul > li": {
    padding: "2px 8px",
  },
  ".cm-tooltip-autocomplete > ul > li[aria-selected]": {
    backgroundColor: "var(--editor-selection)",
    color: "var(--text-1)",
  },
  ".cm-completionMatchedText": {
    color: "var(--accent)",
    fontWeight: "600",
    textDecoration: "none",
  },
  ".cm-completionDetail": {
    color: "var(--text-3)",
    fontStyle: "normal",
  },
  ".cm-foldGutter .cm-gutterElement": {
    color: "var(--text-3)",
    cursor: "pointer",
  },
  ".cm-foldPlaceholder": {
    backgroundColor: "var(--surface-2)",
    border: "1px solid var(--hairline)",
    color: "var(--text-2)",
  },
  ".cm-panel.cm-search": {
    color: "var(--text-2)",
  },
});

/**
 * CodeMirror theme + syntax highlight style backed entirely by CSS variables,
 * so light/dark switches take effect without recreating the editor.
 */
export function getWorkspaceEditorTheme(): Extension {
  return [editorTheme, syntaxHighlighting(workspaceHighlightStyle)];
}
