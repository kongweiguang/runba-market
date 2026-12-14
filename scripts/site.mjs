// @author kongweiguang

import { randomBytes } from 'node:crypto';
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeSync,
} from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { checkUrl as sdkCheckUrl, validateCatalog } from '../../runba/sdk/src/index.ts';
import { ASSET_POLICIES } from './artifact.mjs';
import { MarketError, wrapMarketError } from './errors.mjs';
import {
  SIGNATURE_FILE_NAME,
  acceptCatalogSnapshot,
  parseSignatureFile,
  verifyCatalogSignature,
} from './signature.mjs';

export const FIXED_CATALOG = 'catalog.json';
export const FIXED_SIGNATURE = SIGNATURE_FILE_NAME;
export const SNAPSHOT_ROOT = 'snapshots';
const SNAPSHOT_CATALOG = 'catalog.json';
const MAX_CATALOG_READBACK = 32 * 1024 * 1024;
const MAX_SIGNATURE_READBACK = 16 * 1024;
const READBACK_TIMEOUT_MS = 10000;

const utf8Strict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * 原子写入单个文件：先写同目录临时文件并 fsync，再 rename 覆盖目标。
 * 为什么不在原文件上直接写：进程中断或磁盘写满会留下半截固定入口或签名，
 * 临时文件 + 同目录 rename 能让读者要么看到旧完整文件，要么看到新完整文件。
 */
export function writeFileAtomic(targetPath, data) {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tempPath = `${targetPath}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`;
  let fd;
  try {
    fd = openSync(tempPath, 'wx');
    writeSync(fd, Buffer.isBuffer(data) ? data : Buffer.from(data));
    fsyncSync(fd);
    closeSync(fd);
    fd = undefined;
    renameSync(tempPath, targetPath);
  } catch (error) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // 关闭失败不能覆盖原始写入错误。
      }
    }
    rmSync(tempPath, { force: true });
    throw error;
  }
}

/**
 * 解析路径的真实位置；对尚不存在的尾部路径只解析已存在的最近祖先，
 * 供 build 输出保护识别 symlink/junction，而不是只做词法字符串比较。
 */
export function canonicalPath(inputPath) {
  const absolute = resolve(inputPath);
  const missing = [];
  let current = absolute;
  for (;;) {
    try {
      const real = realpathSync(current);
      return missing.length === 0 ? real : resolve(real, ...missing.reverse());
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') return absolute;
      const parent = dirname(current);
      if (parent === current) return absolute;
      missing.push(basename(current));
      current = parent;
    }
  }
}

/** 规范化路径后判断 candidate 是否等于或位于 parent 内；Windows 下按大小写不敏感比较。 */
export function isPathSameOrInside(parent, candidate) {
  let parentPath = canonicalPath(parent);
  let candidatePath = canonicalPath(candidate);
  if (process.platform === 'win32') {
    parentPath = parentPath.toLowerCase();
    candidatePath = candidatePath.toLowerCase();
  }
  const rel = relative(parentPath, candidatePath);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
}

/**
 * 仅清理明确陈旧的快照暂存目录；/check 等只读路径不得调用。
 * 保留新鲜暂存目录避免破坏并发发布正在写入的 staging，删除前按 mtime 判断陈旧度。
 */
export function cleanupStaleSnapshotTemps(siteDir, { maxAgeMs = 24 * 60 * 60 * 1000, now = Date.now() } = {}) {
  const root = join(siteDir, SNAPSHOT_ROOT);
  if (!existsSync(root)) return 0;
  let removed = 0;
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.startsWith('.tmp-')) continue;
    let ageMs;
    try {
      ageMs = now - statSync(join(root, entry.name)).mtimeMs;
    } catch {
      continue;
    }
    if (!Number.isFinite(ageMs) || ageMs < maxAgeMs) continue;
    rmSync(join(root, entry.name), { recursive: true, force: true });
    removed += 1;
  }
  return removed;
}

/**
 * 原子发布不可变快照目录：目录内同时具备目录文件和分离签名，整目录 rename 到位。
 * 为什么用目录粒度而不是逐个文件写入：两步写入之间中断会产生“有目录无签名”的半快照；
 * 目录 rename 在支持的文件系统上是原子的，暂存目录不会被回读或误认为已发布快照。
 */
