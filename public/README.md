<!-- @author kongweiguang -->

# 正式静态站点目录

`public/` 是自托管发布命令的默认站点目录，包含固定入口 `catalog.json`、`catalog.json.minisig` 与不可变快照 `snapshots/<sequence>/`。可通过 `RUNBA_MARKET_SITE_DIR` 指定持久站点路径。

[GitHub Releases 工作流](../.github/workflows/catalog-release.yml)在 runner 临时目录中处理基线和发布文件。本地开发预览写入已忽略的 `_site/`。详见[发布、轮换与恢复](../docs/release.md)。
