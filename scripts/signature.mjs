// @author kongweiguang

/**
 * Runba 静态市场目录的 Ed25519 分离签名契约（P03m/P03n）。
 *
 * 为什么这样实现：
 * 1. 只对调用方交进来的原始字节签名和验签，任何路径都不重新 JSON 序列化。目录由 P15 生成，
 *    重排键、改缩进、改转义或转换换行都会改变字节，签名必须与最终发布的文件逐字节一致。
 * 2. 签名文件固定为 `catalog.json.minisig`，布局与 minisign 的纯 Ed25519 分离签名（算法标签
 *    `Ed`）一致：untrusted comment、74 字节签名块、trusted comment、64 字节全局签名。
 *    这样发布产物可被 minisign 系工具或 Rust `minisign-verify` 直接读取（后者需允许 legacy）。
 * 3. 算法标签固定 `Ed`，不采用 minisign 新版默认的 `ED`（BLAKE2b 预哈希）。目录体积远低于
 *    预哈希的收益门槛，固定一种算法可避免“签名到底覆盖了哪段字节”出现第二份解释。
 * 4. 本模块不读写文件、不实现 P15 流水线、不接触真实私钥文件，只做内存中的字节变换，
 *    供 P15（Node 发布侧）、P16（宿主侧）与 Rust 独立实现共用同一份契约。
 *
 * 字节布局与公开向量见 ../docs/signature.md。
 */

import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign as signDetached,
  verify as verifyDetached,
} from 'node:crypto';

/** 固定签名文件名，发布侧与宿主侧都不得改名。 */
export const SIGNATURE_FILE_NAME = 'catalog.json.minisig';

/** 纯 Ed25519 算法标签，与 minisign `Ed` 一致。 */
export const ALGORITHM = 'Ed';

/** 8 字节密钥标识，用于在宿主预信任集合中选键，不承担认证职责。 */
export const KEY_ID_BYTES = 8;

/** Ed25519 签名字节数。 */
export const SIGNATURE_BYTES = 64;

/** 签名块 = 算法(2) + 密钥标识(8) + 签名(64)。 */
export const SIGNATURE_BLOB_BYTES = 74;

/** 公钥字节数。 */
export const PUBLIC_KEY_BYTES = 32;

/** minisign 公钥块 = 算法(2) + 密钥标识(8) + 公钥(32)。 */
export const PUBLIC_KEY_BLOB_BYTES = 42;

/** 74 字节签名块的规范 Base64 长度（含一个补齐符）。 */
export const SIGNATURE_BASE64_LENGTH = 100;

/** 64 字节全局签名的规范 Base64 长度（含两个补齐符）。 */
export const GLOBAL_SIGNATURE_BASE64_LENGTH = 88;

/** 42 字节公钥块的规范 Base64 长度。 */
export const PUBLIC_KEY_BASE64_LENGTH = 56;

/** 签名文件首行前缀。 */
export const UNTRUSTED_COMMENT_PREFIX = 'untrusted comment: ';

/** 签名文件第三行前缀。 */
export const TRUSTED_COMMENT_PREFIX = 'trusted comment: ';

/** 默认 untrusted comment。该行不受签名保护，只用于说明来源。 */
export const DEFAULT_UNTRUSTED_COMMENT = 'Runba market catalog signature';

/** trusted comment 的 Runba 语法前缀，后接规范十进制序号。 */
export const TRUSTED_COMMENT_SEQUENCE_PREFIX = 'runba-market catalog sequence=';

/** 目录字节上限。1000 个插件 × 200 个版本的目录仍远小于该值，上限只用于避免无界内存。 */
export const MAX_CATALOG_BYTES = 32 * 1024 * 1024;

/** 签名文件上限，正常文件约 260 字节。 */
export const MAX_SIGNATURE_FILE_BYTES = 16 * 1024;

/** 单行注释上限，避免构造超长行拖垮展示或日志。 */
export const MAX_COMMENT_BYTES = 512;

/** 序号上限，与 JSON 安全整数一致，保证 Node 与 Rust u64 之外的实现不会静默丢精度。 */
export const MAX_SEQUENCE = Number.MAX_SAFE_INTEGER;

/** 稳定错误码，宿主按码决定提示、恢复与是否重试，不解析文案。 */
export const ERROR_CODES = Object.freeze({
  INVALID_INPUT: 'INVALID_INPUT',
  INVALID_PRIVATE_KEY: 'INVALID_PRIVATE_KEY',
  INVALID_SEED: 'INVALID_SEED',
  INVALID_PUBLIC_KEY: 'INVALID_PUBLIC_KEY',
  INVALID_SIGNATURE_FILE: 'INVALID_SIGNATURE_FILE',
  INVALID_TRUSTED_COMMENT: 'INVALID_TRUSTED_COMMENT',
  UNSUPPORTED_ALGORITHM: 'UNSUPPORTED_ALGORITHM',
  KEY_ID_MISMATCH: 'KEY_ID_MISMATCH',
  INVALID_SIGNATURE: 'INVALID_SIGNATURE',
  INVALID_GLOBAL_SIGNATURE: 'INVALID_GLOBAL_SIGNATURE',
  INVALID_CATALOG: 'INVALID_CATALOG',
  INVALID_SEQUENCE: 'INVALID_SEQUENCE',
  SEQUENCE_MISMATCH: 'SEQUENCE_MISMATCH',
  SEQUENCE_ROLLBACK: 'SEQUENCE_ROLLBACK',
  SEQUENCE_CONFLICT: 'SEQUENCE_CONFLICT',
  INVALID_STATE: 'INVALID_STATE',
  INVALID_KEYRING: 'INVALID_KEYRING',
  UNKNOWN_KEY: 'UNKNOWN_KEY',
  RETIRED_KEY: 'RETIRED_KEY',
  REVOKED_KEY: 'REVOKED_KEY',
});

/**
 * 带稳定错误码的签名失败。为什么不用普通 Error：宿主需要按码区分“不可信数据”
 * 与“本地配置错误”，前者可丢弃，后者要提示修复，文案还会随语言变化。
 */
export class SignatureError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'SignatureError';
    this.code = code;
    this.details = Object.freeze({ ...details });
  }
}

