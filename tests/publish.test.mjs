// @author kongweiguang

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { validateCatalog } from '../../runba/sdk/src/index.ts';
import { loadSigningKey } from '../scripts/keys.mjs';
import { loadProductionConfig, publishRelease } from '../scripts/publish.mjs';
import { loadRegistry } from '../scripts/registry.mjs';
import {
  acceptCatalogSnapshot,
  digestCatalog,
  parseSignatureFile,
  verifyCatalogSignature,
} from '../scripts/signature.mjs';
import {
  SNAPSHOT_ROOT,
  cleanupStaleSnapshotTemps,
  inspectSite,
  validateReadbackBaseUrl,
  writeSnapshotAtomic,
} from '../scripts/site.mjs';
import { updateReadme } from '../scripts/catalog.mjs';
import {
  MARKET_ROOT,
  createTempDir,
  createWorkspace,
  makeSampleRunba,
  privateKeyPem,
  readContractManifest,
  stageLocalAsset,
  startLoopbackServer,
  startStaticSiteServer,
  testKeyPair,
  writeRegistration,
  writeTestKeyring,
} from './helpers.mjs';

async function expectCode(promise, code) {
  await assert.rejects(promise, (error) => {
    assert.equal(error.code, code, `期望 ${code}，实际 ${error.code}: ${error.message}`);
    return true;
  });
}

function envFor(pair) {
  return { RUNBA_MARKET_PRIVATE_KEY_PEM: privateKeyPem(pair) };
}

/** 与下方固定的历史登记匹配，保留真实清单的其他字段供 SDK 校验。 */
async function setupPublish(t, { siteDir: configuredSiteDir } = {}) {
  const root = createWorkspace(t);
  const sample = makeSampleRunba('json-editor', { manifest: { ...readContractManifest('json-editor'), version: '1.0.0' } });
  const assetPath = 'json-editor-1.0.0.runba';
  stageLocalAsset(root, assetPath, sample.bytes);
  const pluginFile = writeRegistration(root, {
    sampleName: 'json-editor',
    manifest: sample.manifest,
    version: '1.0.0',
    publishedAt: '2026-12-01T00:00:00Z',
    size: sample.size,
    sha256: sample.sha256,
    assetPath,
  });
  updateReadme(root, loadRegistry(root));
  const pairA = testKeyPair(1);
  const keyring = writeTestKeyring(root, [{ pair: pairA, status: 'active' }]);
  const signingKey = loadSigningKey({ keyring, env: envFor(pairA) });
  const siteDir = configuredSiteDir ?? join(root, 'public');
  if (configuredSiteDir !== undefined) mkdirSync(siteDir, { recursive: true });
  const server = await startStaticSiteServer(siteDir);
  t.after(async () => server.close());
  const publish = (overrides = {}) =>
    publishRelease({
      root,
      siteDir,
      keyring,
      signingKey,
      readbackBaseUrl: server.baseUrl,
      readbackPolicy: 'loopback-test',
      assetDir: join(root, '_dl'),
      fetchImpl: fetch,
      ...overrides,
    });
  return { root, sample, assetPath, pluginFile, pairA, keyring, signingKey, siteDir, server, publish };
}

function readFixed(root, name = 'catalog.json') {
  return readFileSync(join(root, 'public', name));
}

