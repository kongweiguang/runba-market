// @author kongweiguang

import { isAbsolute, resolve } from 'node:path';
import { ASSET_POLICIES } from './artifact.mjs';
import { buildCatalogDocument, buildCatalogWithAssets } from './catalog.mjs';
import { MarketError } from './errors.mjs';
import { loadKeyring, loadSigningKey } from './keys.mjs';
import { signCatalog } from './signature.mjs';
import {
  FIXED_CATALOG,
  FIXED_SIGNATURE,
  SNAPSHOT_ROOT,
  cleanupStaleSnapshotTemps,
  createReadbackClient,
  inspectSite,
  validateReadbackBaseUrl,
  writeFixedEntryAtomic,
  writeSnapshotAtomic,
} from './site.mjs';

/**
 * 统一解析生产/检查/构建使用的站点目录。
 * 为什么 check/build/publish 共用同一个函数：三者必须指向同一持久挂载站点，
 * 否则 check 检查空 public 而 publish 写外部站点，历史核对和恢复都会失真。
 */
export function resolveSiteDir(root, env = process.env) {
  return resolvePathFromRoot(root, envPath(env, 'RUNBA_MARKET_SITE_DIR', 'public'));
}

/** 统一解析本地隔离资产目录；空环境变量回退已忽略的 `_dl/`，不落到仓库根。 */
export function resolveAssetDir(root, env = process.env) {
  return resolvePathFromRoot(root, envPath(env, 'RUNBA_MARKET_ASSET_DIR', '_dl'));
}

/**
 * 加载生产发布配置；任何缺失都明确拒绝，不生成占位密钥、不自动回退测试模式。
 * 正式私钥只来自环境变量，公钥只来自仓库 keys/keyring.toml，回读地址和远程资产
 * 主机清单必须显式配置，避免把假 URL 或本地目录当成已上线。
 */
export function loadProductionConfig({ root, env = process.env }) {
  const keyring = loadKeyring(root, { required: true });
  const signingKey = loadSigningKey({ keyring, env });
  const readbackBaseUrl = env.RUNBA_MARKET_READBACK_URL;
  if (typeof readbackBaseUrl !== 'string' || readbackBaseUrl.length === 0) {
    throw new MarketError('PUBLISH_CONFIG_REQUIRED', '生产发布需要配置 RUNBA_MARKET_READBACK_URL（正式静态站点回读地址）');
  }
  const normalizedReadback = validateReadbackBaseUrl(readbackBaseUrl, { policy: ASSET_POLICIES.PRODUCTION });
  const siteDir = resolveSiteDir(root, env);
  const assetDir = resolveAssetDir(root, env);
  const hostsValue = typeof env.RUNBA_MARKET_ASSET_HOSTS === 'string' ? env.RUNBA_MARKET_ASSET_HOSTS : '';
  const allowedAssetHosts = hostsValue
    .split(',')
    .map((item) => item.trim())
    .filter((item) => item.length > 0);
  return {
    keyring,
    signingKey,
    siteDir,
    assetDir,
    readbackBaseUrl: normalizedReadback,
    readbackPolicy: ASSET_POLICIES.PRODUCTION,
    assetPolicy: ASSET_POLICIES.PRODUCTION,
    allowedAssetHosts,
  };
}

/** 读取可选路径环境变量；空字符串（如未配置的 CI vars）按默认值处理，避免解析到仓库根。 */
function envPath(env, name, fallback) {
  const value = env[name];
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : fallback;
}

/** 相对路径按市场仓库根解析，绝对路径原样使用，便于 CI 挂载站点目录。 */
function resolvePathFromRoot(root, value) {
  return isAbsolute(value) ? value : resolve(root, value);
}

/**
 * 执行一次完整发布：只读检查站点 → 校验全部资产与历史 → 清理陈旧暂存并修复固定入口
 * → 递增快照签名 → 回读快照 → 更新固定入口 → 回读固定入口与快照。
 * 为什么先校验资产与历史再修复固定入口：失败的发布（登记篡改、资产缺失/损坏）不得
 * 改写站点固定入口；校验通过后才允许恢复上次中断留下的固定入口缺口。
 * 回读全部走真实 HTTP（测试用 loopback 服务），签名后的同一份字节不再重新序列化。
 */
