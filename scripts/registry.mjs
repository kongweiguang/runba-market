// @author kongweiguang

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import {
  CATEGORY_ID_PATTERN,
  checkRelativePath,
  checkUrl,
  compareSemver,
  isLocale,
  isPluginId,
  isSha256,
  isValidDateTime,
  parseSemver,
  validateCatalog,
} from '../../runba/sdk/src/index.ts';
import { ASSET_POLICIES, validateRemoteAssetUrl } from './artifact.mjs';
import { MarketError } from './errors.mjs';
import { parseToml } from './toml.mjs';

/** 登记记录与分类文件的字段集合；未知字段直接拒绝，避免审核信息被静默忽略。 */
const CATEGORY_KEYS = new Set(['id', 'name', 'description']);
const PLUGIN_KEYS = new Set([
  'schemaVersion',
  'id',
  'name',
  'summary',
  'localized',
  'publisher',
  'categories',
  'repository',
  'docs',
  'icon',
  'versions',
]);
const VERSION_KEYS = new Set([
  'version',
  'publishedAt',
  'downloadUrl',
  'size',
  'sha256',
  'assetPath',
  'assetUrl',
  'yanked',
]);
const PUBLISHER_KEYS = new Set(['id', 'name']);
const LOCALIZED_KEYS = new Set(['locale', 'name', 'summary']);
const CATEGORY_ID_RE = new RegExp(CATEGORY_ID_PATTERN, 'u');

/** 统一登记错误入口，路径定位到具体 TOML 字段而非只报文件级错误。 */
function registryError(path, message) {
  return new MarketError('REGISTRY_INVALID', `${path}: ${message}`);
}

/** 校验对象形状与未知字段；TOML 解析器只返回普通对象，数组不作为表使用。 */
/** 拒绝数组和标量充当表，避免后续字段访问含糊。 */
function expectObject(value, path) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw registryError(path, '必须是表或内联表');
  }
  return value;
}

/** 未知字段直接拒绝，防止审核字段被拼写错误或旧字段静默忽略。 */
function assertKeys(object, allowed, path) {
  for (const key of Object.keys(object)) {
    if (!allowed.has(key)) throw registryError(`${path}.${key}`, '未知字段');
  }
}

/** 校验字符串字段类型与非空约束，错误信息保留字段路径。 */
function expectString(value, path, { allowEmpty = false } = {}) {
  if (typeof value !== 'string' || (!allowEmpty && value.length === 0)) {
    throw registryError(path, '必须是非空字符串');
  }
  return value;
}

/** 校验展示文本的长度、首尾空白与控制字符，避免破坏目录展示。 */
function expectTrimmedText(value, path, maxLength) {
  expectString(value, path);
  if (value !== value.trim()) throw registryError(path, '首尾不得有空白');
  if ([...value].length > maxLength) throw registryError(path, `长度不得超过 ${maxLength}`);
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) throw registryError(path, '不得包含控制字符');
  }
  return value;
}

/**
 * 读取并校验 categories.toml。
 * 为什么分类定义要在市场侧另外校验：SDK 只校验分类 ID 的语法，是否真实存在、
 * 是否重复以及展示名称由市场维护；要求按 ID 升序，保证分类文件本身确定可复现。
 */
export function loadCategories(root) {
  const path = join(root, 'categories.toml');
  if (!existsSync(path)) throw new MarketError('REGISTRY_INVALID', `缺少分类文件 ${path}`);
  const parsed = expectObject(parseToml(readFileSync(path, 'utf8'), { source: 'categories.toml' }), 'categories.toml');
  assertKeys(parsed, new Set(['schemaVersion', 'categories']), 'categories.toml');
  if (parsed.schemaVersion !== 1) throw registryError('categories.toml.schemaVersion', '必须为 1');
  if (!Array.isArray(parsed.categories) || parsed.categories.length === 0) {
    throw registryError('categories.toml.categories', '必须是非空数组表');
  }
  const list = [];
  const byId = new Map();
  let previousId;
  parsed.categories.forEach((raw, index) => {
    const pathLabel = `categories.toml.categories[${index}]`;
    const category = expectObject(raw, pathLabel);
    assertKeys(category, CATEGORY_KEYS, pathLabel);
    const id = expectString(category.id, `${pathLabel}.id`);
    if (!CATEGORY_ID_RE.test(id)) throw registryError(`${pathLabel}.id`, '分类 ID 不符合 SDK 规则');
    if (previousId !== undefined && id <= previousId) throw registryError(`${pathLabel}.id`, '分类必须按 ID 升序且唯一');
    previousId = id;
    const name = expectTrimmedText(category.name, `${pathLabel}.name`, 64);
    const description = category.description === undefined
      ? undefined
      : expectTrimmedText(category.description, `${pathLabel}.description`, 256);
    if (byId.has(id)) throw registryError(`${pathLabel}.id`, `重复分类 ${id}`);
    const entry = Object.freeze({ id, name, ...(description === undefined ? {} : { description }) });
    list.push(entry);
    byId.set(id, entry);
  });
  return Object.freeze({ list: Object.freeze(list), byId });
}