const COMMENT_PATTERN = /^[\x20-\x7e]+$/;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const DIGEST_PATTERN = /^[a-f0-9]{64}$/;
const SEQUENCE_TEXT_PATTERN = /^[1-9][0-9]{0,15}$/;
// 目录里的序号 token 不限制位数：先判词法形态，再由安全整数检查拒绝过大的值，
// 这样 9007199254740992 报“超出安全整数”，而不是伪装成“不是十进制”。
const SEQUENCE_TOKEN_PATTERN = /^[1-9][0-9]*$/;

// Ed25519 的 PKCS#8 私钥与 SPKI 公钥只差固定前缀，Node 不提供“从 32 字节种子建键”的
// 直接入口。固定前缀在测试里做往返校验，避免 Node 版本改动导致静默错位。
const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');
const SPKI_ED25519_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

// TextDecoder 默认会静默剥离开头的 BOM（ignoreBOM=false），那样“目录不得含 BOM”的检查永远
// 不会触发，因此显式保留 BOM 再由 decodeCatalogText 拒绝。
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * 把调用方输入复制成独立 Buffer。为什么要复制：签名与验签必须针对同一份稳定字节，
 * 调用方在签名后再改原数组会制造“签名与文件不符”的假象，复制成本相对目录体积可以接受。
 */
function copyBytes(value, name) {
  // 只接受字节视图，不接受 Float64Array 等元素宽度不同的视图：后者按 byteLength 读取会产生
  // 调用方意料之外的字节序列，签名契约要求“传进来的就是被签的字节”。
  if (value instanceof Uint8Array) {
    return Buffer.from(value);
  }
  throw new SignatureError(ERROR_CODES.INVALID_INPUT, `${name} 必须是 Buffer 或 Uint8Array`);
}

/**
 * 校验目录字节。空输入永远无法形成有效目录，直接拒绝比让 JSON 解析报错更早暴露调用错误；
 * 上限防止宿主把任意大文件读入内存后才失败。
 */
function normalizeCatalogBytes(value) {
  const bytes = copyBytes(value, 'catalogBytes');
  if (bytes.length === 0) {
    throw new SignatureError(ERROR_CODES.INVALID_INPUT, 'catalogBytes 为空');
  }
  if (bytes.length > MAX_CATALOG_BYTES) {
    throw new SignatureError(ERROR_CODES.INVALID_INPUT, 'catalogBytes 超过上限', {
      limit: MAX_CATALOG_BYTES,
      actual: bytes.length,
    });
  }
  return bytes;
}

/** 小写十六进制 SHA-256，用于记录“同序同内容”的判断依据。 */
export function digestCatalog(catalogBytes) {
  return createHash('sha256').update(normalizeCatalogBytes(catalogBytes)).digest('hex');
}

/**
 * 严格 Base64 解码。为什么不用 Buffer.from(text, 'base64')：它会忽略非法字符和多余位，
 * 同一段字节可以对应多种写法，校验“格式错误”与“规范化输出”都会失真。
 * 这里要求字符集、长度、补齐和重新编码完全一致。
 */
function decodeBase64Strict(text, code, field) {
  if (typeof text !== 'string' || text.length === 0) {
    throw new SignatureError(code, `${field} 缺失或不是字符串`);
  }
  if (text.length % 4 !== 0 || !BASE64_PATTERN.test(text)) {
    throw new SignatureError(code, `${field} 不是规范 Base64`);
  }
  const bytes = Buffer.from(text, 'base64');
  if (bytes.toString('base64') !== text) {
    throw new SignatureError(code, `${field} 含非规范补齐位`);
  }
  return bytes;
}

/**
 * 注释行的字符约束。trusted comment 会被 minisign 以 trim() 后参与全局签名，
 * 因此首尾空白会让“我们的签名消息”和 minisign 的消息不一致；控制字符还会破坏按行解析。
 * 统一限制为可打印 ASCII 且首尾无空白，跨实现时不需要额外规范化。
 */
function assertComment(value, code, field) {
  if (typeof value !== 'string') {
    throw new SignatureError(code, `${field} 必须是字符串`);
  }
  if (Buffer.byteLength(value, 'utf8') > MAX_COMMENT_BYTES || !COMMENT_PATTERN.test(value) || value !== value.trim()) {
    throw new SignatureError(code, `${field} 只允许 1-${MAX_COMMENT_BYTES} 字节可打印 ASCII 且首尾无空白`);
  }
  return value;
}

/** 校验序号是否处于契约允许范围。序号 0 没有意义，负数和非整数会让单调比较失真。 */
function assertSequence(value, code, field) {
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_SEQUENCE) {
    throw new SignatureError(code, `${field} 必须是 1..${MAX_SEQUENCE} 的安全整数`);
  }
  return value;
}

/**
 * 从 32 字节公钥派生 8 字节密钥标识：SHA-256 的前 8 字节。
 * 为什么不让调用方自报 id：确定性派生使“id 与公钥”不可能错配，轮换和撤销表也能被独立重算核对。
 * 安全边界仍是公钥本身，id 只用于选键，因此截断不会削弱认证强度。
 */
export function deriveKeyId(publicKey) {
  const bytes = copyBytes(publicKey, 'publicKey');
  if (bytes.length !== PUBLIC_KEY_BYTES) {
    throw new SignatureError(ERROR_CODES.INVALID_PUBLIC_KEY, `公钥必须是 ${PUBLIC_KEY_BYTES} 字节`);
  }
  return Buffer.from(createHash('sha256').update(bytes).digest().subarray(0, KEY_ID_BYTES));
}

/**
 * 密钥标识的展示形式。复用 minisign 的约定（8 字节按小端解释为 u64、16 位大写十六进制），
 * 使 `minisign`/`rsign` 在报错和 .pub 注释里显示同一个字符串，便于对照排障。
 */