export async function publishRelease({
  root,
  siteDir,
  keyring,
  signingKey,
  readbackBaseUrl,
  readbackPolicy = ASSET_POLICIES.PRODUCTION,
  assetDir,
  assetPolicy = ASSET_POLICIES.PRODUCTION,
  allowedAssetHosts = [],
  fetchImpl = fetch,
  assetTimeoutMs,
  readbackTimeoutMs,
  requestedSequence,
  onStage = () => {},
}) {
  if (!keyring || !keyring.ring) throw new MarketError('KEYRING_REQUIRED', '发布需要发布公钥环');
  if (!signingKey || signingKey.entry?.status !== 'active') {
    throw new MarketError('KEY_NOT_ACTIVE', '发布需要状态为 active 的签名密钥');
  }
  let liveEntry;
  try {
    liveEntry = keyring.ring.find(signingKey.keyId);
  } catch {
    throw new MarketError('KEY_NOT_ACTIVE', '签名密钥不在当前发布公钥环中');
  }
  if (liveEntry.status !== 'active' || !liveEntry.publicKey.equals(signingKey.publicKey)) {
    throw new MarketError('KEY_NOT_ACTIVE', '签名密钥在当前公钥环中不是 active 或公钥不一致');
  }
  if (typeof siteDir !== 'string' || siteDir.length === 0) {
    throw new MarketError('PUBLISH_CONFIG_REQUIRED', '发布需要站点目录 siteDir');
  }
  // 创建回读客户端会先校验回读地址；缺少/非法配置在写入任何文件前拒绝。
  const readback = createReadbackClient({
    baseUrl: readbackBaseUrl,
    policy: readbackPolicy,
    fetchImpl,
    timeoutMs: readbackTimeoutMs,
  });

  const inspection = inspectSite(siteDir, { keyring });
  await onStage('inspected', { snapshots: inspection.snapshots.length });
  const latest = inspection.latest;
  const previousCatalog = latest === null ? null : latest.catalog;
  const previousSequence = latest === null ? 0 : latest.sequence;
  const previousState = latest === null
    ? null
    : { lastSequence: latest.sequence, lastDigest: latest.digest };

  if (latest === null && (inspection.fixedCorrupt || inspection.fixedPresent)) {
    throw new MarketError('FIXED_ENTRY_CORRUPT', `固定入口损坏且没有可恢复快照：${inspection.fixedIssue ?? '文件不完整'}`);
  }
  if (requestedSequence !== undefined) {
    if (!Number.isSafeInteger(requestedSequence) || requestedSequence < 1) {
      throw new MarketError('SEQUENCE_INVALID', 'requestedSequence 必须是安全正整数');
    }
    if (previousSequence > 0 && requestedSequence < previousSequence) {
      throw new MarketError('SEQUENCE_ROLLBACK', `请求序号 ${requestedSequence} 低于已发布序号 ${previousSequence}`);
    }
    if (requestedSequence > previousSequence + 1) {
      throw new MarketError('SEQUENCE_GAP', `序号必须连续递增，期望 ${previousSequence + 1}，收到 ${requestedSequence}`);
    }
  }

  // 先完成资产、ZIP、清单、历史与当前公钥核验；任何失败都不触碰站点目录。
  const draftSequence = previousSequence > 0 ? previousSequence : 1;
  const draft = await buildCatalogWithAssets({
    root,
    sequence: draftSequence,
    previousCatalog,
    assetDir,
    assetPolicy,
    allowedAssetHosts,
    fetchImpl,
    timeoutMs: assetTimeoutMs,
  });
  await onStage('assets-verified', { versions: draft.verifiedCount });

  let fixed = inspection.fixed;
  let fixedMatchesLatest = latest !== null
    && fixed !== null
    && fixed.sequence === latest.sequence
    && fixed.catalogBytes.equals(latest.catalogBytes)
    && fixed.signatureText === latest.signatureText;
  let repaired = false;
  if (latest !== null && !fixedMatchesLatest) {
    if (inspection.fixed !== null && inspection.fixed.sequence > latest.sequence) {
      throw new MarketError('SNAPSHOT_MISSING', `固定入口序号 ${inspection.fixed.sequence} 缺少快照`);
    }
    let latestUsable = true;
    try {
      keyring.ring.assertUsable(latest.entry, latest.sequence);
    } catch {
      latestUsable = false;
    }
    if (latestUsable) {
      cleanupStaleSnapshotTemps(siteDir);
      writeFixedEntryAtomic(siteDir, {
        catalogBytes: latest.catalogBytes,
        signatureText: latest.signatureText,
      });
      await verifyPublishedPair(readback, {
        sequence: latest.sequence,
        catalogBytes: latest.catalogBytes,
        signatureText: latest.signatureText,
        keyring,
        state: null,
      });
      fixed = latest;
      fixedMatchesLatest = true;
      repaired = true;
      await onStage('repaired-fixed', { sequence: latest.sequence });
    } else {
      // 最新快照由已撤销/超上界旧键签发，不能提升固定入口；后续用 active 新键发下一序号。
      fixed = inspection.fixed;
      fixedMatchesLatest = false;
    }
  }

  const sameContent = previousCatalog !== null && stableJson(draft.catalog.plugins) === stableJson(previousCatalog.plugins);
  const canNoop = previousCatalog !== null
    && fixedMatchesLatest
    && fixed !== null
    && sameContent
    && fixed.keyIdHex === signingKey.keyIdHex
    && signingKey.entry.status === 'active'
    && (requestedSequence === undefined || requestedSequence === previousSequence);
  if (canNoop) {
    const state = previousState;
    const verified = await readback.verifyCatalog({
      catalogPath: snapshotCatalogPath(fixed.sequence),
      signaturePath: snapshotSignaturePath(fixed.sequence),
      expectedCatalogBytes: fixed.catalogBytes,
      expectedSignatureText: fixed.signatureText,
      keyring,
      state,
    });
    const fixedVerified = await readback.verifyCatalog({
      catalogPath: FIXED_CATALOG,
      signaturePath: FIXED_SIGNATURE,
      expectedCatalogBytes: fixed.catalogBytes,
      expectedSignatureText: fixed.signatureText,
      keyring,
      state,
    });
    if (!fixedVerified.nextState || verified.digest !== fixed.digest) {
      throw new MarketError('READBACK_FAILED', '回读结果与固定入口不一致');
    }
    await onStage('after-readback', { sequence: fixed.sequence, changed: false });
    return Object.freeze({
      changed: repaired,
      newSnapshot: false,
      repaired,
      resumed: repaired,
      idempotent: !repaired,
      sequence: fixed.sequence,
      digest: fixed.digest,
      keyIdHex: fixed.keyIdHex,
      catalog: fixed.catalog,
    });
  }

  let targetSequence;
  if (requestedSequence !== undefined) {
    if (requestedSequence === previousSequence) {
      throw new MarketError('SEQUENCE_CONFLICT', `同序号 ${requestedSequence} 不可替换内容或重新签名`);
    }
    targetSequence = requestedSequence;
  } else {
    targetSequence = previousSequence + 1;
  }

  const finalDocument = buildCatalogDocument({
    registry: draft.registry,
    artifacts: draft.artifacts,
    sequence: targetSequence,
  });
  const signed = signCatalog(finalDocument.catalogBytes, signingKey.privateKey, { sequence: targetSequence });
  if (signed.keyIdHex !== signingKey.keyIdHex) {
    throw new MarketError('PRIVATE_KEY_INVALID', '签名密钥标识与预期 active 公钥不一致');
  }
  cleanupStaleSnapshotTemps(siteDir);
  await onStage('before-snapshot-write', { sequence: targetSequence });
  writeSnapshotAtomic(siteDir, targetSequence, finalDocument.catalogBytes, signed.signatureText);
  await onStage('after-snapshot-write', { sequence: targetSequence });
  const snapshotVerified = await readback.verifyCatalog({
    catalogPath: snapshotCatalogPath(targetSequence),
    signaturePath: snapshotSignaturePath(targetSequence),
    expectedCatalogBytes: finalDocument.catalogBytes,
    expectedSignatureText: signed.signatureText,
    keyring,
    state: previousState,
  });
  await onStage('after-snapshot-readback', { sequence: targetSequence });
  await onStage('before-fixed-write', { sequence: targetSequence });
  writeFixedEntryAtomic(siteDir, {
    catalogBytes: finalDocument.catalogBytes,
    signatureText: signed.signatureText,
  });
  await onStage('after-fixed-write', { sequence: targetSequence });
  await verifyPublishedPair(readback, {
    sequence: targetSequence,
    catalogBytes: finalDocument.catalogBytes,
    signatureText: signed.signatureText,
    keyring,
    state: previousState,
  });
  await onStage('after-readback', { sequence: targetSequence, changed: true });
  return Object.freeze({
    changed: true,
    newSnapshot: true,
    repaired,
    resumed: repaired,
    idempotent: false,
    sequence: targetSequence,
    digest: signed.digest,
    keyIdHex: signed.keyIdHex,
    catalog: finalDocument.catalog,
    snapshotDigest: snapshotVerified.digest,
  });
}

