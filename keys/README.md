<!-- @author kongweiguang -->

# 发布公钥目录

本目录只保存发布公钥（minisign 风格 `.pub` 文本）和 `keyring.toml` 公钥环；**私钥绝不入库**，正式私钥只由发布环境通过 `RUNBA_MARKET_PRIVATE_KEY_PEM` 注入。

当前未提供正式公钥与私钥：仓库不预置任何占位 `.pub` 或 `keyring.toml`，因此生产 `publish` 会明确拒绝并提示缺少公钥环/私钥。测试只使用临时内存密钥和临时目录，不读取也不生成正式密钥。

公钥环格式（正式建键后由发布负责人填写；人工维护的 `keyring.toml` 与 `plugins/*.toml` 顶部保留 `# @author kongweiguang`，生成快照/JSON/`.pub` 不需要注释头）：

```toml
# @author kongweiguang
schemaVersion = 1

[[keys]]
publicKeyFile = "market-2026.pub"
status = "active"
keyId = "0123456789ABCDEF" # 可选，必须与公钥派生值一致

# 轮换后旧键只接受不超过上界的历史快照：
# [[keys]]
# publicKeyFile = "market-2025.pub"
# status = "retired"
# acceptedUpToSequence = 42

# 私钥泄露后撤销：
# [[keys]]
# publicKeyFile = "market-old.pub"
# status = "revoked"
```

密钥轮换、撤销与下架流程见 [发布、轮换与恢复](../../docs/release.md)。生产发布公钥环会随仓库提交并由 `npm test` 守卫校验：允许有效正式公钥，但拒绝私钥材料、全零/非法公钥和 P03 公开测试向量公钥。
