---
description: 前回の攻撃のあとに増えた新しいコードだけを、攻撃役（torus-attacker）に攻撃させる
allowed-tools: Bash(torus:*), Agent, Read, Edit, MultiEdit
---

前回の攻撃のあとに増えた新しいコードを、攻撃テストで調べます。終了時の自動の依頼（重要領域を変えた作業が `attackEvery` 回、既定 5 回たまったとき）を待たずに、今すぐ攻撃するときに使います。

1. `torus attack window --start` を実行する。出力の「材料のコマンド」（`torus attack --diff <ref>` など）を控える。前回の攻撃のあとの作業の数は、ここで 0 に戻る。
2. Agent ツールで subagent_type "torus-code:torus-attacker" を呼ぶ。プロンプトには、控えた材料のコマンドを書き、その差分（新しいコード）だけを攻撃するよう頼む。
3. 実証された攻撃があれば直し、`torus attack run` が終了コード 0 になるまで繰り返す（最大 3 回）。
4. 最後に「実証した攻撃／直した内容／未解決」を報告する。
