// @author kongweiguang

import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ASSET_POLICIES } from './artifact.mjs';
import { assertReadmeUpToDate, buildCatalogWithAssets, updateReadme } from './catalog.mjs';
import { MarketError } from './errors.mjs';
import { loadKeyring } from './keys.mjs';
import { loadProductionConfig, publishRelease, resolveAssetDir, resolveSiteDir } from './publish.mjs';
import { assertHistoryImmutableRegistration, loadRegistry } from './registry.mjs';
import { inspectSite, isPathSameOrInside } from './site.mjs';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
const TEXT_EXTENSIONS = new Set(['.md', '.mjs', '.toml', '.yml', '.yaml', '.json']);
const SKIP_DIRS = new Set(['.git', 'node_modules', '_site', '_dl', 'tmp', '.dev-data']);

/** 解析极简命令行；只接受声明的已知参数，拼写错误直接失败而不是静默忽略。 */
function parseArgs(argv) {
  const [command = '', ...rest] = argv;
  const options = {};
  for (let index = 0; index < rest.length; index += 1) {
    const token = rest[index];
    if (token === '--help' || token === '-h') {
      options.help = true;
      continue;
    }
    if (!token.startsWith('--')) {
      throw new MarketError('CLI_INVALID', `无法识别的参数 ${token}`);
    }
    const name = token.slice(2);
    if (!['root', 'out', 'asset-dir', 'asset-hosts', 'sequence'].includes(name)) {
      throw new MarketError('CLI_INVALID', `未知参数 ${token}`);
    }
    const value = rest[index + 1];
    if (value === undefined || value.startsWith('--')) throw new MarketError('CLI_INVALID', `参数 ${token} 缺少值`);
    options[name] = value;
    index += 1;
  }
  return { command, options };
}

/** 递归检查仓库手写文本恰好一个结尾换行；避免末尾空行在不同编辑器间反复出现。 */
function checkTrailingNewlines(root) {
  const failures = [];
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        visit(join(dir, entry.name));
        continue;
      }
      if (!entry.isFile()) continue;
      const ext = extname(entry.name);
      if (!TEXT_EXTENSIONS.has(ext) && entry.name !== '.gitignore' && entry.name !== '.gitattributes') continue;
      const path = join(dir, entry.name);
      const text = readFileSync(path, 'utf8');
      if (!text.endsWith('\n')) {
        failures.push(`${path}: 缺少结尾换行`);
        continue;
      }
      const lines = text.split('\n');
      lines.pop();
      if (lines.length > 1 && lines[lines.length - 1].trim() === '') {
        failures.push(`${path}: 末尾存在多余空行`);
      }
    }
  };
  visit(root);
  if (failures.length > 0) {
    throw new MarketError('TRAILING_NEWLINE', `文本结尾换行检查失败：${failures.join('；')}`);
  }
}

/** 检查命令：静态校验登记/分类/README，并对统一解析出的站点目录做只读验签与历史核对。 */
async function runCheck(options) {
  const root = options.root ? resolve(options.root) : REPO_ROOT;
  checkTrailingNewlines(root);
  const registry = loadRegistry(root);
  assertReadmeUpToDate(root, registry);
  const siteDir = resolveSiteDir(root, process.env);
  const keyring = loadKeyring(root, { required: false });
  const inspected = inspectSite(siteDir, { keyring });
  const hasSite = inspected.snapshots.length > 0 || inspected.fixedPresent || inspected.fixedCorrupt;
  let snapshots = 0;
  let sequence = null;
  if (hasSite) {
    if (keyring === null) throw new MarketError('KEYRING_REQUIRED', '站点存在已发布内容但缺少 keys/keyring.toml');
    if (inspected.fixed === null || inspected.fixedCorrupt) {
      throw new MarketError('PUBLIC_SITE_INVALID', `固定入口损坏或不完整：${inspected.fixedIssue ?? '缺失'}`);
    }
    if (inspected.latest === null) throw new MarketError('PUBLIC_SITE_INVALID', '站点含固定入口但缺少快照');
    if (inspected.fixed.sequence !== inspected.latest.sequence
      || !inspected.fixed.catalogBytes.equals(inspected.latest.catalogBytes)
      || inspected.fixed.signatureText !== inspected.latest.signatureText) {
      throw new MarketError('PUBLIC_SITE_INVALID', '固定入口未指向最新不可变快照');
    }
    try {
      keyring.ring.assertUsable(inspected.fixed.entry, inspected.fixed.sequence);
    } catch (error) {
      throw new MarketError('PUBLIC_SITE_INVALID', `固定入口签名密钥当前不可用：${error instanceof Error ? error.message : String(error)}`);
    }
    assertHistoryImmutableRegistration(inspected.fixed.catalog, registry.plugins);
    snapshots = inspected.snapshots.length;
    sequence = inspected.fixed.sequence;
  }
  return { categories: registry.categories.list.length, plugins: registry.plugins.length, snapshots, sequence };
}

