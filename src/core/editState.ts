import { diffFingerprints, type Finding } from "./checker.ts";
import { FINGERPRINT_VERSION } from "./fingerprint.ts";
import { MAX_BLOCKS, type FileState } from "./session.ts";

/**
 * 編集の前後の比べ方（入出力のない部分）：ファイルの状態の作り方、今回の編集で入った指摘の見分け方、止めるかどうかの仕分け
 */

/** 書き込んだ文字列の行数（末尾の改行は数えない） */
export function countLines(s: string): number {
  if (s === "") return 0;
  return s.split("\n").length - (s.endsWith("\n") ? 1 : 0);
}

/** このセッションで初めて触るファイルの状態（基準の指紋と、今の指紋の作り方の版） */
export function newState(rel: string, existedAtStart: boolean, baseline: string[]): FileState {
  return {
    file: rel,
    existedAtStart,
    firstBaseline: baseline,
    lastBaseline: baseline,
    blockedCounts: {},
    changedLines: 0,
    contextShown: false,
    fingerprintVersion: FINGERPRINT_VERSION,
  };
}

/**
 * 今回の編集で入った指摘と、続きに使う状態。書く前の状態がない（直前のフックが動かなかった）ときは、
 * 書き込んだ文字列に含まれる指摘だけを新しいものとみなし、残りを基準にした状態を作る
 */
export function addedSinceLastEdit(
  state: FileState | null,
  after: Finding[],
  edit: { rel: string; written: string[]; isWrite: boolean },
): { state: FileState; added: Finding[] } {
  if (state) return { state, added: diffFingerprints(state.lastBaseline, after) };
  const added = after.filter((f) => f.snippet !== "" && edit.written.some((s) => s.includes(f.snippet)));
  const addedSet = new Set(added);
  const baseline = after.filter((f) => !addedSet.has(f)).map((f) => f.fingerprint);
  return { state: newState(edit.rel, !edit.isWrite, baseline), added };
}

/** 新しい指摘の仕分け。demoted は、同じ違反で MAX_BLOCKS 回を超えて止めたため、知らせるだけにしたもの */
export interface SortedFindings {
  blocking: Finding[];
  advisory: Finding[];
  demoted: Finding[];
}

/** 新しい指摘を、止めるものと知らせるだけのものに分ける（止めた回数は state に数える） */
export function sortAdded(added: Finding[], state: FileState): SortedFindings {
  const sorted: SortedFindings = { blocking: [], advisory: [], demoted: [] };
  const counted = new Set<string>();
  for (const f of added) {
    if (!f.blocking) {
      sorted.advisory.push(f);
      continue;
    }
    if (!counted.has(f.fingerprint)) {
      counted.add(f.fingerprint);
      state.blockedCounts[f.fingerprint] = (state.blockedCounts[f.fingerprint] ?? 0) + 1;
    }
    if (state.blockedCounts[f.fingerprint] > MAX_BLOCKS) {
      sorted.demoted.push(f);
      sorted.advisory.push({ ...f, blocking: false });
    } else {
      sorted.blocking.push(f);
    }
  }
  return sorted;
}
