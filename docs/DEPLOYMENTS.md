# 本番反映の記録

本番（Worker `ecc-tokushima-harness`／管理画面 Pages `ecc-tokushima-harness-admin-bd3bc565`）に出した版と、その元になったコミットの対応表です。

- 反映は `node scripts/release/deploy.mjs` で行い、このファイルの末尾に1行ずつ自動で追記されます（手で消したり並べ替えたりしない）。
- スクリプトは、表の最後の行と本番の現在の版が一致しないと止まります。記録にない反映が見つかったら、原因を調べてから行を追記してください。
- ルールは `AGENTS.md` の「本番は main の1系統だけ」を参照。

## 2026-10-28 以前（調査で復元した記録）

| 日時（JST） | 対象 | 版 | コミット | 系統 | 確認方法 |
|---|---|---|---|---|---|
| 2026-09-29 16:13 | admin | 368942c7 | 137101e | main | Pages の記録 |
| 2026-10-01 01:51 | worker | e1534f24 | 0fb2368 | codex/form-definition-auth | 反映メッセージ |
| 2026-10-01 04:08 | admin | 8bab7721 | 4f1c308 | codex/form-definition-auth | Pages の記録 |
| 2026-10-02 16:53 | worker | 9577c0bf | bfdfe25（推定） | codex/form-definition-auth | 時刻の一致 |
| 2026-10-02 16:54 | admin | 71fb1d2c | bfdfe25（推定） | codex/form-definition-auth | 画面の文言照合 |
| 2026-10-10 23:12 | worker | fd3814c1 | 8e8632d | main | モジュールのバイト一致 |
| 2026-10-12 16:24 | worker | 2c4d2749 | 33f4db4 | main | 反映時のコピーと一致 |
| 2026-10-15 01:44 | worker | 979175e8 | （途中版・個別のコミットなし） | main | — |
| 2026-10-15 14:12 | worker | a8e43a34 | （途中版・個別のコミットなし） | main | — |
| 2026-10-15 14:42 | worker | d94b8824 | 061637f | main | 反映時のコピーと一致 |
| 2026-10-24 22:11 | worker | 2a793770 | （途中版・個別のコミットなし） | main | — |
| 2026-10-24 22:25 | worker | ab0175f0 | 89589cf | main | モジュールのバイト一致 |
| 2026-10-28 21:34 | worker | c68d67d4 | 1898138 | codex/upstream-security-backport（PR #2・main 未統合） | モジュールのバイト一致 |

10/10 に Worker が main 系統へ戻ったとき、`codex/form-definition-auth` にしかなかった Worker の機能（タグ別リッチメニューなど）が外れました。管理画面は 10/2 の版のままです。

## deploy.mjs による記録

2026-12-03 の Worker の2行は `deploy.mjs` を通していません（記録にない反映として 12/4 に調べ、追記した行です）。

- 何をしたか: 冬期講習の導線の修正を、main に統合する前の作業コピーから `wrangler versions upload` と `versions deploy` で反映しました。反映の前に、本番のモジュールが 3084dfc のビルドと同じであること、反映する版のバインディングが本番と変わらないことを確かめています。
- どのコミットか: 同じ内容を b03cb49・8535eff としてコミットし、12/3 20:41 に PR #30 で main に統合しました。反映時に控えたソースの指紋（sha256）が、cd38e6de は b03cb49 の6ファイル、176246b4 は 8535eff の14ファイルと全部一致します。
- 本番との照合（12/4）: 本番 176246b4 の全9モジュールが、42470bc（Worker と packages のソースは 8535eff と同じ）のビルドとバイト単位で一致しました。本番にあって main にないものはありません。
- 管理画面はこのとき反映していません。PR #30 のうち管理画面の変更（`apps/web/src/app/automations/page.tsx`）は、本番の管理画面（7a71c551／c327c1a）にまだ入っていません。次に反映するときは `all` にすると、Worker と管理画面が同じコミットにそろいます（`AGENTS.md` のルール4）。

| 日時（JST） | 対象 | 版 | コミット | 系統 | 確認方法 |
|---|---|---|---|---|---|
| 2026-10-28 22:11 | worker | d406d746 | 7e784e6 | main | deploy.mjs |
| 2026-10-28 22:36 | worker | 5b071ebe | 1193e1f | main | deploy.mjs |
| 2026-10-28 22:47 | admin | 0f867443 | 54fcd49 | main | deploy.mjs |
| 2026-10-28 23:27 | worker | 4878d604 | 55ed84b | main | deploy.mjs |
| 2026-10-28 23:28 | admin | 7d21b44f | 55ed84b | main | deploy.mjs |
| 2026-11-12 16:00 | admin | 7a71c551 | c327c1a | main | deploy.mjs |
| 2026-11-12 17:31 | worker | 7fb1c27d | 3084dfc | main | deploy.mjs |
| 2026-12-03 17:26 | worker | cd38e6de | b03cb49 | main（反映後に PR #30 で統合） | ソースの指紋が一致 |
| 2026-12-03 19:16 | worker | 176246b4 | 8535eff | main（反映後に PR #30 で統合） | モジュールのバイト一致 |
| 2026-12-04 20:25 | worker | 91fa7e70 | d71c1cb | main | deploy.mjs |
| 2026-12-04 20:28 | admin | ffc7dea9 | d71c1cb | main | deploy.mjs |
| 2026-12-16 16:18 | worker | 0dfc36ad | f8e3d5f | main | deploy.mjs |
| 2026-12-16 16:19 | admin | a157a86a | f8e3d5f | main | deploy.mjs |
