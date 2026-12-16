// @author kongweiguang

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { validateCatalog } from '../../runba/sdk/src/index.ts';
import {
  README_END,
  README_START,
  assertReadmeUpToDate,
  buildCatalogWithAssets,
  updateReadme,
} from '../scripts/catalog.mjs';
import { MarketError } from '../scripts/errors.mjs';
import { loadRegistry, assertHistoryImmutableCatalog } from '../scripts/registry.mjs';
import {
  MARKET_ROOT,
  createWorkspace,
  makeSampleRunba,
  readContractManifest,
  stageLocalAsset,
  writeRegistration,
} from './helpers.mjs';

function expectCode(run, code) {
  assert.throws(run, (error) => {
    assert.ok(error instanceof MarketError || error?.name === 'SignatureError', `期望稳定错误，实际 ${error?.name}: ${error?.message}`);
    assert.equal(error.code, code, `期望 ${code}，实际 ${error.code}: ${error.message}`);
    return true;
  });
}

/** 固定历史包版本，登记仍可单独改写以覆盖清单版本不符的负例。 */
function setupJsonEditor(t, options = {}) {
  const root = createWorkspace(t);
  const sample = makeSampleRunba('json-editor', { manifest: { ...readContractManifest('json-editor'), version: '1.0.0' } });
  const assetPath = 'json-editor-1.0.0.runba';
  stageLocalAsset(root, assetPath, sample.bytes);
  writeRegistration(root, {
    sampleName: 'json-editor',
    manifest: sample.manifest,
    version: '1.0.0',
    publishedAt: '2026-12-01T00:00:00Z',
    size: sample.size,
    sha256: sample.sha256,
    assetPath,
    ...options,
  });
  return { root, sample, assetPath };
}

test('构建目录生成确定字节、清单派生字段与 README 收录表', async (t) => {
  const { root, sample } = setupJsonEditor(t);
  updateReadme(root, loadRegistry(root));
  assertReadmeUpToDate(root, loadRegistry(root));
  const built = await buildCatalogWithAssets({ root, sequence: 1 });
  const catalog = built.catalog;
  assert.equal(catalog.schemaVersion, 1);
  assert.equal(catalog.sequence, 1);
  assert.equal(catalog.plugins.length, 1);
  const plugin = catalog.plugins[0];
  assert.equal(plugin.id, 'runba.json-editor');
  assert.equal(plugin.publisher.id, 'runba');
  assert.deepEqual(plugin.categories, ['developer-tools']);
  const version = plugin.versions[0];
  assert.equal(version.version, '1.0.0');
  assert.equal(version.apiVersion, 1);
  assert.equal(version.minHostVersion, sample.manifest.minHostVersion);
  assert.equal(version.runtime, 'nsh');
  assert.deepEqual(version.platforms, ['any']);
  assert.deepEqual(version.permissions, [...sample.manifest.permissions].sort());
  assert.deepEqual(version.download, {
    url: 'https://downloads.example.invalid/packages/runba.json-editor-1.0.0.runba',
    size: sample.size,
    sha256: sample.sha256,
  });
  assert.equal(version.publishedAt, '2026-12-01T00:00:00Z');
  assert.equal(version.yanked, undefined);
  assert.ok(built.catalogBytes.toString('utf8').endsWith('}\n'));
  assert.ok(!built.catalogBytes.toString('utf8').endsWith('\n\n'));
  assert.equal(validateCatalog(JSON.parse(built.catalogBytes.toString('utf8'))).ok, true);
  const second = await buildCatalogWithAssets({ root, sequence: 1 });
  assert.ok(second.catalogBytes.equals(built.catalogBytes), '确定性构建必须得到逐字节相同目录');
  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  assert.ok(readme.includes('runba.json-editor'));
  assert.ok(readme.includes('`1.0.0`'));
  assert.ok(readme.includes('developer-tools（开发工具）'));
  assertReadmeUpToDate(root, loadRegistry(root));
});