export function formatKeyId(keyId) {
  const bytes = copyBytes(keyId, 'keyId');
  if (bytes.length !== KEY_ID_BYTES) {
    throw new SignatureError(ERROR_CODES.INVALID_INPUT, `keyId 必须是 ${KEY_ID_BYTES} 字节`);
  }
  let value = 0n;
  for (let index = KEY_ID_BYTES - 1; index >= 0; index -= 1) {
    value = (value << 8n) | BigInt(bytes[index]);
  }
  return value.toString(16).toUpperCase().padStart(KEY_ID_BYTES * 2, '0');
}

/** 从 Ed25519 KeyObject 导出 32 字节公钥，并校验 DER 前缀，避免把其他曲线当作 Ed25519。 */
function exportPublicKeyBytes(keyObject) {
  if (!keyObject || keyObject.type !== 'public' || keyObject.asymmetricKeyType !== 'ed25519') {
    throw new SignatureError(ERROR_CODES.INVALID_PUBLIC_KEY, '需要 Ed25519 公钥对象');
  }
  const der = keyObject.export({ format: 'der', type: 'spki' });
  if (der.length !== SPKI_ED25519_PREFIX.length + PUBLIC_KEY_BYTES || !der.subarray(0, SPKI_ED25519_PREFIX.length).equals(SPKI_ED25519_PREFIX)) {
    throw new SignatureError(ERROR_CODES.INVALID_PUBLIC_KEY, '公钥 DER 不是标准 Ed25519 SPKI');
  }
  return Buffer.from(der.subarray(SPKI_ED25519_PREFIX.length));
}

/** 由 32 字节公钥构造 Node KeyObject，验签路径只依赖这一处 DER 封装。 */
function publicKeyObject(publicKey) {
  const bytes = copyBytes(publicKey, 'publicKey');
  if (bytes.length !== PUBLIC_KEY_BYTES) {
    throw new SignatureError(ERROR_CODES.INVALID_PUBLIC_KEY, `公钥必须是 ${PUBLIC_KEY_BYTES} 字节`);
  }
  return createPublicKey({
    key: Buffer.concat([SPKI_ED25519_PREFIX, bytes]),
    format: 'der',
    type: 'spki',
  });
}

/** 校验私钥类型。此处只接受 Ed25519 私钥，防止误把 RSA/ECDSA 键当作签名键使用。 */
function assertPrivateKey(privateKey) {
  if (!privateKey || privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'ed25519') {
    throw new SignatureError(ERROR_CODES.INVALID_PRIVATE_KEY, '需要 Ed25519 私钥 KeyObject');
  }
  return privateKey;
}

/**
 * 组装密钥对视图。公钥与 key id 都从私钥现算，调用方无法传入不一致的 id；
 * 返回的 privateKey 只存在于内存，本模块不提供任何导出或落盘函数。
 */
function buildKeyPair(privateKey, publicKey) {
  const publicKeyBytes = publicKey ? exportPublicKeyBytes(publicKey) : exportPublicKeyBytes(createPublicKey(privateKey));
  const keyId = deriveKeyId(publicKeyBytes);
  return Object.freeze({
    privateKey,
    publicKey: publicKeyBytes,
    keyId,
    keyIdHex: formatKeyId(keyId),
    publicKeyText: encodePublicKey(publicKeyBytes),
  });
}

/**
 * 生成随机 Ed25519 密钥对，供发布侧在受保护环境一次性建键。
 * 为什么不在返回里放种子：种子就是私钥，任何“方便导出”的接口都会诱使密钥进入日志或仓库。
 */
export function generateKeyPair() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return buildKeyPair(privateKey, publicKey);
}

/**
 * 从 32 字节种子确定性建键，仅用于测试和复现文档中的公开向量。
 * 公开种子等于公开私钥，因此绝不能用于发布；生产入口只有 generateKeyPair()。
 */
export function createKeyPairFromSeed(seed) {
  const seedBytes = copyBytes(seed, 'seed');
  if (seedBytes.length !== 32) {
    throw new SignatureError(ERROR_CODES.INVALID_SEED, '种子必须是 32 字节');
  }
  const privateKey = createPrivateKey({
    key: Buffer.concat([PKCS8_ED25519_PREFIX, seedBytes]),
    format: 'der',
    type: 'pkcs8',
  });
  const pair = buildKeyPair(privateKey);
  // 公开向量要求 Node 的 DER 封装稳定：重新导出 PKCS#8 必须恰好是“固定前缀 + 种子”，
  // 否则说明 Node 把这段字节解释成了别的结构，继续签名会得到不可复现的向量。
  const exported = privateKey.export({ format: 'der', type: 'pkcs8' });
  if (
    exported.length !== PKCS8_ED25519_PREFIX.length + seedBytes.length ||
    !exported.subarray(0, PKCS8_ED25519_PREFIX.length).equals(PKCS8_ED25519_PREFIX) ||
    !exported.subarray(PKCS8_ED25519_PREFIX.length).equals(seedBytes)
  ) {
    throw new SignatureError(ERROR_CODES.INVALID_SEED, 'Ed25519 种子派生结果不稳定');
  }
  return pair;
}

/**
 * 生成 minisign 风格的公钥文本（两行 + 结尾换行）。
 * untrusted comment 携带 key id 只为人工排查；宿主信任判断必须来自内置登记表，不能读这一行。
 */
export function encodePublicKey(publicKey, options = {}) {
  const bytes = copyBytes(publicKey, 'publicKey');
  if (bytes.length !== PUBLIC_KEY_BYTES) {
    throw new SignatureError(ERROR_CODES.INVALID_PUBLIC_KEY, `公钥必须是 ${PUBLIC_KEY_BYTES} 字节`);
  }
  const keyId = deriveKeyId(bytes);
  const untrustedComment = assertComment(
    options.untrustedComment ?? `Runba market key ${formatKeyId(keyId)}`,
    ERROR_CODES.INVALID_PUBLIC_KEY,
    'untrustedComment',
  );
  const blob = Buffer.concat([Buffer.from(ALGORITHM, 'ascii'), keyId, bytes]);
  return `${UNTRUSTED_COMMENT_PREFIX}${untrustedComment}\n${blob.toString('base64')}\n`;
}

/**
 * 解析公钥文本，同时接受裸 Base64 行和两行 .pub 文本。
 * 只接受算法标签 `Ed`：`ED` 表示预哈希签名模式，本契约不产生也不验证该模式，
 * 静默接受会让“签名覆盖原始字节”这一前提失效。
 */
