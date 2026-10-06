// 解析 unified diff 为可渲染的行列表

export type DiffLineType =
  | "file"
  | "meta"
  | "hunk"
  | "context"
  | "add"
  | "remove"
  | "nonewline";

export interface DiffLine {
  type: DiffLineType;
  oldNo: number | null;
  newNo: number | null;
  text: string;
}

export interface ParsedDiff {
  lines: DiffLine[];
  hasContent: boolean;
  binary: boolean;
  empty: boolean;
}

export function parseDiff(diff: string, binary: boolean): ParsedDiff {
  if (binary) return { lines: [], hasContent: false, binary: true, empty: true };

  const lines: DiffLine[] = [];
  let oldNo: number | null = null;
  let newNo: number | null = null;
  let inDiff = false;

  for (let raw of diff.split("\n")) {
    if (raw.endsWith("\r")) raw = raw.slice(0, -1);

    if (raw.startsWith("diff --git ")) {
      inDiff = true;
      oldNo = null;
      newNo = null;
      lines.push({ type: "file", oldNo: null, newNo: null, text: raw });
      continue;
    }
    // 跳过 diff 头之前的内容（提交信息等）
    if (!inDiff) continue;

    if (raw.startsWith("@@")) {
      const m = raw.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
      oldNo = m ? parseInt(m[1], 10) : null;
      newNo = m ? parseInt(m[2], 10) : null;
      lines.push({ type: "hunk", oldNo: null, newNo: null, text: raw });
      continue;
    }
    if (
      raw.startsWith("index ") ||
      raw.startsWith("--- ") ||
      raw.startsWith("+++ ") ||
      raw.startsWith("\\ No newline")
    ) {
      lines.push({
        type: raw.startsWith("\\ No newline") ? "nonewline" : "meta",
        oldNo: null,
        newNo: null,
        text: raw,
      });
      continue;
    }
    if (raw.startsWith("+")) {
      lines.push({ type: "add", oldNo: null, newNo, text: raw });
      if (newNo !== null) newNo += 1;
      continue;
    }
    if (raw.startsWith("-")) {
      lines.push({ type: "remove", oldNo, newNo: null, text: raw });
      if (oldNo !== null) oldNo += 1;
      continue;
    }
    // 上下文行
    lines.push({ type: "context", oldNo, newNo, text: raw });
    if (oldNo !== null) oldNo += 1;
    if (newNo !== null) newNo += 1;
  }

  const hasContent = lines.some((l) => l.type === "add" || l.type === "remove");
  return {
    lines,
    hasContent,
    binary: false,
    empty: lines.length === 0,
  };
}