// 固定升级前后的两个版本，保证排序及下架断言与插件仓后续发版无关。
test('多版本目录按语义版本降序并按 SDK 校验权限与平台', async (t) => {
  const root = createWorkspace(t);
  const manifest100 = { ...readContractManifest('json-editor'), version: '1.0.0' };
  const manifest110 = { ...manifest100, version: '1.1.0' };
  const sample100 = makeSampleRunba('json-editor', { manifest: manifest100 });
  const sample110 = makeSampleRunba('json-editor', { manifest: manifest110 });
  stageLocalAsset(root, 'v100.runba', sample100.bytes);
  stageLocalAsset(root, 'v110.runba', sample110.bytes);
  writeRegistration(root, {
    sampleName: 'json-editor',
    manifest: manifest100,
    version: '1.0.0',
    publishedAt: '2026-12-01T00:00:00Z',
    size: sample100.size,
    sha256: sample100.sha256,
    assetPath: 'v100.runba',
    extraVersions: [
      {
        version: '1.1.0',
        publishedAt: '2026-12-05T00:00:00Z',
        downloadUrl: 'https://downloads.example.invalid/packages/runba.json-editor-1.1.0.runba',
        size: sample110.size,
        sha256: sample110.sha256,
        assetPath: 'v110.runba',
        yanked: true,
      },
    ],
  });
  const built = await buildCatalogWithAssets({ root, sequence: 3 });
  assert.deepEqual(built.catalog.plugins[0].versions.map((item) => item.version), ['1.1.0', '1.0.0']);
  assert.equal(built.catalog.plugins[0].versions[0].yanked, true);
  assert.equal(built.catalog.plugins[0].versions[1].yanked, undefined);
  updateReadme(root, built.registry);
  const readme = readFileSync(join(root, 'README.md'), 'utf8');
  assert.ok(readme.includes('`1.1.0`（已下架）'));
  assert.ok(readme.indexOf('`1.1.0`') < readme.indexOf('`1.0.0`'));
});

test('清单版本与登记版本不一致时拒绝生成目录', async (t) => {
  const { root, sample } = setupJsonEditor(t, { version: '1.1.0' });
  await assert.rejects(
    buildCatalogWithAssets({ root, sequence: 1 }),
    (error) => {
      assert.equal(error.code, 'CATALOG_INVALID');
      return true;
    },
  );
  assert.equal(sample.manifest.version, '1.0.0');
});

test('README 生成区保留外部内容、拒绝重复标记并检测漂移', (t) => {
  const root = createWorkspace(t, {
    readme: `# Title\n\n前置手写\n\n${README_START}\n旧内容\n${README_END}\n\n尾部手写\n\n\n`,
  });
  const registry = loadRegistry(root);
  updateReadme(root, registry);
  let text = readFileSync(join(root, 'README.md'), 'utf8');
  assert.ok(text.startsWith('# Title\n\n前置手写\n\n'));
  assert.ok(text.includes('尾部手写'));
  assert.ok(text.endsWith('尾部手写\n'));
  assert.ok(!text.endsWith('\n\n'));
  assertReadmeUpToDate(root, registry);
  writeFileSync(join(root, 'README.md'), text.replace('暂无已登记插件。', '被手工篡改'));
  expectCode(() => assertReadmeUpToDate(root, registry), 'README_OUT_OF_DATE');
  writeFileSync(join(root, 'README.md'), '# no markers\n');
  expectCode(() => updateReadme(root, registry), 'README_INVALID');
  writeFileSync(join(root, 'README.md'), `${README_START}\n${README_START}\n${README_END}\n`);
  expectCode(() => updateReadme(root, registry), 'README_INVALID');
});

test('来源和历史不可替换：拒绝替换下载元数据、删除插件与重新上架', async (t) => {
  const { root, sample } = setupJsonEditor(t);
  updateReadme(root, loadRegistry(root));
  const first = await buildCatalogWithAssets({ root, sequence: 1 });
  const pluginFile = join(root, 'plugins', 'runba.json-editor.toml');
  const originalToml = readFileSync(pluginFile, 'utf8');

  writeFileSync(
    pluginFile,
    originalToml.replace(
      'https://downloads.example.invalid/packages/runba.json-editor-1.0.0.runba',
      'https://downloads.example.invalid/packages/runba.json-editor-1.0.0-other.runba',
    ),
  );
  expectCode(() => loadRegistry(root, { previousCatalog: first.catalog }), 'HISTORY_MUTATED');
  await assert.rejects(
    buildCatalogWithAssets({ root, sequence: 2, previousCatalog: first.catalog }),
    (error) => error.code === 'HISTORY_MUTATED',
  );

  writeFileSync(pluginFile, originalToml);
  unlinkSync(pluginFile);
  expectCode(() => loadRegistry(root, { previousCatalog: first.catalog }), 'HISTORY_MUTATED');
  writeFileSync(pluginFile, originalToml);

  writeFileSync(pluginFile, `${originalToml}yanked = true\n`);
  const yankedBuild = await buildCatalogWithAssets({ root, sequence: 2, previousCatalog: first.catalog });
  assert.equal(yankedBuild.catalog.plugins[0].versions[0].yanked, true);
  writeFileSync(pluginFile, originalToml);
  expectCode(
    () => loadRegistry(root, { previousCatalog: yankedBuild.catalog }),
    'HISTORY_MUTATED',
  );
  assert.equal(sample.manifest.id, 'runba.json-editor');
});

