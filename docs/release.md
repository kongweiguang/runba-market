<!-- @author kongweiguang -->

# 发布、轮换与恢复

[GitHub Releases](https://github.com/kongweiguang/runba-market/releases) 分发 Runba 官方目录。自托管静态站点使用独立的发布命令和持久目录，两种方式各自维护历史。公钥环与[签名字节契约](signature.md)共用。

## GitHub Releases 发布

在本仓库的 Actions 里选择 [catalog-release](../.github/workflows/catalog-release.yml)，点击 **Run workflow**。确认使用已审核的市场仓版本，`runba_ref` 默认取 [runba](https://github.com/kongweiguang/runba) 的 `main`，也可以指定受信任的标签、分支或提交 SHA。发布时将 `confirm` 从 `no` 改为 `publish`。

- 使用 GitHub 托管的 `ubuntu-latest`、Node.js 24 和预装的 GitHub CLI。主仓需允许工作流读取，市场仓及安装包 Release 需支持匿名 HTTPS 下载。
- 签名步骤从本仓库的 Actions Secret `RUNBA_MARKET_PRIVATE_KEY_PEM` 读取完整的 Ed25519 PKCS#8 PEM。私钥只在内存中使用，必须匹配 [keys/keyring.toml](../keys/keyring.toml) 中的 `active` 公钥。不要在工作流输入、文件或日志中填写私钥。
- `GH_TOKEN` 来自自动提供的 `github.token`，工作流需要 `contents: write` 以及创建标签和 Release 的权限。快照只创建一次，固定 Release 必须允许更新资产。若仓库全局启用了 Release 不可变设置，`catalog-v1` 会被锁定，无法使用 `--clobber` 更新。
- 工作流内置远程资产主机清单。使用 [登记说明](registration.md) 中的 `assetUrl` 指向公开的 GitHub Release 包。此工作流无需自托管站点变量。

### 发布顺序

1. 两仓并排检出，执行 `npm run verify` 并检查收录表。随后 [prepare](../scripts/publish-github-release.mjs) 分页查询 Release，将固定入口的两个文件下载到 runner 的临时目录。验签后检查历史序号是否连续，并与对应快照逐字节比较。查询失败、草稿冲突、文件缺失或验签失败都会中止发布。
2. 首次发布从序号 `1` 开始。以后每次发布取已验签序号加一，即使插件列表没有变化。生成器会对照历史重新校验全部登记、包摘要和清单，再生成确定的 JSON 字节。
3. `sign` 步骤先比对准备步骤输出的 SHA-256，再生成分离签名并在本地验签。上传步骤再次核对签名与序号，先创建 `catalog-v1-<N>`，从公网回读验证后才创建或更新 `catalog-v1`。仅更新已存在的固定入口时使用 `gh release upload --clobber`。
4. 最终从固定地址匿名下载 [catalog.json](https://github.com/kongweiguang/runba-market/releases/download/catalog-v1/catalog.json) 和 [catalog.json.minisig](https://github.com/kongweiguang/runba-market/releases/download/catalog-v1/catalog.json.minisig)。两个文件都与上传原件逐字节一致，且公钥环验签、目录结构与序号检查通过后，工作流才报告成功。

### GitHub 发布中断

并发组串行执行发布。GitHub 无法原子替换两个资产，更新前工作流会再下载固定入口核对基线。发布时请避免手工并发改动。公网回读遇到 404、旧缓存或断网时只重试下载，重试耗尽后任务失败，已发布的快照保留。

若快照已发布而固定入口仍是上一版，使用相同提交、SDK 和密钥重跑，只有新生成的目录和签名都与待恢复快照完全相同才能复用。若固定入口缺少一个文件、出现同序号冲突或残留草稿，先核实最后可信快照和发布记录，恢复成对的固定资产后再继续。不要删除或覆盖历史快照。若固定入口已经更新，仅最终回读失败，先独立核对公网文件，重新派发会生成下一序号。

## 1. 自托管静态站点配置

以下第 1 至 4 节适用于 [publish.yml](../.github/workflows/publish.yml) 和 `npm run publish`。

| 项 | 来源 | 说明 |
|---|---|---|
| 发布公钥环 | `keys/keyring.toml` + `keys/*.pub` | 只保存发布公钥。公钥标识、指纹与状态说明见 [keys/README.md](../keys/README.md)。 |
| 正式私钥 | 环境变量 `RUNBA_MARKET_PRIVATE_KEY_PEM` | Ed25519 PKCS#8 PEM；只从环境变量读取，缺失报 `PRIVATE_KEY_REQUIRED`，解析失败报 `PRIVATE_KEY_INVALID`，不在日志或错误中输出密钥内容。不读取默认路径或用户目录真实密钥。 |
| 回读地址 | `RUNBA_MARKET_READBACK_URL` | 正式站点基础 HTTPS URL；缺失报 `PUBLISH_CONFIG_REQUIRED`，非公网 HTTPS/带凭据/带查询串报 `PUBLISH_CONFIG_INVALID`。生产策略拒绝 `http://127.0.0.1` 等 loopback 地址。 |
| 站点目录 | `RUNBA_MARKET_SITE_DIR`，默认 `public` | `check`、`build`、`publish` 统一使用同一解析结果；可为绝对挂载路径。正式发布需与回读地址指向的持久站点同步。 |
| 本地资产根 | `RUNBA_MARKET_ASSET_DIR`，默认 `_dl` | 已忽略的隔离目录，`assetPath` 只能在其中。 |
| 远程资产主机清单 | `RUNBA_MARKET_ASSET_HOSTS` | 逗号分隔的精确主机名；存在 `assetUrl` 登记时必填，否则报 `ASSET_POLICY_REQUIRED`。 |
| 主仓仓库变量（CI 和自托管工作流） | `RUNBA_MAIN_REPOSITORY` | 配置为 `kongweiguang/runba`，与市场仓同父目录检出。 |
| 主仓固定 ref（工作流） | `RUNBA_MAIN_REF` | 必须为 40 位小写十六进制提交 SHA，固定到已验证的 P03 v1 等版本（例如 `e6e2fe8368ba58f057e26506ebcc48789c0b5ccb`），拒绝 `main`/`master` 等浮动引用。 |
| 发布环境与 runner（工作流） | `market-production` + 专用持久 runner | 发布只允许手动确认，在带 `[self-hosted, windows, runba-market-publish]` 标签的 runner 上运行；站点挂载目录必须绝对路径、位于工作区之外并含 `.runba-market-mount` 标记文件，杜绝空 hosted runner 丢失历史。 |

签名密钥必须匹配公钥环中的 `active` 条目；私钥对应公钥未知、`retired` 或 `revoked` 一律报 `KEY_NOT_ACTIVE`。发布函数会在当前公钥环重新核对一次 active 状态，防止轮换后误用旧密钥对象。

### 工作流配置前置

- `ci.yml` 和 `publish.yml` 都把市场仓检出到 `runba-market/`，把主仓检出到同一父目录下的 `runba/`，工作目录为 `runba-market/`。脚本在本地双仓布局中通过 `../runba/sdk` 只读访问契约。主仓若为私有仓库，需给工作流只读访问权限。
- `RUNBA_MAIN_REPOSITORY` 可配置真实主仓；`RUNBA_MAIN_REF` 必须是已验收的固定提交 SHA，工作流开头校验 `^[0-9a-f]{40}$` 并核对检出的 `HEAD`，不允许分支浮动。
- CI 在 `windows-latest` 上运行可离线的 `npm run check` 和 `npm test`，检查 README 无漂移，不下载登记资产，不读取 `RUNBA_MARKET_ASSET_HOSTS`，也不注入生产密钥。`npm run build` 与 `npm run verify` 会读取登记资产，由可访问安装包的环境和正式发布工作流执行。自托管发布工作流通过仓库变量 `RUNBA_MARKET_ASSET_HOSTS` 配置允许清单；GitHub Releases 工作流已内置清单。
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
3. 在发布环境更新 `RUNBA_MARKET_PRIVATE_KEY_PEM` 为新私钥，同步更新公钥指纹测试与文档。通过对应的发布工作流生成递增序号的新快照。
4. 确认客户端覆盖后，将旧键改为 `retired` 并设置 `acceptedUpToSequence`（旧键最后签发序号），停止用旧键签名；旧键只能验证不超过上界的历史快照，签新序号会报 `KEY_NOT_ACTIVE` / `RETIRED_KEY`。

### 撤销

- 私钥泄露或疑似泄露时，将对应公钥条目的 `status` 改为 `revoked`。客户端验签规则会拒绝任何由撤销键签发的快照（即使签名有效，`REVOKED_KEY`）；发布端也拒绝再用该键签名。 GitHub 发布会拒绝信任撤销键签署的固定入口。此时应先独立审核历史，使用可信新键恢复基线，避免直接信任可疑目录。
- 撤销只能随宿主可信密钥环或独立撤销分发生效，离线客户端不会拉取不受信任的目录撤销清单；未泄露的旧快照可用新 active 键发新序号继续前进。
- 本仓仅维护发布公钥环与发布侧拒绝逻辑，正式撤销分发/宿主更新不在本任务范围。

### 下架（yanked）

1. 在 `plugins/<id>.toml` 对应 `[[versions]]` 加 `yanked = true`（整插件下架时把所有版本都标 `true`，不要删除插件或版本）。
2. 执行发布，生成新序号快照并更新固定入口；客户端不新装已下架版本，但仍识别已安装版本。
3. 已下架不可恢复为未下架，已发布历史快照保留原始记录；如需重新提供内容，发布新版本。静态站点上旧包文件的物理删除/保留策略由外部托管决定，不在本仓自动删除。

## 6. 工作流与测试边界

- [ci.yml](../.github/workflows/ci.yml) 在 push 或 pull request 时离线运行 `npm run check`、`npm test` 并核对 README，不构建或下载安装包。它与自托管工作流使用固定主仓提交。
- [catalog-release.yml](../.github/workflows/catalog-release.yml) 手动发布到 GitHub Releases。[github-release.test.mjs](../tests/github-release.test.mjs) 使用临时密钥、模拟的 GitHub CLI 与 HTTPS 响应验证上传和回读，不会操作真实 Release。
- [publish.yml](../.github/workflows/publish.yml) 手动发布到持久站点。测试使用临时密钥和 `127.0.0.1` loopback HTTP 服务。
- 测试优先使用本地相邻插件仓的只读样本。仅检出市场仓与主仓时使用最小合法 v1 清单。测试通过无法证明正式 Secret、远端权限和公网发布可用，正式发布以工作流实际回读结果为准。
