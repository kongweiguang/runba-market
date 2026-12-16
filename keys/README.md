<!-- @author kongweiguang -->

# 发布公钥目录

本目录只保存发布公钥（minisign 风格 `.pub` 文本）和 `keyring.toml` 公钥环；**私钥绝不入库**，正式私钥只由发布环境通过 `RUNBA_MARKET_PRIVATE_KEY_PEM` 注入。

[v1-publisher.pub](v1-publisher.pub) 在 [keyring.toml](keyring.toml) 中登记为 `active`。Key ID 为 `FDD8E1BBC0E45D5D`。对 32 字节 Ed25519 原始公钥计算的 SHA-256 是 `5d5de4c0bbe1d8fd3dc1644355abe1c573d7f83cb89faa41a67f8e91d1c91499`。

下方为公钥环格式示例。人工维护的 `keyring.toml` 与 `plugins/*.toml` 顶部保留 `# @author kongweiguang` 注释头。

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

密钥轮换、撤销与下架流程见 [发布、轮换与恢复](../docs/release.md)。生产发布公钥环会随仓库提交并由 `npm test` 守卫校验：允许有效正式公钥，但拒绝私钥材料、全零/非法公钥和 P03 公开测试向量公钥。
