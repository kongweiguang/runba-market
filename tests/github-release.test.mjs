// @author kongweiguang

import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { GITHUB_RELEASE_HOSTS, downloadAsset } from '../scripts/artifact.mjs';
import { prepareRelease, publishRelease, signRelease } from '../scripts/publish-github-release.mjs';
import { acceptCatalogSnapshot, digestCatalog, generateKeyPair } from '../scripts/signature.mjs';
import { MARKET_ROOT, createWorkspace, makeSampleRunba, privateKeyPem, writeRegistration, writeTestKeyring } from './helpers.mjs';

const REPO = 'kongweiguang/runba-market';
const RELEASES = `https://github.com/${REPO}/releases/download/`;
const FILES = ['catalog.json', 'catalog.json.minisig'];
const PACKAGE = 'https://github.com/example/fixture/releases/download/v1/example.runba';
const CDN = 'https://release-assets.githubusercontent.com/github-production-release-asset/123/';

/** 只模拟 gh 的远端状态与公开下载，包解析、签名、历史比较和读写都用实际代码。 */
function setup(t) {
  const root = createWorkspace(t);
  const pair = generateKeyPair();
  const keyring = writeTestKeyring(root, [{ pair }]);
  const env = { RUNBA_MARKET_PRIVATE_KEY_PEM: privateKeyPem(pair) };
  const releases = new Map();
  const writes = [];
  const requests = [];
  let runs = 0;

  /** 按真实命令参数捕获上传字节，快照覆盖或未指定目标仓都视为错误。 */
  function gh(command, action, tag, ...args) {
    if (command === 'api') {
      assert.equal(action, `repos/${REPO}/releases?per_page=100`);
      assert.equal(tag, '--paginate');
      const list = Array.from(releases.keys(), (tag_name) => ({ tag_name, draft: false }));
      return [list.slice(0, 1), list.slice(1)].map((page) => JSON.stringify(page)).join('\n');
    }
    assert.equal(command, 'release');
    assert.equal(args[args.indexOf('--repo') + 1], REPO);
    if (action === 'download') {
      const dir = args[args.indexOf('--dir') + 1];
      for (const file of FILES) {
        assert.ok(args.includes(file));
        writeFileSync(join(dir, file), releases.get(tag)[file]);
      }
      return;
    }
    if (action === 'create') {
      assert.ok(!releases.has(tag) && !args.includes('--clobber'));
      assert.equal(args[args.indexOf('--target') + 1], 'a'.repeat(40));
    } else {
      assert.equal(action, 'upload');
      assert.equal(tag, 'catalog-v1');
      assert.ok(releases.has(tag) && args.includes('--clobber'));
    }
    const paths = args.slice(-2);
    releases.set(tag, Object.fromEntries(FILES.map((file, index) => [file, readFileSync(paths[index])])));
    writes.push(`${action} ${tag}`);
  }

  /** 模拟无凭据公网请求与 CDN 二跳，明确区分固定地址和快照地址。 */
  async function fetchImpl(url, init) {
    assert.equal(init.redirect, 'manual');
    assert.equal(init.cache, 'no-store');
    assert.equal(new Headers(init.headers).has('authorization'), false);
    if (url.startsWith(RELEASES)) {
      requests.push(url);
      return Response.redirect(`${CDN}${url.slice(RELEASES.length)}?test=1`, 302);
    }
    assert.ok(url.startsWith(CDN));
    const [tag, file] = new URL(url).pathname.split('/').slice(-2);
    return new Response(releases.get(tag)[file]);
  }

  /** 每轮使用独立站点，避免测试借用上次落盘文件绕过远端历史检查。 */
  function next() {
    return { root, siteDir: join(root, `site-${++runs}`), sha: 'a'.repeat(40), gh, fetchImpl, wait: async () => {} };
  }
  return { root, next, keyring, env, releases, requests, writes };
}

/** 私钥只传入本地签名阶段，与工作流的进程边界保持一致。 */
async function release(options, env) {
  const { sha256 } = await prepareRelease(options);
  signRelease({ root: options.root, siteDir: options.siteDir, sha256, env });
  return publishRelease(options);
}