/**
 * 读取 plugins/*.toml 并按确定性顺序归一化。
 * 为什么不信任 TOML 字段顺序：目录要求插件按 ID、版本按语义版本降序、分类和本地化
 * 按字典序；这里统一排序并立即调用 SDK validateCatalog 的静态校验，避免复制 schema。
 */
export function loadRegistry(root, { previousCatalog = null, assetPolicy = ASSET_POLICIES.PRODUCTION } = {}) {
  const categories = loadCategories(root);
  const pluginsDir = join(root, 'plugins');
  if (!existsSync(pluginsDir)) throw new MarketError('REGISTRY_INVALID', '缺少 plugins/ 目录');
  const files = readdirSync(pluginsDir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.toml'))
    .map((entry) => entry.name)
    .sort();
  const plugins = [];
  const ids = new Set();
  for (const filename of files) {
    const parsed = expectObject(
      parseToml(readFileSync(join(pluginsDir, filename), 'utf8'), { source: `plugins/${filename}` }),
      `plugins/${filename}`,
    );
    const plugin = normalizePlugin(parsed, filename, categories, assetPolicy);
    if (ids.has(plugin.id)) throw registryError(`plugins/${filename}`, `重复插件 ID ${plugin.id}`);
    ids.add(plugin.id);
    plugins.push(plugin);
  }
  plugins.sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0));
  assertSdkStaticCatalog(plugins);
  if (previousCatalog !== null) assertHistoryImmutableRegistration(previousCatalog, plugins);
  return Object.freeze({
    categories,
    plugins: Object.freeze(plugins),
  });
}

/** 归一化单份插件 TOML 并校验与文件名、分类和版本排序的一致性。 */
function normalizePlugin(parsed, filename, categories, assetPolicy) {
  const label = `plugins/${filename}`;
  assertKeys(parsed, PLUGIN_KEYS, label);
  if (parsed.schemaVersion !== 1) throw registryError(`${label}.schemaVersion`, '必须为 1');
  const id = expectString(parsed.id, `${label}.id`);
  if (!isPluginId(id)) throw registryError(`${label}.id`, '插件 ID 不符合 SDK 规则');
  if (filename !== `${id}.toml`) throw registryError(`${label}.id`, `文件名必须为 ${id}.toml`);
  const name = expectTrimmedText(parsed.name, `${label}.name`, 64);
  const summary = expectTrimmedText(parsed.summary, `${label}.summary`, 256);
  const publisher = normalizePublisher(parsed.publisher, `${label}.publisher`);
  const pluginCategories = normalizeCategories(parsed.categories, `${label}.categories`, categories);
  const localized = normalizeLocalized(parsed.localized, `${label}.localized`);
  const repository = parsed.repository === undefined ? undefined : expectCatalogUrl(parsed.repository, `${label}.repository`);
  const docs = parsed.docs === undefined ? undefined : expectCatalogUrl(parsed.docs, `${label}.docs`);
  const icon = expectCatalogUrl(parsed.icon, `${label}.icon`);
  if (!Array.isArray(parsed.versions) || parsed.versions.length === 0) {
    throw registryError(`${label}.versions`, '必须是非空版本数组');
  }
  const versions = parsed.versions.map((raw, index) => normalizeVersion(raw, `${label}.versions[${index}]`, assetPolicy));
  const versionStrings = new Set();
  for (const version of versions) {
    if (versionStrings.has(version.version)) throw registryError(`${label}.versions`, `重复版本 ${version.version}`);
    versionStrings.add(version.version);
  }
  versions.sort((left, right) => compareSemver(right.version, left.version));
  for (let index = 1; index < versions.length; index += 1) {
    if (compareSemver(versions[index - 1].version, versions[index].version) === 0) {
      throw registryError(`${label}.versions`, `版本优先级重复 ${versions[index].version}`);
    }
  }
  return Object.freeze({
    schemaVersion: 1,
    id,
    name,
    summary,
    ...(localized.length === 0 ? {} : { localized: Object.freeze(localized) }),
    publisher,
    categories: Object.freeze(pluginCategories),
    ...(repository === undefined ? {} : { repository }),
    ...(docs === undefined ? {} : { docs }),
    icon,
    versions: Object.freeze(versions.map((version) => Object.freeze(version))),
  });
}

