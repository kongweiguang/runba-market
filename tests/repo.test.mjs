// @author kongweiguang

import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { extname, join, relative, sep } from 'node:path';
import test from 'node:test';
import { assertReadmeUpToDate, updateReadme } from '../scripts/catalog.mjs';
import { loadKeyring, loadSigningKey } from '../scripts/keys.mjs';
import { publishRelease } from '../scripts/publish.mjs';
import { loadRegistry } from '../scripts/registry.mjs';
import { formatKeyId, parsePublicKey } from '../scripts/signature.mjs';
import { FIXED_CATALOG, FIXED_SIGNATURE, SNAPSHOT_ROOT, inspectSite } from '../scripts/site.mjs';
import {
  MARKET_ROOT,
  createTempDir,
  createWorkspace,
  makeSampleRunba,
  privateKeyPem,
  readContractManifest,
  stageLocalAsset,
  startStaticSiteServer,
  testKeyPair,
  writeRegistration,
  writeTestKeyring,
} from './helpers.mjs';

const SKIP_DIRS = new Set(['.git', 'node_modules', '_site', '_dl', 'tmp', '.dev-data']);
const TEXT_EXTENSIONS = new Set(['.md', '.mjs', '.toml', '.yml', '.yaml', '.json']);
const TEST_VECTOR_KEY_ID = '4C476354A75A4756';

function listRepoFiles(root = MARKET_ROOT) {
  const files = [];
  const visit = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (SKIP_DIRS.has(entry.name)) continue;
        visit(join(dir, entry.name));
      } else if (entry.isFile()) {
        files.push(join(dir, entry.name));
      }
    }
  };
  visit(root);
  return files;
}

/** 保留作者头与结尾换行约束，人工维护的代码/文档/TOML 必须有合法署名；JSON 与生成快照除外。 */
function guardAuthoredText(files, root) {
  for (const path of files) {
    const rel = relative(root, path);
    const ext = extname(path);
    const name = path.split(sep).pop();
    if (!TEXT_EXTENSIONS.has(ext) && name !== '.gitignore' && name !== '.gitattributes') continue;
    const text = readFileSync(path, 'utf8');
    assert.ok(text.endsWith('\n'), `${rel} 缺少结尾换行`);
    const lines = text.split('\n');
    lines.pop();
    assert.ok(lines.length === 1 || lines[lines.length - 1].trim() !== '', `${rel} 末尾存在多余空行`);
    if (ext === '.json') continue;
    const head = lines.slice(0, 2).join('\n');
    assert.ok(head.includes('@author kongweiguang'), `${rel} 缺少 @author kongweiguang 合法注释`);
  }
}

/** 公钥目录守卫：允许正式公钥环，但拒绝私钥材料、非法/零公钥与公开测试向量公钥。 */
function guardKeys(root) {
  const keysDir = join(root, 'keys');
  assert.ok(existsSync(keysDir), '缺少 keys/');
  const entries = readdirSync(keysDir, { withFileTypes: true });
  let publicFileCount = 0;
  for (const entry of entries) {
    assert.ok(entry.isFile(), `keys/ 不应包含目录 ${entry.name}`);
    if (entry.name === 'README.md') continue;
    assert.ok(
      entry.name === 'keyring.toml' || entry.name.endsWith('.pub'),
      `keys/ 含未知文件 ${entry.name}`,
    );
    const text = readFileSync(join(keysDir, entry.name), 'utf8');
    assert.ok(!text.includes('PRIVATE KEY'), `keys/${entry.name} 包含私钥材料`);
    if (entry.name.endsWith('.pub')) {
      publicFileCount += 1;
      const parsed = parsePublicKey(text);
      assert.notEqual(formatKeyId(parsed.keyId), TEST_VECTOR_KEY_ID, '不得把公开测试向量公钥当作发布公钥');
      assert.ok(parsed.publicKey.some((byte) => byte !== 0), '公钥不得为全零占位值');
    }
  }
  const keyringPath = join(keysDir, 'keyring.toml');
  if (existsSync(keyringPath)) {
    loadKeyring(root, { required: true });
  } else {
    assert.equal(publicFileCount, 0, '存在 .pub 但没有 keys/keyring.toml 注册公钥环');
  }
}