/** 回读快照与固定入口并核对二者字节和签名完全一致；用于修复或最终发布校验。 */
async function verifyPublishedPair(readback, { sequence, catalogBytes, signatureText, keyring, state }) {
  const snapshot = await readback.verifyCatalog({
    catalogPath: snapshotCatalogPath(sequence),
    signaturePath: snapshotSignaturePath(sequence),
    expectedCatalogBytes: catalogBytes,
    expectedSignatureText: signatureText,
    keyring,
    state,
  });
  const fixed = await readback.verifyCatalog({
    catalogPath: FIXED_CATALOG,
    signaturePath: FIXED_SIGNATURE,
    expectedCatalogBytes: catalogBytes,
    expectedSignatureText: signatureText,
    keyring,
    state,
  });
  if (snapshot.digest !== fixed.digest || snapshot.sequence !== fixed.sequence) {
    throw new MarketError('READBACK_FAILED', '固定入口与快照回读结果不一致');
  }
  return { snapshot, fixed };
}

/** 生成快照目录内目录文件的回读相对路径。 */
function snapshotCatalogPath(sequence) {
  return `${SNAPSHOT_ROOT}/${sequence}/catalog.json`;
}

/** 生成快照目录内分离签名的回读相对路径。 */
function snapshotSignaturePath(sequence) {
  return `${SNAPSHOT_ROOT}/${sequence}/${FIXED_SIGNATURE}`;
}

/** 递归按对象键排序生成比较用 JSON，避免键顺序差异被误判为内容发布。 */
function stableJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => stableJson(item)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
}