export function writeSnapshotAtomic(siteDir, sequence, catalogBytes, signatureText) {
  const root = join(siteDir, SNAPSHOT_ROOT);
  const target = join(root, String(sequence));
  const catalogPath = join(target, SNAPSHOT_CATALOG);
  const signaturePath = join(target, FIXED_SIGNATURE);
  if (existsSync(target)) {
    if (!existsSync(catalogPath) || !existsSync(signaturePath)) {
      throw new MarketError('SNAPSHOT_CORRUPT', `已存在的快照 ${sequence} 不完整，拒绝覆盖`);
    }
    const existingCatalog = readFileSync(catalogPath);
    const existingSignature = decodeStrictUtf8(readFileSync(signaturePath), `snapshots/${sequence}/${FIXED_SIGNATURE}`);
    if (existingCatalog.equals(catalogBytes) && existingSignature === signatureText) return 'existing';
    throw new MarketError('SEQUENCE_CONFLICT', `快照序号 ${sequence} 已存在且字节不同，禁止替换历史`, {
      sequence,
    });
  }
  mkdirSync(root, { recursive: true });
  const staging = join(root, `.tmp-${sequence}-${process.pid}-${randomBytes(6).toString('hex')}`);
  try {
    mkdirSync(staging);
    writeFileAtomic(join(staging, SNAPSHOT_CATALOG), catalogBytes);
    writeFileAtomic(join(staging, FIXED_SIGNATURE), Buffer.from(signatureText, 'utf8'));
    fsyncDirectory(staging);
    renameSync(staging, target);
    return 'written';
  } catch (error) {
    rmSync(staging, { recursive: true, force: true });
    throw error;
  }
}

/** 目录 fsync 在 Windows 上可能返回 EPERM/EISDIR，此时文件内容已写入，降级为忽略。 */
function fsyncDirectory(path) {
  let fd;
  try {
    fd = openSync(path, 'r');
    fsyncSync(fd);
  } catch {
    // Windows 目录句柄不支持 fsync，保留文件自身 fsync 的保证。
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // 忽略关闭错误。
      }
    }
  }
}

/** 严格 UTF-8 解码文本文件；非法编码按损坏快照处理而不是替换字符后继续验签。 */
function decodeStrictUtf8(bytes, label) {
  try {
    return utf8Strict.decode(bytes);
  } catch {
    throw new MarketError('SNAPSHOT_CORRUPT', `${label} 不是合法 UTF-8`);
  }
}

/**
 * 用公钥环验证一份已发布目录字节（不要求密钥当前可用）。
 * 为什么历史完整性检查不套用轮换状态：旧快照可能由已 retired 的键签发，仍需
 * 验证其字节未被篡改；是否允许客户端接受由 acceptCatalogSnapshot/当前状态决定。
 */
export function verifyCatalogWithKeyring({ catalogBytes, signatureText, keyring, code }) {
  let parsed;
  let entry;
  let verified;
  try {
    parsed = parseSignatureFile(signatureText);
    entry = keyring.ring.find(parsed.keyId);
    verified = verifyCatalogSignature({
      catalogBytes,
      signatureText,
      publicKey: entry.publicKey,
    });
  } catch (error) {
    throw new MarketError(code, `${code === 'SNAPSHOT_CORRUPT' ? '快照' : '固定入口'}验签失败：${error instanceof Error ? error.message : String(error)}`, {
      causeCode: error?.code,
    });
  }
  const catalogResult = validateCatalog(verified.catalog);
  if (!catalogResult.ok) {
    const issues = catalogResult.issues.map((issue) => `${issue.code}@${issue.path}: ${issue.message}`).join('; ');
    throw new MarketError(code, `目录结构校验失败：${issues}`);
  }
  return Object.freeze({
    catalog: catalogResult.value,
    catalogBytes: Buffer.from(catalogBytes),
    signatureText,
    sequence: verified.sequence,
    digest: verified.digest,
    keyIdHex: verified.keyIdHex,
    entry,
    parsedSignature: parsed,
  });
}