function assertNonPlaceholderHost(url, label) {
  if (url === undefined) return;
  const host = new URL(url).hostname.toLowerCase();
  const reserved = host === 'localhost'
    || host.endsWith('.localhost')
    || host.endsWith('.invalid')
    || host.endsWith('.test')
    || host.endsWith('.example')
    || host === 'example.com'
    || host === 'example.org'
    || host === 'example.net';
  assert.equal(reserved, false, `${label} 使用保留测试域 ${host}，不得用于正式登记`);
}

/** 登记守卫：允许经校验的正式插件登记，只拒绝占位 URL/摘要、无效登记与 README 漂移。 */
function guardPlugins(root) {
  const registry = loadRegistry(root);
  assertReadmeUpToDate(root, registry);
  for (const plugin of registry.plugins) {
    assertNonPlaceholderHost(plugin.icon, `${plugin.id}.icon`);
    assertNonPlaceholderHost(plugin.repository, `${plugin.id}.repository`);
    assertNonPlaceholderHost(plugin.docs, `${plugin.id}.docs`);
    for (const version of plugin.versions) {
      const label = `${plugin.id}@${version.version}`;
      assertNonPlaceholderHost(version.downloadUrl, `${label}.downloadUrl`);
      assertNonPlaceholderHost(version.assetUrl, `${label}.assetUrl`);
      assert.ok(!/^([0-9a-f])\1{63}$/u.test(version.sha256), `${label}.sha256 不得是占位重复字符`);
    }
  }
}

/** 站点守卫：允许正式签名快照；拒绝无签名/假快照、固定入口损坏或与最新快照不一致。 */
function guardPublicSite(root) {
  const publicDir = join(root, 'public');
  if (!existsSync(publicDir)) return;
  const entries = readdirSync(publicDir, { withFileTypes: true });
  const allowed = new Set(['README.md', FIXED_CATALOG, FIXED_SIGNATURE, SNAPSHOT_ROOT]);
  for (const entry of entries) {
    assert.ok(allowed.has(entry.name), `public/ 含未知文件 ${entry.name}`);
    if (entry.name === SNAPSHOT_ROOT) assert.ok(entry.isDirectory(), 'public/snapshots 必须是目录');
    else assert.ok(entry.isFile(), `public/${entry.name} 必须是文件`);
  }
  const snapshotsDir = join(publicDir, SNAPSHOT_ROOT);
  const hasSnapshotEntries = existsSync(snapshotsDir)
    && readdirSync(snapshotsDir).some((name) => !name.startsWith('.tmp-'));
  const hasFixed = existsSync(join(publicDir, FIXED_CATALOG)) || existsSync(join(publicDir, FIXED_SIGNATURE));
  if (!hasSnapshotEntries && !hasFixed) return;
  const keyring = loadKeyring(root, { required: true });
  const inspected = inspectSite(publicDir, { keyring });
  assert.ok(inspected.latest !== null, '站点缺少不可变快照');
  assert.ok(inspected.fixed !== null && !inspected.fixedCorrupt, `固定入口损坏：${inspected.fixedIssue ?? '缺失'}`);
  assert.equal(inspected.fixed.sequence, inspected.latest.sequence, '固定入口未指向最新快照');
  assert.ok(inspected.fixed.catalogBytes.equals(inspected.latest.catalogBytes), '固定入口目录与最新快照不一致');
  assert.equal(inspected.fixed.signatureText, inspected.latest.signatureText, '固定入口签名与最新快照不一致');
  keyring.ring.assertUsable(inspected.fixed.entry, inspected.fixed.sequence);
}

function guardRepository(root = MARKET_ROOT) {
  const files = listRepoFiles(root);
  guardAuthoredText(files, root);
  guardKeys(root);
  guardPlugins(root);
  guardPublicSite(root);
  return files;
}

