# 設計判断の記録

原則どうしが衝突したときや、設計を変える判断をしたときに、1行ずつ追記します。

- 2026-11-02：Rust・Go・Java に対応。JavaScript は専用のルールを持たず、ast-grep の languageGlobs で Tsx として読み、TypeScript のルールを当てる（ルールの重複を避けるため）。SEC-DESER-009 は、標準的なデコーダがコードを実行しない Rust・Go にはルールを置かない（SIM-DUP-011, SEC-DESER-009）
- 2026-11-02：JavaScript の検査はパックの languages に javascript があるときだけ、target・vendor の除外は隣にビルドの目印（Cargo.toml・pom.xml・build.gradle／go.mod）があるときだけにする（プラグインの更新だけで既存のプロジェクトの検査が変わらないように、また同じ名前のディレクトリにある自前のコードを外さないように）。1ファイルの検査は、その言語のルールだけを読み込む設定で行う（MNT-API-005, SEC-PATH-004）
- 2026-12-02：必須の原則は overrides.paths に書いても外さず、overrides.disable と同じく warning で知らせる（README・設計書の「必須はどのスタイルでも外せない」に合わせる。それまでの「パスごとなら外れる」動きは、AI が profile.yaml を書き換えるだけで必須を抜けられたため）。コンパイル結果の profile は必須を除いたものにし、COMPILER_VERSION を 4 に上げて古いキャッシュを捨てる（MNT-API-005）
- 2026-12-02：pre-commit はステージした中身だけを検査する（check --staged。index の中身を一時ディレクトリに書き出し、git diff --cached の変更行で絞る）。検査そのものが失敗したら --fail-on に関係なく終了コード 2 で止め、「検査できなかった（errors）」と「検査はできたが知らせること（notes）」を分ける。--json の形は notes の追加だけで、git の外で差分の絞り込みをしなかった知らせは errors から notes に移す。既存の pre-commit は torus export git-hook のやり直しが要る（MNT-API-005, MNT-ERR-007）