test('完整目录历史核对覆盖清单派生字段、发布者与删除', () => {
  const previous = {
    schemaVersion: 1,
    sequence: 1,
    plugins: [
      {
        id: 'runba.a',
        publisher: { id: 'runba', name: 'Runba' },
        versions: [
          {
            version: '1.0.0',
            apiVersion: 1,
            minHostVersion: '1.0.0',
            platforms: ['any'],
            runtime: 'nsh',
            download: { url: 'https://downloads.example.invalid/a.runba', size: 1, sha256: 'a'.repeat(64) },
            permissions: ['clipboard.write'],
            publishedAt: '2026-12-01T00:00:00Z',
          },
        ],
      },
    ],
  };
  const clone = () => structuredClone(previous);
  const ok = clone();
  ok.sequence = 2;
  assert.doesNotThrow(() => assertHistoryImmutableCatalog(previous, ok));
  for (const mutate of [
    (catalog) => {
      catalog.plugins[0].versions[0].permissions = ['clipboard.read'];
    },
    (catalog) => {
      catalog.plugins[0].versions[0].platforms = ['windows'];
    },
    (catalog) => {
      catalog.plugins[0].versions[0].runtime = 'script';
    },
    (catalog) => {
      catalog.plugins[0].publisher.id = 'other';
    },
    (catalog) => {
      catalog.plugins = [];
    },
  ]) {
    const next = clone();
    mutate(next);
    expectCode(() => assertHistoryImmutableCatalog(previous, next), 'HISTORY_MUTATED');
  }
  const yankedPrevious = clone();
  yankedPrevious.plugins[0].versions[0].yanked = true;
  const unyanked = clone();
  delete unyanked.plugins[0].versions[0].yanked;
  expectCode(() => assertHistoryImmutableCatalog(yankedPrevious, unyanked), 'HISTORY_MUTATED');
});

test('CLI build 与 check 在隔离工作区可复跑', async (t) => {
  const { root } = setupJsonEditor(t);
  const cli = join(MARKET_ROOT, 'scripts', 'runba-market.mjs');
  const build = spawnSync(process.execPath, [cli, 'build', '--root', root], { encoding: 'utf8' });
  assert.equal(build.status, 0, build.stderr);
  assert.match(build.stdout, /build ok: plugins=1 versions=1 sequence=1/);
  const preview = JSON.parse(readFileSync(join(root, '_site', 'catalog.json'), 'utf8'));
  assert.equal(preview.plugins[0].id, 'runba.json-editor');
  assertReadmeUpToDate(root, loadRegistry(root));
  const check = spawnSync(process.execPath, [cli, 'check', '--root', root], { encoding: 'utf8' });
  assert.equal(check.status, 0, check.stderr);
  assert.match(check.stdout, /check ok: categories=4 plugins=1 snapshots=0/);
  assert.equal(JSON.parse(readFileSync(join(root, '_site', 'catalog.json'), 'utf8')).sequence, 1);
  assert.equal(existsSync(join(root, 'public', 'catalog.json')), false);
  const forbiddenOut = spawnSync(process.execPath, [cli, 'build', '--root', root, '--out', join(root, 'public')], { encoding: 'utf8' });
  assert.notEqual(forbiddenOut.status, 0);
  assert.match(forbiddenOut.stderr, /PUBLISH_CONFIG_INVALID/);
  assert.equal(existsSync(join(root, 'public', 'catalog.json')), false);
});

test('构建校验缺失或未核实资产时拒绝，不生成伪目录', async (t) => {
  const { root, sample } = setupJsonEditor(t);
  writeFileSync(join(root, '_dl', 'json-editor-1.0.0.runba'), Buffer.concat([sample.bytes, Buffer.from('x')]));
  await assert.rejects(
    buildCatalogWithAssets({ root, sequence: 1 }),
    (error) => error.code === 'ASSET_SIZE_MISMATCH',
  );
});