/** 读取必需文件并把底层错误归入调用方指定的稳定错误码。 */
function readRequiredFile(path, code, label) {
  try {
    return readFileSync(path);
  } catch (error) {
    throw new MarketError(code, `无法读取 ${label}：${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * 只读检查站点目录中的全部快照和固定入口。
 * 为什么检查所有快照而非只看最新：历史不可替换要求旧序号文件也必须可验签、序号
 * 连续且目录结构合法；任一历史快照损坏都应失败关闭，不能静默跳过。
 */
export function inspectSite(siteDir, { keyring }) {
  // 严格只读：忽略 `.tmp-*` 并行暂存，不删除、不创建任何文件。
  const root = join(siteDir, SNAPSHOT_ROOT);
  const snapshots = [];
  if (existsSync(root)) {
    const entries = readdirSync(root, { withFileTypes: true })
      .filter((entry) => !entry.name.startsWith('.tmp-'))
      .sort((left, right) => left.name.localeCompare(right.name));
    for (const entry of entries) {
      if (!entry.isDirectory() || !/^[1-9][0-9]*$/u.test(entry.name)) {
        throw new MarketError('SNAPSHOT_CORRUPT', `snapshots/ 含非法条目 ${entry.name}`);
      }
      if (!keyring) throw new MarketError('KEYRING_REQUIRED', '存在快照但缺少 keys/keyring.toml');
      const sequence = Number(entry.name);
      if (!Number.isSafeInteger(sequence)) throw new MarketError('SNAPSHOT_CORRUPT', `快照序号超出安全范围 ${entry.name}`);
      const dir = join(root, entry.name);
      const files = readdirSync(dir, { withFileTypes: true }).map((item) => item.name).sort();
      const expected = [SNAPSHOT_CATALOG, FIXED_SIGNATURE].sort();
      if (files.length !== expected.length || files.some((name, index) => name !== expected[index])) {
        throw new MarketError('SNAPSHOT_CORRUPT', `快照 ${sequence} 文件集合不完整或含多余文件`);
      }
      const catalogBytes = readRequiredFile(join(dir, SNAPSHOT_CATALOG), 'SNAPSHOT_CORRUPT', `snapshots/${sequence}/${SNAPSHOT_CATALOG}`);
      const signatureText = decodeStrictUtf8(
        readRequiredFile(join(dir, FIXED_SIGNATURE), 'SNAPSHOT_CORRUPT', `snapshots/${sequence}/${FIXED_SIGNATURE}`),
        `snapshots/${sequence}/${FIXED_SIGNATURE}`,
      );
      const verified = verifyCatalogWithKeyring({
        catalogBytes,
        signatureText,
        keyring,
        code: 'SNAPSHOT_CORRUPT',
      });
      if (verified.sequence !== sequence) {
        throw new MarketError('SNAPSHOT_CORRUPT', `快照目录序号 ${sequence} 与签名序号 ${verified.sequence} 不一致`);
      }
      snapshots.push(Object.freeze({ ...verified, directory: entry.name }));
    }
  }
  snapshots.sort((left, right) => left.sequence - right.sequence);
  for (let index = 0; index < snapshots.length; index += 1) {
    if (snapshots[index].sequence !== index + 1) {
      throw new MarketError('SNAPSHOT_CORRUPT', `快照序号必须从 1 连续递增，缺少或跳过了 ${index + 1}`);
    }
  }

  const catalogPath = join(siteDir, FIXED_CATALOG);
  const signaturePath = join(siteDir, FIXED_SIGNATURE);
  const hasCatalog = existsSync(catalogPath);
  const hasSignature = existsSync(signaturePath);
  let fixed = null;
  let fixedCorrupt = false;
  let fixedIssue = null;
  if (hasCatalog !== hasSignature) {
    fixedCorrupt = true;
    fixedIssue = '固定入口 catalog.json 与签名文件只存在一个';
  } else if (hasCatalog && hasSignature) {
    if (!keyring) throw new MarketError('KEYRING_REQUIRED', '存在固定入口但缺少 keys/keyring.toml');
    try {
      const catalogBytes = readFileSync(catalogPath);
      const signatureText = decodeStrictUtf8(readFileSync(signaturePath), FIXED_SIGNATURE);
      const verified = verifyCatalogWithKeyring({
        catalogBytes,
        signatureText,
        keyring,
        code: 'FIXED_ENTRY_CORRUPT',
      });
      fixed = Object.freeze({ ...verified });
    } catch (error) {
      fixedCorrupt = true;
      fixedIssue = error instanceof Error ? error.message : String(error);
    }
  }
  const latest = snapshots.length === 0 ? null : snapshots[snapshots.length - 1];
  if (fixed !== null && latest !== null) {
    if (fixed.sequence > latest.sequence) {
      throw new MarketError('SNAPSHOT_MISSING', `固定入口序号 ${fixed.sequence} 没有对应快照，拒绝回退或伪造`);
    }
    const sameSequence = snapshots.find((snapshot) => snapshot.sequence === fixed.sequence);
    if (sameSequence && (!sameSequence.catalogBytes.equals(fixed.catalogBytes) || sameSequence.signatureText !== fixed.signatureText)) {
      throw new MarketError('SEQUENCE_CONFLICT', `固定入口与快照 ${fixed.sequence} 字节冲突`);
    }
  }
  if (fixed !== null && latest === null) {
    throw new MarketError('SNAPSHOT_MISSING', `固定入口序号 ${fixed.sequence} 缺少不可变快照`);
  }
  return Object.freeze({
    snapshots: Object.freeze(snapshots),
    latest,
    fixed,
    fixedCorrupt,
    fixedIssue,
    fixedPresent: hasCatalog || hasSignature,
  });
}

/** 原子写入固定入口两文件；先写目录字节再写签名，调用方随后必须真实回读验证。 */
export function writeFixedEntryAtomic(siteDir, { catalogBytes, signatureText }) {
  writeFileAtomic(join(siteDir, FIXED_CATALOG), catalogBytes);
  writeFileAtomic(join(siteDir, FIXED_SIGNATURE), Buffer.from(signatureText, 'utf8'));
}

/**
 * 验证回读基础地址：正式模式只接受 SDK 认可的公网 HTTPS 地址；测试模式仅允许
 * 127.0.0.1 loopback HTTP，并由测试显式传入 policy，CLI 固定使用正式模式。
 */
export function validateReadbackBaseUrl(value, { policy = ASSET_POLICIES.PRODUCTION } = {}) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new MarketError('PUBLISH_CONFIG_REQUIRED', '缺少回读基础地址 RUNBA_MARKET_READBACK_URL');
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new MarketError('PUBLISH_CONFIG_INVALID', '回读基础地址无法解析');
  }
  if (url.username.length > 0 || url.password.length > 0 || url.search.length > 0 || url.hash.length > 0) {
    throw new MarketError('PUBLISH_CONFIG_INVALID', '回读基础地址不得包含凭据、查询串或片段');
  }
  if (policy === ASSET_POLICIES.PRODUCTION) {
    const reason = validateRemoteBaseUrl(value);
    if (reason !== undefined) throw new MarketError('PUBLISH_CONFIG_INVALID', `正式回读地址不合法：${reason}`);
  } else if (policy === ASSET_POLICIES.LOOPBACK_TEST) {
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.hostname !== '127.0.0.1') {
      throw new MarketError('PUBLISH_CONFIG_INVALID', 'loopback-test 只允许 127.0.0.1 回读地址');
    }
  } else {
    throw new MarketError('PUBLISH_CONFIG_INVALID', `未知回读策略 ${String(policy)}`);
  }
  const normalized = `${url.origin}${url.pathname.endsWith('/') ? url.pathname : `${url.pathname}/`}`;
  return normalized;
}

/** 核对正式回读基础地址是否为 SDK 认可的公网 HTTPS 目录页 URL。 */
function validateRemoteBaseUrl(value) {
  return sdkCheckUrl(value, 'catalog-page');
}

/**
 * 创建真实 HTTP 回读客户端。每次回读都重新发起 GET 且禁用缓存假设，读取后核对
 * 字节、分离签名、目录结构和单调性；网络失败或非 200 统一报 READBACK_FAILED。
 */
export function createReadbackClient({
  baseUrl,
  policy = ASSET_POLICIES.PRODUCTION,
  fetchImpl = fetch,
  timeoutMs = READBACK_TIMEOUT_MS,
}) {
  const normalizedBase = validateReadbackBaseUrl(baseUrl, { policy });
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new MarketError('PUBLISH_CONFIG_INVALID', '回读超时配置非法');
  }
  return Object.freeze({
    baseUrl: normalizedBase,
    /** 通过真实 HTTP GET 读取单个站点文件并流式限制大小，非 200/超时/断网统一报错。 */
    async fetchFile(relativePath, { maxBytes }) {
      const url = new URL(relativePath, normalizedBase).toString();
      let response;
      try {
        response = await fetchImpl(url, {
          method: 'GET',
          redirect: 'manual',
          cache: 'no-store',
          signal: AbortSignal.timeout(timeoutMs),
          headers: { accept: 'application/octet-stream' },
        });
      } catch (error) {
        const name = error instanceof Error ? error.name : '';
        const suffix = name === 'TimeoutError' || name === 'AbortError' ? '超时' : '网络错误';
        throw new MarketError('READBACK_FAILED', `回读 ${relativePath} ${suffix}`, {
          path: relativePath,
          reason: error instanceof Error ? error.message : String(error),
        });
      }
      if (response.status !== 200) {
        await cancelResponseBody(response);
        throw new MarketError('READBACK_FAILED', `回读 ${relativePath} 返回 HTTP ${response.status}`, { path: relativePath });
      }
      const contentLength = response.headers.get('content-length');
      if (contentLength !== null && /^[0-9]+$/u.test(contentLength)) {
        const declared = Number(contentLength);
        if (Number.isSafeInteger(declared) && declared > maxBytes) {
          await cancelResponseBody(response);
          throw new MarketError('READBACK_FAILED', `回读 ${relativePath} 超过大小上限`, { path: relativePath });
        }
      }
      const bytes = await readResponseLimited(response, maxBytes, relativePath);
      return bytes;
    },
    /** 回读目录与签名后重新验签、核对刚写入字节并复用 acceptCatalogSnapshot 的单调性规则。 */
    async verifyCatalog({ catalogPath, signaturePath, expectedCatalogBytes, expectedSignatureText, keyring, state = null }) {
      const catalogBytes = await this.fetchFile(catalogPath, { maxBytes: MAX_CATALOG_READBACK });
      const signatureBytes = await this.fetchFile(signaturePath, { maxBytes: MAX_SIGNATURE_READBACK });
      let signatureText;
      try {
        signatureText = decodeStrictUtf8(signatureBytes, signaturePath);
      } catch {
        throw new MarketError('READBACK_FAILED', `回读 ${signaturePath} 不是合法 UTF-8`, { path: signaturePath });
      }
      if (expectedCatalogBytes && !catalogBytes.equals(expectedCatalogBytes)) {
        throw new MarketError('READBACK_FAILED', `回读 ${catalogPath} 字节与刚写入内容不一致`, { path: catalogPath });
      }
      if (expectedSignatureText !== undefined && signatureText !== expectedSignatureText) {
        throw new MarketError('READBACK_FAILED', `回读 ${signaturePath} 文本与刚写入内容不一致`, { path: signaturePath });
      }
      let accepted;
      try {
        accepted = acceptCatalogSnapshot({
          catalogBytes,
          signatureText,
          keyRing: keyring.ring,
          state,
        });
      } catch (error) {
        throw wrapMarketError(error, 'READBACK_FAILED', `回读 ${catalogPath} 验签或单调性校验失败`);
      }
      const result = validateCatalog(accepted.catalog);
      if (!result.ok) {
        const issues = result.issues.map((issue) => `${issue.code}@${issue.path}: ${issue.message}`).join('; ');
        throw new MarketError('READBACK_FAILED', `回读目录结构校验失败：${issues}`);
      }
      return Object.freeze({
        sequence: accepted.sequence,
        digest: accepted.digest,
        idempotent: accepted.idempotent,
        catalog: result.value,
        nextState: accepted.nextState,
      });
    },
  });
}

/** 取消未读完的回读响应体，避免错误路径占用连接。 */
async function cancelResponseBody(response) {
  try {
    await response.body?.cancel();
  } catch {
    // 取消失败不改变主错误。
  }
}

/** 流式读取回读响应并限制上限，防止远端错误行为耗尽内存。 */
async function readResponseLimited(response, maxBytes, label) {
  if (!response.body) throw new MarketError('READBACK_FAILED', `回读 ${label} 响应缺少正文`, { path: label });
  const reader = response.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new MarketError('READBACK_FAILED', `回读 ${label} 正文超过大小上限`, { path: label });
      }
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    if (error instanceof MarketError) throw error;
    throw new MarketError('READBACK_FAILED', `回读 ${label} 读取失败：${error instanceof Error ? error.message : String(error)}`, {
      path: label,
    });
  }
  return Buffer.concat(chunks, total);
}
