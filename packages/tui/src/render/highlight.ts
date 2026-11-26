import { ui } from "../theme.ts";

export type TokenKind =
  | "plain"
  | "kw"
  | "str"
  | "num"
  | "com"
  | "fn"
  | "type"
  | "op"
  | "add"
  | "del"
  | "meta";

export interface Token {
  text: string;
  kind: TokenKind;
}

export interface HighlightState {
  blockComment: boolean;
}

interface Spec {
  lineComment: string[];
  blockComment?: [string, string];
  keywords: Set<string>;
  literals: Set<string>;
  types: Set<string>;
  caseSensitive: boolean;
}

const JS_KEYWORDS = [
  "const", "let", "var", "function", "return", "if", "else", "for", "while", "do",
  "switch", "case", "break", "continue", "class", "extends", "new", "this", "super",
  "import", "export", "from", "default", "async", "await", "try", "catch", "finally",
  "throw", "typeof", "instanceof", "in", "of", "delete", "void", "yield", "interface",
  "type", "enum", "implements", "private", "public", "protected", "readonly", "static",
  "abstract", "as", "satisfies", "keyof", "infer", "namespace", "declare",
];

const PY_KEYWORDS = [
  "def", "class", "return", "if", "elif", "else", "for", "while", "in", "not", "and",
  "or", "is", "None", "True", "False", "import", "from", "as", "with", "try", "except",
  "finally", "raise", "lambda", "pass", "break", "continue", "global", "nonlocal",
  "yield", "async", "await", "assert", "del",
];

const BASH_KEYWORDS = [
  "if", "then", "else", "elif", "fi", "for", "while", "until", "do", "done", "case",
  "esac", "function", "in", "select", "time", "local", "export", "readonly", "unset",
  "shift", "source", "alias",
];

const GO_KEYWORDS = [
  "package", "import", "func", "return", "if", "else", "for", "range", "switch", "case",
  "default", "break", "continue", "go", "defer", "map", "chan", "struct", "interface",
  "type", "var", "const", "select", "fallthrough",
];

const RUST_KEYWORDS = [
  "fn", "let", "mut", "pub", "use", "mod", "struct", "enum", "impl", "trait", "for",
  "while", "loop", "if", "else", "match", "return", "where", "async", "await", "move",
  "ref", "self", "Self", "super", "crate", "as", "dyn", "const", "static", "unsafe",
  "extern",
];

const SQL_KEYWORDS = [
  "select", "from", "where", "join", "left", "right", "inner", "outer", "on", "group",
  "by", "order", "having", "limit", "offset", "insert", "into", "values", "update",
  "set", "delete", "create", "table", "alter", "drop", "index", "view", "and", "or",
  "not", "null", "is", "in", "like", "between", "as", "distinct", "union", "all",
  "case", "when", "then", "else", "end",
];

