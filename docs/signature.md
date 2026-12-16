<!-- @author kongweiguang -->

# 市场目录签名契约（P03m/P03n）

2026-12-14 · [市场仓入口](../README.md) · [发布与恢复](release.md) · [Runba 主仓](https://github.com/kongweiguang/runba)

本文冻结 P03 阶段市场目录的签名字节契约，供 P15（发布侧）与 P16（宿主/Rust 侧）直接复用。实现见 [`scripts/signature.mjs`](../scripts/signature.mjs)，回归用例见 [`tests/signature.test.mjs`](../tests/signature.test.mjs)。本文件只定义签名，不定义目录 schema，也不包含发布流水线、快照目录、回读和私钥管理。

## 1. 决策摘要

| 决策 | 取值 | 理由 |
|---|---|---|
| 算法 | 标准 Ed25519（RFC 8032，纯模式，算法标签 `Ed`） | 目录体积小，不需要预哈希；跨语言实现最短 |
| 被签数据 | `catalog.json` 的原始 UTF-8 字节 | 重新序列化会改变键顺序、缩进、转义和换行，签名必须与发布文件逐字节一致 |
| 序号词法 | 规范十进制正整数 token（`^[1-9][0-9]*$`，≤ 2^53-1）；`8.0`、`8e0` 拒绝 | 与 Rust `serde_json` 的 `u64` 读取对齐，避免 Node 签出宿主必拒绝的快照 |
| 签名文件 | `catalog.json.minisig` | 与计划第六节一致；minisign 生态的固定后缀 |
| 签名块 | `Ed`(2) + key id(8) + 签名(64) = 74 字节 | 与 minisign 纯 Ed25519 分离签名一致 |
| trusted comment | `runba-market catalog sequence=<n>` | 全局签名把序号与文件签名绑定，可在解析 JSON 前核对 |
| 信任来源 | 宿主内置预信任密钥环，key id 选键 | 目录不能自证公钥；信任只能随宿主版本或独立撤销清单更新 |
| 单调性 | 拒绝旧序号；同序异字节拒绝；同序同字节幂等 | 回滚与替换是两类不同事故，必须分开报告 |
| 私钥 | 不进入仓库，不在本模块落盘；测试只用内存临时密钥 | 正式私钥在发布环境，仓库只存公钥 |

## 2. 与 minisign 的兼容性

**结论：签名文件的字节格式与 minisign 的纯 Ed25519（legacy `Ed`）模式兼容；与 minisign/rsign 的默认 `ED`（BLAKE2b-512 预哈希）产物不兼容，本契约不生成也不接受 `ED`。**

已经核对和实测的部分：

- 文件结构、`Ed`/`ED` 标签含义、74 字节签名块布局、公钥块（42 字节）、全局签名消息构成，均与 `minisign-verify 0.2.5 / 0.3.0` 的 `src/lib.rs`、`minisign 0.7.9` 的 `src/signature_box.rs` 一致（按 crates.io 公开源码核对）。
- 第 10 节公开向量由独立的 Rust `minisign-verify 0.2.5`（自带 Ed25519、BLAKE2b、SHA-512 和 Base64 实现，不调用 OpenSSL）验证：`allow_legacy = true` 通过，篡改一个字节后拒绝，`allow_legacy = false` 返回 `Unexpected signature algorithm`。
- Rust 侧读取本文的公钥文件成功，并完成 key id 比对，说明公钥文本可与 minisign 生态互换。

需要说明的限制：

- `minisign-verify` 把非预哈希的 `Ed` 归为 legacy，必须显式传 `allow_legacy = true`。Rust P16 若不想依赖 minisign 语义，也可按本文用 `ed25519-dalek` 直接实现，行为等价且没有 legacy 开关。
- 官方 minisign/rsign 命令行未在本机安装，**CLI 路径未实测**。按其源码，验证纯 `Ed` 需要允许 legacy（不同版本用 `-l` 之类的开关），签名时若默认预哈希则会产出本契约拒绝的 `ED`。P15 只使用本仓的 Node 签名器，不依赖外部签名 CLI。
- 不实现 rsign 加密私钥格式，因此不能用 rsign 私钥签名，也不能用本模块读取 rsign 私钥。这是有意的边界：私钥格式只服务发布环境，不进入产品协议。
- 本文的签名文件是四行完整形式（含 trusted comment 与全局签名），不是省略 trusted comment 的双行旧格式。

## 3. 目录字节

- `catalog.json` 必须是 UTF-8、无 BOM、内容为 JSON 对象，且 `sequence` 是规范十进制正整数 token，值在 1 到 2^53-1 之间（见 3.1）。
- 签名覆盖整个文件的原始字节，**换行符属于被签内容**：LF 与 CRLF 是两份不同的字节，不能互换。
- 不写生成时间；重建目录时若只改空白也会改变签名，必须重新签名。
- P15 必须禁止 Git 的换行转换（例如对 `catalog.json` 与 `*.minisig` 使用 `-text` 或 binary 属性），否则检出后的字节与签名不符。这条是发布侧前置条件，本任务不修改 `.gitattributes`。
- 验证方不得在验签前对字节做 trim、解码重编码或 JSON 解析。

### 3.1 序号词法（P03n）

`sequence` 必须写成规范的十进制正整数 token，即 `^[1-9][0-9]*$`，且不超过 2^53-1。只比较数值不够：`8.0`、`8e0`、`8E0`、`8.00`、`0.8e1` 在 JavaScript 里都等于 8，但 Rust 的 `serde_json` 会把它们解析成 f64，`as_u64()` 返回 `None`。签名侧若只比较数值，就会签出“Node 能签、宿主装不上”的快照，这是 P03n 的返工原因。

| 输入 token | 结论 | 说明 |
|---|---|---|
| `1`、`7`、`10`、`9007199254740991` | 接受 | 规范十进制正整数，在安全整数范围内 |
| `0`、`-1` | 拒绝 `INVALID_SEQUENCE` | 不是正整数，或带符号 |
| `1.5`、`8.0`、`8e0`、`8E0`、`8.00`、`0.8e1`、`8e+0` | 拒绝 `INVALID_SEQUENCE` | 含小数点或指数，Rust 视为 f64 |
| `"8"` | 拒绝 `INVALID_SEQUENCE` | 字符串，不是数字 token |
| `9007199254740992` | 拒绝 `INVALID_SEQUENCE` | 超出安全整数上限（Rust 侧同样以 2^53-1 为界） |
| 缺失 | 拒绝 `INVALID_SEQUENCE` | 目录必须声明序号 |

实现方式：Node 用 `JSON.parse` 的 reviver 第三参 `context.source`（Node 24 提供）取根对象 `sequence` 的原始 token，不扫描整份 JSON，也不重新序列化；只校验 holder 是根对象的那个键，嵌套对象和字符串里的同名字样不会被误判。Rust 侧用 `serde_json::Value::as_u64()`，两者结论一致。旧版 Node 若没有 `context.source`，实现按 `source-unavailable` 失败关闭，而不是放行。

同一对象出现重复 `sequence` 时，`JSON.parse` 与 `serde_json` 都只保留最后一个生效值，`context.source` 也对应生效值；本契约按生效 token 校验，测试覆盖了顺序相反的两组样本。

签名侧与验签侧调用同一个检查：`signCatalog` 会解析目录并要求其 `sequence` 与传入序号一致，不一致报 `SEQUENCE_MISMATCH`；目录 token 非规范则报 `INVALID_SEQUENCE`，不会再签出宿主必拒绝的快照。

## 4. 字节布局

### 4.1 公钥文件（`.pub`，宿主登记用）

```
untrusted comment: <可打印 ASCII 注释>\n
<Base64(42 字节公钥块)>\n
```

公钥块：

| 偏移 | 长度 | 内容 |
|---|---|---|
| 0 | 2 | ASCII `Ed`（`0x45 0x64`） |
| 2 | 8 | key id |
| 10 | 32 | Ed25519 公钥 |

- Base64 固定 56 字符（42 字节恰好整除，无补齐符）。
- 公钥输入也接受单行裸 Base64（仍是 42 字节块，不是 32 字节裸公钥）。
- 解析器只接受 `Ed` 标签；`ED` 会被拒绝。
- key id 派生：`keyId = SHA-256(publicKey32)[0..8]`。这与 rsign 的随机 key id 不同，目的是让 id 与公钥可被独立重算核对；认证强度仍由公钥决定。

key id 的两种形态必须区分：

- **磁盘/字节序**：`id[0]` 是 SHA-256 摘要的第 1 个字节，按摘要顺序写入。
- **展示序**：`formatKeyId` 把这 8 字节按小端解释为 u64，再输出 16 位大写十六进制，即显示为 `id[7]…id[0]`。这与 minisign 的 `load_u64_le` 显示一致，便于和 rsign/minisign 的输出对照。

### 4.2 签名文件（`catalog.json.minisig`）

```
untrusted comment: Runba market catalog signature\n
<Base64(74 字节签名块)>\n
trusted comment: runba-market catalog sequence=<n>\n
<Base64(64 字节全局签名)>\n
```

| 行 | 内容 | 长度（ASCII 字符） |
|---|---|---|
| 1 | `untrusted comment: ` + 30 字符固定注释 | 49 |
| 2 | Base64(74 字节) | 100 |
| 3 | `trusted comment: runba-market catalog sequence=<n>` | 48（`n` 为 1 位时） |
| 4 | Base64(64 字节) | 88 |

每个 `\n` 计 1 字节；文件以恰好一个 LF 结尾，总长 289 字节（示例序号 7）。文件不得含 BOM 或 NUL；写出时只用 LF（读取容忍范围见 4.3）。

签名块（74 字节）：

| 偏移 | 长度 | 内容 |
|---|---|---|
| 0 | 2 | ASCII `Ed`（`0x45 0x64`） |
| 2 | 8 | key id，必须与公钥的 key id 完全相同 |
| 10 | 64 | Ed25519 签名，消息为 `catalog.json` 原始字节 |

全局签名（64 字节）：

```
message = signature[64] || UTF8(trusted comment 去掉 "trusted comment: " 前缀后的文本)
globalSignature = Ed25519_sign(secretKey, message)
```

即消息为 64 + 31 = 95 字节（序号 1 位时），不含算法标签、key id、行前缀、结尾换行和 NUL。

`trusted comment` 文本必须严格等于 `runba-market catalog sequence=<十进制>`：

- `<十进制>` 取 1 到 2^53-1，禁止前导零、`+`、小数和科学计数法。
- 文本只允许 0x20-0x7E 的可打印 ASCII，首尾不得有空白。minisign 的 Rust 实现（`minisign 0.7.9`）在构造全局签名消息前会对该文本做 `trim()`，禁止首尾空白可保证两边消息逐字节相同。

`untrusted comment` 只用于展示，不受签名保护；写入方固定为 `Runba market catalog signature`，读取方不做信任判断。

### 4.3 Base64 与文本解析规则

- 一律使用标准字母表 `A-Z a-z 0-9 + /` 与 `=` 补齐，单行不折行。
- 必须规范：解码后重新编码必须与原字符串完全相同，补齐位非零视为格式错误。
- 读取容忍 CRLF 与缺失的最后一个 LF（Git 检出和编辑器造成），其余一律严格：恰好四行、前缀完整、长度正确、无第五行、无多余空行。
- 注释长度 1-512 字节，可打印 ASCII。

## 5. 验证顺序

顺序是契约的一部分：序号只在认证通过后读取，未通过验签的文本不参与单调性判断，也不写入“目录已更新”之类的结论。

| 步骤 | 动作 | 失败码 |
|---|---|---|
| 1 | 校验签名文件文本、行数、前缀、Base64、块长度、算法标签 | `INVALID_SIGNATURE_FILE`、`UNSUPPORTED_ALGORITHM` |
| 2 | 用签名块里的 key id 在宿主预信任环中选键 | `UNKNOWN_KEY` |
| 3 | 对 `catalog.json` 原始字节做 Ed25519 验签 | `KEY_ID_MISMATCH`、`INVALID_SIGNATURE` |
| 4 | 对 `signature || trusted comment` 做全局验签 | `INVALID_GLOBAL_SIGNATURE` |
| 5 | 解析 trusted comment 中的序号 | `INVALID_TRUSTED_COMMENT` |
| 6 | 按密钥状态判定可用性（active / retired 上界 / revoked） | `RETIRED_KEY`、`REVOKED_KEY` |
| 7 | 解析目录：严格 UTF-8、无 BOM、JSON 对象、`sequence` 为规范十进制 token 且是安全整数 | `INVALID_CATALOG`、`INVALID_SEQUENCE` |
| 8 | 核对 trusted comment 序号与目录序号 | `SEQUENCE_MISMATCH` |
| 9 | 与本地保存的最后有效快照比较 | `INVALID_STATE`、`SEQUENCE_ROLLBACK`、`SEQUENCE_CONFLICT` |

签名侧在写出签名前执行第 7-8 步的同一套检查：目录缺失序号、token 非规范或与传入序号不一致时直接失败，不会产生“签名成立但宿主必拒绝”的文件。

## 6. 错误码

| 错误码 | 含义 | 处理建议 |
|---|---|---|
| `INVALID_INPUT` | 字节、序号或注释参数不合法 | 调用方修正参数 |
| `INVALID_PRIVATE_KEY` / `INVALID_SEED` | 不是 Ed25519 私钥 / 种子不是 32 字节 | 发布配置错误 |
| `INVALID_PUBLIC_KEY` | 公钥文本、长度或算法标签错误 | 修复宿主内置公钥 |
| `INVALID_SIGNATURE_FILE` | 行数、前缀、Base64、长度、字符集错误 | 丢弃该快照 |
| `INVALID_TRUSTED_COMMENT` | 缺少 Runba 序号前缀或序号不规范 | 丢弃该快照 |
| `UNSUPPORTED_ALGORITHM` | 收到 `ED` 或其他标签 | 丢弃该快照；契约只支持 `Ed` |
| `KEY_ID_MISMATCH` | 签名块 key id 与所用公钥不一致 | 配置或来源错误 |
| `INVALID_SIGNATURE` | 目录字节与签名不符 | 丢弃该快照，保留旧目录 |
| `INVALID_GLOBAL_SIGNATURE` | trusted comment 被改或键不对 | 丢弃该快照 |
| `INVALID_CATALOG` | 不是合法 UTF-8/JSON 对象，或含 BOM | 丢弃该快照 |
| `INVALID_SEQUENCE` | 目录序号缺失、非数字、非规范十进制（`8.0`/`8e0`）或越界；`details.reason` 区分 `missing`/`not-number`/`not-integer`/`unsafe`/`non-canonical`/`source-unavailable` | 丢弃该快照；签名侧应修复目录序列化 |
| `SEQUENCE_MISMATCH` | 注释序号与目录序号不一致 | 丢弃该快照并报警 |
| `SEQUENCE_ROLLBACK` | 序号低于已保存值 | 拒绝更新，可触发重新拉取 |
| `SEQUENCE_CONFLICT` | 同序号不同字节 | 拒绝更新，保留旧快照并报警 |
| `INVALID_STATE` | 本地最后有效状态损坏 | 进入恢复流程，不要当作首次安装 |
| `INVALID_KEYRING` | 密钥环重复、状态或上界配置错误 | 修复宿主内置配置 |
| `UNKNOWN_KEY` / `RETIRED_KEY` / `REVOKED_KEY` | 键未知 / 已轮换 / 已撤销 | 分别提示升级宿主、停止使用旧键、拒绝该快照 |

## 7. 信任、撤销与轮换

宿主只信任内置密钥环，**不信任目录自带的任何公钥字段**。密钥环条目：

```
{ publicKey: '<42 字节块的 Base64 或两行 .pub>', status: 'active' }
{ publicKey: '<旧公钥>', status: 'retired', acceptedUpToSequence: <n> }
{ publicKey: '<泄露公钥>', status: 'revoked' }
```

- `active`：可用于任意新序号；同一环内允许存在多个 active 键（并行发布或过渡期）。
- `retired`：只接受 `sequence <= acceptedUpToSequence` 的历史快照，用于平滑轮换；必须显式声明上界，否则视为配置错误。
- `revoked`：任何序号都拒绝，即使签名有效，因为私钥可能已泄露。
- key id 由公钥派生；条目可写 `keyId` 用于核对，但不允许覆盖派生值。
- 重复 key id、空密钥环、`active/revoked` 携带上界、`retired` 缺少上界都会使宿主配置在校验期失败。

轮换步骤（P15/P24 执行，本任务不实现）：

1. 生成新键，把新公钥和 key id 写入宿主下一版本的内置密钥环。过渡期可让新旧键同时为 active，避免已发布的新序号在旧客户端上被拒绝。
2. 用新键签新序号；旧键保持 active 期间仍可验证历史快照。
3. 确认客户端版本覆盖后，把旧键改为 retired（上界取旧键最后签发的序号）或 revoked，并停止旧键签名。

撤销同样只能随宿主更新生效，离线场景不拉取撤销清单；这避免“撤销目录本身也要可信”的循环依赖。

## 8. 状态与幂等

宿主为每份已接受的目录保存两个字段：

```
{ lastSequence: <整数>, lastDigest: '<小写 SHA-256 十六进制>' }
```

- `lastSequence` 必须是 1 到 2^53-1 的安全整数；`lastDigest` 必须是 64 位小写十六进制。缺失、类型错误或值非法按 `INVALID_STATE` 处理，**不能**当成首次安装而接受回退目录。
- 状态对象允许附加诊断字段（向前兼容），比较只看上述两个字段。
- 首次使用传 `null` 或不传状态。
- `sequence < lastSequence`：`SEQUENCE_ROLLBACK`。
- `sequence === lastSequence` 且摘要不同：`SEQUENCE_CONFLICT`。
- `sequence === lastSequence` 且摘要相同：接受，`idempotent: true`，`nextState` 与输入相同，宿主不必写状态。
- `sequence > lastSequence`：接受，`idempotent: false`，返回新的 `nextState`。

## 9. 可复用接口

所有函数只处理内存字节，不读写文件、不接触私钥文件。P15 负责读写与发布顺序，P16 负责落库与界面。

| 导出 | 用途 | 使用方 |
|---|---|---|
| `signCatalog(bytes, privateKey, { sequence, untrustedComment })` | 先校验目录与序号词法，再签原始字节，返回签名文本、摘要、key id | P15 |
| `verifyCatalogSignature({ catalogBytes, signatureText, publicKey })` | 单键验签并返回目录、序号、摘要 | P15 回读、P16 |
| `acceptCatalogSnapshot({ catalogBytes, signatureText, keyRing, state })` | 验签 + 信任 + 单调性 + 幂等 | P16 |
| `createKeyRing(entries)` | 校验并构建预信任密钥环 | P16 |
| `parseSignatureFile(text)` / `encodeSignatureFile(fields)` | 低层格式解析/序列化 | 工具与测试 |
| `parsePublicKey(text)` / `encodePublicKey(bytes)` | 公钥文本互转 | P15/P16 |
| `buildTrustedComment(sequence)` | 构造受全局签名保护的序号文本 | P15/测试 |
| `deriveKeyId(publicKey)` / `formatKeyId(keyId)` | key id 派生与展示 | P15/P16 |
| `generateKeyPair()` | 生成内存密钥对 | P15/P24 受保护环境 |
| `createKeyPairFromSeed(seed)` | 确定性密钥对，仅用于测试与公开向量 | 测试 |
| `digestCatalog(bytes)` | 目录 SHA-256 | P15/P16 |
| `SIGNATURE_FILE_NAME`、`ERROR_CODES`、`MAX_*` | 固定文件名、错误码与上限 | P15/P16 |

签名输入是 `Buffer`/`Uint8Array`，模块会复制一份；验签与签名都不重新序列化 JSON。`signCatalog` 会读取目录根对象的 `sequence` token 以阻止误签（见 3.1），但仍只对传入的字节签名，不会改写或重建目录。`privateKey` 是 Node 的 Ed25519 `KeyObject`，可由 P15 用 `crypto.createPrivateKey()` 从发布环境的密钥材料加载，本模块不提供读取私钥文件的入口。

P15 的发布顺序（契约要求，不由本模块实现）：生成并校验目录 → 用将要发布的**同一份字节**签名 → 写快照与签名 → 回读文件重新 `verifyCatalogSignature` → 再更新固定入口 `catalog.json` 与 `catalog.json.minisig`。任何重新格式化都必须重新签名。

## 10. 公开向量

用途：让 P15、P16、Rust 实现和第三方在不共享代码的情况下核对字节级实现。**该种子是公开私钥，只能用于测试，绝不能用于发布。**

- 种子（32 字节十六进制）：`000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f`
- key id（展示序）：`4C476354A75A4756`
- key id（字节序十六进制）：`56475aa75463474c`

公钥文件（110 字节）：

```
untrusted comment: Runba market key 4C476354A75A4756
RWRWR1qnVGNHTAOhB7/zzhC+HXDdGOdLwJln5NYwm6UNXx3chmQSVTG4
```

`catalog.json`（59 字节；代码块内最后一个换行属于文件内容）：

```json
{
  "schemaVersion": 1,
  "sequence": 7,
  "plugins": []
}
```

- SHA-256：`ebc41671c26f5a53c538851b4cd0850b7ebdd0d8ffb4f32c51eeb7fc87c0fc2f`
- trusted comment：`runba-market catalog sequence=7`
- 全局签名消息（95 字节）：`<签名 64 字节> || "runba-market catalog sequence=7"`

`catalog.json.minisig`（289 字节，逐字节固定）：

```
untrusted comment: Runba market catalog signature
RWRWR1qnVGNHTD036LrltsBQELpZjegT69LXjaqNfZYaTkG6VovDn3+XmlEm+q1dg7DsdfmRHCfJ1LsrN4uFhyDHhJVEDp+ikwg=
trusted comment: runba-market catalog sequence=7
5rC+cHIhtXlb1kOcwEhXclAFNbZ3PbBhXt4KaYAfckTVUPJe8FrWo9gdkiChBdswSDL4X3FtMf4Lch7+/0anBA==
```

期望：

- 用上述种子重签同一份字节必须得到完全相同的 289 字节（Ed25519 是确定性签名）。测试文件已把该期望钉死。
- 用给定公钥验证通过；把目录任意一字节、签名块、全局签名或 trusted comment 改掉都应失败。

### 10.1 独立验证

Rust 侧（`minisign-verify = "=0.2.5"`，无其他依赖）：

```rust
let pk = minisign_verify::PublicKey::decode(&public_key_text)?;
let sig = minisign_verify::Signature::decode(&signature_text)?;
pk.verify(&catalog_bytes, &sig, true)?; // true = 允许纯 Ed25519（legacy）
```

实测输出：

```
trusted_comment=runba-market catalog sequence=7
legacy_ok=true
strict_ok=false err=Unexpected signature algorithm
tampered_ok=false err=The signature verification failed
```

这同时说明三件事：格式与全局签名被独立实现接受；纯 `Ed` 需要显式允许 legacy；篡改会被拒绝。

## 11. 测试覆盖

`node --test tests/signature.test.mjs` 共 50 项，覆盖：

- 公开向量的公钥派生、逐字节签名复现、四行长度与 74/64 字节块，以及文档与实现的一致性。
- 目录字节篡改、错误公钥、外来签名伪装 key id、全局签名与 trusted comment 篡改、`ED` 拒绝。
- 签名文件：CRLF、缺尾换行、多余空行、第五行、非规范 Base64 与补齐位、错误长度、缺前缀、NUL/BOM/尾随空格、超长、非字符串。
- 公钥：裸块、两行 `.pub`、CRLF、`ED` 标签、错误长度、多余行。
- 序号词法（P03n）：`8.0`/`8e0`/`8E0`/`8.00`/`0.8e1`/`8e+0`、`1.5`、`0`、`-1`、字符串、`9007199254740992`、缺失，签名与验签两侧都拒绝；`1`/`7`/`10`/`100`/`2^53-1` 在签名、验签、接受路径通过；嵌套对象与字符串里的 `sequence` 不误判；重复键按生效的最后一个校验。
- 签名侧拒绝与传入序号不一致的目录、非 JSON、数组、BOM 与非法 UTF-8；验签侧用低层签名样本确认仍按 `INVALID_SEQUENCE`/`INVALID_CATALOG` 分类，而不是误报签名错误。
- 状态：回退、同序冲突、同序同字节幂等、首次使用、损坏状态、附加字段兼容。
- 信任：轮换上界、撤销、未知键、重复键、伪造 key id、非法状态、空环、跨键推进状态。
- 输入：空字节、非字节、超限、越界序号、注释注入、错误私钥类型；并验证缩进/换行改变字节但签名仍只对原字节有效。

## 12. 未覆盖与后续

- 未实现 P15 流水线：快照目录、递增发布、回读、固定入口更新、资产下载与校验均不在本任务。
- 主仓 `crates/market-signature/tests/fixtures/generate.mjs` 仍用 `signCatalog` 签名“非目录/非规范序号”样本来生成 Rust 负例；P03n 后这些调用会按预期失败，需由 P03s 改用测试专用低层签名。本任务按允许写入范围未改主仓。
- 未实现 CLI、私钥加载/加密存储、发布环境密钥注入；正式私钥仍只在发布环境。
- 密钥轮换与撤销的**分发**（内置到哪个宿主版本、何时切换）属于 P16/P24；本文只冻结数据模型与判定规则。
- 未实测官方 minisign/rsign CLI；Rust 互操作只用 `minisign-verify` 验证。
- 只在 Windows 11 + Node v24.18.0 运行；Node 的 Ed25519 基于 OpenSSL，未在其他平台复测。
- 目录 schema 仍以[主仓](https://github.com/kongweiguang/runba) 的 `sdk/schema/v1/runba.schema.json` 为唯一来源。本模块只读取 `sequence`，不复制结构定义。

## 13. 实测记录（2026-12-14）

| 命令 | 结果 |
|---|---|
| `node --test tests/signature.test.mjs` | 50 项通过，0 失败（Windows 11，Node v24.18.0） |
| `cargo build --offline`（临时工程，`minisign-verify = "=0.2.5"`） | 通过，无网络下载 |
| 用公开向量运行 Rust 验证器 | `legacy_ok=true`、`strict_ok=false`（`Unexpected signature algorithm`）、`tampered_ok=false` |
| 向量长度核对 | `catalog.json` 59 字节、公钥文件 110 字节、签名文件 289 字节，SHA-256 与文档一致 |

临时 Rust 工程与测试文件均在系统临时目录创建，验证后已删除；仓库不新增依赖清单、锁文件或私钥。