/** 归一化发布者表，只保留稳定 ID 与展示名。 */
function normalizePublisher(value, path) {
  const publisher = expectObject(value, path);
  assertKeys(publisher, PUBLISHER_KEYS, path);
  const id = expectString(publisher.id, `${path}.id`);
  const name = expectTrimmedText(publisher.name, `${path}.name`, 64);
  return Object.freeze({ id, name });
}

/** 校分类存在、去重并排序，确保目录分类数组满足 SDK 升序要求。 */
function normalizeCategories(value, path, categories) {
  if (!Array.isArray(value) || value.length === 0) throw registryError(path, '必须是非空字符串数组');
  const unique = new Set();
  for (const [index, item] of value.entries()) {
    const id = expectString(item, `${path}[${index}]`);
    if (!CATEGORY_ID_RE.test(id)) throw registryError(`${path}[${index}]`, '分类 ID 不符合 SDK 规则');
    if (unique.has(id)) throw registryError(`${path}[${index}]`, `重复分类 ${id}`);
    if (!categories.byId.has(id)) throw registryError(`${path}[${index}]`, `未在 categories.toml 定义的分类 ${id}`);
    unique.add(id);
  }
  return [...unique].sort();
}

/** 归一化本地化条目并按 locale 升序，重复 locale 直接拒绝。 */
function normalizeLocalized(value, path) {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw registryError(path, '必须是数组');
  const locales = new Set();
  const result = value.map((raw, index) => {
    const itemPath = `${path}[${index}]`;
    const item = expectObject(raw, itemPath);
    assertKeys(item, LOCALIZED_KEYS, itemPath);
    const locale = expectString(item.locale, `${itemPath}.locale`);
    if (!isLocale(locale)) throw registryError(`${itemPath}.locale`, '不是合法 Locale');
    if (locales.has(locale)) throw registryError(`${itemPath}.locale`, `重复 locale ${locale}`);
    locales.add(locale);
    return Object.freeze({
      locale,
      name: expectTrimmedText(item.name, `${itemPath}.name`, 64),
      summary: expectTrimmedText(item.summary, `${itemPath}.summary`, 256),
    });
  });
  result.sort((left, right) => (left.locale < right.locale ? -1 : left.locale > right.locale ? 1 : 0));
  return result;
}

/** 复用 SDK 的目录页 URL 规则校验图标/仓库/文档地址，不另写 URL 策略。 */
function expectCatalogUrl(value, path) {
  const text = expectString(value, path);
  const reason = checkUrl(text, 'catalog-page');
  if (reason !== undefined) throw registryError(path, `URL 不合法：${reason}`);
  return text;
}