const SPECS: Record<string, Spec> = {
  ts: {
    lineComment: ["//"],
    blockComment: ["/*", "*/"],
    keywords: new Set(JS_KEYWORDS),
    literals: new Set(["true", "false", "null", "undefined"]),
    types: new Set(["string", "number", "boolean", "any", "unknown", "never", "void", "object", "symbol", "bigint"]),
    caseSensitive: true,
  },
  py: {
    lineComment: ["#"],
    keywords: new Set(PY_KEYWORDS),
    literals: new Set(["None", "True", "False"]),
    types: new Set(["int", "str", "float", "bool", "list", "dict", "set", "tuple", "bytes", "object"]),
    caseSensitive: true,
  },
  bash: {
    lineComment: ["#"],
    keywords: new Set(BASH_KEYWORDS),
    literals: new Set(["true", "false"]),
    types: new Set(),
    caseSensitive: true,
  },
  go: {
    lineComment: ["//"],
    blockComment: ["/*", "*/"],
    keywords: new Set(GO_KEYWORDS),
    literals: new Set(["true", "false", "nil", "iota"]),
    types: new Set(["string", "int", "int64", "float64", "bool", "byte", "rune", "error", "any"]),
    caseSensitive: true,
  },
  rust: {
    lineComment: ["//"],
    blockComment: ["/*", "*/"],
    keywords: new Set(RUST_KEYWORDS),
    literals: new Set(["true", "false", "None", "Some", "Ok", "Err"]),
    types: new Set(["i32", "i64", "u32", "u64", "usize", "isize", "f32", "f64", "bool", "char", "str", "String", "Vec", "Option", "Result", "Box"]),
    caseSensitive: true,
  },
  sql: {
    lineComment: ["--"],
    blockComment: ["/*", "*/"],
    keywords: new Set(SQL_KEYWORDS),
    literals: new Set(["null", "true", "false"]),
    types: new Set(["int", "integer", "varchar", "text", "date", "timestamp", "boolean"]),
    caseSensitive: false,
  },
  json: {
    lineComment: [],
    keywords: new Set(),
    literals: new Set(["true", "false", "null"]),
    types: new Set(),
    caseSensitive: true,
  },
  yaml: {
    lineComment: ["#"],
    keywords: new Set(),
    literals: new Set(["true", "false", "null", "~"]),
    types: new Set(),
    caseSensitive: true,
  },
  css: {
    lineComment: [],
    blockComment: ["/*", "*/"],
    keywords: new Set(),
    literals: new Set(),
    types: new Set(),
    caseSensitive: true,
  },
  html: {
    lineComment: [],
    blockComment: ["<!--", "-->"],
    keywords: new Set(),
    literals: new Set(),
    types: new Set(),
    caseSensitive: true,
  },
};

const ALIASES: Record<string, string> = {
  ts: "ts", typescript: "ts", tsx: "ts",
  js: "ts", javascript: "ts", jsx: "ts", mjs: "ts", cjs: "ts",
  py: "py", python: "py",
  bash: "bash", sh: "bash", shell: "bash", zsh: "bash",
  go: "go", golang: "go",
  rust: "rust", rs: "rust",
  sql: "sql",
  json: "json",
  yaml: "yaml", yml: "yaml",
  css: "css", scss: "css", less: "css",
  html: "html", xml: "html", vue: "html",
  diff: "diff", patch: "diff",
};

export function normalizeLang(lang: string): string {
  return ALIASES[lang.trim().toLowerCase()] ?? "";
}

