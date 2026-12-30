import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import {
  autocompletion,
  closeBrackets,
  closeBracketsKeymap,
  completionKeymap,
  startCompletion,
  type Completion,
  type CompletionContext,
  type CompletionResult,
} from "@codemirror/autocomplete";
import {
  defaultKeymap,
  history,
  historyKeymap,
  indentWithTab,
} from "@codemirror/commands";
import {
  bracketMatching,
  foldGutter,
  foldKeymap,
  indentOnInput,
} from "@codemirror/language";
import {
  highlightSelectionMatches,
  openSearchPanel,
  search,
  searchKeymap,
} from "@codemirror/search";
import {
  Compartment,
  EditorState,
  Transaction,
  type Extension,
  type Text,
} from "@codemirror/state";
import {
  EditorView,
  crosshairCursor,
  drawSelection,
  dropCursor,
  highlightActiveLine,
  highlightActiveLineGutter,
  highlightSpecialChars,
  keymap,
  lineNumbers,
  rectangularSelection,
} from "@codemirror/view";
import { cn } from "../../../ui/kit/index.ts";
import { getWorkspaceEditorTheme, loadLanguageExtension } from "./workspaceLanguage.ts";

export interface WorkspaceCodeEditorProps {
  value: string;
  onChange?: (value: string) => void;
  onSave?: () => void;
  path?: string;
  readOnly?: boolean;
  lineWrapping?: boolean;
  autoFocus?: boolean;
  ariaLabel?: string;
  className?: string;
}

export interface WorkspaceCodeEditorHandle {
  getValue(): string;
  focus(): void;
  openSearch(): void;
}

const WORD_PATTERN = /[\p{L}_$][\p{L}\p{N}_$]*/gu;
const WORD_PREFIX_PATTERN = /[\p{L}\p{N}_$]+$/u;
const WORD_VALID_FOR = /^[\p{L}\p{N}_$]*$/u;
const MAX_WORD_INDEX_CHARS = 400_000;
const MAX_WORD_OPTIONS = 200;

const wordIndexCache = new WeakMap<Text, Array<{ label: string; count: number }>>();

function documentWords(doc: Text): Array<{ label: string; count: number }> {
  const cached = wordIndexCache.get(doc);
  if (cached) return cached;
  const text = doc.length > MAX_WORD_INDEX_CHARS ? doc.sliceString(0, MAX_WORD_INDEX_CHARS) : doc.toString();
  const counts = new Map<string, number>();
  WORD_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = WORD_PATTERN.exec(text)) !== null) {
    const word = match[0];
    if (word.length < 2) continue;
    counts.set(word, (counts.get(word) ?? 0) + 1);
  }
  const sorted = [...counts.entries()]
    .map(([label, count]) => ({ label, count }))
    .sort((a, b) => b.count - a.count || a.label.localeCompare(b.label));
  wordIndexCache.set(doc, sorted);
  return sorted;
}

/** Local document-word completion source, used alongside language sources. */
function localWordCompletionSource(context: CompletionContext): CompletionResult | null {
  const line = context.state.doc.lineAt(context.pos);
  const before = line.text.slice(0, context.pos - line.from);
  const prefixMatch = WORD_PREFIX_PATTERN.exec(before);
  const text = prefixMatch ? prefixMatch[0] : "";
  if (!context.explicit && text.length < 2) return null;
  if (context.explicit && text.length === 0 && before.length > 0 && !/\s$/u.test(before)) return null;
  const from = context.pos - text.length;
  const prefix = text.toLocaleLowerCase();
  const words = documentWords(context.state.doc);
  const options: Completion[] = [];
  for (const { label, count } of words) {
    if (label === text) continue;
    if (prefix && !label.toLocaleLowerCase().startsWith(prefix)) continue;
    options.push({
      label,
      type: "text",
      // Keep local words ranked below language-provided completions.
      boost: Math.min(count, 20) - 21,
    });
    if (options.length >= MAX_WORD_OPTIONS) break;
  }
  if (options.length === 0) return null;
  return { from, options, validFor: WORD_VALID_FOR };
}

function readOnlyExtension(readOnly: boolean): Extension {
  return [EditorState.readOnly.of(readOnly), EditorView.editable.of(!readOnly)];
}

function contentAttributes(ariaLabel?: string): Extension {
  return EditorView.contentAttributes.of({
    "aria-label": ariaLabel ?? "代码编辑器",
    spellcheck: "false",
    autocapitalize: "off",
    autocomplete: "off",
  });
}

interface EditorCompartments {
  readOnly: Compartment;
  lineWrapping: Compartment;
  language: Compartment;
  aria: Compartment;
}

