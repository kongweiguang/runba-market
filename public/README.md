<!-- @author kongweiguang -->

# 正式静态站点目录

`public/` 是生产固定入口 `catalog.json` / `catalog.json.minisig` 与不可变快照 `snapshots/<sequence>/` 的发布目录。**当前没有正式快照、公钥或已核实资产，因此没有预置目录和签名文件**，避免用假 URL 或未核实包伪装已上架。

正式发布必须配置生产公钥环、环境变量私钥、静态站点回读地址和站点发布目录；缺少配置时 `npm run publish` 会拒绝执行。本地开发预览写入已忽略的 `_site/`，不会写入 `public/`。发布与恢复流程见 [发布、轮换与恢复](../../docs/release.md)。
