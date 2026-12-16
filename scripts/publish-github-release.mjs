// @author kongweiguang

import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { GITHUB_RELEASE_HOSTS, fetchWithRedirects } from './artifact.mjs';
import { buildCatalogWithAssets } from './catalog.mjs';
import { MarketError } from './errors.mjs';
import { loadKeyring, loadSigningKey } from './keys.mjs';
import { acceptCatalogSnapshot, digestCatalog, signCatalog } from './signature.mjs';
import { FIXED_CATALOG, FIXED_SIGNATURE, createReadbackClient, verifyCatalogWithKeyring } from './site.mjs';

const REPOSITORY = 'kongweiguang/runba-market';
const FIXED = 'catalog-v1';
const FILES = [FIXED_CATALOG, FIXED_SIGNATURE];

/** 只传参数数组，不经过 shell。错误只报告操作和退出码，避免打印含临时下载凭据的响应。 */
function runGh(...args) {
  try {
    return execFileSync('gh', args, { encoding: 'utf8', stdio: 'pipe', timeout: 120_000 });
  } catch (error) {
    throw new MarketError('GITHUB_FAILED', `gh ${args.slice(0, 3).join(' ')} 执行失败 (${error.status ?? error.code})`);
  }
}

/** 分页读取全部 Release。只有成功返回的空列表才代表没有历史，断网或鉴权失败不能重置序号。 */
function listCatalogReleases(gh) {
  const pages = gh('api', `repos/${REPOSITORY}/releases?per_page=100`, '--paginate', '--jq',
    'map(select(.tag_name | test("^catalog-v1(-[0-9]+)?$")) | {tag_name, draft, immutable}) | @json');
  const tags = new Set();
  for (const line of pages.trim().split('\n')) {
    for (const { tag_name: tag, draft, immutable } of JSON.parse(line)) {
      if (draft || tags.has(tag) || (tag === FIXED && immutable)) {
        throw new MarketError('RELEASE_CONFLICT', `${tag} 为草稿、重复或固定入口已锁定，请核对 Release`);
      }
      tags.add(tag);
    }
  }
  return tags;
}

/** 每次下载都使用全新目录，缺一个资产也会在读取时失败，不能混用上一次的文件。 */
function downloadPair(gh, tag, dir) {
  mkdirSync(dir);
  gh('release', 'download', tag, '--repo', REPOSITORY, '--dir', dir,
    '--pattern', FIXED_CATALOG, '--pattern', FIXED_SIGNATURE);
}

/** 固定入口与快照必须连签名文件都逐字节相同，不能只比较目录中的序号。 */
function assertSamePair(expected, actual) {
  for (const file of FILES) {
    if (!readFileSync(join(expected, file)).equals(readFileSync(join(actual, file)))) {
      throw new MarketError('SEQUENCE_CONFLICT', `${file} 与已验证的 Release 字节不一致，拒绝替换`);
    }
  }
}

/** 固定入口是本次发布的信任基线，除签名和 SDK 结构外还要执行撤销及旧键序号上限检查。 */
function readBaseline(siteDir, keyring) {
  const dir = join(siteDir, 'previous');
  if (!existsSync(dir)) return null;
  const previous = verifyCatalogWithKeyring({
    catalogBytes: readFileSync(join(dir, FIXED_CATALOG)),
    signatureText: readFileSync(join(dir, FIXED_SIGNATURE), 'utf8'),
    keyring,
    code: 'FIXED_ENTRY_CORRUPT',
  });
  keyring.ring.assertUsable(previous.entry, previous.sequence);
  return previous;
}

/** 不持有私钥。对照不可变快照核实固定入口，再用已验签历史校验每份登记及其真实包。 */
export async function prepareRelease({ root, siteDir, gh = runGh, fetchImpl = fetch }) {
  const keyring = loadKeyring(root, { required: true });
  mkdirSync(siteDir);
  const tags = listCatalogReleases(gh);
  const baseline = join(siteDir, 'previous');
  if (tags.delete(FIXED)) downloadPair(gh, FIXED, baseline);
  const previous = readBaseline(siteDir, keyring);
  const sequence = (previous?.sequence ?? 0) + 1;
  // 允许上次发布恰好中断在快照与固定入口之间。后续只能复用完全相同的两份字节。
  const pending = `${FIXED}-${sequence}`;
  const resume = tags.delete(pending);
  if (tags.size !== sequence - 1 || !Number.isSafeInteger(sequence)) {
    throw new MarketError('SEQUENCE_CONFLICT', '固定入口与已发布快照数量不符或序号越界');
  }
  for (let n = 1; n < sequence; n += 1) {
    if (!tags.has(`${FIXED}-${n}`)) throw new MarketError('SEQUENCE_GAP', `缺少快照 ${FIXED}-${n}`);
  }
  if (previous) {
    const snapshot = join(siteDir, 'previous-snapshot');
    downloadPair(gh, `${FIXED}-${previous.sequence}`, snapshot);
    assertSamePair(baseline, snapshot);
  }
  if (resume) downloadPair(gh, pending, join(siteDir, 'pending'));
  const built = await buildCatalogWithAssets({
    root, sequence, previousCatalog: previous?.catalog ?? null,
    allowedAssetHosts: GITHUB_RELEASE_HOSTS, fetchImpl,
  });
  writeFileSync(join(siteDir, FIXED_CATALOG), built.catalogBytes, { flag: 'wx' });
  return { sequence, versions: built.verifiedCount, sha256: digestCatalog(built.catalogBytes) };
}

