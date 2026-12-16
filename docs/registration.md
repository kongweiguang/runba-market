<!-- @author kongweiguang -->

# 第三方登记说明

第三方和[官方插件](https://github.com/kongweiguang/runba-plugins)使用相同的登记流程。提交前请先公开发布安装包，确保审核者能独立下载并核对摘要。

## 1. 登记前准备

1. 按 [Runba 主仓](https://github.com/kongweiguang/runba) 的 SDK v1 契约构建 `.runba` 插件包。根部必须是 `plugin.json`，其结构与语义直接由 `sdk/src/index.ts` 的 `validateManifest` 校验；包内可包含 `plugin.json`、`icon.png`/`icon.webp`、`README.md`、`dist/`、`assets/`、`locales/`。不得包含路径穿越、反斜杠、绝对路径、符号链接、加密、ZIP64、重复条目或未允许的根文件。
2. 在发布资产的位置准备文件，并计算真实大小与 SHA-256（小写 64 位十六进制）。**没有真实资产和核验结果前不要写正式登记。**
3. 确认插件 ID 是稳定反向域名（如 `runba.json-editor`），分类必须存在于 [`categories.toml`](../categories.toml)。新增分类需单独审核并保持按 ID 升序。

## 2. 添加 `plugins/<插件 ID>.toml`

文件名必须与 `id` 相同（例如 `plugins/runba.json-editor.toml`）。TOML 只使用登记所需子集：字符串、整数、布尔、数组、内联表、`[[versions]]`；不接受浮点、日期、多行字符串、重复键/表或未知字段。

字段：

| 字段 | 说明 |
|---|---|
| `schemaVersion` | 固定为 `1` |
| `id` `/` `name` `/` `summary` | 稳定 ID、默认名称（≤64）、默认说明（≤256）；展示文本首尾不得有空白或控制字符 |
| `localized`（可选） | `[{ locale, name, summary }]`，locale 唯一，生成目录时按 locale 升序 |
| `publisher` | `{ id, name }`；`publisher.id` 是稳定来源标识，发布后不可替换 |
| `categories` | 非空分类 ID 数组，必须都在 `categories.toml` 定义；生成时升序去重 |
| `repository` / `docs`（可选） | 公网 HTTPS 地址，按 SDK URL 规则校验 |
| `icon` | 公网 HTTPS 图标目录地址，按 SDK URL 规则校验；包内文件由 `manifest.icon` 指向 |
| `versions` | 非空 `[[versions]]` 数组；版本按语义版本降序生成，版本号不得重复 |

每个 `[[versions]]`：

| 字段 | 说明 |
|---|---|
| `version` | 合法语义版本，必须与包内 `plugin.json` 的 `version` 一致 |
| `publishedAt` | 固定 UTC 秒级 `YYYY-MM-DDTHH:MM:SSZ`，并校验真实日历 |
| `downloadUrl` | 写入目录的下载地址，必须满足 SDK `download` URL 规则（HTTPS 公网主机、无凭据/端口/片段、路径以 `.runba` 结尾） |
| `size` / `sha256` | 资产真实字节数与 SHA-256；构建/发布时逐字节核对 |
| `assetPath` | **本地隔离资产**相对路径；只允许在配置的隔离根目录（默认已忽略的 `_dl/`）内，拒绝绝对路径、`..` 与符号链接逃逸 |
| `assetUrl` | **受限远程资产**地址；与 `assetPath` 二选一 |
| `yanked`（可选） | 布尔；`true` 表示下架该版本，客户端不新装但仍识别已安装版本。已下架不可重新上架，只能发新版本 |

示例（`example.invalid` 是保留测试域，仅说明字段格式；真实登记必须替换为已核实资产与生产地址。人工维护的登记文件顶部保留 `# @author kongweiguang` 注释头，`npm test` 会检查；正式登记不得使用保留测试域或占位摘要）：

```toml
# @author kongweiguang
schemaVersion = 1
id = "example.plugin"
name = "示例插件"
summary = "仅用于说明登记字段的占位示例"
publisher = { id = "example", name = "Example" }
categories = ["utilities"]
icon = "https://downloads.example.invalid/icons/example.plugin.png"

[[versions]]
version = "1.0.0"
publishedAt = "2026-12-01T00:00:00Z"
downloadUrl = "https://downloads.example.invalid/packages/example.plugin-1.0.0.runba"
size = 12345
sha256 = "0000000000000000000000000000000000000000000000000000000000000000"
assetPath = "example.plugin-1.0.0.runba"
```

## 3. 资产来源校验

- **GitHub Releases**　向本仓库提交登记时，使用 `assetUrl` 替代上例的 `assetPath`，与 `downloadUrl` 一起指向公开的版本化 `.runba` 地址。不要填写临时 CDN 地址或带令牌的链接。GitHub 跳转到 `objects.githubusercontent.com` 或 `release-assets.githubusercontent.com` 的 Release 对象时，临时路径可以没有 `.runba` 后缀，仍须通过 HTTPS 和主机清单检查。
- **本地隔离站点**：把 `.runba` 放入 `_dl/`（或 `RUNBA_MARKET_ASSET_DIR` / `--asset-dir` 指定的隔离根目录），登记 `assetPath`。校验器要求相对路径、根目录内真实路径、普通文件非符号链接，先核对 `size` 再读取并核对 `sha256`。`_dl/` 已被 `.gitignore` 忽略，资产原件不入库。
- **受限远程下载**：登记 `assetUrl`，生产模式只允许 SDK 认可的 HTTPS 公网 `.runba` 地址，并要求主机在显式允许清单 `RUNBA_MARKET_ASSET_HOSTS`（逗号分隔、精确主机名）内。下载逐跳检查重定向（最多 3 跳，每跳重新执行主机/协议策略），30 秒超时，按登记大小限制流式正文并核对 SHA-256；不接受凭据、显式端口、片段或降级到本地/明文。未配置允许清单时拒绝远程下载。
- 测试专用 `loopback-test` 策略只允许 `127.0.0.1` 的 loopback HTTP 和显式临时主机清单，仅由测试代码显式传入；CLI 与生产配置固定使用 `production` 策略，不能用它当生产后门。

字节获取后统一执行：大小/摘要核对 → `.runba` ZIP 结构与解压上限/CRC/路径安全校验 → 根部 `plugin.json` 严格 UTF-8 无 BOM JSON → SDK `validateManifest` → 包内入口/即时入口/图标存在与图标真实文件头 → 从清单派生目录版本字段 → SDK `validateCatalogVersionManifest` 与 `validateCatalog`。任何一项失败都不会生成可发布目录。

## 4. 历史与来源不可替换

一旦某个版本出现在已发布目录/快照中：

- 该版本的 `version`、`apiVersion`、`minHostVersion`、`platforms`、`runtime`、`download.url/size/sha256`、`permissions`、`publishedAt` 均不可修改；
- 已发布插件不可删除，已发布版本不可删除；需要撤回时把该版本（或全部版本）设为 `yanked = true` 并发布新快照；
- `yanked` 只能由未下架变为 `true`，不可从 `true` 改回未下架；
- `publisher.id` 不可更换；名称/说明/分类/文档等展示信息可更新，但只体现在新快照，旧快照字节保持不变；
- 新版本可继续添加，版本顺序、分类和本地化排序由生成器统一处理。

`npm run check` 只检查本地配置的站点。GitHub 发布工作流会下载并验证已发布目录，再核对历史登记与从包内清单派生的字段。

## 5. 构建、检查与审核

```powershell
$env:RUNBA_MARKET_ASSET_HOSTS = 'github.com,objects.githubusercontent.com,release-assets.githubusercontent.com'
npm run build
npm run verify
```

`npm run check` 和 `npm test` 可离线执行，CI 也只运行这两项，不依赖资产地址已可访问。`build` 会读取并校验所有已登记资产，刷新 README 生成区，并把未签名预览写到忽略目录 `_site/catalog.json`；它不能写入 `public/`。`check` 不下载资产，但会验证 TOML/分类、SDK 静态规则、README 收录表和已有站点的签名/历史。运行 `build` 或 `verify` 前，请确认登记资产能从配置的来源读取。第三方提交应包含登记文件、真实资产的可复核来源说明和本地验证结果；审核确认 ID/发布者归属、真实权限差异和来源后再由生产发布流程签名发布。
