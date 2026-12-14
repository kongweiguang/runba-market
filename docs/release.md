<!-- @author kongweiguang -->

# 发布、轮换与恢复

本文说明正式发布顺序、生产配置拒绝边界、回退/损坏/断网/中断恢复，以及密钥轮换、撤销和版本下架流程。正式私钥、正式公钥与站点发布权限当前均未提供，生产路径没有默认密钥、没有示例公钥、没有自动降级到测试模式。

## 1. 生产配置（缺一即拒绝）

| 项 | 来源 | 说明 |
|---|---|---|
| 发布公钥环 | `keys/keyring.toml` + `keys/*.pub` | 仓库只存公钥；当前仓库只有 `keys/README.md`，因此 `publish` 报 `KEYRING_REQUIRED`。格式与轮换/撤销写法见 `keys/README.md`。 |
| 正式私钥 | 环境变量 `RUNBA_MARKET_PRIVATE_KEY_PEM` | Ed25519 PKCS#8 PEM；只从环境变量读取，缺失报 `PRIVATE_KEY_REQUIRED`，解析失败报 `PRIVATE_KEY_INVALID`，不在日志或错误中输出密钥内容。不读取默认路径或用户目录真实密钥。 |
| 回读地址 | `RUNBA_MARKET_READBACK_URL` | 正式站点基础 HTTPS URL；缺失报 `PUBLISH_CONFIG_REQUIRED`，非公网 HTTPS/带凭据/带查询串报 `PUBLISH_CONFIG_INVALID`。生产策略拒绝 `http://127.0.0.1` 等 loopback 地址。 |
| 站点目录 | `RUNBA_MARKET_SITE_DIR`，默认 `public` | `check`、`build`、`publish` 统一使用同一解析结果；可为绝对挂载路径。正式发布需与回读地址指向的持久站点同步。 |
| 本地资产根 | `RUNBA_MARKET_ASSET_DIR`，默认 `_dl` | 已忽略的隔离目录，`assetPath` 只能在其中。 |
| 远程资产主机清单 | `RUNBA_MARKET_ASSET_HOSTS` | 逗号分隔的精确主机名；存在 `assetUrl` 登记时必填，否则报 `ASSET_POLICY_REQUIRED`。 |
| 主仓仓库变量（工作流） | `RUNBA_MAIN_REPOSITORY` | 与市场仓同父目录检出为 `runba` 的真实主仓（如 `owner/runba`）；CI 与发布工作流均必须配置。 |
| 主仓固定 ref（工作流） | `RUNBA_MAIN_REF` | 必须为 40 位小写十六进制提交 SHA，固定到已验证的 P03 v1 等版本（例如 `e6e2fe8368ba58f057e26506ebcc48789c0b5ccb`），拒绝 `main`/`master` 等浮动引用。 |
| 发布环境与 runner（工作流） | `market-production` + 专用持久 runner | 发布只允许手动确认，在带 `[self-hosted, windows, runba-market-publish]` 标签的 runner 上运行；站点挂载目录必须绝对路径、位于工作区之外并含 `.runba-market-mount` 标记文件，杜绝空 hosted runner 丢失历史。 |

签名密钥必须匹配公钥环中的 `active` 条目；私钥对应公钥未知、`retired` 或 `revoked` 一律报 `KEY_NOT_ACTIVE`。发布函数会在当前公钥环重新核对一次 active 状态，防止轮换后误用旧密钥对象。

### 工作流配置前置

