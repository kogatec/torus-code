# Torus Code 日本語クイックスタート

選択した設計の原則をローカルで検査するCLIと、Claude Code用プラグインです。
Node.js 23.6以降が必要です。

```sh
npm install
bin/torus --lang ja help
bin/torus --lang ja init --primary maintainable
bin/torus check --lang ja
TORUS_LANG=ja claude --plugin-dir /path/to/torus-code
```

表示は既定で英語です。優先順位は **`--lang en|ja` → `TORUS_LANG=en|ja` → 英語**。
OS言語や LANG、LC_ALL、LC_MESSAGES には連動しません。
CLI、Claude Code Hooks、MCPの人が読む表示が対象です。
CLIのJSON、ルールID、重大度、終了コード、判定、パックは変わりません。
独自ルール、ソース断片、外部ツールの診断などは原文を保持します。

- [導入、対応言語、コマンド（英語）](README.md)
- [表示言語の技術仕様（英語）](docs/display-language.md)
- [実装仕様（日本語）](docs/実装仕様.md)