test('GitHub Release 空目录首发及连续两次更新，固定入口与快照字节一致并通过独立验签', async (t) => {
  const { next, keyring, env, releases, requests, writes } = setup(t);
  let state = null;
  for (const sequence of [1, 2, 3]) {
    const snapshot = `catalog-v1-${sequence}`;
    const result = await release(next(), env);
    assert.equal(result.sequence, sequence);
    assert.deepEqual(writes.slice(-2), [`create ${snapshot}`, `${sequence === 1 ? 'create' : 'upload'} catalog-v1`]);
    assert.deepEqual(requests.slice(-4), [snapshot, 'catalog-v1'].flatMap((tag) => FILES.map((file) => `${RELEASES}${tag}/${file}`)));
    const fixed = releases.get('catalog-v1');
    assert.deepEqual(fixed, releases.get(snapshot));
    const accepted = acceptCatalogSnapshot({
      catalogBytes: fixed['catalog.json'], signatureText: fixed['catalog.json.minisig'].toString(),
      keyRing: keyring.ring, state,
    });
    assert.equal(accepted.sequence, sequence);
    assert.equal(accepted.idempotent, false);
    state = accepted.nextState;
  }
  assert.equal(JSON.parse(releases.get('catalog-v1-1')['catalog.json']).sequence, 1);
});

// 每种失败单独保留正确的前置状态，确保拒绝确实来自对应安全检查。
test('签名步骤拒绝私钥缺失、不匹配以及候选跳号，均不产出签名或上传', async (t) => {
  const { next, env, writes } = setup(t);
  const options = next();
  const { sha256 } = await prepareRelease(options);
  assert.throws(() => signRelease({ ...options, sha256, env: {} }), { code: 'PRIVATE_KEY_REQUIRED' });
  const other = { RUNBA_MARKET_PRIVATE_KEY_PEM: privateKeyPem(generateKeyPair()) };
  assert.throws(() => signRelease({ ...options, sha256, env: other }), { code: 'KEY_NOT_ACTIVE' });
  const file = join(options.siteDir, FILES[0]);
  const changed = Buffer.from(readFileSync(file, 'utf8').replace('"sequence": 1', '"sequence": 2'));
  writeFileSync(file, changed);
  assert.throws(() => signRelease({ ...options, sha256: digestCatalog(changed), env }), { code: 'SEQUENCE_MISMATCH' });
  assert.equal(existsSync(join(options.siteDir, FILES[1])), false);
  assert.deepEqual(writes, []);
});

test('签名前拒绝同序号字节变化和缺失的准备步骤摘要', async (t) => {
  const { next, env } = setup(t);
  const options = next();
  const { sha256 } = await prepareRelease(options);
  assert.throws(() => signRelease({ ...options, env }), { code: 'CATALOG_CHANGED' });
  const file = join(options.siteDir, FILES[0]);
  writeFileSync(file, readFileSync(file, 'utf8').replaceAll('\n', '\r\n'));
  assert.throws(() => signRelease({ ...options, env, sha256 }), { code: 'CATALOG_CHANGED' });
  assert.equal(existsSync(join(options.siteDir, FILES[1])), false);
});

test('GitHub CDN 无后缀对象仍需校验真实包，拒绝历史登记替换和资产篡改', async (t) => {
  const { root, next, env, writes, releases } = setup(t);
  const sample = makeSampleRunba('json-editor');
  const file = writeRegistration(root, {
    manifest: sample.manifest, version: sample.manifest.version, size: sample.size, sha256: sample.sha256,
    assetUrl: PACKAGE, downloadUrl: PACKAGE,
  });
  const options = next();
  const fetchImpl = async (url, init) => {
    if (url === PACKAGE) return Response.redirect(`${CDN}uuid?test=1`, 302);
    if (url === `${CDN}uuid?test=1`) return new Response(sample.bytes);
    return options.fetchImpl(url, init);
  };
  await release({ ...options, fetchImpl }, env);
  assert.equal(JSON.parse(releases.get('catalog-v1')['catalog.json']).plugins[0].versions[0].download.sha256, sample.sha256);
  await assert.rejects(prepareRelease({ ...next(), fetchImpl: async () => new Response(Buffer.alloc(sample.size)) }),
    { code: 'ASSET_HASH_MISMATCH' });
  writeFileSync(file, readFileSync(file, 'utf8').replace(PACKAGE, PACKAGE.replace('example.runba', 'changed.runba')));
  await assert.rejects(prepareRelease({ ...next(), fetchImpl }), { code: 'HISTORY_MUTATED' });
  assert.equal(writes.length, 2);
});

test('CDN 跳转只允许列明的 GitHub HTTPS 资产主机和对象路径，初始 URL 必须是 .runba', async () => {
  for (const target of [CDN.replace('https:', 'http:'), CDN.replace('release-assets.', 'other.'),
    CDN.replace('github-production-release-asset', 'other'), CDN.replace('https://', 'https://user@'), `${CDN}uuid#fragment`]) {
    await assert.rejects(downloadAsset(PACKAGE, {
      expectedSize: 1, allowedHosts: GITHUB_RELEASE_HOSTS, fetchImpl: async () => Response.redirect(target),
    }), { code: 'ASSET_URL_FORBIDDEN' });
  }
  const fetchImpl = async () => Response.redirect(`${CDN}uuid`);
  await assert.rejects(downloadAsset(PACKAGE, { expectedSize: 1, allowedHosts: ['github.com'], fetchImpl }), { code: 'ASSET_URL_FORBIDDEN' });
  await assert.rejects(downloadAsset(`${CDN}uuid`, { expectedSize: 1, allowedHosts: GITHUB_RELEASE_HOSTS, fetchImpl }), { code: 'ASSET_URL_FORBIDDEN' });
});