export function tokenizeLine(
  line: string,
  lang: string,
  state: HighlightState = { blockComment: false },
): Token[] {
  const normalized = normalizeLang(lang);
  if (normalized === "diff") {
    const kind: TokenKind = line.startsWith("+++") || line.startsWith("---")
      ? "meta"
      : line.startsWith("+")
        ? "add"
        : line.startsWith("-")
          ? "del"
          : line.startsWith("@@")
            ? "meta"
            : "plain";
    return [{ text: line, kind }];
  }

  const spec = SPECS[normalized];
  if (!spec) return [{ text: line, kind: "plain" }];

  const tokens: Token[] = [];
  let index = 0;

  const push = (text: string, kind: TokenKind): void => {
    if (text) tokens.push({ text, kind });
  };

  while (index < line.length) {
    if (state.blockComment) {
      const end = spec.blockComment ? line.indexOf(spec.blockComment[1], index) : -1;
      if (end === -1) {
        push(line.slice(index), "com");
        break;
      }
      const stop = end + (spec.blockComment?.[1].length ?? 0);
      push(line.slice(index, stop), "com");
      state.blockComment = false;
      index = stop;
      continue;
    }

    if (spec.blockComment && line.startsWith(spec.blockComment[0], index)) {
      const end = line.indexOf(spec.blockComment[1], index + spec.blockComment[0].length);
      if (end === -1) {
        push(line.slice(index), "com");
        state.blockComment = true;
        break;
      }
      const stop = end + spec.blockComment[1].length;
      push(line.slice(index, stop), "com");
      index = stop;
      continue;
    }

    const commentMark = spec.lineComment.find((mark) => line.startsWith(mark, index));
    if (commentMark) {
      push(line.slice(index), "com");
      break;
    }

    const char = line[index] ?? "";
    const rest = line.slice(index);

    if (normalized === "bash" && char === "$") {
      const variable = /^\$(?:\{[^}]*\}|[A-Za-z_][A-Za-z0-9_]*|\d+|[@*#?$!-])/.exec(rest);
      if (variable) {
        push(variable[0], "type");
        index += variable[0].length;
        continue;
      }
    }

    if (normalized === "rust" && char === "'") {
      const lifetime = /^'[A-Za-z_][A-Za-z0-9_]*/.exec(rest);
      if (lifetime && line[index + lifetime[0].length] !== "'") {
        push(lifetime[0], "type");
        index += lifetime[0].length;
        continue;
      }
    }

    if (normalized === "bash" && char === '"') {
      let end = index + 1;
      let segment = index;
      while (end < line.length) {
        if (line[end] === "\\") {
          end += 2;
          continue;
        }
        if (line[end] === '"') {
          end += 1;
          break;
        }
        if (line[end] === "$") {
          const variable = /^\$(?:\{[^}]*\}|[A-Za-z_][A-Za-z0-9_]*|\d+|[@*#?$!-])/.exec(line.slice(end));
          if (variable) {
            if (end > segment) push(line.slice(segment, end), "str");
            push(variable[0], "type");
            end += variable[0].length;
            segment = end;
            continue;
          }
        }
        end += 1;
      }
      if (end > segment) push(line.slice(segment, end), "str");
      index = end;
      continue;
    }

    if (char === '"' || char === "'" || char === "`") {
      let end = index + 1;
      while (end < line.length) {
        if (line[end] === "\\") {
          end += 2;
          continue;
        }
        if (line[end] === char) {
          end += 1;
          break;
        }
        end += 1;
      }
      push(line.slice(index, end), "str");
      index = end;
      continue;
    }

    const number = /^(?:0[xX][0-9a-fA-F]+|0[bB][01]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)/.exec(rest);
    if (number) {
      push(number[0], "num");
      index += number[0].length;
      continue;
    }

    const ident = /^[A-Za-z_$][A-Za-z0-9_$]*/.exec(rest);
    if (ident) {
      const word = ident[0];
      const key = spec.caseSensitive ? word : word.toLowerCase();
      let kind: TokenKind = "plain";
      if (spec.keywords.has(key)) kind = "kw";
      else if (spec.literals.has(key)) kind = "num";
      else if (spec.types.has(key)) kind = "type";
      else {
        const after = line.slice(index + word.length).trimStart();
        if (after.startsWith("(")) kind = "fn";
        else if (normalized === "css" && after.startsWith(":")) kind = "type";
      }
      push(word, kind);
      index += word.length;
      continue;
    }

    if ("+-*/%=<>!&|^~?:".includes(char)) {
      push(char, "op");
      index += 1;
      continue;
    }

    push(char, "plain");
    index += 1;
  }

  return tokens;
}

const STYLE: Record<TokenKind, (text: string) => string> = {
  plain: (text) => text,
  kw: ui.kw,
  str: ui.str,
  num: ui.num,
  com: ui.com,
  fn: ui.fn,
  type: ui.type,
  op: ui.op,
  add: ui.ok,
  del: ui.err,
  meta: ui.accent,
};

export function createHighlighter(lang: string): (line: string) => string {
  const normalized = normalizeLang(lang);
  if (!normalized) return ui.code;

  const state: HighlightState = { blockComment: false };
  return (line: string): string =>
    tokenizeLine(line, lang, state)
      .map((token) => STYLE[token.kind](token.text))
      .join("");
}