/** 构建命令：校验全部登记资产，基于统一站点目录核对历史，生成未签名预览并刷新 README。 */
async function runBuild(options) {
  const root = options.root ? resolve(options.root) : REPO_ROOT;
  const siteDir = resolveSiteDir(root, process.env);
  const keyring = loadKeyring(root, { required: false });
  const inspected = inspectSite(siteDir, { keyring });
  const hasSite = inspected.snapshots.length > 0 || inspected.fixedPresent || inspected.fixedCorrupt;
  let previousCatalog = null;
  let sequence = 1;
  if (hasSite) {
    if (keyring === null) throw new MarketError('KEYRING_REQUIRED', '站点存在已发布内容但缺少 keys/keyring.toml');
    if (inspected.fixed === null || inspected.fixedCorrupt || inspected.latest === null) {
      throw new MarketError('PUBLIC_SITE_INVALID', '站点固定入口不完整，拒绝基于损坏状态构建');
    }
    if (inspected.fixed.sequence !== inspected.latest.sequence
      || !inspected.fixed.catalogBytes.equals(inspected.latest.catalogBytes)
      || inspected.fixed.signatureText !== inspected.latest.signatureText) {
      throw new MarketError('PUBLIC_SITE_INVALID', '固定入口未指向最新快照');
    }
    try {
      keyring.ring.assertUsable(inspected.fixed.entry, inspected.fixed.sequence);
    } catch (error) {
      throw new MarketError('PUBLIC_SITE_INVALID', `固定入口签名密钥当前不可用：${error instanceof Error ? error.message : String(error)}`);
    }
    previousCatalog = inspected.fixed.catalog;
    sequence = inspected.fixed.sequence + 1;
  }
  const allowedAssetHosts = (options['asset-hosts'] ?? process.env.RUNBA_MARKET_ASSET_HOSTS ?? '')
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  const assetDir = options['asset-dir'] ? resolve(root, options['asset-dir']) : resolveAssetDir(root, process.env);
  const built = await buildCatalogWithAssets({
    root,
    sequence,
    previousCatalog,
    assetDir,
    assetPolicy: ASSET_POLICIES.PRODUCTION,
    allowedAssetHosts,
  });
  const outDir = options.out ? resolve(options.out) : join(root, '_site');
  if (isPathSameOrInside(siteDir, outDir) || isPathSameOrInside(outDir, siteDir)) {
    throw new MarketError('PUBLISH_CONFIG_INVALID', 'build 预览不得写入或包含配置的生产站点目录，请使用发布命令签名发布');
  }
  mkdirSync(outDir, { recursive: true });
  const outPath = join(outDir, 'catalog.json');
  writeFileFile(outPath, built.catalogBytes);
  updateReadme(root, built.registry);
  return {
    plugins: built.registry.plugins.length,
    versions: built.verifiedCount,
    sequence,
    out: outPath,
  };
}

/** 写未签名构建预览，自动创建输出目录；正式发布不得复用此路径直写 public。 */
function writeFileFile(path, bytes) {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, bytes);
}

/** 发布命令：只加载生产配置并调用发布流水线；缺少正式密钥或回读地址时明确拒绝。 */
async function runPublish(options) {
  const root = options.root ? resolve(options.root) : REPO_ROOT;
  const config = loadProductionConfig({ root, env: process.env });
  let requestedSequence;
  if (options.sequence !== undefined) {
    if (!/^[1-9][0-9]*$/u.test(options.sequence)) throw new MarketError('SEQUENCE_INVALID', '--sequence 必须是正整数');
    requestedSequence = Number(options.sequence);
  }
  return publishRelease({
    root,
    ...config,
    requestedSequence,
  });
}

/** 输出命令帮助；不读取任何密钥或站点配置。 */
function usage() {
  return [
    '用法：node scripts/runba-market.mjs <command> [options]',
    '  check   [--root <dir>]                         静态检查与配置站点验签（RUNBA_MARKET_SITE_DIR）',
    '  build   [--root <dir>] [--out <dir>] [--asset-dir <dir>] [--asset-hosts a,b]',
    '                                                 校验资产、刷新 README、输出未签名预览（拒绝重叠站点）',
    '  publish [--root <dir>] [--sequence <n>]        使用生产环境变量签名、发布与回读（缺配置拒绝）',
  ].join('\n');
}

/** CLI 入口：按命令分发并把稳定错误码打印到 stderr，密钥不会进入输出。 */
async function main() {
  const { command, options } = parseArgs(process.argv.slice(2));
  if (command === '--help' || command === '-h' || options.help || command === 'help') {
    console.log(usage());
    return;
  }
  if (command === 'check') {
    const result = await runCheck(options);
    console.log(`check ok: categories=${result.categories} plugins=${result.plugins} snapshots=${result.snapshots}${result.sequence === null ? '' : ` sequence=${result.sequence}`}`);
    return;
  }
  if (command === 'build') {
    const result = await runBuild(options);
    console.log(`build ok: plugins=${result.plugins} versions=${result.versions} sequence=${result.sequence} out=${result.out}`);
    return;
  }
  if (command === 'publish') {
    const result = await runPublish(options);
    console.log(`publish ok: changed=${result.changed} newSnapshot=${result.newSnapshot} repaired=${result.repaired} sequence=${result.sequence} digest=${result.digest} key=${result.keyIdHex}`);
    return;
  }
  throw new MarketError('CLI_INVALID', command.length === 0 ? '缺少命令' : `未知命令 ${command}`);
}

main().catch((error) => {
  const code = typeof error?.code === 'string' ? error.code : 'UNEXPECTED';
  const message = error instanceof Error ? error.message : String(error);
  console.error(`[${code}] ${message}`);
  process.exitCode = 1;
});
