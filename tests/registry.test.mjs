// @author kongweiguang

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { ASSET_POLICIES, downloadAsset, readLocalAsset, validateRemoteAssetUrl, verifyRegisteredArtifact } from '../scripts/artifact.mjs';
import { MarketError } from '../scripts/errors.mjs';
import { loadCategories, loadRegistry } from '../scripts/registry.mjs';
import { MAX_ENTRY_BYTES, readRunbaArchive } from '../scripts/zip.mjs';
import {
  buildZip,
  createWorkspace,
  makeSampleRunba,
  readContractManifest,
  runbaEntriesForManifest,
  stageLocalAsset,
  startLoopbackServer,
  writeRegistration,
} from './helpers.mjs';

function expectCode(run, code) {
  assert.throws(run, (error) => {
    assert.ok(error instanceof MarketError || error?.name === 'SignatureError', `期望稳定错误，实际 ${error?.name}: ${error?.message}`);
    assert.equal(error.code, code, `期望 ${code}，实际 ${error.code}: ${error.message}`);
    return true;
  });
}

async function expectReject(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.code, code, `期望 ${code}，实际 ${error.code}: ${error.message}`);
    return true;
  });
}

test('loadCategories 读取正式分类表并拒绝倒序、重复和未定义格式', (t) => {
  const root = createWorkspace(t);
  const categories = loadCategories(root);
  assert.ok(categories.list.length >= 4);
  assert.ok(categories.byId.has('developer-tools'));
  writeFileSync(join(root, 'categories.toml'), 'schemaVersion = 1\n[[categories]]\nid = "b"\nname = "B"\n[[categories]]\nid = "a"\nname = "A"\n');
  expectCode(() => loadCategories(root), 'REGISTRY_INVALID');
  writeFileSync(join(root, 'categories.toml'), 'schemaVersion = 1\n[[categories]]\nid = "Bad_ID"\nname = "B"\n');
  expectCode(() => loadCategories(root), 'REGISTRY_INVALID');
  writeFileSync(join(root, 'categories.toml'), 'schemaVersion = 1\n[[categories]]\nid = "a"\nname = "A"\nextra = 1\n');
  expectCode(() => loadCategories(root), 'REGISTRY_INVALID');
});

test('loadRegistry 归一化登记并通过 SDK 静态校验', (t) => {
  const root = createWorkspace(t);
  const sample = makeSampleRunba('json-editor');
  writeRegistration(root, {
    sampleName: 'json-editor',
    manifest: sample.manifest,
    size: sample.size,
    sha256: sample.sha256,
    assetPath: 'json-editor-1.0.0.runba',
    categories: ['utilities', 'developer-tools'],
    localized: [
      { locale: 'zh-Hans', name: 'JSON 编辑器', summary: '格式化' },
      { locale: 'en', name: 'JSON Editor', summary: 'Format' },
    ],
  });
  const registry = loadRegistry(root);
  assert.equal(registry.plugins.length, 1);
  const plugin = registry.plugins[0];
  assert.equal(plugin.id, 'runba.json-editor');
  assert.deepEqual(plugin.categories, ['developer-tools', 'utilities']);
  assert.deepEqual(plugin.localized.map((item) => item.locale), ['en', 'zh-Hans']);
  assert.equal(plugin.versions[0].version, '1.0.0');
  assert.equal(plugin.versions[0].assetPath, 'json-editor-1.0.0.runba');
});

test('loadRegistry 拒绝未知字段、文件名不符、未知分类、错误资产声明和非法 URL', (t) => {
  const sample = makeSampleRunba('json-editor');
  const baseOptions = {
    sampleName: 'json-editor',
    manifest: sample.manifest,
    size: sample.size,
    sha256: sample.sha256,
    assetPath: 'pkg.runba',
  };
  for (const mutate of [
    (root) => writeRegistration(root, { ...baseOptions, categories: ['unknown-category'] }),
    (root) => writeRegistration(root, { ...baseOptions, downloadUrl: 'http://localhost/pkg.runba' }),
    (root) => writeRegistration(root, { ...baseOptions, downloadUrl: 'https://127.0.0.1/pkg.runba' }),
    (root) => writeRegistration(root, { ...baseOptions, sha256: 'A'.repeat(64) }),
    (root) => writeRegistration(root, { ...baseOptions, size: 0 }),
    (root) => writeRegistration(root, { ...baseOptions, assetPath: '../pkg.runba' }),
    (root) => writeRegistration(root, { ...baseOptions, extraToml: 'unknown = 1' }),
    (root) => writeRegistration(root, { ...baseOptions, extraToml: 'yanked = "yes"' }),
  ]) {
    const root = createWorkspace(t);
    mutate(root);
    expectCode(() => loadRegistry(root), 'REGISTRY_INVALID');
  }
  const root = createWorkspace(t);
  writeRegistration(root, { ...baseOptions, assetPath: undefined, assetUrl: 'http://127.0.0.1:9/pkg.runba' });
  expectCode(() => loadRegistry(root), 'REGISTRY_INVALID');
  const loopback = loadRegistry(root, { assetPolicy: ASSET_POLICIES.LOOPBACK_TEST });
  assert.equal(loopback.plugins.length, 1);
  const bothRoot = createWorkspace(t);
  writeRegistration(bothRoot, { ...baseOptions, extraToml: 'assetUrl = "https://downloads.example.invalid/pkg.runba"' });
  expectCode(() => loadRegistry(bothRoot), 'REGISTRY_INVALID');
});

