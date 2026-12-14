// @author kongweiguang

import { createPrivateKey, createPublicKey } from 'node:crypto';
import { existsSync, lstatSync, readFileSync, realpathSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { checkRelativePath } from '../../runba/sdk/src/index.ts';
import { MarketError } from './errors.mjs';
import {
  createKeyRing,
  deriveKeyId,
  formatKeyId,
  parsePublicKey,
} from './signature.mjs';
import { parseToml } from './toml.mjs';

const KEYRING_KEYS = new Set(['schemaVersion', 'keys']);
const KEY_ENTRY_KEYS = new Set(['publicKeyFile', 'status', 'keyId', 'acceptedUpToSequence']);
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/**
 * 加载发布公钥环（仓库只存公钥，私钥来自发布环境）。
 * 为什么只接受 keys/keyring.toml 显式登记的公钥：验证方不能信任目录自带公钥；
 * 文件缺失时返回 null 由生产命令明确拒绝，不生成占位公钥或回退测试密钥。
 */
export function loadKeyring(root, { required = false } = {}) {
  const keyringPath = join(root, 'keys', 'keyring.toml');
  if (!existsSync(keyringPath)) {
    if (required) throw new MarketError('KEYRING_REQUIRED', '缺少 keys/keyring.toml 发布公钥环');
    return null;
  }
  const parsed = parseToml(readFileSync(keyringPath, 'utf8'), { source: 'keys/keyring.toml' });
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new MarketError('KEYRING_INVALID', 'keys/keyring.toml 顶层必须是表');
  }
  for (const key of Object.keys(parsed)) {
    if (!KEYRING_KEYS.has(key)) throw new MarketError('KEYRING_INVALID', `keys/keyring.toml 未知字段 ${key}`);
  }
  if (parsed.schemaVersion !== 1) throw new MarketError('KEYRING_INVALID', 'keys/keyring.toml schemaVersion 必须为 1');
  if (!Array.isArray(parsed.keys) || parsed.keys.length === 0) {
    throw new MarketError('KEYRING_INVALID', 'keys/keyring.toml 至少需要一个密钥条目');
  }
  const keysDir = join(root, 'keys');
  let keysReal;
  try {
    keysReal = realpathSync(keysDir);
  } catch {
    throw new MarketError('KEYRING_INVALID', 'keys/ 目录不存在');
  }
  const entries = [];
  const files = new Map();
  parsed.keys.forEach((raw, index) => {
    const path = `keys/keyring.toml.keys[${index}]`;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) {
      throw new MarketError('KEYRING_INVALID', `${path} 必须是表`);
    }
    for (const key of Object.keys(raw)) {
      if (!KEY_ENTRY_KEYS.has(key)) throw new MarketError('KEYRING_INVALID', `${path}.${key} 未知字段`);
    }
    const publicKeyFile = raw.publicKeyFile;
    if (typeof publicKeyFile !== 'string' || publicKeyFile.length === 0) {
      throw new MarketError('KEYRING_INVALID', `${path}.publicKeyFile 必须是非空字符串`);
    }
    const reason = checkRelativePath(publicKeyFile, 'asset');
    if (reason !== undefined) throw new MarketError('KEYRING_INVALID', `${path}.publicKeyFile 非法：${reason}`);
    const candidate = resolve(keysReal, ...publicKeyFile.split('/'));
    const rel = relative(keysReal, candidate);
    if (rel.length === 0 || rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel)) {
      throw new MarketError('KEYRING_INVALID', `${path}.publicKeyFile 逃逸 keys/ 目录`);
    }
    let info;
    try {
      info = lstatSync(candidate);
    } catch {
      throw new MarketError('KEYRING_INVALID', `${path}.publicKeyFile 不存在：${publicKeyFile}`);
    }
    if (info.isSymbolicLink() || !info.isFile()) {
      throw new MarketError('KEYRING_INVALID', `${path}.publicKeyFile 必须是普通文件`);
    }
    const realFile = realpathSync(candidate);
    if (!isInside(keysReal, realFile)) {
      throw new MarketError('KEYRING_INVALID', `${path}.publicKeyFile 真实路径逃逸 keys/ 目录`);
    }
    const text = readFileSync(realFile, 'utf8');
    if (text.includes('PRIVATE KEY')) {
      throw new MarketError('KEYRING_INVALID', `${path}.publicKeyFile 包含私钥材料，正式私钥不得入库`);
    }
    const parsedKey = parsePublicKey(text);
    if (raw.keyId !== undefined) {
      const declared = typeof raw.keyId === 'string' ? raw.keyId.toUpperCase() : '';
      if (declared !== formatKeyId(parsedKey.keyId)) {
        throw new MarketError('KEYRING_INVALID', `${path}.keyId 与公钥派生值不符`);
      }
    }
    entries.push({
      publicKey: text,
      status: raw.status,
      ...(raw.keyId === undefined ? {} : { keyId: raw.keyId }),
      ...(raw.acceptedUpToSequence === undefined ? {} : { acceptedUpToSequence: raw.acceptedUpToSequence }),
    });
    files.set(formatKeyId(parsedKey.keyId), publicKeyFile);
  });
  const ring = createKeyRing(entries);
  for (const entry of ring.entries) {
    if (!files.has(entry.keyIdHex)) {
      throw new MarketError('KEYRING_INVALID', `无法追踪公钥文件 ${entry.keyIdHex}`);
    }
  }
  return Object.freeze({ ring, files, source: 'keys/keyring.toml' });
}

