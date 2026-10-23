// 行级 diff：编辑模式下对照"旧版本（HEAD）"与"新版本（编辑中内容）"，
// 按行号对齐标注增/删，供左右两列做红绿高亮。
// 做法：先裁剪公共前后缀，再对中间段做 LCS 动态规划；
// 中间段过大时退化为"整段标记为变更"（不做对齐），避免内存与耗时失控。

export type LineMark = "same" | "add" | "remove";

export interface LineDiffResult {
  /** 旧版本每行的标记（remove = 该行在新版本中不存在） */
  oldMarks: LineMark[];
  /** 新版本每行的标记（add = 该行在旧版本中不存在） */
  newMarks: LineMark[];
}

/** 中间段 LCS 单元格上限（约 6MB Uint32），超出则不做对齐 */
const LCS_CELL_CAP = 1_500_000;

/** 归一化行尾：CRLF / 孤立 CR → LF（git show 输出保留 \r，textarea 值只有 \n，比对前统一） */
function normalizeLines(text: string): string[] {
  return text.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n");
}

export function diffLines(oldText: string, newText: string): LineDiffResult {
  const oldLines = normalizeLines(oldText);
  const newLines = normalizeLines(newText);
  const oldMarks: LineMark[] = new Array(oldLines.length).fill("same");
  const newMarks: LineMark[] = new Array(newLines.length).fill("same");

  // 1. 裁剪公共前缀
  let start = 0;
  const minLen = Math.min(oldLines.length, newLines.length);
  while (start < minLen && oldLines[start] === newLines[start]) start++;

  // 2. 裁剪公共后缀
  let endOld = oldLines.length;
  let endNew = newLines.length;
  while (
    endOld > start &&
    endNew > start &&
    oldLines[endOld - 1] === newLines[endNew - 1]
  ) {
    endOld--;
    endNew--;
  }

  const markAllChanged = () => {
    for (let i = start; i < endOld; i++) oldMarks[i] = "remove";
    for (let j = start; j < endNew; j++) newMarks[j] = "add";
  };

  const n = endOld - start;
  const m = endNew - start;
  if (n === 0 || m === 0 || n * m > LCS_CELL_CAP) {
    markAllChanged();
    return { oldMarks, newMarks };
  }

  // 3. 中间段 LCS（自底向上 DP，回溯生成标记）
  const w = m + 1;
  const dp = new Uint32Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      dp[i * w + j] =
        oldLines[start + i] === newLines[start + j]
          ? dp[(i + 1) * w + (j + 1)] + 1
          : Math.max(dp[(i + 1) * w + j], dp[i * w + (j + 1)]);
    }
  }
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (oldLines[start + i] === newLines[start + j]) {
      i++;
      j++;
    } else if (dp[(i + 1) * w + j] >= dp[i * w + (j + 1)]) {
      oldMarks[start + i] = "remove";
      i++;
    } else {
      newMarks[start + j] = "add";
      j++;
    }
  }
  while (i < n) {
    oldMarks[start + i] = "remove";
    i++;
  }
  while (j < m) {
    newMarks[start + j] = "add";
    j++;
  }
  return { oldMarks, newMarks };
}