/** 归一化版本登记，核对摘要/时间和资产来源二选一及策略边界。 */
function normalizeVersion(raw, path, assetPolicy) {
  const version = expectObject(raw, path);
  assertKeys(version, VERSION_KEYS, path);
  const versionString = expectString(version.version, `${path}.version`);
  if (parseSemver(versionString) === undefined) throw registryError(`${path}.version`, '不是合法语义版本');
  const publishedAt = expectString(version.publishedAt, `${path}.publishedAt`);
  if (!isValidDateTime(publishedAt)) throw registryError(`${path}.publishedAt`, '必须是真实 UTC 秒级时间');
  const downloadUrl = expectString(version.downloadUrl, `${path}.downloadUrl`);
  const downloadReason = checkUrl(downloadUrl, 'download');
  if (downloadReason !== undefined) throw registryError(`${path}.downloadUrl`, `下载地址不合法：${downloadReason}`);
  if (!Number.isSafeInteger(version.size) || version.size < 1 || version.size > 536870912) {
    throw registryError(`${path}.size`, '必须是 1..536870912 的安全整数');
  }
  const sha256 = expectString(version.sha256, `${path}.sha256`);
  if (!isSha256(sha256)) throw registryError(`${path}.sha256`, '必须是小写 64 位 SHA-256');
  const hasLocal = version.assetPath !== undefined;
  const hasRemote = version.assetUrl !== undefined;
  if (hasLocal === hasRemote) throw registryError(path, 'assetPath 与 assetUrl 必须且只能声明一个');
  let assetPath;
  let assetUrl;
  if (hasLocal) {
    assetPath = expectString(version.assetPath, `${path}.assetPath`);
    const reason = checkRelativePath(assetPath, 'asset');
    if (reason !== undefined) throw registryError(`${path}.assetPath`, `资产路径不合法：${reason}`);
  } else {
    assetUrl = expectString(version.assetUrl, `${path}.assetUrl`);
    if (assetPolicy === ASSET_POLICIES.PRODUCTION) {
      const reason = checkUrl(assetUrl, 'download');
      if (reason !== undefined) throw registryError(`${path}.assetUrl`, `远程资产地址不合法：${reason}`);
    } else {
      validateRemoteAssetUrl(assetUrl, { policy: assetPolicy, allowedHosts: ['127.0.0.1'] });
    }
  }
  if (version.yanked !== undefined && typeof version.yanked !== 'boolean') {
    throw registryError(`${path}.yanked`, '必须是布尔值');
  }
  return {
    version: versionString,
    publishedAt,
    downloadUrl,
    size: version.size,
    sha256,
    ...(hasLocal ? { assetPath } : { assetUrl }),
    yanked: version.yanked === true,
  };
}

/**
 * 在读取资产前用 SDK validateCatalog 检查静态目录字段。
 * 为什么构造占位版本：版本里的 API、运行时等字段必须从包内清单读取，但插件 ID、
 * 发布者、分类、本地化、URL、版本排序和时间都能独立校验；复用 SDK 避免复制目录规则。
 */
function assertSdkStaticCatalog(plugins) {
  const catalog = {
    schemaVersion: 1,
    sequence: 1,
    plugins: plugins.map((plugin) => ({
      id: plugin.id,
      name: plugin.name,
      summary: plugin.summary,
      ...(plugin.localized === undefined ? {} : { localized: plugin.localized }),
      publisher: plugin.publisher,
      categories: plugin.categories,
      ...(plugin.repository === undefined ? {} : { repository: plugin.repository }),
      ...(plugin.docs === undefined ? {} : { docs: plugin.docs }),
      icon: plugin.icon,
      versions: plugin.versions.map((version) => ({
        version: version.version,
        apiVersion: 1,
        minHostVersion: '1.0.0',
        platforms: ['any'],
        runtime: 'nsh',
        download: { url: version.downloadUrl, size: version.size, sha256: version.sha256 },
        permissions: [],
        publishedAt: version.publishedAt,
        ...(version.yanked ? { yanked: true } : {}),
      })),
    })),
  };
  const result = validateCatalog(catalog);
  if (!result.ok) {
    const issues = result.issues.map((issue) => `${issue.code}@${issue.path}: ${issue.message}`).join('; ');
    throw new MarketError('REGISTRY_INVALID', `登记目录静态校验失败：${issues}`);
  }
}

/**
 * 校验登记没有删除或替换已发布历史（静态层）。
 * 为什么在 check/无资产构建也执行：下载地址、大小、摘要、发布时间和下架状态不能
 * 等构建完成才检查；已有的下架版本只能保持下架，不能删除或重新上架。
 */