test('仓库文本文件结尾换行、作者头与生产数据守卫', () => {
  const files = guardRepository();
  assert.ok(files.length >= 20);
  assert.equal(existsSync(join(MARKET_ROOT, 'runba.schema.json')), false);
  const schemaCopies = files.filter((path) => path.endsWith('runba.schema.json'));
  assert.deepEqual(schemaCopies, [], '不得复制主仓 schema');
  const gitignore = readFileSync(join(MARKET_ROOT, '.gitignore'), 'utf8');
  for (const entry of ['/.dev-data/', '/tmp/', '/_site/', '/_dl/']) {
    assert.ok(gitignore.includes(entry), `.gitignore 缺少隔离目录 ${entry}`);
  }
  const gitattributes = readFileSync(join(MARKET_ROOT, '.gitattributes'), 'utf8');
  assert.ok(gitattributes.includes('public/catalog.json -text'));
  assert.ok(gitattributes.includes('public/catalog.json.minisig -text'));
  assert.ok(gitattributes.includes('public/snapshots/**/catalog.json -text'));
  assert.ok(gitattributes.includes('*.runba binary'));
});

test('生产数据守卫允许有效正式登记/公钥/签名快照并拒绝私钥/占位/假快照', async (t) => {
  const root = createWorkspace(t);
  const sample = makeSampleRunba('json-editor', {
    manifest: { ...readContractManifest('json-editor'), id: 'runba.json-editor' },
  });
  stageLocalAsset(root, 'json-editor-1.0.0.runba', sample.bytes);
  const pluginFile = writeRegistration(root, {
    sampleName: 'json-editor',
    manifest: sample.manifest,
    size: sample.size,
    sha256: sample.sha256,
    assetPath: 'json-editor-1.0.0.runba',
    downloadUrl: 'https://downloads.runba.dev/packages/runba.json-editor-1.0.0.runba',
    icon: 'https://downloads.runba.dev/icons/runba.json-editor.png',
  });
  updateReadme(root, loadRegistry(root));
  const pair = testKeyPair(7);
  const keyring = writeTestKeyring(root, [{ pair, status: 'active' }]);
  const signingKey = loadSigningKey({ keyring, env: { RUNBA_MARKET_PRIVATE_KEY_PEM: privateKeyPem(pair) } });
  const siteDir = join(root, 'public');
  const server = await startStaticSiteServer(siteDir);
  t.after(async () => server.close());
  await publishRelease({
    root,
    siteDir,
    keyring,
    signingKey,
    readbackBaseUrl: server.baseUrl,
    readbackPolicy: 'loopback-test',
    assetDir: join(root, '_dl'),
  });
  guardKeys(root);
  guardPlugins(root);
  guardPublicSite(root);

  writeFileSync(join(root, 'keys', `${TEST_VECTOR_KEY_ID}.pub`), `untrusted comment: test\nRWRWR1qnVGNHTAOhB7/zzhC+HXDdGOdLwJln5NYwm6UNXx3chmQSVTG4\n`);
  assert.throws(() => guardKeys(root), /公开测试向量公钥/);
  writeFileSync(join(root, 'keys', `${TEST_VECTOR_KEY_ID}.pub`), `-----BEGIN ${'PRIVATE KEY'}-----\nsecret\n`);
  assert.throws(() => guardKeys(root), /私钥材料/);
  unlinkSync(join(root, 'keys', `${TEST_VECTOR_KEY_ID}.pub`));
  assert.doesNotThrow(() => guardKeys(root));
  writeFileSync(
    pluginFile,
    readFileSync(pluginFile, 'utf8').replace('https://downloads.runba.dev', 'https://downloads.example.invalid'),
  );
  assert.throws(() => guardPlugins(root), /保留测试域/);
  writeFileSync(join(siteDir, 'catalog.json'), 'unsigned fake\n');
  assert.throws(() => guardPublicSite(root));
  assert.ok(existsSync(join(siteDir, SNAPSHOT_ROOT, '1', 'catalog.json')));
});