/** 用 path.relative 判断公钥文件是否仍在 keys/ 目录内，兼容 Windows 路径分隔符。 */
function isInside(root, candidate) {
  const rel = relative(root, candidate);
  return rel.length > 0 && !rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel);
}

/**
 * 从发布环境读取私钥并与公钥环中的 active 键核对。
 * 为什么只读环境变量：正式私钥不得进入仓库或默认文件路径；缺失时立即失败，
 * 避免 CI 意外改用测试密钥、生成无法被宿主验证的目录。错误与返回值都不包含私钥文本。
 */
export function loadSigningKey({ keyring, env = process.env }) {
  if (!keyring || !keyring.ring) throw new MarketError('KEYRING_REQUIRED', '发布前需要有效的 keys/keyring.toml');
  const pem = env.RUNBA_MARKET_PRIVATE_KEY_PEM;
  if (typeof pem !== 'string' || pem.trim().length === 0) {
    throw new MarketError('PRIVATE_KEY_REQUIRED', '生产发布需要环境变量 RUNBA_MARKET_PRIVATE_KEY_PEM，缺少正式私钥时拒绝');
  }
  let privateKey;
  try {
    privateKey = createPrivateKey(pem);
  } catch {
    // 解析错误不拼接底层内容，避免错误日志意外反射私钥片段。
    throw new MarketError('PRIVATE_KEY_INVALID', '环境变量中的私钥无法解析');
  }
  if (privateKey.type !== 'private' || privateKey.asymmetricKeyType !== 'ed25519') {
    throw new MarketError('PRIVATE_KEY_INVALID', 'RUNBA_MARKET_PRIVATE_KEY_PEM 必须是 Ed25519 PKCS#8 私钥');
  }
  let spki;
  try {
    spki = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  } catch {
    throw new MarketError('PRIVATE_KEY_INVALID', '无法从私钥导出公钥');
  }
  if (spki.length !== ED25519_SPKI_PREFIX.length + 32 || !spki.subarray(0, ED25519_SPKI_PREFIX.length).equals(ED25519_SPKI_PREFIX)) {
    throw new MarketError('PRIVATE_KEY_INVALID', '私钥导出的公钥不是标准 Ed25519 SPKI');
  }
  const publicKey = Buffer.from(spki.subarray(ED25519_SPKI_PREFIX.length));
  const keyId = deriveKeyId(publicKey);
  const keyIdHex = formatKeyId(keyId);
  let entry;
  try {
    entry = keyring.ring.find(keyId);
  } catch {
    throw new MarketError('KEY_NOT_ACTIVE', `私钥对应的公钥 ${keyIdHex} 未在发布公钥环登记`);
  }
  if (!entry.publicKey.equals(publicKey)) {
    throw new MarketError('KEY_NOT_ACTIVE', '私钥与公钥环中同 key id 的公钥不一致');
  }
  if (entry.status !== 'active') {
    throw new MarketError('KEY_NOT_ACTIVE', `签名密钥 ${keyIdHex} 状态为 ${entry.status}，只有 active 键可签新快照`);
  }
  return Object.freeze({ privateKey, publicKey, keyId, keyIdHex, entry });
}