function snapshotNames(root) {
  return readdirSync(join(root, 'public', SNAPSHOT_ROOT), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.tmp-'))
    .map((entry) => entry.name)
    .sort((left, right) => Number(left) - Number(right));
}

test('发布写入不可变快照、更新固定入口并真实 HTTP 回读，重复发布幂等', async (t) => {
  const ctx = await setupPublish(t);
  const first = await ctx.publish();
  assert.equal(first.changed, true);
  assert.equal(first.newSnapshot, true);
  assert.equal(first.repaired, false);
  assert.equal(first.sequence, 1);
  assert.equal(first.keyIdHex, ctx.pairA.keyIdHex);
  assert.deepEqual(snapshotNames(ctx.root), ['1']);
  const snapshotCatalog = readFileSync(join(ctx.root, 'public', 'snapshots', '1', 'catalog.json'));
  const snapshotSignature = readFileSync(join(ctx.root, 'public', 'snapshots', '1', 'catalog.json.minisig'), 'utf8');
  assert.ok(snapshotCatalog.equals(readFixed(ctx.root)));
  assert.equal(snapshotSignature, readFixed(ctx.root, 'catalog.json.minisig').toString('utf8'));
  assert.ok(snapshotCatalog.toString('utf8').endsWith('}\n'));
  assert.ok(snapshotSignature.endsWith('\n') && !snapshotSignature.endsWith('\n\n'));
  const verified = verifyCatalogSignature({
    catalogBytes: snapshotCatalog,
    signatureText: snapshotSignature,
    publicKey: ctx.pairA.publicKeyText,
  });
  assert.equal(verified.sequence, 1);
  assert.equal(verified.digest, first.digest);
  assert.equal(validateCatalog(verified.catalog).ok, true);
  const accepted = acceptCatalogSnapshot({
    catalogBytes: snapshotCatalog,
    signatureText: snapshotSignature,
    keyRing: ctx.keyring.ring,
    state: null,
  });
  assert.equal(accepted.nextState.lastSequence, 1);
  const requestPaths = ctx.server.requests.map((item) => item.url);
  for (const expected of [
    '/snapshots/1/catalog.json',
    '/snapshots/1/catalog.json.minisig',
    '/catalog.json',
    '/catalog.json.minisig',
  ]) {
    assert.ok(requestPaths.includes(expected), `缺少真实 HTTP 回读 ${expected}`);
  }
  assert.ok(
    requestPaths.indexOf('/snapshots/1/catalog.json') < requestPaths.indexOf('/catalog.json'),
    '必须先发布并回读不可变快照，再更新固定入口',
  );
  const requestCount = ctx.server.requests.length;
  const second = await ctx.publish();
  assert.equal(second.changed, false);
  assert.equal(second.newSnapshot, false);
  assert.equal(second.idempotent, true);
  assert.equal(second.sequence, 1);
  assert.ok(ctx.server.requests.length > requestCount, '重复发布也必须真实回读验证');

  writeFileSync(ctx.pluginFile, `${readFileSync(ctx.pluginFile, 'utf8')}yanked = true\n`);
  const third = await ctx.publish();
  assert.equal(third.changed, true);
  assert.equal(third.sequence, 2);
  assert.deepEqual(snapshotNames(ctx.root), ['1', '2']);
  assert.ok(readFileSync(join(ctx.root, 'public', 'snapshots', '1', 'catalog.json')).equals(snapshotCatalog));
  const fixed2 = verifyCatalogSignature({
    catalogBytes: readFixed(ctx.root),
    signatureText: readFixed(ctx.root, 'catalog.json.minisig').toString('utf8'),
    publicKey: ctx.pairA.publicKeyText,
  });
  assert.equal(fixed2.sequence, 2);
  assert.equal(fixed2.catalog.plugins[0].versions[0].yanked, true);
  assert.equal(fixed2.digest, third.digest);
});

test('拒绝序号回退、同序替换与跳号，不覆盖既有快照', async (t) => {
  const ctx = await setupPublish(t);
  await ctx.publish();
  const fixed1 = readFixed(ctx.root);
  writeFileSync(ctx.pluginFile, readFileSync(ctx.pluginFile, 'utf8').replace(/^name = .*$/mu, 'name = "JSON 编辑器 v2"'));
  await expectCode(ctx.publish({ requestedSequence: 1 }), 'SEQUENCE_CONFLICT');
  assert.ok(readFixed(ctx.root).equals(fixed1));
  await expectCode(ctx.publish({ requestedSequence: 3 }), 'SEQUENCE_GAP');
  const second = await ctx.publish();
  assert.equal(second.sequence, 2);
  const fixed2 = readFixed(ctx.root);
  await expectCode(ctx.publish({ requestedSequence: 1 }), 'SEQUENCE_ROLLBACK');
  writeFileSync(ctx.pluginFile, readFileSync(ctx.pluginFile, 'utf8').replace(/^name = .*$/mu, 'name = "JSON 编辑器 v3"'));
  await expectCode(ctx.publish({ requestedSequence: 2 }), 'SEQUENCE_CONFLICT');
  assert.ok(readFixed(ctx.root).equals(fixed2));
  assert.throws(
    () => writeSnapshotAtomic(ctx.siteDir, 2, Buffer.from('{"schemaVersion":1,"sequence":2,"plugins":[]}\n'), readFixed(ctx.root, 'catalog.json.minisig').toString('utf8')),
    (error) => error.code === 'SEQUENCE_CONFLICT',
  );
});

test('损坏固定入口从最新快照恢复；损坏快照失败关闭且不覆盖历史', async (t) => {
  const ctx = await setupPublish(t);
  const first = await ctx.publish();
  const originalCatalog = readFixed(ctx.root);
  const originalSignature = readFixed(ctx.root, 'catalog.json.minisig');
  const before = ctx.server.requests.length;
  writeFileSync(join(ctx.root, 'public', 'catalog.json'), Buffer.from('{"tampered":true}\n'));
  const repaired = await ctx.publish();
  assert.equal(repaired.changed, true);
  assert.equal(repaired.repaired, true);
  assert.equal(repaired.newSnapshot, false);
  assert.equal(repaired.sequence, 1);
  assert.ok(readFixed(ctx.root).equals(originalCatalog));
  assert.ok(readFixed(ctx.root, 'catalog.json.minisig').equals(originalSignature));
  assert.ok(ctx.server.requests.length > before, '修复后必须重新回读');

  writeFileSync(join(ctx.root, 'public', 'catalog.json.minisig'), 'corrupted signature\n');
  const repairedSignature = await ctx.publish();
  assert.equal(repairedSignature.repaired, true);
  assert.ok(readFixed(ctx.root, 'catalog.json.minisig').equals(originalSignature));

  writeFileSync(join(ctx.root, 'public', 'snapshots', '1', 'catalog.json'), Buffer.from('corrupted snapshot\n'));
  await expectCode(ctx.publish(), 'SNAPSHOT_CORRUPT');
  assert.ok(readFixed(ctx.root).equals(originalCatalog), '快照损坏时不得改写固定入口或历史');
  assert.equal(readFileSync(join(ctx.root, 'public', 'snapshots', '1', 'catalog.json'), 'utf8'), 'corrupted snapshot\n');
  assert.equal(first.digest, digestCatalog(originalCatalog));
});

test('损坏固定入口且没有可恢复快照时明确拒绝', async (t) => {
  const root = createWorkspace(t);
  const sample = makeSampleRunba('json-editor');
  stageLocalAsset(root, 'pkg.runba', sample.bytes);
  writeRegistration(root, {
    sampleName: 'json-editor',
    manifest: sample.manifest,
    size: sample.size,
    sha256: sample.sha256,
    assetPath: 'pkg.runba',
  });
  updateReadme(root, loadRegistry(root));
  const pair = testKeyPair(2);
  const keyring = writeTestKeyring(root, [{ pair, status: 'active' }]);
  const signingKey = loadSigningKey({ keyring, env: envFor(pair) });
  const siteDir = join(root, 'public');
  writeFileSync(join(siteDir, 'catalog.json'), 'broken\n');
  const server = await startStaticSiteServer(siteDir);
  t.after(async () => server.close());
  await expectCode(
    publishRelease({
      root,
      siteDir,
      keyring,
      signingKey,
      readbackBaseUrl: server.baseUrl,
      readbackPolicy: 'loopback-test',
      assetDir: join(root, '_dl'),
    }),
    'FIXED_ENTRY_CORRUPT',
  );
});

test('中断在快照写完后可恢复：补齐固定入口而不重写快照或跳号', async (t) => {
  const ctx = await setupPublish(t);
  await ctx.publish();
  writeFileSync(ctx.pluginFile, `${readFileSync(ctx.pluginFile, 'utf8')}yanked = true\n`);
  const fixed1 = readFixed(ctx.root);
  await assert.rejects(
    ctx.publish({
      onStage(stage) {
        if (stage === 'after-snapshot-write') throw new Error('simulated interruption after snapshot');
      },
    }),
    /simulated interruption/,
  );
  assert.deepEqual(snapshotNames(ctx.root), ['1', '2']);
  assert.ok(readFixed(ctx.root).equals(fixed1), '未到固定入口更新阶段时固定入口应保持旧值');
  const resumed = await ctx.publish();
  assert.equal(resumed.repaired, true);
  assert.equal(resumed.newSnapshot, false);
  assert.equal(resumed.sequence, 2);
  assert.deepEqual(snapshotNames(ctx.root), ['1', '2']);
  const fixed2 = verifyCatalogSignature({
    catalogBytes: readFixed(ctx.root),
    signatureText: readFixed(ctx.root, 'catalog.json.minisig').toString('utf8'),
    publicKey: ctx.pairA.publicKeyText,
  });
  assert.equal(fixed2.sequence, 2);
  assert.equal(fixed2.catalog.plugins[0].versions[0].yanked, true);

  writeFileSync(ctx.pluginFile, readFileSync(ctx.pluginFile, 'utf8').replace(/^name = .*$/mu, 'name = "JSON 编辑器 v3"'));
  await assert.rejects(
    ctx.publish({
      onStage(stage) {
        if (stage === 'after-snapshot-readback') throw new Error('simulated interruption before fixed');
      },
    }),
    /simulated interruption before fixed/,
  );
  const resumedAgain = await ctx.publish();
  assert.equal(resumedAgain.repaired, true);
  assert.equal(resumedAgain.sequence, 3);
  assert.deepEqual(snapshotNames(ctx.root), ['1', '2', '3']);
});

test('固定入口写完后回读前中断：重试幂等确认而不新建下一序号', async (t) => {
  const ctx = await setupPublish(t);
  await ctx.publish();
  writeFileSync(ctx.pluginFile, readFileSync(ctx.pluginFile, 'utf8').replace(/^name = .*$/mu, 'name = "JSON 编辑器 v2"'));
  await assert.rejects(
    ctx.publish({
      onStage(stage) {
        if (stage === 'after-fixed-write') throw new Error('simulated interruption after fixed');
      },
    }),
    /simulated interruption after fixed/,
  );
  assert.deepEqual(snapshotNames(ctx.root), ['1', '2']);
  const fixedDigest = digestCatalog(readFixed(ctx.root));
  const retry = await ctx.publish();
  assert.equal(retry.sequence, 2);
  assert.equal(retry.newSnapshot, false);
  assert.equal(retry.idempotent, true);
  assert.equal(retry.changed, false);
  assert.equal(digestCatalog(readFixed(ctx.root)), fixedDigest);
  assert.deepEqual(snapshotNames(ctx.root), ['1', '2']);
});

test('断网导致回读失败时保留旧固定入口，恢复网络后补齐同一快照', async (t) => {
  const ctx = await setupPublish(t);
  await ctx.publish();
  const fixed1 = readFixed(ctx.root);
  writeFileSync(ctx.pluginFile, `${readFileSync(ctx.pluginFile, 'utf8')}yanked = true\n`);
  ctx.server.setOffline(true);
  await expectCode(ctx.publish(), 'READBACK_FAILED');
  assert.ok(readFixed(ctx.root).equals(fixed1));
  assert.deepEqual(snapshotNames(ctx.root), ['1', '2']);
  ctx.server.setOffline(false);
  const resumed = await ctx.publish();
  assert.equal(resumed.repaired, true);
  assert.equal(resumed.sequence, 2);
  assert.deepEqual(snapshotNames(ctx.root), ['1', '2']);
  const fixed2 = verifyCatalogSignature({
    catalogBytes: readFixed(ctx.root),
    signatureText: readFixed(ctx.root, 'catalog.json.minisig').toString('utf8'),
    publicKey: ctx.pairA.publicKeyText,
  });
  assert.equal(fixed2.sequence, 2);
});

test('回读验证使用真实 HTTP 字节，响应被篡改时不写入固定入口并失败', async (t) => {
  const ctx = await setupPublish(t);
  await ctx.server.close();
  const root = ctx.root;
  const server = await startLoopbackServer((request, response) => {
    const pathname = new URL(request.url, 'http://127.0.0.1').pathname;
    if (pathname === '/snapshots/1/catalog.json') {
      const original = readFileSync(join(root, 'public', 'snapshots', '1', 'catalog.json'));
      response.statusCode = 200;
      response.end(Buffer.concat([original, Buffer.from(' ')]));
      return;
    }
    const target = join(root, 'public', ...pathname.split('/').filter(Boolean));
    try {
      const bytes = readFileSync(target);
      response.statusCode = 200;
      response.end(bytes);
    } catch {
      response.statusCode = 404;
      response.end();
    }
  });
  t.after(async () => server.close());
  await expectCode(
    publishRelease({
      root,
      siteDir: join(root, 'public'),
      keyring: ctx.keyring,
      signingKey: ctx.signingKey,
      readbackBaseUrl: server.baseUrl,
      readbackPolicy: 'loopback-test',
      assetDir: join(root, '_dl'),
    }),
    'READBACK_FAILED',
  );
  assert.equal(existsSync(join(root, 'public', 'catalog.json')), false);
  assert.ok(server.requests.some((item) => item.url === '/snapshots/1/catalog.json'));
});

test('密钥轮换与撤销：旧键只能验证上界历史，新快照必须由 active 键签发', async (t) => {
  const ctx = await setupPublish(t);
  const pairB = testKeyPair(3);
  const pairC = testKeyPair(4);
  const first = await ctx.publish();
  const keyringRotated = writeTestKeyring(ctx.root, [
    { pair: ctx.pairA, status: 'retired', acceptedUpToSequence: 1 },
    { pair: pairB, status: 'active' },
  ]);
  const signingKeyB = loadSigningKey({ keyring: keyringRotated, env: envFor(pairB) });
  assert.throws(
    () => loadSigningKey({ keyring: keyringRotated, env: envFor(ctx.pairA) }),
    (error) => error.code === 'KEY_NOT_ACTIVE',
  );
  await expectCode(
    ctx.publish({ keyring: keyringRotated, signingKey: ctx.signingKey }),
    'KEY_NOT_ACTIVE',
  );
  const rotated = await ctx.publish({ keyring: keyringRotated, signingKey: signingKeyB });
  assert.equal(rotated.sequence, 2);
  assert.equal(rotated.keyIdHex, pairB.keyIdHex);
  assert.equal(rotated.catalog.plugins[0].id, 'runba.json-editor');
  assert.ok(parseSignatureFile(readFixed(ctx.root, 'catalog.json.minisig').toString('utf8')).keyId.equals(pairB.keyId));
  assert.notEqual(rotated.digest, first.digest);
  const oldSnapshot = readFileSync(join(ctx.root, 'public', 'snapshots', '1', 'catalog.json'));
  const oldSignature = readFileSync(join(ctx.root, 'public', 'snapshots', '1', 'catalog.json.minisig'), 'utf8');
  assert.equal(
    verifyCatalogSignature({ catalogBytes: oldSnapshot, signatureText: oldSignature, publicKey: ctx.pairA.publicKeyText }).sequence,
    1,
  );
  const accepted2 = acceptCatalogSnapshot({
    catalogBytes: readFixed(ctx.root),
    signatureText: readFixed(ctx.root, 'catalog.json.minisig').toString('utf8'),
    keyRing: keyringRotated.ring,
    state: { lastSequence: 1, lastDigest: digestCatalog(oldSnapshot) },
  });
  assert.equal(accepted2.sequence, 2);
  assert.equal(accepted2.keyIdHex, pairB.keyIdHex);

  const keyringRevoked = writeTestKeyring(ctx.root, [
    { pair: ctx.pairA, status: 'revoked' },
    { pair: pairB, status: 'active' },
  ]);
  assert.throws(
    () =>
      acceptCatalogSnapshot({
        catalogBytes: oldSnapshot,
        signatureText: oldSignature,
        keyRing: keyringRevoked.ring,
      }),
    (error) => error.code === 'REVOKED_KEY',
  );
  writeFileSync(ctx.pluginFile, `${readFileSync(ctx.pluginFile, 'utf8')}yanked = true\n`);
  const signingKeyB2 = loadSigningKey({ keyring: keyringRevoked, env: envFor(pairB) });
  const afterRevoke = await ctx.publish({ keyring: keyringRevoked, signingKey: signingKeyB2 });
  assert.equal(afterRevoke.sequence, 3);
  assert.ok(parseSignatureFile(readFixed(ctx.root, 'catalog.json.minisig').toString('utf8')).keyId.equals(pairB.keyId));

  writeFileSync(ctx.pluginFile, readFileSync(ctx.pluginFile, 'utf8').replace(/\nyanked = true\n$/u, '\n'));
  await expectCode(ctx.publish({ keyring: keyringRevoked, signingKey: signingKeyB2 }), 'HISTORY_MUTATED');
  assert.equal(digestCatalog(readFixed(ctx.root)), afterRevoke.digest);
  assert.throws(
    () => loadSigningKey({ keyring: keyringRevoked, env: envFor(pairC) }),
    (error) => error.code === 'KEY_NOT_ACTIVE',
  );
});

// 正式仓已配置公钥环，用空工作区保留 CLI 的缺公钥负例，避免把缺私钥误判为缺公钥。
test('生产入口缺少密钥/公钥/回读配置时明确拒绝，且不接受 loopback 或假地址', async (t) => {
  const root = createWorkspace(t);
  const sample = makeSampleRunba('json-editor');
  stageLocalAsset(root, 'pkg.runba', sample.bytes);
  writeRegistration(root, {
    sampleName: 'json-editor',
    manifest: sample.manifest,
    size: sample.size,
    sha256: sample.sha256,
    assetPath: 'pkg.runba',
  });
  updateReadme(root, loadRegistry(root));
  const pair = testKeyPair(5);
  assert.throws(
    () => loadProductionConfig({ root, env: {} }),
    (error) => error.code === 'KEYRING_REQUIRED',
  );
  const keyring = writeTestKeyring(root, [{ pair, status: 'active' }]);
  assert.ok(keyring);
  assert.throws(
    () => loadProductionConfig({ root, env: {} }),
    (error) => error.code === 'PRIVATE_KEY_REQUIRED',
  );
  assert.throws(
    () => loadProductionConfig({ root, env: envFor(pair) }),
    (error) => error.code === 'PUBLISH_CONFIG_REQUIRED',
  );
  assert.throws(
    () => loadProductionConfig({
      root,
      env: { ...envFor(pair), RUNBA_MARKET_READBACK_URL: 'http://127.0.0.1:9999/' },
    }),
    (error) => error.code === 'PUBLISH_CONFIG_INVALID',
  );
  const config = loadProductionConfig({
    root,
    env: { ...envFor(pair), RUNBA_MARKET_READBACK_URL: 'https://market.example.invalid/' },
  });
  assert.equal(config.readbackPolicy, 'production');
  assert.equal(config.assetPolicy, 'production');
  const defaultPaths = loadProductionConfig({
    root,
    env: {
      ...envFor(pair),
      RUNBA_MARKET_READBACK_URL: 'https://market.example.invalid/',
      RUNBA_MARKET_SITE_DIR: '',
      RUNBA_MARKET_ASSET_DIR: '',
    },
  });
  assert.equal(defaultPaths.siteDir, join(root, 'public'));
  assert.equal(defaultPaths.assetDir, join(root, '_dl'));
  await expectCode(
    publishRelease({
      root,
      ...config,
      readbackBaseUrl: 'http://127.0.0.1:9999/',
      assetDir: join(root, '_dl'),
      fetchImpl: async () => {
        throw new Error('不应访问网络');
      },
    }),
    'PUBLISH_CONFIG_INVALID',
  );
  assert.equal(existsSync(join(root, 'public', 'catalog.json')), false);
  assert.equal(existsSync(join(root, 'public', 'snapshots')), false);

  const cli = join(MARKET_ROOT, 'scripts', 'runba-market.mjs');
  const env = { ...process.env, RUNBA_MARKET_PRIVATE_KEY_PEM: '', RUNBA_MARKET_READBACK_URL: '' };
  const emptyRoot = createWorkspace(t);
  const missingRing = spawnSync(process.execPath, [cli, 'publish', '--root', emptyRoot], { env, encoding: 'utf8' });
  assert.notEqual(missingRing.status, 0);
  assert.match(missingRing.stderr, /\[KEYRING_REQUIRED\]/);
  assert.equal(existsSync(join(emptyRoot, 'public', 'catalog.json')), false);
  const repoPublish = spawnSync(process.execPath, [cli, 'publish'], { cwd: MARKET_ROOT, env, encoding: 'utf8' });
  assert.notEqual(repoPublish.status, 0);
  assert.match(repoPublish.stderr, /\[PRIVATE_KEY_REQUIRED\]/);
  assert.equal(existsSync(join(MARKET_ROOT, 'public', 'catalog.json')), false);
  const tempPublish = spawnSync(process.execPath, [cli, 'publish', '--root', root], { cwd: MARKET_ROOT, env, encoding: 'utf8' });
  assert.notEqual(tempPublish.status, 0);
  assert.match(tempPublish.stderr, /\[PRIVATE_KEY_REQUIRED\]/);
  assert.equal(existsSync(join(root, 'public', 'catalog.json')), false);
});

test('公钥环拒绝私钥材料、缺失文件与非法状态，回读地址测试策略边界明确', async (t) => {
  const root = createWorkspace(t);
  const pair = testKeyPair(6);
  writeFileSync(join(root, 'keys', 'bad.pub'), `-----BEGIN ${'PRIVATE KEY'}-----\nsecret\n`);
  writeFileSync(join(root, 'keys', 'keyring.toml'), 'schemaVersion = 1\n[[keys]]\npublicKeyFile = "bad.pub"\nstatus = "active"\n');
  assert.throws(
    () => loadSigningKey({ keyring: null, env: envFor(pair) }),
    (error) => error.code === 'KEYRING_REQUIRED',
  );
  const { loadKeyring } = await import('../scripts/keys.mjs');
  assert.throws(
    () => loadKeyring(root, { required: true }),
    (error) => error.code === 'KEYRING_INVALID',
  );
  writeTestKeyring(root, [{ pair, status: 'active' }]);
  assert.throws(
    () => validateReadbackBaseUrl('http://127.0.0.1:1/', { policy: 'production' }),
    (error) => error.code === 'PUBLISH_CONFIG_INVALID',
  );
  assert.equal(
    validateReadbackBaseUrl('http://127.0.0.1:1/base', { policy: 'loopback-test' }),
    'http://127.0.0.1:1/base/',
  );
  assert.equal(
    validateReadbackBaseUrl('https://market.example.invalid/base', { policy: 'production' }),
    'https://market.example.invalid/base/',
  );
});

test('清单/资产未核实不能发布，历史不可替换检查在发布前拒绝', async (t) => {
  const ctx = await setupPublish(t);
  await ctx.publish();
  const before = readFixed(ctx.root);
  writeFileSync(
    ctx.pluginFile,
    readFileSync(ctx.pluginFile, 'utf8').replace(
      'https://downloads.example.invalid/packages/runba.json-editor-1.0.0.runba',
      'https://downloads.example.invalid/packages/runba.json-editor-1.0.0-replaced.runba',
    ),
  );
  await expectCode(ctx.publish(), 'HISTORY_MUTATED');
  assert.ok(readFixed(ctx.root).equals(before));
  assert.deepEqual(snapshotNames(ctx.root), ['1']);
  assert.equal(inspectSite(ctx.siteDir, { keyring: ctx.keyring }).fixed.sequence, 1);
  assert.ok(readContractManifest('json-editor').id === 'runba.json-editor');
});

test('check/build 使用统一配置站点目录，输出保护按真实路径且只读路径不删并行暂存', async (t) => {
  const externalSite = join(createTempDir(t, 'site'), 'mounted');
  const ctx = await setupPublish(t, { siteDir: externalSite });
  await ctx.publish();
  const staging = join(externalSite, SNAPSHOT_ROOT, '.tmp-parallel-keep');
  mkdirSync(staging, { recursive: true });
  const marker = Buffer.from([1, 2, 3, 4]);
  writeFileSync(join(staging, 'marker.bin'), marker);
  const cli = join(MARKET_ROOT, 'scripts', 'runba-market.mjs');
  const baseEnv = {
    ...process.env,
    RUNBA_MARKET_PRIVATE_KEY_PEM: '',
    RUNBA_MARKET_READBACK_URL: '',
    RUNBA_MARKET_ASSET_DIR: '',
    RUNBA_MARKET_ASSET_HOSTS: '',
  };
  const siteEnv = { ...baseEnv, RUNBA_MARKET_SITE_DIR: externalSite };
  const defaultEnv = { ...baseEnv, RUNBA_MARKET_SITE_DIR: '' };
  const withoutSite = spawnSync(process.execPath, [cli, 'check', '--root', ctx.root], {
    cwd: MARKET_ROOT,
    env: defaultEnv,
    encoding: 'utf8',
  });
  assert.equal(withoutSite.status, 0, withoutSite.stderr);
  assert.match(withoutSite.stdout, /snapshots=0/);
  const withSite = spawnSync(process.execPath, [cli, 'check', '--root', ctx.root], {
    cwd: MARKET_ROOT,
    env: siteEnv,
    encoding: 'utf8',
  });
  assert.equal(withSite.status, 0, withSite.stderr);
  assert.match(withSite.stdout, /snapshots=1 sequence=1/);
  inspectSite(externalSite, { keyring: ctx.keyring });
  assert.ok(existsSync(join(staging, 'marker.bin')), 'inspectSite 不得删除并行暂存目录');
  assert.ok(readFileSync(join(staging, 'marker.bin')).equals(marker));

  const previewDir = join(createTempDir(t, 'preview'), 'out');
  const build = spawnSync(
    process.execPath,
    [cli, 'build', '--root', ctx.root, '--out', previewDir],
    { cwd: MARKET_ROOT, env: siteEnv, encoding: 'utf8' },
  );
  assert.equal(build.status, 0, build.stderr);
  assert.match(build.stdout, /sequence=2/);
  assert.equal(JSON.parse(readFileSync(join(previewDir, 'catalog.json'), 'utf8')).sequence, 2);
  assert.ok(existsSync(join(staging, 'marker.bin')), 'build 只读检查也不得删除并行暂存目录');

  const catalogBefore = readFileSync(join(externalSite, 'catalog.json'));
  const directGuard = spawnSync(
    process.execPath,
    [cli, 'build', '--root', ctx.root, '--out', externalSite],
    { cwd: MARKET_ROOT, env: siteEnv, encoding: 'utf8' },
  );
  assert.notEqual(directGuard.status, 0);
  assert.match(directGuard.stderr, /PUBLISH_CONFIG_INVALID/);
  assert.ok(readFileSync(join(externalSite, 'catalog.json')).equals(catalogBefore));

  const aliasParent = createTempDir(t, 'junction');
  const alias = join(aliasParent, 'site-link');
  let linked = true;
  try {
    symlinkSync(externalSite, alias, 'junction');
  } catch (error) {
    if (error?.code === 'EPERM' || error?.code === 'EACCES') linked = false;
    else throw error;
  }
  if (linked) {
    const linkedGuard = spawnSync(
      process.execPath,
      [cli, 'build', '--root', ctx.root, '--out', alias],
      { cwd: MARKET_ROOT, env: siteEnv, encoding: 'utf8' },
    );
    assert.notEqual(linkedGuard.status, 0);
    assert.match(linkedGuard.stderr, /PUBLISH_CONFIG_INVALID/);
    assert.ok(readFileSync(join(externalSite, 'catalog.json')).equals(catalogBefore));
  }

  const oldTemp = join(externalSite, SNAPSHOT_ROOT, '.tmp-old-stale');
  mkdirSync(oldTemp);
  writeFileSync(join(oldTemp, 'x'), 'old');
  const oldDate = new Date('2000-01-01T00:00:00Z');
  utimesSync(oldTemp, oldDate, oldDate);
  inspectSite(externalSite, { keyring: ctx.keyring });
  assert.ok(existsSync(oldTemp), 'inspectSite 不得清理任何暂存目录，包括陈旧目录');
  assert.equal(cleanupStaleSnapshotTemps(externalSite, { maxAgeMs: 60 * 1000 }), 1);
  assert.equal(existsSync(oldTemp), false);
  assert.ok(existsSync(join(staging, 'marker.bin')), '清理陈旧暂存不得删除新鲜并行暂存');

  const originalToml = readFileSync(ctx.pluginFile, 'utf8');
  writeFileSync(
    ctx.pluginFile,
    originalToml.replace('runba.json-editor-1.0.0.runba', 'runba.json-editor-1.0.0-other.runba'),
  );
  const historyCheck = spawnSync(process.execPath, [cli, 'check', '--root', ctx.root], {
    cwd: MARKET_ROOT,
    env: siteEnv,
    encoding: 'utf8',
  });
  assert.notEqual(historyCheck.status, 0, '配置站点后 check 必须核对历史');
  assert.match(historyCheck.stderr, /HISTORY_MUTATED/);
  writeFileSync(ctx.pluginFile, originalToml);
});

test('登记或资产校验失败时，发布不得先修复固定入口', async (t) => {
  const ctx = await setupPublish(t);
  await ctx.publish();
  const validFixedCatalog = readFixed(ctx.root);
  const validFixedSignature = readFixed(ctx.root, 'catalog.json.minisig');
  const originalToml = readFileSync(ctx.pluginFile, 'utf8');

  writeFileSync(join(ctx.root, 'public', 'catalog.json'), Buffer.from('broken-fixed\n'));
  writeFileSync(
    ctx.pluginFile,
    originalToml.replace(
      'https://downloads.example.invalid/packages/runba.json-editor-1.0.0.runba',
      'https://downloads.example.invalid/packages/runba.json-editor-1.0.0-replaced.runba',
    ),
  );
  await expectCode(ctx.publish(), 'HISTORY_MUTATED');
  assert.equal(readFileSync(join(ctx.root, 'public', 'catalog.json'), 'utf8'), 'broken-fixed\n');
  assert.ok(readFixed(ctx.root, 'catalog.json.minisig').equals(validFixedSignature));
  assert.ok(readFileSync(join(ctx.root, 'public', 'snapshots', '1', 'catalog.json')).equals(validFixedCatalog));

  writeFileSync(ctx.pluginFile, originalToml);
  writeFileSync(join(ctx.root, 'public', 'catalog.json'), validFixedCatalog);
  writeFileSync(join(ctx.root, 'public', 'catalog.json.minisig'), validFixedSignature);
  writeFileSync(ctx.pluginFile, `${originalToml}yanked = true\n`);
  const second = await ctx.publish();
  assert.equal(second.sequence, 2);
  writeFileSync(join(ctx.root, 'public', 'catalog.json'), validFixedCatalog);
  writeFileSync(join(ctx.root, 'public', 'catalog.json.minisig'), validFixedSignature);
  unlinkSync(join(ctx.root, '_dl', 'json-editor-1.0.0.runba'));
  await expectCode(ctx.publish(), 'ASSET_SOURCE_MISSING');
  assert.ok(readFixed(ctx.root).equals(validFixedCatalog), '资产缺失时不得把落后固定入口提升到快照2');
  assert.ok(readFixed(ctx.root, 'catalog.json.minisig').equals(validFixedSignature));
  assert.deepEqual(snapshotNames(ctx.root), ['1', '2']);
});