- 两个工作流都把市场仓检出到 `runba-market/`、把配置的主仓检出到同一父目录下的 `runba/`，并在 `runba-market` 目录执行测试/构建/发布；脚本通过 `../runba/sdk` 只读消费主仓契约。主仓若为私有仓库，需给工作流只读访问权限。
- `RUNBA_MAIN_REPOSITORY` 可配置真实主仓；`RUNBA_MAIN_REF` 必须是已验收的固定提交 SHA，工作流开头校验 `^[0-9a-f]{40}$` 并核对检出的 `HEAD`，不允许分支浮动。
- CI 在 hosted `windows-latest` 上只跑 `check/test/build`（`npm run verify`）且不注入任何生产密钥；如需在 CI 校验远程登记资产，配置 `RUNBA_MARKET_ASSET_HOSTS`，本地资产需由前置步骤放入 `RUNBA_MARKET_ASSET_DIR`。
- 发布任务必须绑定受保护的 `market-production` environment，在有持久站点挂载的专用 self-hosted runner 上运行；`RUNBA_MARKET_SITE_DIR` 为真实挂载目录（绝对路径、在工作区之外、含 `.runba-market-mount`），且由同一持久存储对外提供 `RUNBA_MARKET_READBACK_URL`。站点同步由该挂载/持久存储负责；不提供临时 hosted runner 落盘或未配置的同步脚本。
- 发布工作流先在不含密钥的步骤完成双仓检出与 `npm run verify`，最后一步才注入 `RUNBA_MARKET_PRIVATE_KEY_PEM` 并只调用本仓发布脚本，随后不再执行第三方 action；避免密钥进入 `npm test`、检出或其他不可信步骤。

## 2. 发布顺序与产物

```powershell
npm test
npm run check
npm run build   # 可选：校验资产并在 _site/ 生成未签名预览
npm run publish
```

`publish` 的固定顺序：

1. 建立正式回读客户端并先校验回读地址（缺配置时在写任何文件前拒绝）；
2. 只读检查统一站点目录 `RUNBA_MARKET_SITE_DIR`（默认 `public`）全部快照与固定入口（源码见 [`scripts/site.mjs`](../scripts/site.mjs)）；
3. 读取 `plugins/*.toml` 与分类，执行静态历史核对；按来源读取并校验全部登记资产的 size/sha256、ZIP、清单，复用 SDK 校验清单/目录一致性；**资产或历史校验失败时直接退出，不修复也不改写固定入口**；
4. 校验通过后才清理超过 24 小时的陈旧 `.tmp-*` 暂存目录，并按第 4 节修复固定入口；
5. 生成确定性 `catalog.json` 字节（固定缩进、单个结尾 LF、不写生成时间），用将要发布的同一份字节调用现有 `signCatalog`（[`scripts/signature.mjs`](../scripts/signature.mjs)）生成 `catalog.json.minisig`；签名后不再重新序列化；
6. 先写不可变快照 `<site>/snapshots/<sequence>/catalog.json` 与 `catalog.json.minisig`（同目录临时文件 fsync 后整目录 rename，目录内不会出现半快照）；
7. **真实 HTTP 回读**快照的目录与签名，逐字节核对并用公钥环重新验签、校验 SDK 目录结构/单调性；
8. 再原子写固定入口 `<site>/catalog.json` 与 `<site>/catalog.json.minisig`；
9. **真实 HTTP 回读**固定入口与快照并再次验签；任何不一致、断网或非 200 都报 `READBACK_FAILED`，不会报告成功。

固定路径：

```
public/catalog.json
public/catalog.json.minisig
public/snapshots/<sequence>/catalog.json
public/snapshots/<sequence>/catalog.json.minisig
```

`.gitattributes` 对目录与签名标记 `-text`、`*.runba binary`，防止 Git 换行转换改变被签字节。签名格式与验签规则完全沿用 [签名契约](signature.md)，未修改既有验证规则。

行为约定：

