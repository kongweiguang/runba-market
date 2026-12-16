<!-- @author kongweiguang -->

# Schema 入口

目录与插件清单的**唯一结构来源**是 [Runba 主仓](https://github.com/kongweiguang/runba) 的 `sdk/schema/v1/runba.schema.json`。市场直接复用 `sdk/src/index.ts` 的 `validateCatalog`、`validateManifest`、`validateCatalogVersionManifest` 和 `validateShape`。

本仓不复制 schema、不复制权限或目录校验规则；登记 TOML 的字段与业务约束见 [第三方登记说明](../docs/registration.md)。需要修改协议结构时先改 SDK 并完成契约评审，再同步市场流水线。
