import { charWidth } from "../theme.ts";

export interface InputLine {
  text: string;
  start: number;
  end: number;
}

export interface InputLayout {
  lines: InputLine[];
  cursorLine: number;
  cursorOffset: number;
}

export function layoutInput(
  chars: string[],
  cursor: number,
  width: number,
): InputLayout {
  const limit = Math.max(1, width);
  const lines: InputLine[] = [];
  let text = "";
  let lineStart = 0;
  let used = 0;
  let cursorLine = 0;
  let cursorOffset = 0;

  const flush = (end: number): void => {
    lines.push({ text, start: lineStart, end });
    text = "";
    used = 0;
    lineStart = end;
  };

  for (let index = 0; index < chars.length; index += 1) {
    if (index === cursor) {
      cursorLine = lines.length;
      cursorOffset = text.length;
    }

    const char = chars[index] ?? "";
    if (char === "\n") {
      flush(index);
      lineStart = index + 1;
      continue;
    }

    const charWidthValue = charWidth(char.codePointAt(0) ?? 0);
    if (used + charWidthValue > limit && text.length > 0) {
      flush(index);
    }
    text += char;
    used += charWidthValue;
  }

  if (cursor >= chars.length) {
    cursorLine = lines.length;
    cursorOffset = text.length;
  }
  flush(chars.length);
  return { lines, cursorLine, cursorOffset };
}

export function foldScreenRow(
  boxTopRow: number,
  scrollLines: number,
  foldLine: number,
): number {
  return boxTopRow - (scrollLines - foldLine) + 1;
}