export function parsePublicKey(text) {
  if (typeof text !== 'string' || text.length === 0 || Buffer.byteLength(text, 'utf8') > 4096) {
    throw new SignatureError(ERROR_CODES.INVALID_PUBLIC_KEY, '公钥文本缺失或过长');
  }
  if (text.includes('\0') || text.includes('\uFEFF')) {
    throw new SignatureError(ERROR_CODES.INVALID_PUBLIC_KEY, '公钥文本含 NUL 或 BOM');
  }
  let body = text;
  if (body.endsWith('\r\n')) {
    body = body.slice(0, -2);
  } else if (body.endsWith('\n')) {
    body = body.slice(0, -1);
  }
  const lines = body.split(/\r?\n/);
  if (lines.some((line) => line.includes('\r'))) {
    throw new SignatureError(ERROR_CODES.INVALID_PUBLIC_KEY, '公钥文本只允许 LF 或 CRLF 换行');
  }
  let untrustedComment = null;
  let encoded;
  if (lines.length === 1) {
    encoded = lines[0];
  } else if (lines.length === 2) {
    if (!lines[0].startsWith(UNTRUSTED_COMMENT_PREFIX)) {
      throw new SignatureError(ERROR_CODES.INVALID_PUBLIC_KEY, '公钥首行缺少 untrusted comment 前缀');
    }
    untrustedComment = lines[0].slice(UNTRUSTED_COMMENT_PREFIX.length);
    encoded = lines[1];
  } else {
    throw new SignatureError(ERROR_CODES.INVALID_PUBLIC_KEY, '公钥文本行数不正确');
  }
  const blob = decodeBase64Strict(encoded, ERROR_CODES.INVALID_PUBLIC_KEY, '公钥');
  if (blob.length !== PUBLIC_KEY_BLOB_BYTES) {
    throw new SignatureError(ERROR_CODES.INVALID_PUBLIC_KEY, `公钥块必须是 ${PUBLIC_KEY_BLOB_BYTES} 字节`);
  }
  if (blob.subarray(0, 2).toString('ascii') !== ALGORITHM) {
    throw new SignatureError(ERROR_CODES.INVALID_PUBLIC_KEY, `公钥算法标签必须是 ${ALGORITHM}`);
  }
  const keyId = Buffer.from(blob.subarray(2, 10));
  const publicKey = Buffer.from(blob.subarray(10, PUBLIC_KEY_BLOB_BYTES));
  return Object.freeze({
    publicKey,
    keyId,
    keyIdHex: formatKeyId(keyId),
    untrustedComment,
  });
}

/**
 * 构造 Runba trusted comment。只放序号这一条稳定信息：它必须可被原始字节核对，
 * 放时间戳或文件名会让同一份目录在不同机器上生成不同签名。
 */
export function buildTrustedComment(sequence) {
  return `${TRUSTED_COMMENT_SEQUENCE_PREFIX}${assertSequence(sequence, ERROR_CODES.INVALID_INPUT, 'sequence')}`;
}

/**
 * 按契约序列化签名文件（四行，每行以 LF 结尾）。
 * 该函数同时供发布侧与测试构造样本使用；重排或省略任何一行都会破坏与 minisign 的互操作。
 */
export function encodeSignatureFile({
  keyId,
  signature,
  trustedComment,
  globalSignature,
  untrustedComment = DEFAULT_UNTRUSTED_COMMENT,
}) {
  const keyIdBytes = copyBytes(keyId, 'keyId');
  if (keyIdBytes.length !== KEY_ID_BYTES) {
    throw new SignatureError(ERROR_CODES.INVALID_INPUT, `keyId 必须是 ${KEY_ID_BYTES} 字节`);
  }
  const signatureBytes = copyBytes(signature, 'signature');
  if (signatureBytes.length !== SIGNATURE_BYTES) {
    throw new SignatureError(ERROR_CODES.INVALID_INPUT, `signature 必须是 ${SIGNATURE_BYTES} 字节`);
  }
  const globalBytes = copyBytes(globalSignature, 'globalSignature');
  if (globalBytes.length !== SIGNATURE_BYTES) {
    throw new SignatureError(ERROR_CODES.INVALID_INPUT, `globalSignature 必须是 ${SIGNATURE_BYTES} 字节`);
  }
  const trusted = assertComment(trustedComment, ERROR_CODES.INVALID_INPUT, 'trustedComment');
  const untrusted = assertComment(untrustedComment, ERROR_CODES.INVALID_INPUT, 'untrustedComment');
  const blob = Buffer.concat([Buffer.from(ALGORITHM, 'ascii'), keyIdBytes, signatureBytes]);
  return (
    `${UNTRUSTED_COMMENT_PREFIX}${untrusted}\n` +
    `${blob.toString('base64')}\n` +
    `${TRUSTED_COMMENT_PREFIX}${trusted}\n` +
    `${globalBytes.toString('base64')}\n`
  );
}

/**
 * 严格解析签名文件。为什么比 minisign 更严：宿主面对的是网络数据，多出来的空行、
 * 非规范 Base64、控制字符都可能是构造样本；只接受“我们自己会写出的唯一形态”，
 * 可以让“格式错误”和“签名错误”的判定边界稳定，避免实现之间互相容忍出不同结论。
 * 容忍范围仅为 LF/CRLF 和缺失的最后一个换行，这两类差异来自 Git 检出与编辑器。
 */