test('本地隔离资产读取限制路径、拒绝穿越并校验大小', (t) => {
  const root = createWorkspace(t);
  const sample = makeSampleRunba('json-editor');
  stageLocalAsset(root, 'pkg.runba', sample.bytes);
  const loaded = readLocalAsset(join(root, '_dl'), 'pkg.runba', { expectedSize: sample.size });
  assert.ok(loaded.equals(sample.bytes));
  expectCode(() => readLocalAsset(join(root, '_dl'), '../README.md', { expectedSize: 1 }), 'ASSET_PATH_UNSAFE');
  expectCode(() => readLocalAsset(join(root, '_dl'), 'missing.runba', { expectedSize: 1 }), 'ASSET_SOURCE_MISSING');
  expectCode(() => readLocalAsset(join(root, '_dl'), 'pkg.runba', { expectedSize: sample.size + 1 }), 'ASSET_SIZE_MISMATCH');
  try {
    symlinkSync(join(root, 'README.md'), join(root, '_dl', 'link.runba'));
    expectCode(() => readLocalAsset(join(root, '_dl'), 'link.runba', { expectedSize: 1 }), 'ASSET_PATH_UNSAFE');
  } catch (error) {
    if (error?.code !== 'EPERM' && error?.code !== 'EACCES') throw error;
  }
});

test('登记资产校验验证摘要、ZIP、清单与目录交叉一致性', async (t) => {
  const root = createWorkspace(t);
  const sample = makeSampleRunba('json-editor');
  stageLocalAsset(root, 'pkg.runba', sample.bytes);
  const plugin = { id: 'runba.json-editor' };
  const version = {
    version: '1.0.0',
    assetPath: 'pkg.runba',
    size: sample.size,
    sha256: sample.sha256,
  };
  const verified = await verifyRegisteredArtifact({ plugin, version, root });
  assert.equal(verified.manifest.id, 'runba.json-editor');
  assert.equal(verified.archiveSize, sample.size);
  await expectReject(
    verifyRegisteredArtifact({ plugin, version: { ...version, sha256: '0'.repeat(64) }, root }),
    'ASSET_HASH_MISMATCH',
  );
  await expectReject(
    verifyRegisteredArtifact({ plugin, version: { ...version, size: sample.size + 1 }, root }),
    'ASSET_SIZE_MISMATCH',
  );
});

test('六份只读契约样本清单均能生成并通过 ZIP 校验', () => {
  for (const name of ['calculator', 'code-helper', 'password', 'json-editor', 'qrcode', 'clipboard']) {
    const manifest = readContractManifest(name);
    const sample = makeSampleRunba(name);
    const archive = readRunbaArchive(sample.bytes, { source: name });
    assert.equal(archive.manifest.id, manifest.id);
    assert.equal(archive.manifest.version, manifest.version);
    assert.ok(archive.fileCount >= 3);
  }
});

