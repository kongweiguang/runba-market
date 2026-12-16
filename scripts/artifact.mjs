// @author kongweiguang

import { createHash } from 'node:crypto';
import { lstatSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { checkRelativePath, checkUrl } from '../../runba/sdk/src/index.ts';
import { MarketError } from './errors.mjs';
import { MAX_ARCHIVE_BYTES, readRunbaArchive } from './zip.mjs';

/** 正式远程下载只允许 HTTPS 公网主机；loopback-test 仅供测试显式启用，CLI 不使用。 */
export const ASSET_POLICIES = Object.freeze({
  PRODUCTION: 'production',
  LOOPBACK_TEST: 'loopback-test',
});

const MAX_REDIRECTS = 3;
const DEFAULT_TIMEOUT_MS = 30000;

/**
 * 读取本地隔离目录中的登记资产。
 * 为什么单独做路径约束：assetPath 来自登记文件，若允许绝对路径、反斜杠或符号链接
 * 逃逸，校验器会变成任意文件读取入口；这里把真实路径限制在隔离根目录内并拒绝符号链接。
 */
export function readLocalAsset(assetDir, assetPath, { expectedSize } = {}) {
  if (typeof assetDir !== 'string' || assetDir.length === 0) {
    throw new MarketError('ASSET_SOURCE_MISSING', '未配置本地隔离资产目录');
  }
  if (typeof assetPath !== 'string' || assetPath.length === 0) {
    throw new MarketError('ASSET_PATH_UNSAFE', 'assetPath 必须是非空字符串');
  }
  const pathReason = checkRelativePath(assetPath, 'asset');
  if (pathReason !== undefined) {
    throw new MarketError('ASSET_PATH_UNSAFE', `assetPath 非法：${pathReason}`);
  }
  if (!Number.isSafeInteger(expectedSize) || expectedSize < 1 || expectedSize > MAX_ARCHIVE_BYTES) {
    throw new MarketError('ASSET_SIZE_MISMATCH', '登记 size 超出允许范围');
  }
  let rootReal;
  try {
    rootReal = realpathSync(assetDir);
  } catch (error) {
    throw new MarketError('ASSET_SOURCE_MISSING', `本地隔离资产目录不存在：${assetDir}`, {
      reason: error instanceof Error ? error.message : String(error),
    });
  }
  if (!statSync(rootReal).isDirectory()) {
    throw new MarketError('ASSET_SOURCE_MISSING', `本地资产路径不是目录：${assetDir}`);
  }
  const candidate = resolve(rootReal, ...assetPath.split('/'));
  if (!isInside(rootReal, candidate)) {
    throw new MarketError('ASSET_PATH_UNSAFE', `assetPath 逃逸隔离目录：${assetPath}`);
  }
  let linkInfo;
  try {
    linkInfo = lstatSync(candidate);
  } catch (error) {
    throw new MarketError('ASSET_SOURCE_MISSING', `找不到本地登记资产：${assetPath}`, {
      reason: error instanceof Error ? error.message : String(error),
    });
  }
  if (linkInfo.isSymbolicLink()) {
    throw new MarketError('ASSET_PATH_UNSAFE', `assetPath 不得是符号链接：${assetPath}`);
  }
  let realFile;
  try {
    realFile = realpathSync(candidate);
  } catch (error) {
    throw new MarketError('ASSET_SOURCE_MISSING', `无法解析本地登记资产：${assetPath}`, {
      reason: error instanceof Error ? error.message : String(error),
    });
  }
  if (!isInside(rootReal, realFile)) {
    throw new MarketError('ASSET_PATH_UNSAFE', `assetPath 真实路径逃逸隔离目录：${assetPath}`);
  }
  const info = statSync(realFile);
  if (!info.isFile()) throw new MarketError('ASSET_SOURCE_MISSING', `登记资产不是普通文件：${assetPath}`);
  if (info.size !== expectedSize) {
    throw new MarketError('ASSET_SIZE_MISMATCH', `登记资产大小不符：${assetPath}`, {
      expected: expectedSize,
      actual: info.size,
    });
  }
  if (info.size > MAX_ARCHIVE_BYTES) {
    throw new MarketError('ASSET_SIZE_MISMATCH', `登记资产超过上限：${assetPath}`);
  }
  return readFileSync(realFile);
}

/** 判断子路径是否位于隔离根目录内；使用 path.relative 避免 Windows 大小写和分隔符误判。 */
function isInside(root, candidate) {
  const rel = relative(root, candidate);
  return rel.length > 0 && !rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel);
}

/**
 * 校验远程资产地址是否满足受限下载策略。
 * 正式模式复用 SDK 的 download URL 规则（HTTPS、无凭据/端口/片段、公网主机、.runba 后缀），
 * 再要求主机在显式允许清单内；测试模式仅允许 127.0.0.1 loopback HTTP，防止误用为生产后门。
 */