export function parseSignatureFile(text) {
  if (typeof text !== 'string' || text.length === 0) {
    throw new SignatureError(ERROR_CODES.INVALID_SIGNATURE_FILE, '签名文件为空或不是字符串');
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_SIGNATURE_FILE_BYTES) {
    throw new SignatureError(ERROR_CODES.INVALID_SIGNATURE_FILE, '签名文件超过上限', {
      limit: MAX_SIGNATURE_FILE_BYTES,
    });
  }
  if (text.includes('\0') || text.includes('\uFEFF')) {
    throw new SignatureError(ERROR_CODES.INVALID_SIGNATURE_FILE, '签名文件含 NUL 或 BOM');
  }
  let body = text;
  if (body.endsWith('\r\n')) {
    body = body.slice(0, -2);
  } else if (body.endsWith('\n')) {
    body = body.slice(0, -1);
  }
  const lines = body.split(/\r?\n/);
  if (lines.some((line) => line.includes('\r'))) {
    throw new SignatureError(ERROR_CODES.INVALID_SIGNATURE_FILE, '签名文件只允许 LF 或 CRLF 换行');
  }
  if (lines.length !== 4) {
    throw new SignatureError(ERROR_CODES.INVALID_SIGNATURE_FILE, '签名文件必须恰好四行', {
      lines: lines.length,
    });
  }
  if (!lines[0].startsWith(UNTRUSTED_COMMENT_PREFIX)) {
    throw new SignatureError(ERROR_CODES.INVALID_SIGNATURE_FILE, '首行缺少 untrusted comment 前缀');
  }
  const untrustedComment = assertComment(
    lines[0].slice(UNTRUSTED_COMMENT_PREFIX.length),
    ERROR_CODES.INVALID_SIGNATURE_FILE,
    'untrustedComment',
  );
  const blob = decodeBase64Strict(lines[1], ERROR_CODES.INVALID_SIGNATURE_FILE, '签名块');
  if (blob.length !== SIGNATURE_BLOB_BYTES) {
    throw new SignatureError(ERROR_CODES.INVALID_SIGNATURE_FILE, `签名块必须是 ${SIGNATURE_BLOB_BYTES} 字节`, {
      actual: blob.length,
    });
  }
  const algorithm = blob.subarray(0, 2).toString('ascii');
  if (algorithm !== ALGORITHM) {
    throw new SignatureError(ERROR_CODES.UNSUPPORTED_ALGORITHM, `只接受 ${ALGORITHM} 算法标签`, { algorithm });
  }
  const keyId = Buffer.from(blob.subarray(2, 10));
  const signature = Buffer.from(blob.subarray(10, SIGNATURE_BLOB_BYTES));
  if (!lines[2].startsWith(TRUSTED_COMMENT_PREFIX)) {
    throw new SignatureError(ERROR_CODES.INVALID_SIGNATURE_FILE, '第三行缺少 trusted comment 前缀');
  }
  const trustedComment = assertComment(
    lines[2].slice(TRUSTED_COMMENT_PREFIX.length),
    ERROR_CODES.INVALID_SIGNATURE_FILE,
    'trustedComment',
  );
  const globalSignature = decodeBase64Strict(lines[3], ERROR_CODES.INVALID_SIGNATURE_FILE, '全局签名');
  if (globalSignature.length !== SIGNATURE_BYTES) {
    throw new SignatureError(ERROR_CODES.INVALID_SIGNATURE_FILE, `全局签名必须是 ${SIGNATURE_BYTES} 字节`);
  }
  return Object.freeze({
    algorithm: ALGORITHM,
    keyId,
    keyIdHex: formatKeyId(keyId),
    signature,
    trustedComment,
    globalSignature,
    untrustedComment,
  });
}

/**
 * 全局签名消息 = 文件签名(64) 与 trusted comment 文本的拼接。
 * 与 minisign 一致：不包含算法标签、key id 和 trusted comment 前缀，因此修改注释会让全局验签失败，
 * 而轮换 key id 只需改签名块，不影响这条消息。
 */
function globalSignatureMessage(signature, trustedComment) {
  return Buffer.concat([signature, Buffer.from(trustedComment, 'utf8')]);
}

/**
 * 核心验签：先比对 key id，再验文件字节，最后验 trusted comment。
 * 为什么分开报错：key id 不匹配说明拿错了键或文件被换过，属于配置/来源问题；
 * 文件签名失败说明字节被改；全局签名失败说明注释被改。三类原因的恢复方式不同。
 */
function verifyCore({ catalogBytes, parsed, publicKey, expectedKeyId }) {
  const keyId = expectedKeyId ?? parsed.keyId;
  if (!parsed.keyId.equals(keyId)) {
    throw new SignatureError(ERROR_CODES.KEY_ID_MISMATCH, '签名文件 key id 与公钥 key id 不一致', {
      signatureKeyId: parsed.keyIdHex,
      publicKeyKeyId: formatKeyId(keyId),
    });
  }
  const keyObject = publicKeyObject(publicKey);
  if (!verifyDetached(null, catalogBytes, keyObject, parsed.signature)) {
    throw new SignatureError(ERROR_CODES.INVALID_SIGNATURE, '目录字节与签名不匹配');
  }
  if (!verifyDetached(null, globalSignatureMessage(parsed.signature, parsed.trustedComment), keyObject, parsed.globalSignature)) {
    throw new SignatureError(ERROR_CODES.INVALID_GLOBAL_SIGNATURE, 'trusted comment 与全局签名不匹配');
  }
}

/**
 * 从 trusted comment 读取序号。该函数只在文件签名和全局签名都通过后调用，
 * 保证“先验签再读序号”：未通过认证的注释文本不参与单调性判断，也不写入日志结论。
 */
function readTrustedSequence(trustedComment) {
  if (!trustedComment.startsWith(TRUSTED_COMMENT_SEQUENCE_PREFIX)) {
    throw new SignatureError(ERROR_CODES.INVALID_TRUSTED_COMMENT, 'trusted comment 缺少 Runba 序号前缀');
  }
  const text = trustedComment.slice(TRUSTED_COMMENT_SEQUENCE_PREFIX.length);
  if (!SEQUENCE_TEXT_PATTERN.test(text)) {
    throw new SignatureError(ERROR_CODES.INVALID_TRUSTED_COMMENT, 'trusted comment 序号必须是规范十进制');
  }
  const sequence = Number(text);
  if (!Number.isSafeInteger(sequence) || sequence > MAX_SEQUENCE) {
    throw new SignatureError(ERROR_CODES.INVALID_TRUSTED_COMMENT, 'trusted comment 序号超出安全整数范围');
  }
  return sequence;
}