test('ZIP 校验拒绝路径穿越、重复、加密、符号链接、坏 CRC 与结构篡改', () => {
  const manifest = readContractManifest('json-editor');
  const entries = runbaEntriesForManifest(manifest);
  const sample = makeSampleRunba('json-editor', { entries });

  const cases = [
    ['路径穿越', buildZip([...entries, { name: '../evil.js', data: 'x' }])],
    ['反斜杠', buildZip([...entries, { name: 'dist\\evil.js', data: 'x' }])],
    ['绝对路径', buildZip([...entries, { name: '/evil.js', data: 'x' }])],
    ['重复条目', buildZip([...entries, { name: 'plugin.json', data: entries[0].data }])],
    ['非允许路径', buildZip([...entries, { name: 'other.txt', data: 'x' }])],
    ['文件目录冲突', buildZip([...entries, { name: 'dist/main.js/child.js', data: 'x' }])],
    ['加密标志', buildZip([{ name: 'plugin.json', data: entries[0].data, flags: 0x0801 }])],
    ['未知压缩方法', buildZip([{ name: 'plugin.json', data: entries[0].data, method: 99, compressedData: entries[0].data }])],
    ['符号链接', buildZip([...entries, { name: 'assets/link', data: 'x', versionMadeBy: (3 << 8) | 20, externalAttributes: (0o120777 << 16) >>> 0 }])],
    ['伪造主机标记的符号链接', buildZip([...entries, { name: 'assets/link2', data: 'x', versionMadeBy: 20, externalAttributes: (0o120777 << 16) >>> 0 }])],
    ['目录携带数据', buildZip([...entries, { name: 'dist/', data: 'x', method: 0 }])],
    ['根目录条目伪装文件', buildZip([...entries, { name: 'plugin.json/', data: '' }])],
    [' CRC 错误', buildZip(entries.map((entry) => (entry.name === 'dist/main.js' ? { ...entry, crc: 0x12345678 } : entry)))],
    ['本地名称不一致', buildZip(entries.map((entry) => (entry.name === 'plugin.json' ? { ...entry, localName: 'other.json' } : entry)))],
    ['本地标志不一致', buildZip(entries.map((entry) => (entry.name === 'plugin.json' ? { ...entry, localFlags: 0x0808 } : entry)))],
    ['声明大小超限', buildZip(entries.map((entry) => (entry.name === 'plugin.json' ? { ...entry, uncompressedSize: MAX_ENTRY_BYTES + 1, method: 8 } : entry)))],
    ['尾随垃圾', Buffer.concat([sample.bytes, Buffer.from('x')])],
    ['缺少 plugin.json', buildZip(entries.filter((entry) => entry.name !== 'plugin.json'))],
    ['空文件', Buffer.alloc(0)],
  ];
  for (const [label, bytes] of cases) {
    assert.throws(
      () => readRunbaArchive(bytes, { source: label }),
      (error) => {
        assert.equal(error.code, 'ZIP_INVALID', `${label}: 实际 ${error.code} ${error.message}`);
        return true;
      },
      label,
    );
  }
});

test('ZIP 清单与目录引用校验拒绝缺失入口、坏图标与非法清单', () => {
  const manifest = readContractManifest('json-editor');
  const entries = runbaEntriesForManifest(manifest);
  const missingEntry = entries.filter((entry) => entry.name !== manifest.entry);
  expectCode(() => readRunbaArchive(buildZip(missingEntry), { source: 'missing' }), 'MANIFEST_INVALID');
  const badIcon = entries.map((entry) => (entry.name === manifest.icon ? { name: entry.name, data: 'not-png' } : entry));
  expectCode(() => readRunbaArchive(buildZip(badIcon), { source: 'icon' }), 'MANIFEST_INVALID');
  const badManifest = entries.map((entry) => {
    if (entry.name !== 'plugin.json') return entry;
    const value = JSON.parse(entry.data.toString('utf8'));
    value.permissions = ['telepathy'];
    return { name: entry.name, data: JSON.stringify(value) };
  });
  expectCode(() => readRunbaArchive(buildZip(badManifest), { source: 'manifest' }), 'MANIFEST_INVALID');
  const bomManifest = entries.map((entry) => {
    if (entry.name !== 'plugin.json') return entry;
    return { name: entry.name, data: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), entry.data]) };
  });
  expectCode(() => readRunbaArchive(buildZip(bomManifest), { source: 'bom' }), 'MANIFEST_INVALID');
});