export function validateRemoteAssetUrl(value, { policy = ASSET_POLICIES.PRODUCTION, allowedHosts = [] } = {}) {
  if (typeof value !== 'string' || value.length === 0) {
    throw new MarketError('ASSET_URL_FORBIDDEN', 'assetUrl 必须是非空字符串');
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new MarketError('ASSET_URL_FORBIDDEN', 'assetUrl 无法解析');
  }
  if (policy === ASSET_POLICIES.PRODUCTION) {
    const reason = checkUrl(value, 'download');
    if (reason !== undefined) throw new MarketError('ASSET_URL_FORBIDDEN', `正式远程资产地址不允许：${reason}`);
  } else if (policy === ASSET_POLICIES.LOOPBACK_TEST) {
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.hostname !== '127.0.0.1') {
      throw new MarketError('ASSET_URL_FORBIDDEN', 'loopback-test 只允许 http(s)://127.0.0.1 的资产地址');
    }
    if (url.username.length > 0 || url.password.length > 0 || url.hash.length > 0) {
      throw new MarketError('ASSET_URL_FORBIDDEN', '资产地址不得包含凭据或片段');
    }
    if (!url.pathname.endsWith('.runba')) {
      throw new MarketError('ASSET_URL_FORBIDDEN', '资产地址路径必须以 .runba 结尾');
    }
  } else {
    throw new MarketError('ASSET_URL_FORBIDDEN', `未知资产下载策略 ${String(policy)}`);
  }
  if (!Array.isArray(allowedHosts) || allowedHosts.length === 0) {
    throw new MarketError('ASSET_POLICY_REQUIRED', '远程下载必须配置显式允许主机清单');
  }
  const host = url.hostname.toLowerCase();
  const allowed = allowedHosts.map((item) => (typeof item === 'string' ? item.toLowerCase() : ''));
  if (!allowed.includes(host)) {
    throw new MarketError('ASSET_URL_FORBIDDEN', `远程资产主机不在允许清单内：${host}`);
  }
  return url;
}

/** GitHub 公开下载入口与它实际使用的两个 Release CDN，禁止后缀通配。 */
export const GITHUB_RELEASE_HOSTS = Object.freeze([
  'github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com',
]);

/**
 * 登记 URL 仍须以 .runba 结尾。只有 GitHub Release 跳到专用 CDN 时才接受无后缀的对象路径。
 * 目录回读也走这段逻辑，沿用调用方的超时和无缓存选项，不向 CDN 转发任何凭据。
 */
export async function fetchWithRedirects(url, init, {
  fetchImpl = fetch,
  allowedHosts = GITHUB_RELEASE_HOSTS,
  maxRedirects = MAX_REDIRECTS,
  validateOtherRedirect,
} = {}) {
  const githubRelease = /^https:\/\/github\.com\/[^/]+\/[^/]+\/releases\/download\//u.test(url);
  let current = url;
  for (let redirect = 0; ; redirect += 1) {
    const response = await fetchImpl(current, { ...init, redirect: 'manual' });
    if (![301, 302, 303, 307, 308].includes(response.status)) return response;
    const location = response.headers.get('location');
    await cancelBody(response);
    if (!location) throw new MarketError('ASSET_DOWNLOAD_FAILED', '远程下载重定向缺少 Location');
    if (redirect >= maxRedirects) throw new MarketError('ASSET_DOWNLOAD_FAILED', '远程下载重定向次数超过上限');
    let next;
    try {
      next = new URL(location, current);
    } catch {
      throw new MarketError('ASSET_DOWNLOAD_FAILED', '远程下载重定向地址非法');
    }
    const cdn = githubRelease && GITHUB_RELEASE_HOSTS.includes(next.hostname) && next.hostname !== 'github.com';
    if (cdn) {
      if (!allowedHosts.some((host) => host.toLowerCase() === next.hostname)
        || !next.pathname.startsWith('/github-production-release-asset/')
        || next.hash || checkUrl(location, 'catalog-page') !== undefined) {
        throw new MarketError('ASSET_URL_FORBIDDEN', 'GitHub Release CDN 地址不符合下载策略');
      }
    } else if (validateOtherRedirect) {
      validateOtherRedirect(next.href);
    } else {
      throw new MarketError('ASSET_URL_FORBIDDEN', '目录回读只允许跳转到 GitHub Release CDN');
    }
    current = next.href;
  }
}

/**
 * 受限远程下载登记资产：逐跳校验重定向、超时、大小上限并流式读取。
 * 为什么不直接 fetch().arrayBuffer()：不受限响应可能在到达内存后才超限，重定向也可能
 * 把 HTTPS 降级到私网；手动处理 3xx 并对每一跳重新执行地址策略，才能保证校验边界。
 */
