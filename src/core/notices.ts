import { currentLanguage, t } from "./i18n.ts";

/** Keep raw checker / lock / compiled messages intact for JSON and caches. Translate only at display. */
export function displayNotice(raw: string): string {
  if (currentLanguage() === "ja") return raw;
  if (raw === "git リポジトリではないため差分での絞り込みをしませんでした") return t("check.notice.notGit");
  if (raw === "lock.json がありません（torus init をやり直してください）") return t("project.lock.missing");
  if (raw === "prototype 段階のため（advisory）") return t("resolve.skip.prototype");
  if (raw === "overrides.disable で無効") return t("resolve.skip.disabled");
  let match = /^ast-grep を実行できませんでした：([\s\S]*)$/.exec(raw);
  if (match) return t("check.notice.couldNotRun", { detail: match[1] });
  match = /^ast-grep が失敗しました（終了コード ([^)]+)）：([\s\S]*)$/.exec(raw);
  if (match) return t("check.notice.failed", { code: match[1], detail: match[2] });
  match = /^lock\.json を読めません（([\s\S]*)）。torus lock で記録し直してください$/.exec(raw);
  if (match) return t("project.lock.unreadable", {
    message: match[1] === "packs がありません" ? t("project.lock.noPacks") : match[1],
  });
  match = /^([^:]+): パックがありません$/.exec(raw);
  if (match) return t("project.lock.packMissing", { id: match[1] });
  match = /^([^:]+): lock\.json の記録から中身が変わっています（手で編集した場合は torus lock で記録し直してください）$/.exec(raw);
  if (match) return t("project.lock.changed", { id: match[1] });
  match = /^([^ ]+) は必須（mandatory）のため無効にできません。overrides\.disable から外してください$/.exec(raw);
  if (match) return t("resolve.warn.mandatoryDisable", { id: match[1] });
  match = /^overrides\.disable の ([^ ]+) は、選んだパックにありません$/.exec(raw);
  if (match) return t("resolve.warn.noSuchDisable", { id: match[1] });
  return raw;
}