test('远程资产下载使用真实 loopback HTTP，校验重定向、允许主机、大小、摘要与断网', async (t) => {
  const sample = makeSampleRunba('json-editor');
  let mode = 'ok';
  const server = await startLoopbackServer((request, response) => {
    const path = new URL(request.url, 'http://127.0.0.1').pathname;
    if (mode === 'offline') {
      request.socket.destroy();
      return;
    }
    if (path === '/redirect.runba') {
      response.statusCode = 302;
      response.setHeader('location', '/pkg.runba');
      response.end();
      return;
    }
    if (path === '/bad-redirect.runba') {
      response.statusCode = 302;
      response.setHeader('location', 'http://localhost/pkg.runba');
      response.end();
      return;
    }
    if (path === '/too-big.runba') {
      response.statusCode = 200;
      response.setHeader('content-length', String(sample.size + 100));
      response.end(sample.bytes);
      return;
    }
    if (path === '/short.runba') {
      response.statusCode = 200;
      response.end(sample.bytes.subarray(0, sample.size - 1));
      return;
    }
    if (path === '/slow.runba') {
      setTimeout(() => {
        response.statusCode = 200;
        response.end(sample.bytes);
      }, 300);
      return;
    }
    if (path === '/pkg.runba') {
      response.statusCode = 200;
      response.setHeader('content-length', String(sample.size));
      response.end(sample.bytes);
      return;
    }
    response.statusCode = 404;
    response.end();
  });
  t.after(async () => server.close());

  const options = {
    policy: ASSET_POLICIES.LOOPBACK_TEST,
    allowedHosts: ['127.0.0.1'],
    expectedSize: sample.size,
    timeoutMs: 2000,
  };
  const good = await downloadAsset(`${server.baseUrl}pkg.runba`, options);
  assert.ok(good.equals(sample.bytes));
  const redirected = await downloadAsset(`${server.baseUrl}redirect.runba`, options);
  assert.ok(redirected.equals(sample.bytes));
  assert.ok(server.requests.length >= 2);
  await expectReject(downloadAsset(`${server.baseUrl}bad-redirect.runba`, options), 'ASSET_URL_FORBIDDEN');
  await expectReject(downloadAsset(`${server.baseUrl}pkg.runba`, { ...options, allowedHosts: ['downloads.example.invalid'] }), 'ASSET_URL_FORBIDDEN');
  await expectReject(downloadAsset(`${server.baseUrl}pkg.runba`, { ...options, allowedHosts: [] }), 'ASSET_POLICY_REQUIRED');
  await expectReject(downloadAsset(`${server.baseUrl}too-big.runba`, options), 'ASSET_SIZE_MISMATCH');
  await expectReject(downloadAsset(`${server.baseUrl}short.runba`, options), 'ASSET_SIZE_MISMATCH');
  await expectReject(downloadAsset(`${server.baseUrl}slow.runba`, { ...options, timeoutMs: 30 }), 'ASSET_DOWNLOAD_FAILED');
  const wrongHash = createHash('sha256').update('different').digest('hex');
  const root = createWorkspace(t);
  await expectReject(
    verifyRegisteredArtifact({
      plugin: { id: 'runba.json-editor' },
      version: {
        version: '1.0.0',
        assetUrl: `${server.baseUrl}pkg.runba`,
        size: sample.size,
        sha256: wrongHash,
      },
      root,
      options: {
        assetPolicy: ASSET_POLICIES.LOOPBACK_TEST,
        allowedAssetHosts: ['127.0.0.1'],
        timeoutMs: 2000,
      },
    }),
    'ASSET_HASH_MISMATCH',
  );
  mode = 'offline';
  await expectReject(downloadAsset(`${server.baseUrl}pkg.runba`, options), 'ASSET_DOWNLOAD_FAILED');
});

test('远程下载正式策略拒绝 loopback、明文 HTTP 与未配置主机清单', async (t) => {
  for (const url of ['http://127.0.0.1:8080/pkg.runba', 'https://localhost/pkg.runba', 'https://127.0.0.1/pkg.runba']) {
    assert.throws(
      () => validateRemoteAssetUrl(url, { policy: ASSET_POLICIES.PRODUCTION, allowedHosts: ['downloads.example.invalid'] }),
      (error) => error.code === 'ASSET_URL_FORBIDDEN',
    );
  }
  assert.throws(
    () => validateRemoteAssetUrl('https://downloads.example.invalid/pkg.runba', { policy: ASSET_POLICIES.PRODUCTION, allowedHosts: [] }),
    (error) => error.code === 'ASSET_POLICY_REQUIRED',
  );
  assert.throws(
    () => validateRemoteAssetUrl('https://other.example.invalid/pkg.runba', { policy: ASSET_POLICIES.PRODUCTION, allowedHosts: ['downloads.example.invalid'] }),
    (error) => error.code === 'ASSET_URL_FORBIDDEN',
  );
  assert.equal(
    validateRemoteAssetUrl('https://downloads.example.invalid/pkg.runba', { policy: ASSET_POLICIES.PRODUCTION, allowedHosts: ['downloads.example.invalid'] }).pathname,
    '/pkg.runba',
  );
  const server = await startLoopbackServer((request, response) => {
    response.statusCode = 200;
    response.end('x');
  });
  t.after(async () => server.close());
  await expectReject(downloadAsset(`${server.baseUrl}pkg.runba`, { policy: ASSET_POLICIES.PRODUCTION, allowedHosts: ['127.0.0.1'], expectedSize: 1 }), 'ASSET_URL_FORBIDDEN');
});