export const WorkspaceCodeEditor = forwardRef<WorkspaceCodeEditorHandle, WorkspaceCodeEditorProps>(
  function WorkspaceCodeEditor(
    { value, onChange, onSave, path, readOnly = false, lineWrapping = false, autoFocus = false, ariaLabel, className },
    ref,
  ) {
    const hostRef = useRef<HTMLDivElement | null>(null);
    const viewRef = useRef<EditorView | null>(null);
    const callbacksRef = useRef({ onChange, onSave });
    callbacksRef.current.onChange = onChange;
    callbacksRef.current.onSave = onSave;

    const initialRef = useRef({ value, readOnly, lineWrapping, autoFocus, ariaLabel });
    initialRef.current = { value, readOnly, lineWrapping, autoFocus, ariaLabel };

    const compartmentsRef = useRef<EditorCompartments | null>(null);
    if (!compartmentsRef.current) {
      compartmentsRef.current = {
        readOnly: new Compartment(),
        lineWrapping: new Compartment(),
        language: new Compartment(),
        aria: new Compartment(),
      };
    }
    const compartments = compartmentsRef.current;

    // Create the EditorView exactly once per mount (StrictMode safe).
    useEffect(() => {
      const host = hostRef.current;
      if (!host) return;
      const initial = initialRef.current;
      const view = new EditorView({
        parent: host,
        state: EditorState.create({
          doc: initial.value,
          extensions: [
            lineNumbers(),
            highlightActiveLineGutter(),
            highlightSpecialChars(),
            history(),
            foldGutter(),
            drawSelection(),
            dropCursor(),
            EditorState.allowMultipleSelections.of(true),
            indentOnInput(),
            bracketMatching(),
            closeBrackets(),
            autocompletion({
              activateOnTyping: true,
              closeOnBlur: true,
              maxRenderedOptions: 100,
            }),
            rectangularSelection(),
            crosshairCursor(),
            highlightActiveLine(),
            highlightSelectionMatches(),
            search({ top: true }),
            // Global language data supplements (never overrides) language-provided sources.
            EditorState.languageData.of(() => [{ autocomplete: localWordCompletionSource }]),
            getWorkspaceEditorTheme(),
            EditorView.updateListener.of((update) => {
              if (!update.docChanged) return;
              callbacksRef.current.onChange?.(update.state.doc.toString());
            }),
            compartments.readOnly.of(readOnlyExtension(initial.readOnly)),
            compartments.lineWrapping.of(initial.lineWrapping ? EditorView.lineWrapping : []),
            compartments.language.of([]),
            compartments.aria.of(contentAttributes(initial.ariaLabel)),
            keymap.of([
              {
                key: "Mod-s",
                preventDefault: true,
                run: () => {
                  callbacksRef.current.onSave?.();
                  return true;
                },
              },
              { key: "Ctrl-Space", run: startCompletion },
              { key: "Mod-h", run: openSearchPanel },
              indentWithTab,
              ...closeBracketsKeymap,
              ...defaultKeymap,
              ...searchKeymap,
              ...historyKeymap,
              ...foldKeymap,
              ...completionKeymap,
            ]),
          ],
        }),
      });
      viewRef.current = view;
      if (initial.autoFocus) view.focus();
      return () => {
        if (viewRef.current === view) viewRef.current = null;
        view.destroy();
      };
    }, [compartments]);

    // Sync external value changes without rebuilding the view or moving the cursor on echoes.
    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      const current = view.state.doc.toString();
      if (value === current) return;
      const selection = view.state.selection.main;
      const anchor = Math.min(selection.anchor, value.length);
      const head = Math.min(selection.head, value.length);
      view.dispatch({
        changes: { from: 0, to: current.length, insert: value },
        selection: { anchor, head },
        annotations: Transaction.addToHistory.of(false),
      });
    }, [value]);

    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      view.dispatch({ effects: compartments.readOnly.reconfigure(readOnlyExtension(readOnly)) });
    }, [compartments, readOnly]);

    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      view.dispatch({
        effects: compartments.lineWrapping.reconfigure(lineWrapping ? EditorView.lineWrapping : []),
      });
    }, [compartments, lineWrapping]);

    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      view.dispatch({ effects: compartments.aria.reconfigure(contentAttributes(ariaLabel)) });
    }, [ariaLabel, compartments]);

    useEffect(() => {
      const view = viewRef.current;
      if (!view) return;
      if (!path) {
        view.dispatch({ effects: compartments.language.reconfigure([]) });
        return;
      }
      let cancelled = false;
      // Drop the previous language while the new support loads.
      view.dispatch({ effects: compartments.language.reconfigure([]) });
      void loadLanguageExtension(path)
        .then((extension) => {
          if (cancelled) return;
          viewRef.current?.dispatch({
            effects: compartments.language.reconfigure(extension ?? []),
          });
        })
        .catch(() => {
          if (cancelled) return;
          viewRef.current?.dispatch({ effects: compartments.language.reconfigure([]) });
        });
      return () => {
        cancelled = true;
      };
    }, [compartments, path]);

    useImperativeHandle(
      ref,
      () => ({
        getValue: () => viewRef.current?.state.doc.toString() ?? initialRef.current.value,
        focus: () => {
          viewRef.current?.focus();
        },
        openSearch: () => {
          const view = viewRef.current;
          if (view) openSearchPanel(view);
        },
      }),
      [],
    );

    return <div ref={hostRef} className={cn("hl-code-editor", className)} />;
  },
);

WorkspaceCodeEditor.displayName = "WorkspaceCodeEditor";
