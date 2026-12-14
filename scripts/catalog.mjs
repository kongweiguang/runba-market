// @author kongweiguang

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { validateCatalog, validateCatalogVersionManifest } from '../../runba/sdk/src/index.ts';
import { ASSET_POLICIES, verifyRegisteredArtifact } from './artifact.mjs';
import { MarketError } from './errors.mjs';
import { assertHistoryImmutableCatalog, loadRegistry } from './registry.mjs';

/** README 生成区标记；只替换这一区，其他手写内容保持不变。 */
export const README_START = '<!-- catalog:start -->';
export const README_END = '<!-- catalog:end -->';

/**
 * 把登记插件与已验证清单合成为目录对象和确定字节。
 * 为什么版本字段从清单读取：API、宿主下限、运行时、平台和权限必须与包内清单一致；
 * 从清单取值再调用 SDK validateCatalogVersionManifest 核对，避免 TOML 手写值与包漂移。
 * JSON 使用固定两空格缩进和单个结尾 LF，签名覆盖这里的原始字节，后续不再重排。
 */
export function buildCatalogDocument({ registry, artifacts, sequence }) {
  const plugins = registry.plugins.map((plugin) => {
    const versions = plugin.versions.map((registered) => {
      const key = `${plugin.id}@${registered.version}`;
      const verified = artifacts.get(key);
      if (!verified) throw new MarketError('REGISTRY_INVALID', `缺少已校验资产 ${key}`);
      const manifest = verified.manifest;
      const version = {
        version: registered.version,
        apiVersion: manifest.apiVersion,
        minHostVersion: manifest.minHostVersion,
        platforms: catalogPlatforms(manifest),
        runtime: manifest.runtime,
        download: {
          url: registered.downloadUrl,
          size: registered.size,
          sha256: registered.sha256,
        },
        permissions: [...manifest.permissions].sort(),
        publishedAt: registered.publishedAt,
        ...(registered.yanked ? { yanked: true } : {}),
      };
      const correlation = validateCatalogVersionManifest({ id: plugin.id }, version, manifest);
      if (!correlation.ok) {
        const issues = correlation.issues.map((issue) => `${issue.code}@${issue.path}: ${issue.message}`).join('; ');
        throw new MarketError('CATALOG_INVALID', `${key} 清单与目录不一致：${issues}`);
      }
      return version;
    });
    return {
      id: plugin.id,
      name: plugin.name,
      summary: plugin.summary,
      ...(plugin.localized === undefined ? {} : { localized: plugin.localized }),
      publisher: plugin.publisher,
      categories: plugin.categories,
      ...(plugin.repository === undefined ? {} : { repository: plugin.repository }),
      ...(plugin.docs === undefined ? {} : { docs: plugin.docs }),
      icon: plugin.icon,
      versions,
    };
  });
  const catalog = { schemaVersion: 1, sequence, plugins };
  const catalogBytes = Buffer.from(`${JSON.stringify(catalog, null, 2)}\n`, 'utf8');
  const parsed = JSON.parse(catalogBytes.toString('utf8'));
  const result = validateCatalog(parsed);
  if (!result.ok) {
    const issues = result.issues.map((issue) => `${issue.code}@${issue.path}: ${issue.message}`).join('; ');
    throw new MarketError('CATALOG_INVALID', `目录校验失败：${issues}`);
  }
  return { catalog: result.value, catalogBytes };
}

/** 纯脚本与 TSX 跨平台，目录统一使用 any；声明式 action 保留清单的平台集合。 */
function catalogPlatforms(manifest) {
  if (manifest.runtime === 'script' || manifest.runtime === 'nsh') return ['any'];
  const order = ['windows', 'macos', 'linux'];
  return order.filter((platform) => manifest.platforms.includes(platform));
}

/**
 * 校验全部登记资产并生成目录。
 * 为什么按版本逐个校验后才生成：目录里的 size/sha256 必须来自真实包，而清单字段
 * 必须与目录交叉一致；任何版本缺失、摘要不符或清单不合法都会让整个快照拒绝发布。
 */