export function assertHistoryImmutableRegistration(previousCatalog, plugins) {
  const currentById = new Map(plugins.map((plugin) => [plugin.id, plugin]));
  for (const previousPlugin of previousCatalog.plugins ?? []) {
    const current = currentById.get(previousPlugin.id);
    if (!current) {
      throw new MarketError('HISTORY_MUTATED', `已发布插件不得删除：${previousPlugin.id}（改为下架全部版本）`);
    }
    if (current.publisher.id !== previousPlugin.publisher.id) {
      throw new MarketError('HISTORY_MUTATED', `已发布插件发布者 ID 不得替换：${previousPlugin.id}`);
    }
    const currentVersions = new Map(current.versions.map((version) => [version.version, version]));
    for (const previousVersion of previousPlugin.versions ?? []) {
      const next = currentVersions.get(previousVersion.version);
      if (!next) {
        throw new MarketError('HISTORY_MUTATED', `已发布版本不得删除：${previousPlugin.id}@${previousVersion.version}`);
      }
      const expected = {
        downloadUrl: previousVersion.download?.url,
        size: previousVersion.download?.size,
        sha256: previousVersion.download?.sha256,
        publishedAt: previousVersion.publishedAt,
      };
      for (const [field, value] of Object.entries(expected)) {
        if (next[field] !== value) {
          throw new MarketError('HISTORY_MUTATED', `已发布版本 ${previousPlugin.id}@${previousVersion.version}.${field} 不得变更`);
        }
      }
      if (previousVersion.yanked === true && next.yanked !== true) {
        throw new MarketError('HISTORY_MUTATED', `已下架版本不得重新上架：${previousPlugin.id}@${previousVersion.version}`);
      }
    }
  }
}

/**
 * 完整历史核对：在清单校验完成后比较所有目录字段。
 * 为什么需要第二层：包内清单可能改变权限、运行时或平台；只比较 TOML 会漏掉
 * “同摘要但清单字段与已发布目录不一致”的伪造或误构建。
 */
export function assertHistoryImmutableCatalog(previousCatalog, nextCatalog) {
  const nextPlugins = new Map((nextCatalog.plugins ?? []).map((plugin) => [plugin.id, plugin]));
  for (const previousPlugin of previousCatalog.plugins ?? []) {
    const nextPlugin = nextPlugins.get(previousPlugin.id);
    if (!nextPlugin) {
      throw new MarketError('HISTORY_MUTATED', `已发布插件不得删除：${previousPlugin.id}（改为下架全部版本）`);
    }
    if (nextPlugin.publisher.id !== previousPlugin.publisher.id) {
      throw new MarketError('HISTORY_MUTATED', `已发布插件发布者 ID 不得替换：${previousPlugin.id}`);
    }
    const nextVersions = new Map((nextPlugin.versions ?? []).map((version) => [version.version, version]));
    for (const previousVersion of previousPlugin.versions ?? []) {
      const nextVersion = nextVersions.get(previousVersion.version);
      if (!nextVersion) {
        throw new MarketError('HISTORY_MUTATED', `已发布版本不得删除：${previousPlugin.id}@${previousVersion.version}`);
      }
      const compareFields = [
        ['apiVersion', previousVersion.apiVersion, nextVersion.apiVersion],
        ['minHostVersion', previousVersion.minHostVersion, nextVersion.minHostVersion],
        ['runtime', previousVersion.runtime, nextVersion.runtime],
        ['platforms', canonicalList(previousVersion.platforms), canonicalList(nextVersion.platforms)],
        ['download.url', previousVersion.download?.url, nextVersion.download?.url],
        ['download.size', previousVersion.download?.size, nextVersion.download?.size],
        ['download.sha256', previousVersion.download?.sha256, nextVersion.download?.sha256],
        ['permissions', canonicalList(previousVersion.permissions), canonicalList(nextVersion.permissions)],
        ['publishedAt', previousVersion.publishedAt, nextVersion.publishedAt],
      ];
      for (const [field, previousValue, nextValue] of compareFields) {
        if (previousValue !== nextValue) {
          throw new MarketError('HISTORY_MUTATED', `已发布版本 ${previousPlugin.id}@${previousVersion.version}.${field} 不得变更`);
        }
      }
      if (previousVersion.yanked === true && nextVersion.yanked !== true) {
        throw new MarketError('HISTORY_MUTATED', `已下架版本不得重新上架：${previousPlugin.id}@${previousVersion.version}`);
      }
    }
  }
}

/** 把数组按字典序拼接成可比较字符串，用于核对目录集合字段未变化。 */
function canonicalList(values) {
  return [...(values ?? [])].map(String).sort().join('\u0000');
}