/** 签名和上传分别在独立进程执行，每次都要从原始字节验证公钥、签名和精确的下一序号。 */
function verifyCandidate(siteDir, keyring, previous, signatureText) {
  const catalogBytes = readFileSync(join(siteDir, FIXED_CATALOG));
  const state = previous ? { lastSequence: previous.sequence, lastDigest: previous.digest } : null;
  const accepted = acceptCatalogSnapshot({ catalogBytes, signatureText, keyRing: keyring.ring, state });
  if (accepted.sequence !== (previous?.sequence ?? 0) + 1) {
    throw new MarketError('SEQUENCE_CONFLICT', '目录必须比已发布基线前进一个序号');
  }
  return { sequence: accepted.sequence, catalogBytes, signatureText, state, keyring };
}

/** 先对照准备步骤独立传递的摘要，再用内存私钥签名。该步骤不访问网络、不启动 gh。 */
export function signRelease({ root, siteDir, sha256, env = process.env }) {
  const bytes = readFileSync(join(siteDir, FIXED_CATALOG));
  if (digestCatalog(bytes) !== sha256) {
    throw new MarketError('CATALOG_CHANGED', '待签目录与准备步骤校验的 SHA-256 不符');
  }
  const keyring = loadKeyring(root, { required: true });
  const previous = readBaseline(siteDir, keyring);
  const sequence = (previous?.sequence ?? 0) + 1;
  const signingKey = loadSigningKey({ keyring, env });
  const signed = signCatalog(bytes, signingKey.privateKey, { sequence });
  verifyCandidate(siteDir, keyring, previous, signed.signatureText);
  writeFileSync(join(siteDir, FIXED_SIGNATURE), signed.signatureText, { flag: 'wx' });
  return { sequence, digest: signed.digest, keyId: signed.keyIdHex };
}

/** GitHub 的公开链接会跳转到 CDN。只重试只读请求，缓存旧字节或短暂 404 均不得触发重复上传。 */
async function verifyPublicRelease(tag, candidate, fetchImpl, wait) {
  const readback = createReadbackClient({
    baseUrl: `https://github.com/${REPOSITORY}/releases/download/${tag}/`,
    fetchImpl: (url, init) => fetchWithRedirects(url, init, { fetchImpl }),
  });
  for (let attempt = 0; ; attempt += 1) {
    try {
      await readback.verifyCatalog({
        catalogPath: FIXED_CATALOG, signaturePath: FIXED_SIGNATURE,
        expectedCatalogBytes: candidate.catalogBytes, expectedSignatureText: candidate.signatureText,
        keyring: candidate.keyring, state: candidate.state,
      });
      return;
    } catch (error) {
      if (error.code !== 'READBACK_FAILED' || attempt >= 5) throw error;
      await wait(1000 * 2 ** attempt);
    }
  }
}

/** 快照仅创建或回读。更新固定入口前再检查远端是否变化，降低两次上传之间的并发风险。 */
export async function publishRelease({ root, siteDir, sha, gh = runGh, fetchImpl = fetch, wait = delay }) {
  const keyring = loadKeyring(root, { required: true });
  const previous = readBaseline(siteDir, keyring);
  const candidate = verifyCandidate(siteDir, keyring, previous, readFileSync(join(siteDir, FIXED_SIGNATURE), 'utf8'));
  const snapshot = `${FIXED}-${candidate.sequence}`;
  const files = FILES.map((name) => join(siteDir, name));
  const create = (tag) => gh('release', 'create', tag, '--repo', REPOSITORY, '--target', sha,
    '--latest=false', '--title', tag, '--notes', 'Runba signed plugin catalog', ...files);
  const pending = join(siteDir, 'pending');
  if (existsSync(pending)) assertSamePair(siteDir, pending);
  else create(snapshot);
  await verifyPublicRelease(snapshot, candidate, fetchImpl, wait);
  if (previous) {
    const live = join(siteDir, 'live');
    downloadPair(gh, FIXED, live);
    assertSamePair(join(siteDir, 'previous'), live);
    gh('release', 'upload', FIXED, '--repo', REPOSITORY, '--clobber', ...files);
  } else {
    create(FIXED);
  }
  await verifyPublicRelease(FIXED, candidate, fetchImpl, wait);
  return { sequence: candidate.sequence, snapshot, verified: FIXED };
}

/** 临时目录由 GitHub-hosted runner 按任务隔离和清理，避免使用工作树里的预览或持久站点。 */
async function main(stage) {
  const { GITHUB_REPOSITORY, GITHUB_SHA, RUNNER_TEMP } = process.env;
  if (GITHUB_REPOSITORY !== REPOSITORY || !RUNNER_TEMP || !/^[0-9a-f]{40}$/u.test(GITHUB_SHA)) {
    throw new MarketError('PUBLISH_CONFIG_INVALID', '缺少目标仓库的 GitHub Actions 运行环境');
  }
  const options = { root: resolve(import.meta.dirname, '..'), siteDir: join(RUNNER_TEMP, 'runba-catalog-v1'), sha: GITHUB_SHA };
  if (stage === 'prepare') {
    const result = await prepareRelease(options);
    appendFileSync(process.env.GITHUB_OUTPUT, `sha256=${result.sha256}\n`);
    return result;
  }
  if (stage === 'sign') return signRelease({ ...options, sha256: process.env.RUNBA_MARKET_CATALOG_SHA256 });
  if (stage === 'publish') return publishRelease(options);
  throw new MarketError('CLI_INVALID', '需要 prepare、sign 或 publish');
}

if (import.meta.main) {
  try {
    console.log(process.argv[2], await main(process.argv[2]));
  } catch (error) {
    console.error(`[${error.code ?? 'UNEXPECTED'}] ${error.message}`);
    process.exitCode = 1;
  }
}