export async function buildCatalogWithAssets({
  root,
  sequence,
  previousCatalog = null,
  assetDir,
  assetPolicy = ASSET_POLICIES.PRODUCTION,
  allowedAssetHosts = [],
  fetchImpl,
  timeoutMs,
}) {
  const registry = loadRegistry(root, { previousCatalog, assetPolicy });
  const artifacts = new Map();
  for (const plugin of registry.plugins) {
    for (const version of plugin.versions) {
      const verified = await verifyRegisteredArtifact({
        plugin,
        version,
        root,
        options: { assetDir, assetPolicy, allowedAssetHosts, fetchImpl, timeoutMs },
      });
      artifacts.set(`${plugin.id}@${version.version}`, verified);
    }
  }
  const document = buildCatalogDocument({ registry, artifacts, sequence });
  if (previousCatalog !== null) assertHistoryImmutableCatalog(previousCatalog, document.catalog);
  return Object.freeze({ registry, ...document, artifacts, verifiedCount: artifacts.size });
}

/**
 * 生成 README 收录表文本。为什么表格只从登记元数据生成：无需读取资产也能在
 * check 阶段发现 README 漂移；版本顺序、分类名称和空态都由同一函数决定，避免手工维护两份。
 */
export function renderReadmeSection(registry) {
  if (registry.plugins.length === 0) {
    return `${README_START}\n暂无已登记插件。\n${README_END}`;
  }
  const lines = [
    README_START,
    '| 插件 ID | 名称 | 发布者 | 分类 | 版本 |',
    '| --- | --- | --- | --- | --- |',
  ];
  for (const plugin of registry.plugins) {
    const categoryText = plugin.categories
      .map((id) => {
        const category = registry.categories.byId.get(id);
        return `${id}（${category.name}）`;
      })
      .join('、');
    const versionText = plugin.versions
      .map((version) => `\`${version.version}\`${version.yanked ? '（已下架）' : ''}`)
      .join('、');
    lines.push(
      `| \`${plugin.id}\` | ${escapeCell(plugin.name)} | ${escapeCell(plugin.publisher.name)} | ${escapeCell(categoryText)} | ${versionText} |`,
    );
  }
  lines.push(README_END);
  return lines.join('\n');
}

/** Markdown 表格单元格转义：竖线和换行会破坏表格结构，其他字符保持原样便于阅读。 */
function escapeCell(value) {
  return String(value).replaceAll('\\', '\\\\').replaceAll('|', '\\|').replace(/\r?\n/gu, ' ');
}

/** 定位 README 生成区；标记缺失或重复时失败，避免写到错误位置。 */
function findReadmeMarkers(text) {
  const start = text.indexOf(README_START);
  const end = text.indexOf(README_END);
  if (start === -1 || end === -1 || end < start) {
    throw new MarketError('README_INVALID', 'README.md 缺少 catalog 生成区标记');
  }
  if (text.indexOf(README_START, start + 1) !== -1 || text.indexOf(README_END, end + 1) !== -1) {
    throw new MarketError('README_INVALID', 'README.md 含重复的 catalog 生成区标记');
  }
  return { start, end: end + README_END.length };
}

/** 只替换生成区并保持文件恰好一个结尾 LF，防止末尾空行反复污染差异。 */
export function updateReadme(root, registry) {
  const path = join(root, 'README.md');
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    throw new MarketError('README_INVALID', `无法读取 README.md：${error instanceof Error ? error.message : String(error)}`);
  }
  const { start, end } = findReadmeMarkers(text);
  const section = renderReadmeSection(registry);
  const next = `${text.slice(0, start)}${section}${text.slice(end)}`.replace(/\n+$/u, '\n');
  writeFileSync(path, next, 'utf8');
  return section;
}

/** 检查 README 收录表是否与登记一致；CI 用它阻止忘记重新生成收录表的改动。 */
export function assertReadmeUpToDate(root, registry) {
  const path = join(root, 'README.md');
  const text = readFileSync(path, 'utf8');
  const { start, end } = findReadmeMarkers(text);
  const expected = renderReadmeSection(registry);
  const actual = text.slice(start, end);
  if (actual !== expected) {
    throw new MarketError('README_OUT_OF_DATE', 'README.md 收录表与登记不一致，请运行 npm run build');
  }
}
