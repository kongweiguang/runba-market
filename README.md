<!-- @author kongweiguang -->

# Runba 市场

Runba 的静态签名插件市场：TOML 登记与分类、登记资产校验（本地隔离目录 / 受限远程下载）、`.runba` ZIP 与清单/目录一致性校验、确定性目录与 README 收录表生成、Ed25519 分离签名、不可变递增快照、固定入口更新与真实 HTTP 回读、损坏/断网/中断恢复。无强制账号、自建后端或订阅，客户端读取签名后的静态目录。

## 当前状态（P15）

流水线、检查/构建/发布命令和 CI/发布工作流已实现，已有回归覆盖临时密钥与 loopback 真实 HTTP。**正式私钥、正式公钥、站点发布权限和已核实的插件资产尚未提供**：仓库不预置 `keys/*.pub`、`keys/keyring.toml`、`public/catalog.json`，`plugins/` 也没有登记任何插件或假 URL。缺少生产配置时 `npm run publish` 明确拒绝，不生成占位快照；测试密钥、测试站点和保留域示例都只存在于临时隔离目录，不代表已上架。

目录与清单契约只读复用主仓 SDK（`../runba/sdk`），Ed25519 签名复用 [`scripts/signature.mjs`](scripts/signature.mjs) 与 [签名契约](docs/signature.md)，不复制 schema 或修改既有验证规则。

## 结构

| 路径 | 职责 |
|---|---|
| `plugins/*.toml` | 插件登记记录；文件名 `<插件 ID>.toml`，当前只有说明文件 |
| `categories.toml` | 分类定义，按 ID 升序 |
| `keys/` | 发布公钥与 `keyring.toml` 公钥环；当前无正式公钥，私钥不入库 |
| `public/` | 正式固定入口 `catalog.json` / `catalog.json.minisig` 与不可变快照 `snapshots/<sequence>/`；当前只有说明文件 |
| `schema/` | 指向主仓 SDK 唯一 schema 的说明，不复制结构定义 |
| `scripts/` | 市场实现：TOML、ZIP/资产、登记、目录/README、公钥环、签名快照发布、CLI |
| `tests/` | 签名原回归、TOML、登记/ZIP/下载、目录历史、发布恢复、仓库完整性 |
| `.github/workflows/` | `ci.yml` 检查与测试；`publish.yml` 手动确认、环境门禁、缺配置拒绝 |
| `_dl/`、`_site/`、`tmp/`、`.dev-data/` | 已忽略的本地隔离资产、构建预览、测试临时目录和缓存 |

## 命令（Node 24，零 npm 依赖）

```powershell
npm test          # 全部测试：临时密钥、loopback HTTP、ZIP/登记/发布恢复
npm run check     # 校验分类/登记/README/文本结尾换行；对统一配置站点只读验签并核对历史
npm run build     # 校验全部登记资产、生成未签名预览到 _site/ 并刷新 README 收录表
npm run verify    # check + test + build
npm run publish   # 生产发布；缺公钥环/私钥/回读地址时明确拒绝
```

`check`、`build`、`publish` 统一读取 `RUNBA_MARKET_SITE_DIR`（空值回退 `public`）：`check`/`build` 对站点严格只读并忽略 `.tmp-*` 并行暂存；`build` 用真实路径（symlink/junction）拒绝把未签名预览写入配置站点。`publish` 在资产与历史校验通过后才修复固定入口；工作流要求同父目录双仓与固定主仓提交，详细前置见[发布、轮换与恢复](docs/release.md)。

## 生成目录与 README 收录表

`npm run build` 只把未签名预览写到已忽略的 `_site/catalog.json`，不会写 `public/`；正式发布由 `npm run publish` 完成签名、快照、固定入口与回读。README 下方生成区只替换标记内的内容，其他手写部分不变，`check` 会拒绝漂移的收录表。

<!-- catalog:start -->
暂无已登记插件。
<!-- catalog:end -->

## 文档

- [第三方登记说明](docs/registration.md)：TOML 字段、隔离资产与受限远程下载、ZIP/清单/目录一致性、审核边界与历史不可替换。
- [发布、轮换与恢复](docs/release.md)：生产配置、快照顺序与回读、回退/损坏/断网/中断恢复、密钥轮换/撤销、下架、工作流与测试边界。
- [签名契约](docs/signature.md)：P03 冻结的 Ed25519 字节格式、公开向量、错误码与信任规则。
- [工作区入口](../../AGENTS.md)
- [实施计划](../../docs/实施计划.md) · [实施进度](../../docs/实施进度.md)
- [本仓协作约定与数据边界](AGENTS.md)
