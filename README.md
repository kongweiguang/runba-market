<!-- @author kongweiguang -->

<h1 align="center">Runba Plugin Marketplace</h1>

<p align="center">
  <a href="https://github.com/kongweiguang/runba">Runba</a> 官方插件市场，收录经审核的插件，通过 GitHub Releases 分发签名目录。
</p>

<p align="center">
  <a href="#在-runba-中使用">在 Runba 中使用</a> ·
  <a href="#已收录插件">已收录插件</a> ·
  <a href="#提交你的插件">提交你的插件</a> ·
  <a href="#签名与发布机制">签名与发布机制</a> ·
  <a href="#仓库结构">仓库结构</a> ·
  <a href="#本地开发与校验">本地开发</a>
</p>

## 在 Runba 中使用

在 Runba 的**插件中心**浏览插件，安装前查看发布者、版本和所需权限。官方插件和第三方插件都由各自的仓库提供 `.runba` 安装包。

- **当前目录**　`catalog-v1` 固定提供 [catalog.json](https://github.com/kongweiguang/runba-market/releases/download/catalog-v1/catalog.json) 和分离签名 [catalog.json.minisig](https://github.com/kongweiguang/runba-market/releases/download/catalog-v1/catalog.json.minisig)。这两个链接在首次发布后生效。
- **验签公钥**　Runba 使用内置公钥验证目录。对应的公钥文件是 [keys/v1-publisher.pub](keys/v1-publisher.pub)，Key ID 为 `FDD8E1BBC0E45D5D`。
- **历史快照**　每次发布都在 [Releases](https://github.com/kongweiguang/runba-market/releases) 保留不可变的 `catalog-v1-<N>`，其中 `N` 是目录的 `sequence`。可按序号核对当时的目录和签名。

## 已收录插件

<!-- catalog:start -->
| 插件 ID | 名称 | 发布者 | 分类 | 版本 |
| --- | --- | --- | --- | --- |
| `runba.calculator` | 计算稿纸 | Runba | productivity（效率） | `0.1.0` |
| `runba.clipboard` | 剪贴板历史 | Runba | utilities（实用工具） | `0.1.0` |
| `runba.code-helper` | 编码小助手 | Runba | developer-tools（开发工具） | `0.1.0` |
| `runba.json-editor` | JSON 编辑器 | Runba | developer-tools（开发工具） | `0.1.0` |
| `runba.password` | 随机密码 | Runba | security（安全隐私） | `0.1.0` |
| `runba.qrcode` | 二维码工具 | Runba | utilities（实用工具） | `0.1.0` |
<!-- catalog:end -->

## 提交你的插件

1. **发布安装包。** 在插件源码仓库创建公开的 GitHub Release，上传 `.runba` 文件，记录下载地址、字节数和 SHA-256。可参考 [Runba 官方插件仓库](https://github.com/kongweiguang/runba-plugins)。
2. **添加登记。** 按[登记说明](docs/registration.md)填写 `plugins/<id>.toml`，从[分类表](categories.toml)选择分类。将 `assetUrl` 和 `downloadUrl` 指向该版本的安装包，后续更新时保留旧版本。
3. **校验并提交 PR。** 按[本地开发与校验](#本地开发与校验)配置环境。安装包可下载后，先运行 `npm run build` 校验包内清单并刷新上方收录表，再运行 `npm run check` 和 `npm test`。将登记文件和更新后的 README 一起提交，附上 Release 链接及校验结果。

## 签名与发布机制

维护者手动运行 [catalog-release](.github/workflows/catalog-release.yml)。工作流先验证上一版目录和签名，下载所有登记的安装包，校验大小、摘要、ZIP 结构和包内清单。已发布的版本不能被替换，撤回版本时标记 `yanked = true`。

序号从 `1` 开始，每次发布加 `1`。工作流对生成的 `catalog.json` 原始字节做 Ed25519 分离签名，在本地验签后先发布并回读快照，再更新 `catalog-v1`。最后从固定公网地址重新下载两个文件，逐字节比对并用[公钥环](keys/keyring.toml)验签。

详见[签名格式](docs/signature.md)和[发布、轮换与恢复](docs/release.md)。

## 仓库结构

| 路径 | 用途 |
| --- | --- |
| [plugins/](plugins/) · [categories.toml](categories.toml) | 插件登记与分类 |
| [keys/](keys/) · [schema/](schema/) | 发布公钥、公钥环与主仓 SDK 契约入口 |
| [scripts/](scripts/) · [tests/](tests/) | 包校验、目录生成、签名发布与回归测试 |
| [.github/workflows/](.github/workflows/) | CI 检查、GitHub Releases 发布及自托管站点发布 |
| [docs/](docs/) · [public/](public/) | 登记与发布文档、自托管站点目录说明 |

## 本地开发与校验

使用 Node.js 24。将 [runba](https://github.com/kongweiguang/runba) 和本仓库检出到同一父目录，分别命名为 `runba/`、`runba-market/`。脚本直接读取相邻主仓的 SDK，无需安装 npm 依赖或配置签名私钥。

在 `runba-market/` 中运行以下 PowerShell 命令。

```powershell
npm run check    # 离线检查登记、分类、README 和本地站点
npm test         # 离线测试：临时密钥、本地 HTTP 与模拟 Releases
$env:RUNBA_MARKET_ASSET_HOSTS = 'github.com,objects.githubusercontent.com,release-assets.githubusercontent.com'
npm run build    # 读取并校验全部登记安装包，生成 _site/catalog.json 并刷新收录表
npm run verify   # 依次执行 check、test、build；需要全部登记资产可访问
```

`npm run check` 和 `npm test` 可离线运行；CI 在 PR 和 push 时只运行这两项并核对 README，不下载安装包，也不要求配置资产主机。`build` 和 `verify` 会读取每个登记版本对应的安装包，其中远程包需要能在配置的主机清单内下载。`_site/` 中的预览没有签名，不会上传到 GitHub。

## 许可证

本项目采用 [MIT 许可证](LICENSE)。