/**
 * 解码目录文本。fatal UTF-8 与 BOM 检查独立于 JSON 解析：非法编码和 BOM 都属于
 * “字节不是契约要求的目录”，与序号问题分开报 INVALID_CATALOG，宿主恢复动作不同。
 */
function decodeCatalogText(catalogBytes) {
  let text;
  try {
    text = utf8Decoder.decode(catalogBytes);
  } catch {
    throw new SignatureError(ERROR_CODES.INVALID_CATALOG, '目录不是合法 UTF-8');
  }
  if (text.charCodeAt(0) === 0xfeff) {
    throw new SignatureError(ERROR_CODES.INVALID_CATALOG, '目录不得包含 BOM');
  }
  return text;
}

/**
 * 解析目录并读取顶层 sequence 的原始词法。
 *
 * 为什么不用正则扫描整份 JSON：字符串值、嵌套对象和转义都可能包含 "sequence"，全局正则
 * 既会误伤合法内容，也无法区分哪个才是生效字段。这里用 JSON.parse 的 reviver 第三参
 * context.source 拿到该值在原文中的 token，只校验 holder 是根对象的那个键；不重新序列化，
 * 也不复制目录 schema。
 *
 * 为什么比 JS 数值比较更严：JSON 允许 8.0、8e0 这类写法，数值等于整数 8，但 Rust
 * serde_json 会把它们解析成 f64，u64 读取失败。签名侧若只比较数值，就会签出宿主必拒绝的
 * 快照。因此要求 token 严格匹配 ^[1-9][0-9]*$，与 Rust 的十进制正整数词法一致。
 *
 * JSON.parse 对重复键只保留最后一个，reviver 也只回调一次（context.source 即生效值原文），
 * 与 serde_json 的 Map 覆盖行为相同，因此无需额外的重复键分支。
 */
function parseCatalogSequence(catalogBytes) {
  const text = decodeCatalogText(catalogBytes);
  const candidates = [];
  let root;
  let catalog;
  try {
    catalog = JSON.parse(text, function reviver(key, value, context) {
      if (key === '') {
        root = value;
        return value;
      }
      if (key === 'sequence') {
        candidates.push({ holder: this, source: context?.source, value });
      }
      return value;
    });
  } catch (error) {
    throw new SignatureError(ERROR_CODES.INVALID_CATALOG, '目录不是合法 JSON', {
      reason: error instanceof Error ? error.message : String(error),
    });
  }
  if (catalog === null || typeof catalog !== 'object' || Array.isArray(catalog)) {
    throw new SignatureError(ERROR_CODES.INVALID_CATALOG, '目录顶层必须是 JSON 对象');
  }
  // 只取根对象自己的 sequence：嵌套对象里的同名字段不在本契约的读取范围内。
  const own = candidates.filter((candidate) => candidate.holder === root);
  if (own.length === 0) {
    throw new SignatureError(ERROR_CODES.INVALID_SEQUENCE, '目录缺少 sequence', { reason: 'missing' });
  }
  if (own.length > 1) {
    // JSON.parse 会合并同名键，这里仍保留兜底：出现两个根级 sequence 说明解析器行为与
    // 契约假设不符，宁可拒绝也不要随便挑一个。
    throw new SignatureError(ERROR_CODES.INVALID_SEQUENCE, '目录含多个 sequence', { reason: 'duplicate' });
  }
  const [entry] = own;
  if (typeof entry.value !== 'number') {
    throw new SignatureError(ERROR_CODES.INVALID_SEQUENCE, 'catalog.sequence 必须是数字', {
      reason: 'not-number',
      source: entry.source,
    });
  }
  if (!Number.isInteger(entry.value)) {
    throw new SignatureError(ERROR_CODES.INVALID_SEQUENCE, 'catalog.sequence 必须是整数', {
      reason: 'not-integer',
      source: entry.source,
    });
  }
  if (!Number.isSafeInteger(entry.value)) {
    throw new SignatureError(ERROR_CODES.INVALID_SEQUENCE, 'catalog.sequence 超出安全整数范围', {
      reason: 'unsafe',
      source: entry.source,
    });
  }
  if (typeof entry.source !== 'string') {
    // 运行时没有提供 context.source（例如旧 Node）时不能假装校验过词法，直接失败关闭。
    throw new SignatureError(ERROR_CODES.INVALID_SEQUENCE, '无法读取 sequence 的原始词法', {
      reason: 'source-unavailable',
    });
  }
  if (!SEQUENCE_TOKEN_PATTERN.test(entry.source)) {
    throw new SignatureError(ERROR_CODES.INVALID_SEQUENCE, 'catalog.sequence 必须是规范十进制正整数', {
      reason: 'non-canonical',
      source: entry.source,
    });
  }
  const sequence = entry.value;
  assertSequence(sequence, ERROR_CODES.INVALID_SEQUENCE, 'catalog.sequence');
  return { catalog, sequence };
}

/**
 * 签名目录字节并产出完整签名文件。
 *
 * 为什么签名前要解析目录：trusted comment 的序号来自显式参数，目录自身也声明序号。
 * 只信参数而比较数值，会让 "sequence": 8.0 在 Node 里等于 8 并通过，Rust 的 u64 却拒绝，
 * 形成“签得出来、客户端装不上”的坏快照。这里复用验签侧的 parseCatalogSequence，确保
 * 序列化、签名和宿主验证只认同一种规范十进制词法。
 *
 * 签名后立即用公钥自检，是为了在发布前就拦住 DER 前缀、KeyObject 类型或换行拼装错误；
 * 一旦把无效快照推到固定入口，回读校验只能事后发现，恢复成本更高。
 */
