// @author kongweiguang

import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateRawSync } from 'node:zlib';
import { createKeyPairFromSeed } from '../scripts/signature.mjs';
import { loadKeyring } from '../scripts/keys.mjs';

export const MARKET_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));
export const CONTRACT_MANIFEST_ROOT = resolve(
  MARKET_ROOT,
  '../runba-plugins/tests/contracts/manifests',
);

/** 每个测试使用仓库内已忽略的 tmp 目录，结束后删除，避免写用户目录或污染工作区。 */
export function createTempDir(t, label) {
  const base = join(MARKET_ROOT, 'tmp');
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(join(base, `${label}-`));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/**
 * 优先读取插件仓只读契约样本；在只有 runba-market 与 runba 的干净双仓检出中
 * 回退到最小合法 v1 清单，保证独立 CI 不依赖第三个仓也能跑完整测试。
 */
export function readContractManifest(name) {
  const path = join(CONTRACT_MANIFEST_ROOT, name, 'plugin.json');
  if (existsSync(path)) return JSON.parse(readFileSync(path, 'utf8'));
  const id = `runba.${name}`;
  const display = name.split('-').map((part) => part.charAt(0).toUpperCase() + part.slice(1)).join(' ');
  return {
    schemaVersion: 1,
    id,
    name: display,
    version: '1.0.0',
    description: `${display} test manifest`,
    author: 'Runba',
    apiVersion: 1,
    minHostVersion: '1.0.0',
    platforms: ['windows', 'macos', 'linux'],
    runtime: 'nsh',
    entry: 'dist/main.js',
    icon: 'icon.png',
    commands: [
      {
        id: 'open',
        title: 'Open',
        accepts: ['empty', 'text'],
        mode: 'view',
      },
    ],
    permissions: [],
  };
}

export const CATEGORY_BY_SAMPLE = {
  calculator: 'productivity',
  'code-helper': 'developer-tools',
  password: 'security',
  'json-editor': 'developer-tools',
  qrcode: 'utilities',
  clipboard: 'utilities',
};

/** 生成最小合法 PNG 字节，供 ZIP 图标文件头校验使用。 */
export const MINIMAL_PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
  'base64',
);

/** 构造 CRC-32 查表，供测试 ZIP 写出器生成与生产解析器一致的校验值。 */
function crcTable() {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
}
const CRC_TABLE = crcTable();

/** 计算测试 ZIP 条目 CRC-32。 */
function crc32(bytes) {
  let value = 0xffffffff;
  for (const byte of bytes) value = CRC_TABLE[(value ^ byte) & 0xff] ^ (value >>> 8);
  return (value ^ 0xffffffff) >>> 0;
}

/**
 * 测试用确定性 ZIP 写出器。
 * 支持为负面用例覆盖 CRC、标志、方法、本地头字段、外部属性等，以真实字节验证
 * 生产解析器，而不是 mock 解析函数。
 */
export function buildZip(entries, { comment = Buffer.alloc(0) } = {}) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;
  for (const entry of entries) {
    const name = entry.name;
    const nameBytes = Buffer.from(name, 'utf8');
    const data = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data ?? '', 'utf8');
    const method = entry.method ?? 8;
    const flags = entry.flags ?? 0x0800;
    const versionMadeBy = entry.versionMadeBy ?? 20;
    const externalAttributes = entry.externalAttributes ?? 0;
    const compressed = entry.compressedData ?? (method === 0 ? data : deflateRawSync(data));
    const crc = entry.crc ?? crc32(data);
    const uncompressedSize = entry.uncompressedSize ?? data.length;
    const compressedSize = entry.compressedSize ?? compressed.length;
    const localNameBytes = Buffer.from(entry.localName ?? name, 'utf8');
    const localFlags = entry.localFlags ?? flags;
    const localMethod = entry.localMethod ?? method;
    const localCrc = entry.localCrc ?? crc;
    const localCompressedSize = entry.localCompressedSize ?? compressedSize;
    const localUncompressedSize = entry.localUncompressedSize ?? uncompressedSize;

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(localFlags, 6);
    localHeader.writeUInt16LE(localMethod, 8);
    localHeader.writeUInt32LE(localCrc, 14);
    localHeader.writeUInt32LE(localCompressedSize, 18);
    localHeader.writeUInt32LE(localUncompressedSize, 22);
    localHeader.writeUInt16LE(localNameBytes.length, 26);
    localParts.push(localHeader, localNameBytes, compressed);
    offset += localHeader.length + localNameBytes.length + compressed.length;

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE(versionMadeBy, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressedSize, 20);
    centralHeader.writeUInt32LE(uncompressedSize, 24);
    centralHeader.writeUInt16LE(nameBytes.length, 28);
    centralHeader.writeUInt32LE(externalAttributes, 38);
    centralHeader.writeUInt32LE(offset - localHeader.length - localNameBytes.length - compressed.length, 42);
    centralParts.push(centralHeader, nameBytes);
  }
  const centralOffset = offset;
  const central = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(central.length, 12);
  eocd.writeUInt32LE(centralOffset, 16);
  eocd.writeUInt16LE(comment.length, 20);
  return Buffer.concat([...localParts, central, eocd, comment]);
}