test('文档包含第三方登记、签署回读、恢复、轮换、撤销、下架与双仓/站点配置说明', () => {
  const registration = readFileSync(join(MARKET_ROOT, 'docs', 'registration.md'), 'utf8');
  for (const keyword of ['第三方', 'assetPath', 'assetUrl', 'ZIP', 'validateManifest', 'validateCatalogVersionManifest', 'yanked', '历史', '@author']) {
    assert.ok(registration.includes(keyword), `registration.md 缺少 ${keyword}`);
  }
  const keysReadme = readFileSync(join(MARKET_ROOT, 'keys', 'README.md'), 'utf8');
  assert.ok(keysReadme.includes('# @author kongweiguang'));
  const release = readFileSync(join(MARKET_ROOT, 'docs', 'release.md'), 'utf8');
  for (const keyword of [
    'RUNBA_MARKET_PRIVATE_KEY_PEM',
    'RUNBA_MARKET_SITE_DIR',
    'RUNBA_MARKET_READBACK_URL',
    'RUNBA_MAIN_REPOSITORY',
    'RUNBA_MAIN_REF',
    '回读',
    '回退',
    '损坏',
    '断网',
    '中断',
    '轮换',
    '撤销',
    '下架',
    'loopback',
    'self-hosted',
    '持久',
  ]) {
    assert.ok(release.includes(keyword), `release.md 缺少 ${keyword}`);
  }
});

test('工作流：同一父目录双仓、固定主仓 ref、正确工作目录、持久站点 runner 与密钥隔离', () => {
  const ci = readFileSync(join(MARKET_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
  for (const expected of [
    'path: runba-market',
    'path: runba',
    '${{ vars.RUNBA_MAIN_REPOSITORY }}',
    '${{ vars.RUNBA_MAIN_REF }}',
    "RUNBA_MAIN_REF -notmatch '^[0-9a-f]{40}$'",
    '${{ github.workspace }}/runba-market',
    'npm run verify',
    'persist-credentials: false',
  ]) {
    assert.ok(ci.includes(expected), `ci.yml 缺少 ${expected}`);
  }
  assert.ok(!ci.includes('RUNBA_MARKET_PRIVATE_KEY_PEM'));
  assert.ok(!/ref:\s*(main|master|HEAD)\s*$/mu.test(ci));

  const publish = readFileSync(join(MARKET_ROOT, '.github', 'workflows', 'publish.yml'), 'utf8');
  for (const expected of [
    'workflow_dispatch:',
    'runs-on: [self-hosted, windows, runba-market-publish]',
    'environment: market-production',
    'path: runba-market',
    'path: runba',
    '${{ vars.RUNBA_MAIN_REPOSITORY }}',
    '${{ vars.RUNBA_MAIN_REF }}',
    "RUNBA_MAIN_REF -notmatch '^[0-9a-f]{40}$'",
    '${{ github.workspace }}/runba-market',
    'RUNBA_MARKET_SITE_DIR',
    '.runba-market-mount',
    'IsPathRooted',
    'secrets.RUNBA_MARKET_PRIVATE_KEY_PEM',
    'npm run verify',
    'persist-credentials: false',
  ]) {
    assert.ok(publish.includes(expected), `publish.yml 缺少 ${expected}`);
  }
  assert.ok(!publish.includes('push:'));
  assert.ok(!publish.includes('pull_request:'));
  assert.ok(!publish.includes('windows-latest'));
  assert.ok(!/ref:\s*(main|master|HEAD)\s*$/mu.test(publish));
  assert.equal((publish.match(/secrets\.RUNBA_MARKET_PRIVATE_KEY_PEM/gu) ?? []).length, 1);
});

test('仓库静态检查命令可运行并通过', () => {
  const result = spawnSync(
    process.execPath,
    [join(MARKET_ROOT, 'scripts', 'runba-market.mjs'), 'check', '--root', MARKET_ROOT],
    { cwd: MARKET_ROOT, encoding: 'utf8' },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /check ok: categories=4 plugins=0 snapshots=0/);
});