export function signCatalog(catalogBytes, privateKey, options = {}) {
  const bytes = normalizeCatalogBytes(catalogBytes);
  const key = assertPrivateKey(privateKey);
  const sequence = assertSequence(options.sequence, ERROR_CODES.INVALID_INPUT, 'sequence');
  const untrustedComment = assertComment(
    options.untrustedComment ?? DEFAULT_UNTRUSTED_COMMENT,
    ERROR_CODES.INVALID_INPUT,
    'untrustedComment',
  );
  const { sequence: catalogSequence } = parseCatalogSequence(bytes);
  if (catalogSequence !== sequence) {
    throw new SignatureError(ERROR_CODES.SEQUENCE_MISMATCH, '传入序号与目录序号不一致', {
      trustedSequence: sequence,
      catalogSequence,
    });
  }
  const publicKeyBytes = exportPublicKeyBytes(createPublicKey(key));
  const keyId = deriveKeyId(publicKeyBytes);
  const trustedComment = buildTrustedComment(sequence);
  const signature = signDetached(null, bytes, key);
  if (signature.length !== SIGNATURE_BYTES) {
    throw new SignatureError(ERROR_CODES.INVALID_SIGNATURE, 'Ed25519 签名字节数异常');
  }
  const globalSignature = signDetached(null, globalSignatureMessage(signature, trustedComment), key);
  const signatureText = encodeSignatureFile({
    keyId,
    signature,
    trustedComment,
    globalSignature,
    untrustedComment,
  });
  verifyCore({
    catalogBytes: bytes,
    parsed: parseSignatureFile(signatureText),
    publicKey: publicKeyBytes,
    expectedKeyId: keyId,
  });
  return Object.freeze({
    signatureText,
    digest: createHash('sha256').update(bytes).digest('hex'),
    sequence,
    trustedComment,
    keyId,
    keyIdHex: formatKeyId(keyId),
    untrustedComment,
  });
}

/**
 * 用宿主预信任的单把公钥验证目录快照。返回解析后的目录与摘要，宿主不必二次解析。
 * 验证顺序固定为：签名文件格式 → key id → 目录字节 → trusted comment → 序号词法 → 一致性。
 * 目录序号必须写成规范十进制正整数（8.0、8e0 拒绝），与 Rust serde_json 的 u64 读取一致。
 * 这里不做单调性判断，单调性需要持久状态，由 acceptCatalogSnapshot 负责。
 */
export function verifyCatalogSignature({ catalogBytes, signatureText, publicKey }) {
  const bytes = normalizeCatalogBytes(catalogBytes);
  let publicKeyBytes;
  let keyId;
  if (publicKey instanceof Uint8Array) {
    publicKeyBytes = copyBytes(publicKey, 'publicKey');
    if (publicKeyBytes.length !== PUBLIC_KEY_BYTES) {
      throw new SignatureError(ERROR_CODES.INVALID_PUBLIC_KEY, `公钥必须是 ${PUBLIC_KEY_BYTES} 字节`);
    }
    keyId = deriveKeyId(publicKeyBytes);
  } else {
    const parsedKey = parsePublicKey(publicKey);
    publicKeyBytes = parsedKey.publicKey;
    keyId = parsedKey.keyId;
  }
  const parsed = parseSignatureFile(signatureText);
  verifyCore({ catalogBytes: bytes, parsed, publicKey: publicKeyBytes, expectedKeyId: keyId });
  const sequence = readTrustedSequence(parsed.trustedComment);
  const { catalog, sequence: catalogSequence } = parseCatalogSequence(bytes);
  if (catalogSequence !== sequence) {
    throw new SignatureError(ERROR_CODES.SEQUENCE_MISMATCH, 'trusted comment 序号与目录序号不一致', {
      trustedSequence: sequence,
      catalogSequence,
    });
  }
  return Object.freeze({
    catalog,
    sequence,
    digest: createHash('sha256').update(bytes).digest('hex'),
    keyId: parsed.keyId,
    keyIdHex: parsed.keyIdHex,
    trustedComment: parsed.trustedComment,
    untrustedComment: parsed.untrustedComment,
  });
}

/**
 * 构建宿主预信任密钥环。为什么信任表不来自目录本身：让目录携带“自己的公钥”等于取消签名，
 * 信任只能随宿主版本发布（或由独立的、已签名的撤销清单更新）。这里强调三点：
 * - active：唯一可用于新序号的键；
 * - retired：只接受不超过 acceptedUpToSequence 的历史快照，用于平滑轮换；
 * - revoked：任何序号都拒绝，即使签名有效，因为私钥可能已泄露。
 * key id 一律由公钥派生，调用方传入的 id 只能用于核对，不能覆盖。
 */