export async function downloadAsset(url, options = {}) {
  const {
    policy = ASSET_POLICIES.PRODUCTION,
    allowedHosts = [],
    expectedSize,
    fetchImpl = fetch,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxRedirects = MAX_REDIRECTS,
  } = options;
  if (!Number.isSafeInteger(expectedSize) || expectedSize < 1 || expectedSize > MAX_ARCHIVE_BYTES) {
    throw new MarketError('ASSET_SIZE_MISMATCH', '登记 size 超出允许范围');
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw new MarketError('ASSET_DOWNLOAD_FAILED', '下载超时配置非法');
  validateRemoteAssetUrl(url, { policy, allowedHosts });
  let response;
  try {
    response = await fetchWithRedirects(url, {
      method: 'GET',
      signal: AbortSignal.timeout(timeoutMs),
      headers: { accept: 'application/octet-stream' },
    }, {
      fetchImpl, allowedHosts, maxRedirects,
      validateOtherRedirect: (target) => validateRemoteAssetUrl(target, { policy, allowedHosts }),
    });
  } catch (error) {
    if (error instanceof MarketError) throw error;
    throw downloadFailure(error, url);
  }
  if (response.status !== 200) {
    await cancelBody(response);
    throw new MarketError('ASSET_DOWNLOAD_FAILED', `远程资产返回 HTTP ${response.status}`);
  }
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null && /^[0-9]+$/u.test(contentLength)) {
    const declared = Number(contentLength);
    if (Number.isSafeInteger(declared) && declared > expectedSize) {
      await cancelBody(response);
      throw new MarketError('ASSET_SIZE_MISMATCH', '远程资产 Content-Length 超过登记大小', { expected: expectedSize, declared });
    }
  }
  const chunks = [];
  let total = 0;
  if (!response.body) throw new MarketError('ASSET_DOWNLOAD_FAILED', '远程资产响应缺少正文');
  const reader = response.body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > expectedSize) {
        await reader.cancel().catch(() => {});
        throw new MarketError('ASSET_SIZE_MISMATCH', '远程资产正文超过登记大小', { expected: expectedSize });
      }
      chunks.push(Buffer.from(value));
    }
  } catch (error) {
    await reader.cancel().catch(() => {});
    if (error instanceof MarketError) throw error;
    throw downloadFailure(error, url);
  }
  const bytes = Buffer.concat(chunks, total);
  if (bytes.length !== expectedSize) {
    throw new MarketError('ASSET_SIZE_MISMATCH', '远程资产大小与登记不一致', {
      expected: expectedSize,
      actual: bytes.length,
    });
  }
  return bytes;
}

/** 取消未读取的响应体，避免连接池因重定向或错误响应泄漏。 */
async function cancelBody(response) {
  try {
    await response.body?.cancel();
  } catch {
    // 取消失败不改变主错误码，底层连接会由运行时回收。
  }
}

/** 把 fetch/abort 错误归为稳定下载错误码，并区分超时以便调用方重试。 */
function downloadFailure(error, url) {
  const name = error instanceof Error ? error.name : '';
  if (name === 'TimeoutError' || name === 'AbortError') {
    return new MarketError('ASSET_DOWNLOAD_FAILED', `远程资产下载超时：${safeUrl(url)}`);
  }
  return new MarketError('ASSET_DOWNLOAD_FAILED', `远程资产下载失败：${safeUrl(url)}`, {
    reason: error instanceof Error ? error.message : String(error),
  });
}

/** 错误诊断只保留 origin + pathname，不把查询串里可能存在的令牌写入日志。 */
function safeUrl(value) {
  try {
    const url = new URL(value);
    return `${url.origin}${url.pathname}`;
  } catch {
    return '<invalid-url>';
  }
}

/**
 * 校验某个登记版本对应的资产：来源读取 → 大小/摘要 → ZIP/清单 → 返回解析后的清单。
 * 本地与远程只在字节获取阶段不同，后续摘要与归档校验共用同一路径，避免两种来源
 * 产出不同信任结论。
 */
export async function verifyRegisteredArtifact({ plugin, version, root, options = {} }) {
  if (!plugin || typeof plugin.id !== 'string') throw new MarketError('REGISTRY_INVALID', '插件登记缺少 id');
  if (!version || typeof version.version !== 'string') throw new MarketError('REGISTRY_INVALID', '版本登记缺少 version');
  let bytes;
  if (version.assetPath !== undefined) {
    const assetDir = options.assetDir ? resolve(options.assetDir) : join(root, '_dl');
    bytes = readLocalAsset(assetDir, version.assetPath, { expectedSize: version.size });
  } else if (version.assetUrl !== undefined) {
    bytes = await downloadAsset(version.assetUrl, {
      policy: options.assetPolicy ?? ASSET_POLICIES.PRODUCTION,
      allowedHosts: options.allowedAssetHosts ?? [],
      expectedSize: version.size,
      fetchImpl: options.fetchImpl,
      timeoutMs: options.timeoutMs,
    });
  } else {
    throw new MarketError('REGISTRY_INVALID', `${plugin.id}@${version.version} 必须声明 assetPath 或 assetUrl`);
  }
  const actualHash = createHash('sha256').update(bytes).digest('hex');
  if (actualHash !== version.sha256) {
    throw new MarketError('ASSET_HASH_MISMATCH', `${plugin.id}@${version.version} 资产 SHA-256 不符`, {
      expected: version.sha256,
      actual: actualHash,
    });
  }
  const archive = readRunbaArchive(bytes, { source: `${plugin.id}@${version.version}` });
  return { manifest: archive.manifest, archiveSize: bytes.length, sha256: actualHash };
}