- 序号从 `1` 开始连续递增，默认每次内容变化 +1；内容、签名密钥都相同且站点健康时重复发布为幂等无操作（`changed=false`、`newSnapshot=false`、`idempotent=true`），但仍执行真实回读；
- 同序号不同字节或重新签名报 `SEQUENCE_CONFLICT`，绝不覆盖既有快照；
- 请求低于已发布序号报 `SEQUENCE_ROLLBACK`，跳过序号报 `SEQUENCE_GAP`；
- 即使内容未变，只要当前 active 签名密钥与固定入口密钥不同（轮换场景），也会发递增序号的新快照；
- `check`/`build` 与 `publish` 共用 `RUNBA_MARKET_SITE_DIR` 解析；`build` 的未签名预览只写 `_site/catalog.json`，并通过真实路径（解析 symlink/junction）禁止写入或包含配置的站点目录。
- `check`/`build` 的站点检查严格只读：忽略 `.tmp-*` 并行暂存目录且不删除任何文件；陈旧暂存清理只在发布校验通过后的写入路径按 mtime 执行。

## 3. 回退与客户端边界

- 发布侧拒绝任何序号回退和历史替换；固定入口缺失/损坏/落后时只会从已验证的最新不可变快照向前修复，不会回滚到旧序号。
- 宿主/客户端使用既有 `acceptCatalogSnapshot` 保存最后有效快照状态：同序同字节幂等、同序异字节冲突、低序号回退拒绝；损坏本地状态按 `INVALID_STATE` 进入恢复而不是当作首次安装。客户端集成归 P16/P24，本仓只提供发布侧与测试边界。
- 旧快照与固定入口同时存在时，固定入口必须与最新快照逐字节一致；`npm run check` 会把缺失、损坏、落后或误指向旧快照的站点判为 `PUBLIC_SITE_INVALID`。

## 4. 损坏、断网与中断恢复

| 场景 | 行为与恢复 |
|---|---|
| 历史快照被篡改/缺文件/序号跳号 | 检查所有快照的完整性、连续序号和验签；报 `SNAPSHOT_CORRUPT` 并失败关闭，不覆盖历史。 |
| 一次快照目录只写了一半（非本流水线） | 快照目录必须同时含目录和签名，否则按 `SNAPSHOT_CORRUPT` 拒绝；本流水线用整目录 rename 避免产生半快照。`inspectSite`/`check`/`build` 严格只读并忽略 `.tmp-*`，不删除并行发布暂存；发布校验通过后只清理超过 24 小时的陈旧暂存目录。 |
| 固定入口损坏、只有半对文件或落后于最新快照 | 先完成登记、全部资产与历史校验，通过后才在有最新且当前公钥可用的快照时，从该快照重新原子写固定入口并经真实 HTTP 回读恢复（`repaired=true`，不新增快照）；若没有任何可恢复快照则报 `FIXED_ENTRY_CORRUPT` 拒绝。**登记/资产校验失败时固定入口字节保持不变。** |
| 发布中断在“快照写完、固定入口未写” | 不回滚快照；下一次发布先把最新不可变快照补到固定入口并回读（`repaired=true`），若登记内容未变则不再新建下一序号。 |
| 发布中断在“固定入口写完、最终回读前” | 下次发布检查固定入口已与最新快照一致，内容未变则回读确认并幂等返回（`changed=false`、`idempotent=true`），不新建序号。 |
| 断网/回读服务失败 | 任一回读失败报 `READBACK_FAILED`；若失败发生在固定入口更新前，旧固定入口保持不变；已写入的不可变快照保留，恢复网络后重试补齐同一序号。 |
| 本地/远程资产损坏或摘要不符 | 构建/发布在任何写入前按 `ASSET_*`/`ZIP_INVALID`/`MANIFEST_INVALID`/`CATALOG_INVALID` 拒绝，不生成伪造目录。 |

`npm run check` 只读验证配置站点（不会创建、删除或移动任何文件，包括 `.tmp-*`），修复由 `publish` 在通过配置、资产与历史校验后执行；不要在恢复流程中手工删除或改写历史快照。

## 5. 密钥轮换、撤销与版本下架

### 轮换

