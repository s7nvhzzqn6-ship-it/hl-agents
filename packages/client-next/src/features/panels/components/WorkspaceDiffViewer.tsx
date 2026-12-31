import { useEffect, useRef } from "react";
import { MergeView, unifiedMergeView } from "@codemirror/merge";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import { EditorView, lineNumbers } from "@codemirror/view";
import { cn } from "../../../ui/kit/index.ts";
import { getWorkspaceEditorTheme, loadLanguageExtension } from "./workspaceLanguage.ts";

export interface WorkspaceDiffViewerProps {
  path: string;
  original: string;
  modified: string;
  /** true renders a single unified view instead of two side-by-side editors. */
  inline?: boolean;
  /** 折叠大段未修改内容，只保留改动附近几行 */
  collapseUnchanged?: boolean;
  /** 长行自动换行 */
  wrap?: boolean;
  className?: string;
}

const readOnlyExtensions: Extension = [
  EditorState.readOnly.of(true),
  EditorView.editable.of(false),
];

const diffPhrases = EditorState.phrases.of({
  "$ unchanged lines": "$ 行未修改（点击展开）",
});

function contentAttributes(label: string): Extension {
  return EditorView.contentAttributes.of({
    "aria-label": label,
    spellcheck: "false",
    autocapitalize: "off",
    autocomplete: "off",
  });
}

/**
 * Diff-specific CodeMirror theme. Every colour comes from semantic CSS
 * variables so light/dark switches apply without rebuilding the view.
 */
const diffTheme = EditorView.theme({
  "&.cm-merge-a .cm-changedLine, .cm-deletedChunk": {
    backgroundColor: "color-mix(in srgb, var(--danger) 11%, transparent)",
  },
  "&.cm-merge-b .cm-changedLine, .cm-inlineChangedLine": {
    backgroundColor: "color-mix(in srgb, var(--success) 11%, transparent)",
  },
  "&.cm-merge-a .cm-changedText, .cm-deletedChunk .cm-deletedText": {
    background: "color-mix(in srgb, var(--danger) 26%, transparent)",
    borderRadius: "2px",
  },
  "&.cm-merge-b .cm-changedText": {
    background: "color-mix(in srgb, var(--success) 26%, transparent)",
    borderRadius: "2px",
  },
  ".cm-deletedChunk": {
    paddingLeft: "6px",
    color: "var(--text-2)",
    borderTop: "1px solid color-mix(in srgb, var(--danger) 22%, transparent)",
    borderBottom: "1px solid color-mix(in srgb, var(--danger) 22%, transparent)",
  },
  "&.cm-merge-a .cm-changedLineGutter, .cm-deletedLineGutter": {
    background: "color-mix(in srgb, var(--danger) 70%, transparent)",
  },
  "&.cm-merge-b .cm-changedLineGutter": {
    background: "color-mix(in srgb, var(--success) 70%, transparent)",
  },
  ".cm-inlineChangedLineGutter": {
    background: "color-mix(in srgb, var(--danger) 45%, var(--success))",
  },
  ".cm-collapsedLines": {
    color: "var(--text-2)",
    background: "var(--surface-2)",
  },
});

/**
 * Read-only CodeMirror MergeView wrapper.
 *
 * - default: side-by-side `MergeView` (original on the left, modified on the right)
 * - `inline`: single-editor `unifiedMergeView` with deleted chunks above new text
 *
 * No revert/accept/reject controls are configured and editing is disabled, so
 * the diff cannot mutate either side.
 */
export function WorkspaceDiffViewer({
  path,
  original,
  modified,
  inline = false,
  collapseUnchanged = false,
  wrap = false,
  className,
}: WorkspaceDiffViewerProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;

    let disposed = false;
    let applyLanguage: (extension: Extension) => void;
    let destroy: () => void;

    if (inline) {
      const language = new Compartment();
      const view = new EditorView({
        parent: host,
        state: EditorState.create({
          doc: modified,
          extensions: [
            lineNumbers(),
            getWorkspaceEditorTheme(),
            diffTheme,
            readOnlyExtensions,
            diffPhrases,
            contentAttributes(`统一差异视图：${path}`),
            ...(wrap ? [EditorView.lineWrapping] : []),
            unifiedMergeView({
              original,
              highlightChanges: true,
              gutter: true,
              mergeControls: false,
              allowInlineDiffs: true,
              syntaxHighlightDeletions: true,
              ...(collapseUnchanged
                ? { collapseUnchanged: { margin: 2, minSize: 2 } }
                : {}),
            }),
            language.of([]),
          ],
        }),
      });
      applyLanguage = (extension) => {
        view.dispatch({ effects: language.reconfigure(extension) });
      };
      destroy = () => view.destroy();
    } else {
      const languageA = new Compartment();
      const languageB = new Compartment();
      const theme = getWorkspaceEditorTheme();
      const merge = new MergeView({
        parent: host,
        a: {
          doc: original,
          extensions: [
            lineNumbers(),
            theme,
            diffTheme,
            readOnlyExtensions,
            diffPhrases,
            contentAttributes(`修改前：${path}`),
            ...(wrap ? [EditorView.lineWrapping] : []),
            languageA.of([]),
          ],
        },
        b: {
          doc: modified,
          extensions: [
            lineNumbers(),
            theme,
            diffTheme,
            readOnlyExtensions,
            diffPhrases,
            contentAttributes(`修改后：${path}`),
            ...(wrap ? [EditorView.lineWrapping] : []),
            languageB.of([]),
          ],
        },
        gutter: true,
        highlightChanges: true,
        ...(collapseUnchanged
          ? { collapseUnchanged: { margin: 2, minSize: 2 } }
          : {}),
      });
      applyLanguage = (extension) => {
        merge.a.dispatch({ effects: languageA.reconfigure(extension) });
        merge.b.dispatch({ effects: languageB.reconfigure(extension) });
      };
      destroy = () => merge.destroy();
    }

    // Language support loads lazily; ignore results that arrive after cleanup
    // or after the path/content/mode has changed (StrictMode safe).
    void loadLanguageExtension(path)
      .then((extension) => {
        if (disposed || !extension) return;
        try {
          applyLanguage(extension);
        } catch {
          // View was torn down between the disposed check and dispatch.
        }
      })
      .catch(() => {
        // Language loading is best-effort; keep plain text on failure.
      });

    return () => {
      disposed = true;
      destroy();
      host.replaceChildren();
    };
  }, [inline, modified, original, path, collapseUnchanged, wrap]);

  return (
    <div
      ref={hostRef}
      className={cn("hl-diff-viewer", className)}
      data-diff-mode={inline ? "unified" : "split"}
    />
  );
}

export default WorkspaceDiffViewer;
