/** 工作流条件表达式的安全求值：只支持路径取值、比较、contains/exists 与布尔运算。 */

export interface WorkflowExpressionContext {
  steps?: Record<string, { status?: string; summary?: string; output?: unknown; [key: string]: unknown }>;
  event?: Record<string, unknown>;
  vars?: Record<string, unknown>;
}

type Token = { kind: "path" | "string" | "number" | "op" | "paren" | "comma"; value: string };

function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let index = 0;
  while (index < input.length) {
    const char = input[index]!;
    if (/\s/.test(char)) {
      index += 1;
      continue;
    }
    if (char === "'" || char === '"') {
      const quote = char;
      let value = "";
      index += 1;
      while (index < input.length && input[index] !== quote) {
        value += input[index]!;
        index += 1;
      }
      if (input[index] !== quote) throw new Error("UNCLOSED_STRING");
      index += 1;
      tokens.push({ kind: "string", value });
      continue;
    }
    if (/[0-9]/.test(char) || (char === "-" && /[0-9]/.test(input[index + 1] ?? ""))) {
      let value = "";
      while (index < input.length && /[0-9.\-]/.test(input[index]!)) {
        value += input[index]!;
        index += 1;
      }
      tokens.push({ kind: "number", value });
      continue;
    }
    if (/[A-Za-z_]/.test(char)) {
      let value = "";
      while (index < input.length && /[A-Za-z0-9_.\-]/.test(input[index]!)) {
        value += input[index]!;
        index += 1;
      }
      tokens.push({ kind: "path", value });
      continue;
    }
    if (char === "(" || char === ")") {
      tokens.push({ kind: "paren", value: char });
      index += 1;
      continue;
    }
    if (char === ",") {
      tokens.push({ kind: "comma", value: char });
      index += 1;
      continue;
    }
    const two = input.slice(index, index + 2);
    if (two === "==" || two === "!=" || two === "&&" || two === "||") {
      tokens.push({ kind: "op", value: two });
      index += 2;
      continue;
    }
    if (char === "!") {
      tokens.push({ kind: "op", value: char });
      index += 1;
      continue;
    }
    throw new Error("UNEXPECTED_CHAR: " + char);
  }
  return tokens;
}

function lookup(path: string, context: WorkflowExpressionContext): unknown {
  const parts = path.split(".");
  const [root, ...rest] = parts;
  const sources: Record<string, unknown> = {
    steps: context.steps ?? {},
    event: context.event ?? {},
    vars: context.vars ?? {},
  };
  if (!root || !(root in sources)) throw new Error("UNKNOWN_ROOT: " + root);
  let value: unknown = sources[root];
  for (const part of rest) {
    if (value === null || typeof value !== "object") return undefined;
    value = (value as Record<string, unknown>)[part];
  }
  return value;
}

function asBoolean(value: unknown): boolean {
  if (typeof value === "boolean") return value;
  if (typeof value === "string") {
    return value.length > 0 && value !== "false" && value !== "0";
  }
  return value !== null && value !== undefined;
}

function asComparable(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "object") return JSON.stringify(value);
  return String(value);
}

/** 解析并求值；表达式非法时抛错，调用方按步骤失败处理。 */
export function evaluateWorkflowExpression(
  expression: string,
  context: WorkflowExpressionContext,
): boolean {
  if (typeof expression !== "string" || expression.length > 2_000) {
    throw new Error("INVALID_EXPRESSION");
  }
  const tokens = tokenize(expression);
  let position = 0;
  const peek = (): Token | undefined => tokens[position];
  const consume = (): Token => {
    const token = tokens[position];
    if (!token) throw new Error("UNEXPECTED_END");
    position += 1;
    return token;
  };

  const parsePrimary = (): unknown => {
    const token = consume();
    if (token.kind === "string") return token.value;
    if (token.kind === "number") return Number(token.value);
    if (token.kind === "paren") {
      const value = parseOr();
      const close = consume();
      if (close.kind !== "paren" || close.value !== ")") throw new Error("MISSING_PAREN");
      return value;
    }
    if (token.kind === "op" && token.value === "!") return !asBoolean(parsePrimary());
    if (token.kind === "path") {
      if (token.value === "true" || token.value === "false") return token.value === "true";
      if ((token.value === "contains" || token.value === "exists") && peek()?.value === "(") {
        consume();
        const left = parseOr();
        if (token.value === "exists") {
          const close = consume();
          if (close.kind !== "paren" || close.value !== ")") throw new Error("MISSING_PAREN");
          return left !== null && left !== undefined;
        }
        const comma = consume();
        if (comma.kind !== "comma") throw new Error("MISSING_COMMA");
        const right = parseOr();
        const close = consume();
        if (close.kind !== "paren" || close.value !== ")") throw new Error("MISSING_PAREN");
        return asComparable(left).includes(asComparable(right));
      }
      return lookup(token.value, context);
    }
    throw new Error("UNEXPECTED_TOKEN");
  };

  const parseEquality = (): unknown => {
    let left = parsePrimary();
    while (peek()?.kind === "op" && (peek()?.value === "==" || peek()?.value === "!=")) {
      const operator = consume().value;
      const right = parsePrimary();
      const equal = asComparable(left) === asComparable(right);
      left = operator === "==" ? equal : !equal;
    }
    return left;
  };

  const parseAnd = (): unknown => {
    let left = parseEquality();
    while (peek()?.kind === "op" && peek()?.value === "&&") {
      consume();
      const right = parseEquality();
      left = asBoolean(left) && asBoolean(right);
    }
    return left;
  };

  const parseOr = (): unknown => {
    let left = parseAnd();
    while (peek()?.kind === "op" && peek()?.value === "||") {
      consume();
      const right = parseAnd();
      left = asBoolean(left) || asBoolean(right);
    }
    return left;
  };

  const result = parseOr();
  if (position !== tokens.length) throw new Error("TRAILING_TOKENS");
  return asBoolean(result);
}