1. 在受保护环境生成新 Ed25519 密钥；只把新公钥写入 `keys/<name>.pub`，在 `keys/keyring.toml` 增加 `active` 条目（过渡期可保留旧 `active`，或把旧键设为 `retired` 并明确 `acceptedUpToSequence` 为上界）。
2. 同步更新宿主内置信任密钥环属于 P16/P24 发布流程（本仓不修改宿主）；客户端只信任内置/独立分发的公钥环，不信任目录自带公钥。
3. 在发布环境更新 `RUNBA_MARKET_PRIVATE_KEY_PEM` 为新私钥，执行 `npm run publish`；即使目录内容未变也会用新键发新序号快照。
4. 确认客户端覆盖后，将旧键改为 `retired` 并设置 `acceptedUpToSequence`（旧键最后签发序号），停止用旧键签名；旧键只能验证不超过上界的历史快照，签新序号会报 `KEY_NOT_ACTIVE` / `RETIRED_KEY`。

### 撤销

- 私钥泄露或疑似泄露时，将对应公钥条目的 `status` 改为 `revoked`。客户端验签规则会拒绝任何由撤销键签发的快照（即使签名有效，`REVOKED_KEY`）；发布端也拒绝再用该键签名。
- 撤销只能随宿主可信密钥环或独立撤销分发生效，离线客户端不会拉取不受信任的目录撤销清单；未泄露的旧快照可用新 active 键发新序号继续前进。
- 本仓仅维护发布公钥环与发布侧拒绝逻辑，正式撤销分发/宿主更新不在本任务范围。

### 下架（yanked）

1. 在 `plugins/<id>.toml` 对应 `[[versions]]` 加 `yanked = true`（整插件下架时把所有版本都标 `true`，不要删除插件或版本）。
2. 执行发布，生成新序号快照并更新固定入口；客户端不新装已下架版本，但仍识别已安装版本。
3. 已下架不可恢复为未下架，已发布历史快照保留原始记录；如需重新提供内容，发布新版本。静态站点上旧包文件的物理删除/保留策略由外部托管决定，不在本仓自动删除。

## 6. 工作流与测试边界

- `.github/workflows/ci.yml`：push / pull_request 触发，先校验并检出同父目录 `runba-market` 与固定提交的 `runba`，在 `runba-market` 下运行 `npm run verify` 并核对 README 无漂移；不需要任何生产密钥。
- `.github/workflows/publish.yml`：仅 `workflow_dispatch` 手动触发（输入 `publish` 确认），绑定 `market-production` 环境，运行在带持久站点挂载的专用 `[self-hosted, windows, runba-market-publish]` runner 上；先校验前置配置/挂载标记，再在不含密钥的步骤完成双仓检出与 `npm run verify`，最后一步才注入 `RUNBA_MARKET_PRIVATE_KEY_PEM` 执行 `publish`。缺少主仓固定 ref、挂载、密钥或回读地址时明确拒绝；没有空 hosted runner 落盘路径，也不包含未配置的外部同步动作。**本仓没有实际执行过任何外发发布，真实远程与托管同步不在本任务范围。**
- 自动化测试只使用临时 Ed25519 密钥（固定测试种子/临时 `.pub`）和 `127.0.0.1` loopback 真实 HTTP 服务；登记/目录 URL 使用保留测试域（`.invalid`）或 loopback 源地址，只存在于已忽略临时工作区并在测试结束清理，不能当作生产配置或已上架证据。
- 干净双仓检出模拟：只把市场仓与固定主仓提交放到同一临时父目录的 `runba-market/`、`runba/` 下（不创建 `runba-plugins/`），运行 `npm run verify` 与负例；测试在缺少插件仓样本时回退到最小合法 v1 清单，不复制 schema。
- 未验证范围：正式密钥与真实公钥环未提供、生产站点与部署权限未配置、真实插件 `.runba` 资产尚未由 P18/P19/P20 构建、宿主侧内置公钥与界面集成归 P16/P24、macOS/Linux 与真实外部托管未实测。