/** 按只读契约清单生成正常 .runba 条目列表（含入口、图标和 README）。 */
export function runbaEntriesForManifest(manifest, { extraFiles = {}, mutateManifest } = {}) {
  const manifestValue = typeof mutateManifest === 'function' ? mutateManifest(structuredClone(manifest)) : manifest;
  const files = new Map();
  files.set('plugin.json', Buffer.from(`${JSON.stringify(manifestValue, null, 2)}\n`, 'utf8'));
  if (manifestValue.entry) files.set(manifestValue.entry, Buffer.from('export default {};\n', 'utf8'));
  if (manifestValue.instantEntry) files.set(manifestValue.instantEntry, Buffer.from('export default {};\n', 'utf8'));
  if (manifestValue.icon) files.set(manifestValue.icon, MINIMAL_PNG);
  files.set('README.md', Buffer.from('# test package\n', 'utf8'));
  for (const [name, data] of Object.entries(extraFiles)) {
    files.set(name, Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8'));
  }
  return [...files.entries()].map(([name, data]) => ({ name, data }));
}

/** 历史用例可固定包内版本，其他测试继续使用插件仓实际清单，避免两类样本相互影响。 */
export function makeSampleRunba(sampleName, options = {}) {
  const manifest = options.manifest ?? readContractManifest(sampleName);
  const entries = options.entries ?? runbaEntriesForManifest(manifest, options);
  const bytes = options.bytes ?? buildZip(entries);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  return { manifest, entries, bytes, sha256, size: bytes.length };
}

/** 计算测试资产摘要，供登记夹具与断言使用。 */
export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

/** 把字符串编码为 TOML 基本字符串，测试登记夹具不复制生产解析规则。 */
function tomlString(value) {
  return JSON.stringify(value);
}

/** 生成测试登记所需的内联表。 */
function tomlInlineTable(object) {
  return `{ ${Object.entries(object).map(([key, value]) => `${key} = ${tomlString(value)}`).join(', ')} }`;
}

/** 写一份测试登记 TOML，URL 使用保留的 .invalid 域，仅作测试夹具，不代表真实上架。 */
export function writeRegistration(root, options) {
  const {
    sampleName = 'json-editor',
    manifest = readContractManifest(sampleName),
    version = '1.0.0',
    publishedAt = '2026-12-01T00:00:00Z',
    assetPath,
    assetUrl,
    downloadUrl = `https://downloads.example.invalid/packages/${manifest.id}-${version}.runba`,
    size,
    sha256: hash,
    yanked,
    categories,
    localized,
    extraVersions = [],
    extraToml = '',
  } = options;
  if (assetPath === undefined && assetUrl === undefined) throw new Error('assetPath 或 assetUrl 必填');
  if (size === undefined || hash === undefined) throw new Error('size 与 sha256 必填');
  mkdirSync(join(root, 'plugins'), { recursive: true });
  const lines = [
    '# @author kongweiguang',
    'schemaVersion = 1',
    `id = ${tomlString(manifest.id)}`,
    `name = ${tomlString(options.name ?? manifest.name)}`,
    `summary = ${tomlString(options.summary ?? manifest.description)}`,
    `publisher = ${tomlInlineTable({ id: options.publisherId ?? 'runba', name: options.publisherName ?? 'Runba' })}`,
    `categories = [${(categories ?? [CATEGORY_BY_SAMPLE[sampleName] ?? 'utilities']).map(tomlString).join(', ')}]`,
    ...(options.repository === undefined ? [] : [`repository = ${tomlString(options.repository)}`]),
    ...(options.docs === undefined ? [] : [`docs = ${tomlString(options.docs)}`]),
    `icon = ${tomlString(options.icon ?? `https://downloads.example.invalid/icons/${manifest.id}.png`)}`,
  ];
  if (localized) {
    lines.push(`localized = [${localized.map((item) => tomlInlineTable(item)).join(', ')}]`);
  }
  const versionSpecs = [
    { version, publishedAt, downloadUrl, size, sha256: hash, assetPath, assetUrl, yanked },
    ...extraVersions,
  ];
  for (const spec of versionSpecs) {
    lines.push('[[versions]]');
    lines.push(`version = ${tomlString(spec.version)}`);
    lines.push(`publishedAt = ${tomlString(spec.publishedAt ?? publishedAt)}`);
    lines.push(`downloadUrl = ${tomlString(spec.downloadUrl ?? downloadUrl)}`);
    lines.push(`size = ${spec.size}`);
    lines.push(`sha256 = ${tomlString(spec.sha256)}`);
    if (spec.assetPath !== undefined) lines.push(`assetPath = ${tomlString(spec.assetPath)}`);
    if (spec.assetUrl !== undefined) lines.push(`assetUrl = ${tomlString(spec.assetUrl)}`);
    if (spec.yanked === true) lines.push('yanked = true');
  }
  if (extraToml) lines.push(extraToml);
  const text = `${lines.join('\n')}\n`;
  writeFileSync(join(root, 'plugins', `${manifest.id}.toml`), text, 'utf8');
  return join(root, 'plugins', `${manifest.id}.toml`);
}

/** 初始化临时工作区：复制分类、README 标记、空 plugins/keys/public 目录。 */
export function createWorkspace(t, { readme = '# Test market\n\n<!-- catalog:start -->\n暂无已登记插件。\n<!-- catalog:end -->\n' } = {}) {
  const root = createTempDir(t, 'workspace');
  copyFileSync(join(MARKET_ROOT, 'categories.toml'), join(root, 'categories.toml'));
  mkdirSync(join(root, 'plugins'), { recursive: true });
  mkdirSync(join(root, 'keys'), { recursive: true });
  mkdirSync(join(root, 'public'), { recursive: true });
  mkdirSync(join(root, '_dl'), { recursive: true });
  writeFileSync(join(root, 'README.md'), readme, 'utf8');
  return root;
}

/** 把资产写入隔离 _dl 目录并返回 assetPath。 */
export function stageLocalAsset(root, relativePath, bytes) {
  const target = join(root, '_dl', ...relativePath.split('/'));
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, bytes);
  return relativePath;
}