test('拒绝损坏的基线、与快照不同的签名文件以及回退到旧固定入口', async (t) => {
  const { next, env, releases, writes } = setup(t);
  await release(next(), env);
  const fixed = releases.get('catalog-v1');
  fixed['catalog.json'][0] ^= 1;
  await assert.rejects(prepareRelease(next()), { code: 'FIXED_ENTRY_CORRUPT' });
  fixed['catalog.json'][0] ^= 1;
  const sig = fixed['catalog.json.minisig'];
  fixed['catalog.json.minisig'] = Buffer.from(sig.toString().replace('Runba', 'Other'));
  await assert.rejects(prepareRelease(next()), { code: 'SEQUENCE_CONFLICT' });
  fixed['catalog.json.minisig'] = sig;
  await release(next(), env);
  await release(next(), env);
  releases.set('catalog-v1', fixed);
  await assert.rejects(prepareRelease(next()), { code: 'SEQUENCE_CONFLICT' });
  assert.equal(writes.length, 6);
});

test('快照回读失败不更新固定入口，重试只能复用相同快照且不再次上传', async (t) => {
  const { next, env, releases, writes } = setup(t);
  await assert.rejects(release({ ...next(), fetchImpl: async () => new Response(null, { status: 404 }) }, env),
    { code: 'READBACK_FAILED' });
  assert.deepEqual(writes, ['create catalog-v1-1']);
  const original = releases.get('catalog-v1-1')['catalog.json'];
  original[0] ^= 1;
  await assert.rejects(release(next(), env), { code: 'SEQUENCE_CONFLICT' });
  original[0] ^= 1;
  await release(next(), env);
  assert.deepEqual(writes, ['create catalog-v1-1', 'create catalog-v1']);
});

test('更新前重读固定基线，发现并发改动立即停止', async (t) => {
  const { next, env, releases, writes } = setup(t);
  await release(next(), env);
  const options = next();
  const { sha256 } = await prepareRelease(options);
  signRelease({ ...options, sha256, env });
  releases.get('catalog-v1')['catalog.json'][0] ^= 1;
  await assert.rejects(publishRelease(options), { code: 'SEQUENCE_CONFLICT' });
  assert.equal(writes.includes('upload catalog-v1'), false);
});

test('公网回读对目录和签名都要求原始字节一致，重试不能触发二次上传', async (t) => {
  for (const file of FILES) {
    const { next, env, writes } = setup(t);
    const options = next();
    let attempts = 0;
    const fetchImpl = async (url, init) => {
      if (url !== `${RELEASES}catalog-v1/${file}`) return options.fetchImpl(url, init);
      attempts += 1;
      return new Response(readFileSync(join(options.siteDir, file), 'utf8').replaceAll('\n', '\r\n'));
    };
    await assert.rejects(release({ ...options, fetchImpl }, env), { code: 'READBACK_FAILED' });
    assert.ok(attempts > 1);
    assert.deepEqual(writes, ['create catalog-v1-1', 'create catalog-v1']);
  }
});

test('GitHub Actions 仅手动确认，只有独立签名步骤持有正式私钥', () => {
  const workflow = readFileSync(join(MARKET_ROOT, '.github/workflows/catalog-release.yml'), 'utf8');
  for (const token of ['workflow_dispatch:', "default: 'no'", "inputs.confirm == 'publish'", 'contents: write',
    'runs-on: ubuntu-latest', 'cancel-in-progress: false', 'repository: kongweiguang/runba', 'path: runba-market',
    'path: runba\n', "node-version: '24'", 'npm run verify', GITHUB_RELEASE_HOSTS.join(',')]) {
    assert.ok(workflow.replaceAll('\r\n', '\n').includes(token), `缺少 ${token}`);
  }
  assert.doesNotMatch(workflow, /^\s*(push|pull_request|schedule):/mu);
  const steps = workflow.split(/\n      - /u);
  const secrets = steps.filter((step) => step.includes('secrets.RUNBA_MARKET_PRIVATE_KEY_PEM'));
  assert.equal(secrets.length, 1);
  assert.ok(secrets[0].includes('steps.prepare.outputs.sha256'));
  assert.match(secrets[0], /run: node scripts\/publish-github-release\.mjs sign\s*$/u);
  assert.doesNotMatch(secrets[0], /GH_TOKEN|npm |gh release/u);
});