export function createKeyRing(entries) {
  if (!Array.isArray(entries) || entries.length === 0) {
    throw new SignatureError(ERROR_CODES.INVALID_KEYRING, '密钥环必须是非空数组');
  }
  const seen = new Set();
  const normalized = entries.map((entry, index) => {
    if (entry === null || typeof entry !== 'object') {
      throw new SignatureError(ERROR_CODES.INVALID_KEYRING, `密钥环第 ${index} 项不是对象`);
    }
    const publicKey = entry.publicKey instanceof Uint8Array
      ? copyBytes(entry.publicKey, `keys[${index}].publicKey`)
      : parsePublicKey(entry.publicKey).publicKey;
    if (publicKey.length !== PUBLIC_KEY_BYTES) {
      throw new SignatureError(ERROR_CODES.INVALID_KEYRING, `密钥环第 ${index} 项公钥长度错误`);
    }
    const keyId = deriveKeyId(publicKey);
    const keyIdHex = formatKeyId(keyId);
    if (seen.has(keyIdHex)) {
      throw new SignatureError(ERROR_CODES.INVALID_KEYRING, `密钥环存在重复 key id ${keyIdHex}`);
    }
    seen.add(keyIdHex);
    if (entry.keyId !== undefined) {
      const declared = String(entry.keyId).toUpperCase();
      if (declared !== keyIdHex) {
        throw new SignatureError(ERROR_CODES.INVALID_KEYRING, `密钥环第 ${index} 项 key id 与公钥不符`, {
          declared,
          derived: keyIdHex,
        });
      }
    }
    const status = entry.status;
    if (status !== 'active' && status !== 'retired' && status !== 'revoked') {
      throw new SignatureError(ERROR_CODES.INVALID_KEYRING, `密钥环第 ${index} 项 status 非法`, { status });
    }
    let acceptedUpToSequence = null;
    if (status === 'retired') {
      // 退休键必须有明确的上界；无上界等于永久可用，会让轮换失去意义。
      if (entry.acceptedUpToSequence === undefined) {
        throw new SignatureError(ERROR_CODES.INVALID_KEYRING, 'retired 键必须声明 acceptedUpToSequence');
      }
      acceptedUpToSequence = assertSequence(
        entry.acceptedUpToSequence,
        ERROR_CODES.INVALID_KEYRING,
        `keys[${index}].acceptedUpToSequence`,
      );
    } else if (entry.acceptedUpToSequence !== undefined) {
      // active/revoked 带上界会让“什么时候失效”出现两种解释，直接拒绝配置错误。
      throw new SignatureError(ERROR_CODES.INVALID_KEYRING, '只有 retired 键可以声明 acceptedUpToSequence');
    }
    return Object.freeze({
      publicKey,
      keyId,
      keyIdHex,
      status,
      acceptedUpToSequence,
      untrustedComment: entry.untrustedComment ?? null,
    });
  });
  const byId = new Map(normalized.map((entry) => [entry.keyIdHex, entry]));
  const ring = {
    entries: Object.freeze(normalized),
    /** 按 key id 查键；未知键直接拒绝，避免用“最相近的键”尝试验签。 */
    find(keyId) {
      const hex = keyId instanceof Uint8Array ? formatKeyId(keyId) : String(keyId).toUpperCase();
      const entry = byId.get(hex);
      if (!entry) {
        throw new SignatureError(ERROR_CODES.UNKNOWN_KEY, '签名使用的 key id 不在预信任集合中', { keyId: hex });
      }
      return entry;
    },
    /** 在验签通过后按状态和序号判定该键是否仍可用于这份快照。 */
    assertUsable(entry, sequence) {
      if (entry.status === 'revoked') {
        throw new SignatureError(ERROR_CODES.REVOKED_KEY, '签名密钥已撤销', { keyId: entry.keyIdHex });
      }
      if (entry.status === 'retired' && sequence > entry.acceptedUpToSequence) {
        throw new SignatureError(ERROR_CODES.RETIRED_KEY, '签名密钥已轮换，不能再签新序号', {
          keyId: entry.keyIdHex,
          acceptedUpToSequence: entry.acceptedUpToSequence,
          sequence,
        });
      }
      return entry;
    },
  };
  return Object.freeze(ring);
}

/**
 * 校验宿主保存的“最后有效快照”状态。两个字段缺失或类型错误一律视为损坏：
 * 单调性判断宁可失败并进入恢复流程，也不能把损坏状态当成“首次安装”而接受回退目录。
 * 额外字段被忽略，方便宿主在不改契约的前提下附带诊断信息。
 */
function normalizeState(state) {
  if (state === null || state === undefined) {
    return null;
  }
  if (typeof state !== 'object' || Array.isArray(state)) {
    throw new SignatureError(ERROR_CODES.INVALID_STATE, '状态必须是对象或 null');
  }
  assertSequence(state.lastSequence, ERROR_CODES.INVALID_STATE, 'state.lastSequence');
  if (typeof state.lastDigest !== 'string' || !DIGEST_PATTERN.test(state.lastDigest)) {
    throw new SignatureError(ERROR_CODES.INVALID_STATE, 'state.lastDigest 必须是小写 SHA-256 十六进制');
  }
  return Object.freeze({ lastSequence: state.lastSequence, lastDigest: state.lastDigest });
}

/**
 * 宿主侧接受一份目录快照：验签、查信任、读序号、与已保存状态比较。
 * 为什么把 idempotent 单独返回：条件 GET、断网重试和重复回读都会遇到“同序同字节”，
 * 这属于成功而不是“目录未变”的错误；宿主只需刷新展示，不写新状态。
 * 同序不同字节则必然是发布事故或替换攻击，必须拒绝并保留原快照。
 */
export function acceptCatalogSnapshot({ catalogBytes, signatureText, keyRing, state = null }) {
  if (
    !keyRing ||
    typeof keyRing.find !== 'function' ||
    typeof keyRing.assertUsable !== 'function' ||
    !Array.isArray(keyRing.entries)
  ) {
    throw new SignatureError(ERROR_CODES.INVALID_KEYRING, '需要 createKeyRing 生成的密钥环');
  }
  const previous = normalizeState(state);
  const bytes = normalizeCatalogBytes(catalogBytes);
  const parsed = parseSignatureFile(signatureText);
  // 先用 key id 选键，才能在未知/撤销键上尽早失败，不必为其执行椭圆曲线验签。
  const entry = keyRing.find(parsed.keyId);
  verifyCore({ catalogBytes: bytes, parsed, publicKey: entry.publicKey, expectedKeyId: entry.keyId });
  const sequence = readTrustedSequence(parsed.trustedComment);
  keyRing.assertUsable(entry, sequence);
  const { catalog, sequence: catalogSequence } = parseCatalogSequence(bytes);
  if (catalogSequence !== sequence) {
    throw new SignatureError(ERROR_CODES.SEQUENCE_MISMATCH, 'trusted comment 序号与目录序号不一致', {
      trustedSequence: sequence,
      catalogSequence,
    });
  }
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (previous !== null) {
    if (sequence < previous.lastSequence) {
      throw new SignatureError(ERROR_CODES.SEQUENCE_ROLLBACK, '目录序号低于已保存序号', {
        sequence,
        lastSequence: previous.lastSequence,
      });
    }
    if (sequence === previous.lastSequence) {
      if (digest !== previous.lastDigest) {
        throw new SignatureError(ERROR_CODES.SEQUENCE_CONFLICT, '同序号出现不同目录字节', {
          sequence,
          lastDigest: previous.lastDigest,
          digest,
        });
      }
      return Object.freeze({
        accepted: true,
        idempotent: true,
        sequence,
        digest,
        keyId: entry.keyId,
        keyIdHex: entry.keyIdHex,
        trustedComment: parsed.trustedComment,
        catalog,
        nextState: previous,
      });
    }
  }
  return Object.freeze({
    accepted: true,
    idempotent: false,
    sequence,
    digest,
    keyId: entry.keyId,
    keyIdHex: entry.keyIdHex,
    trustedComment: parsed.trustedComment,
    catalog,
    nextState: Object.freeze({ lastSequence: sequence, lastDigest: digest }),
  });
}