/** 使用固定种子生成测试密钥对（公开测试材料，绝不能用于正式发布）。 */
export function testKeyPair(seedValue) {
  const seed = Buffer.alloc(32, seedValue);
  return createKeyPairFromSeed(seed);
}

/** 写入测试公钥环并返回加载后的对象；所有密钥材料仅存在于临时目录。 */
export function writeTestKeyring(root, entries) {
  mkdirSync(join(root, 'keys'), { recursive: true });
  const lines = ['schemaVersion = 1'];
  for (const item of entries) {
    const fileName = item.fileName ?? `${item.pair.keyIdHex}.pub`;
    writeFileSync(join(root, 'keys', fileName), item.pair.publicKeyText, 'utf8');
    lines.push('[[keys]]');
    lines.push(`publicKeyFile = ${tomlString(fileName)}`);
    lines.push(`status = ${tomlString(item.status ?? 'active')}`);
    if (item.acceptedUpToSequence !== undefined) {
      lines.push(`acceptedUpToSequence = ${item.acceptedUpToSequence}`);
    }
    if (item.keyId !== undefined) lines.push(`keyId = ${tomlString(item.keyId)}`);
  }
  writeFileSync(join(root, 'keys', 'keyring.toml'), `${lines.join('\n')}\n`, 'utf8');
  return loadKeyring(root);
}

/** 把临时测试私钥导出为标准 PKCS#8 PEM，仅供临时环境变量使用。 */
export function privateKeyPem(pair) {
  return pair.privateKey.export({ format: 'pem', type: 'pkcs8' });
}

/** 启动真实 loopback HTTP 服务并记录请求，用于资产下载与发布回读测试。 */
export async function startLoopbackServer(handler) {
  const requests = [];
  const server = createServer((request, response) => {
    requests.push({ method: request.method, url: request.url });
    Promise.resolve(handler(request, response, requests)).catch((error) => {
      response.statusCode = 500;
      response.end(String(error));
    });
  });
  await new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(0, '127.0.0.1', () => resolvePromise());
  });
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}/`;
  return {
    baseUrl,
    requests,
    server,
    async close() {
      server.closeAllConnections?.();
      await new Promise((resolvePromise) => server.close(() => resolvePromise()));
    },
  };
}

/** 启动服务固定目录的静态站点；offline=true 时直接断开连接模拟真实断网。 */
export async function startStaticSiteServer(rootDir) {
  let offline = false;
  const loopback = await startLoopbackServer(async (request, response) => {
    if (offline) {
      request.socket.destroy();
      return;
    }
    if (request.method !== 'GET') {
      response.statusCode = 405;
      response.end();
      return;
    }
    let pathname;
    try {
      pathname = decodeURIComponent(new URL(request.url, 'http://127.0.0.1').pathname);
    } catch {
      response.statusCode = 400;
      response.end();
      return;
    }
    const target = resolve(rootDir, `.${pathname}`);
    const rel = relative(rootDir, target);
    if (rel.startsWith(`..${sep}`) || rel === '..' || isAbsolute(rel)) {
      response.statusCode = 403;
      response.end();
      return;
    }
    try {
      const bytes = readFileSync(target);
      response.statusCode = 200;
      response.setHeader('content-length', String(bytes.length));
      response.end(bytes);
    } catch {
      response.statusCode = 404;
      response.end();
    }
  });
  return {
    ...loopback,
    setOffline(value) {
      offline = value;
    },
  };
}
