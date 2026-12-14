// @author kongweiguang

/**
 * 市场签名契约（P03m/P03n）的字节级回归测试。
 *
 * 组织方式说明：签名实现最容易出错的不是“算得对不对”，而是边界口径——被签的是哪段字节、
 * 非法格式是否被宽松接受、序号判断发生在验签之前还是之后、轮换后旧键能否继续签新序号。
 * 因此用例按字节/格式/序号词法/信任选择分组，并且刻意用“非法 JSON 但签名错误”的样本
 * 证明验签先于解析，用“同序同字节重试”证明幂等不是偶然。P03n 起签名与验签共用同一份
 * 序号 token 词法检查：8.0、8e0 这类数值等于 8 的写法不会再被 JS 归一后签出。
 *
 * 测试只使用内存中的临时密钥；公开向量的种子是 00..1f，公开即不可用于发布。
 */

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createPublicKey, sign as signRawDetached } from 'node:crypto';
import { readFileSync } from 'node:fs';

import {
  ERROR_CODES,
  MAX_CATALOG_BYTES,
  MAX_SIGNATURE_FILE_BYTES,
  MAX_SEQUENCE,
  SIGNATURE_FILE_NAME,
  acceptCatalogSnapshot,
  buildTrustedComment,
  createKeyPairFromSeed,
  createKeyRing,
  deriveKeyId,
  digestCatalog,
  encodeSignatureFile,
  formatKeyId,
  generateKeyPair,
  parsePublicKey,
  parseSignatureFile,
  signCatalog,
  verifyCatalogSignature,
} from '../scripts/signature.mjs';

const VECTOR_SEED = Buffer.from('000102030405060708090a0b0c0d0e0f101112131415161718191a1b1c1d1e1f', 'hex');
const VECTOR_KEY_ID = '4C476354A75A4756';
const VECTOR_PUBLIC_KEY_TEXT =
  'untrusted comment: Runba market key 4C476354A75A4756\n' +
  'RWRWR1qnVGNHTAOhB7/zzhC+HXDdGOdLwJln5NYwm6UNXx3chmQSVTG4\n';
const VECTOR_CATALOG_TEXT = '{\n  "schemaVersion": 1,\n  "sequence": 7,\n  "plugins": []\n}\n';
const VECTOR_SIGNATURE_TEXT =
  'untrusted comment: Runba market catalog signature\n' +
  'RWRWR1qnVGNHTD036LrltsBQELpZjegT69LXjaqNfZYaTkG6VovDn3+XmlEm+q1dg7DsdfmRHCfJ1LsrN4uFhyDHhJVEDp+ikwg=\n' +
  'trusted comment: runba-market catalog sequence=7\n' +
  '5rC+cHIhtXlb1kOcwEhXclAFNbZ3PbBhXt4KaYAfckTVUPJe8FrWo9gdkiChBdswSDL4X3FtMf4Lch7+/0anBA==\n';
const VECTOR_DIGEST = 'ebc41671c26f5a53c538851b4cd0850b7ebdd0d8ffb4f32c51eeb7fc87c0fc2f';

const pair = createKeyPairFromSeed(VECTOR_SEED);
const CATALOG = Buffer.from(VECTOR_CATALOG_TEXT, 'utf8');

/** 构造指定序号的目录字节；gap 用于在保持 JSON 合法的前提下改变字节，制造“同序异内容”。 */
function catalogBytes(sequence, gap = '') {
  return Buffer.from(`{\n  "schemaVersion": 1,\n${gap}  "sequence": ${sequence},\n  "plugins": []\n}\n`, 'utf8');
}

/** 断言抛出的错误码，避免测试依赖会随语言变化的文案。 */
function expectCode(run, code) {
  assert.throws(run, (error) => {
    assert.equal(error.name, 'SignatureError', `期望 SignatureError，实际 ${error?.name}`);
    assert.equal(error.code, code, `期望 ${code}，实际 ${error.code}：${error.message}`);
    return true;
  });
}

/** 断言序号词法错误的具体原因，避免“拒绝”掩盖成错误的拒绝理由。 */
function expectSequenceReason(run, reason) {
  assert.throws(run, (error) => {
    assert.equal(error.name, 'SignatureError');
    assert.equal(error.code, ERROR_CODES.INVALID_SEQUENCE, `期望 INVALID_SEQUENCE，实际 ${error.code}`);
    assert.equal(error.details.reason, reason, `期望 reason=${reason}，实际 ${error.details.reason}`);
    return true;
  });
}

/**
 * 测试专用低层签名器：直接对任意字节生成契约格式。
 * 为什么需要它：signCatalog 现在拒绝签出宿主会拒绝的目录，但验签分支仍必须能处理
 * “签名合法、内容非法”的样本；这里只复用格式函数与 Node 的 Ed25519，不复制生产判断。
 */
function signRaw(bytes, privateKey, { sequence, untrustedComment } = {}) {
  const trustedComment = buildTrustedComment(sequence);
  const signature = signRawDetached(null, bytes, privateKey);
  const globalSignature = signRawDetached(
    null,
    Buffer.concat([signature, Buffer.from(trustedComment, 'utf8')]),
    privateKey,
  );
  const spki = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
  return encodeSignatureFile({
    keyId: deriveKeyId(spki.subarray(-32)),
    signature,
    trustedComment,
    globalSignature,
    untrustedComment,
  });
}

function splitLines(text) {
  return text.replace(/\n$/, '').split('\n');
}

function joinLines(lines) {
  return `${lines.join('\n')}\n`;
}

function replaceBlob(text, blob) {
  const lines = splitLines(text);
  lines[1] = blob.toString('base64');
  return joinLines(lines);
}

function replaceGlobal(text, bytes) {
  const lines = splitLines(text);
  lines[3] = bytes.toString('base64');
  return joinLines(lines);
}

/** 38 字节签名的 Base64 与公钥 Base64 都曾是历史故障点，单独包装便于断言。 */
function blobOf(text) {
  return Buffer.from(splitLines(text)[1], 'base64');
}

describe('公开向量与签名输出', () => {
  it('由公开种子派生出文档中的公钥与 key id', () => {
    assert.equal(pair.keyIdHex, VECTOR_KEY_ID);
    assert.equal(formatKeyId(pair.keyId), VECTOR_KEY_ID);
    assert.equal(pair.publicKeyText, VECTOR_PUBLIC_KEY_TEXT);
    assert.equal(pair.publicKey.toString('base64'), 'A6EHv/POEL4dcN0Y50vAmWfk1jCbpQ1fHdyGZBJVMbg=');
  });

  it('signCatalog 逐字节复现公开向量', () => {
    const signed = signCatalog(CATALOG, pair.privateKey, { sequence: 7 });
    assert.equal(signed.signatureText, VECTOR_SIGNATURE_TEXT);
    assert.equal(signed.digest, VECTOR_DIGEST);
    assert.equal(signed.sequence, 7);
    assert.equal(signed.trustedComment, 'runba-market catalog sequence=7');
    assert.equal(signed.keyIdHex, VECTOR_KEY_ID);
    assert.equal(SIGNATURE_FILE_NAME, 'catalog.json.minisig');
  });

  it('签名文件是四行、结尾一个 LF，签名块与全局签名长度符合契约', () => {
    const signed = signCatalog(CATALOG, pair.privateKey, { sequence: 7 });
    assert.ok(signed.signatureText.endsWith('\n'));
    assert.ok(!signed.signatureText.endsWith('\n\n'));
    const lines = signed.signatureText.split('\n');
    assert.equal(lines.length, 5);
    assert.equal(lines[4], '');
    assert.equal(lines[1].length, 100);
    assert.equal(lines[3].length, 88);
    const blob = blobOf(signed.signatureText);
    assert.equal(blob.length, 74);
    assert.equal(blob.subarray(0, 2).toString('ascii'), 'Ed');
    assert.ok(blob.subarray(2, 10).equals(pair.keyId));
    assert.equal(Buffer.from(lines[3], 'base64').length, 64);
  });

  it('验签返回目录、序号与摘要，公钥可传两行文本或裸 32 字节', () => {
    const signed = signCatalog(CATALOG, pair.privateKey, { sequence: 7 });
    for (const publicKey of [VECTOR_PUBLIC_KEY_TEXT, pair.publicKey]) {
      const result = verifyCatalogSignature({
        catalogBytes: CATALOG,
        signatureText: signed.signatureText,
        publicKey,
      });
      assert.deepEqual(result.catalog, { schemaVersion: 1, sequence: 7, plugins: [] });
      assert.equal(result.sequence, 7);
      assert.equal(result.digest, VECTOR_DIGEST);
      assert.equal(result.keyIdHex, VECTOR_KEY_ID);
    }
  });

  it('同一份字节重复签名结果完全一致（Ed25519 确定性签名）', () => {
    const first = signCatalog(CATALOG, pair.privateKey, { sequence: 7 });
    const second = signCatalog(CATALOG, pair.privateKey, { sequence: 7 });
    assert.equal(first.signatureText, second.signatureText);
  });

  it('文档中的公开向量与实现逐字节一致', () => {
    const doc = readFileSync(new URL('../docs/signature.md', import.meta.url), 'utf8');
    assert.ok(doc.includes(VECTOR_PUBLIC_KEY_TEXT), '文档缺少完整公钥文件');
    assert.ok(doc.includes(VECTOR_CATALOG_TEXT), '文档缺少完整的目录字节');
    assert.ok(doc.includes(VECTOR_SIGNATURE_TEXT), '文档缺少完整的签名文件');
    assert.ok(doc.includes(VECTOR_DIGEST), '文档缺少目录摘要');
    assert.ok(doc.includes(`key id（展示序）：\`${VECTOR_KEY_ID}\``), '文档缺少 key id 展示值');
  });

  it('缩进或换行只改变被签字节，不触发重新序列化', () => {
    const compact = Buffer.from('{"schemaVersion":1,"sequence":7,"plugins":[]}\n', 'utf8');
    const crlf = Buffer.from(VECTOR_CATALOG_TEXT.replace(/\n/g, '\r\n'), 'utf8');
    const prettySigned = signCatalog(CATALOG, pair.privateKey, { sequence: 7 });
    const compactSigned = signCatalog(compact, pair.privateKey, { sequence: 7 });
    const crlfSigned = signCatalog(crlf, pair.privateKey, { sequence: 7 });
    assert.notEqual(prettySigned.digest, compactSigned.digest);
    assert.notEqual(prettySigned.digest, crlfSigned.digest);
    assert.notEqual(prettySigned.signatureText, compactSigned.signatureText);
    for (const [bytes, signatureText] of [
      [compact, compactSigned.signatureText],
      [crlf, crlfSigned.signatureText],
    ]) {
      assert.equal(
        verifyCatalogSignature({ catalogBytes: bytes, signatureText, publicKey: VECTOR_PUBLIC_KEY_TEXT }).sequence,
        7,
      );
    }
    expectCode(
      () =>
        verifyCatalogSignature({
          catalogBytes: compact,
          signatureText: prettySigned.signatureText,
          publicKey: VECTOR_PUBLIC_KEY_TEXT,
        }),
      ERROR_CODES.INVALID_SIGNATURE,
    );
    expectCode(
      () =>
        verifyCatalogSignature({
          catalogBytes: CATALOG,
          signatureText: crlfSigned.signatureText,
          publicKey: VECTOR_PUBLIC_KEY_TEXT,
        }),
      ERROR_CODES.INVALID_SIGNATURE,
    );
  });
});

describe('篡改、错误密钥与签名层次', () => {
  it('改动任意目录字节后验签失败', () => {
    const signed = signCatalog(CATALOG, pair.privateKey, { sequence: 7 });
    const tampered = catalogBytes(8);
    expectCode(
      () =>
        verifyCatalogSignature({
          catalogBytes: tampered,
          signatureText: signed.signatureText,
          publicKey: VECTOR_PUBLIC_KEY_TEXT,
        }),
      ERROR_CODES.INVALID_SIGNATURE,
    );
  });

  it('损坏成非法 JSON 的字节报签名错误，证明先验签再解析', () => {
    const signed = signCatalog(CATALOG, pair.privateKey, { sequence: 7 });
    const broken = Buffer.from(CATALOG);
    broken[0] = 0x5b; // '[' 让 JSON 解析必然失败，但签名先失败
    expectCode(
      () =>
        verifyCatalogSignature({
          catalogBytes: broken,
          signatureText: signed.signatureText,
          publicKey: VECTOR_PUBLIC_KEY_TEXT,
        }),
      ERROR_CODES.INVALID_SIGNATURE,
    );
  });

  it('使用另一把合法公钥时报 key id 不匹配', () => {
    const other = createKeyPairFromSeed(Buffer.alloc(32, 9));
    const signed = signCatalog(CATALOG, pair.privateKey, { sequence: 7 });
    expectCode(
      () =>
        verifyCatalogSignature({
          catalogBytes: CATALOG,
          signatureText: signed.signatureText,
          publicKey: other.publicKeyText,
        }),
      ERROR_CODES.KEY_ID_MISMATCH,
    );
  });

  it('把外来签名伪装成受信 key id 也过不了文件签名', () => {
    const other = createKeyPairFromSeed(Buffer.alloc(32, 8));
    const foreign = signCatalog(CATALOG, other.privateKey, { sequence: 7 });
    const forgedBlob = Buffer.concat([Buffer.from('Ed', 'ascii'), pair.keyId, blobOf(foreign.signatureText).subarray(10)]);
    const forged = replaceBlob(foreign.signatureText, forgedBlob);
    expectCode(
      () =>
        verifyCatalogSignature({
          catalogBytes: CATALOG,
          signatureText: forged,
          publicKey: VECTOR_PUBLIC_KEY_TEXT,
        }),
      ERROR_CODES.INVALID_SIGNATURE,
    );
  });

  it('改动全局签名报全局签名错误', () => {
    expectCode(
      () =>
        verifyCatalogSignature({
          catalogBytes: CATALOG,
          signatureText: replaceGlobal(VECTOR_SIGNATURE_TEXT, Buffer.alloc(64, 0)),
          publicKey: VECTOR_PUBLIC_KEY_TEXT,
        }),
      ERROR_CODES.INVALID_GLOBAL_SIGNATURE,
    );
  });

  it('只改 trusted comment 文本会让全局签名失效', () => {
    const lines = splitLines(VECTOR_SIGNATURE_TEXT);
    lines[2] = 'trusted comment: runba-market catalog sequence=8';
    expectCode(
      () =>
        verifyCatalogSignature({
          catalogBytes: CATALOG,
          signatureText: joinLines(lines),
          publicKey: VECTOR_PUBLIC_KEY_TEXT,
        }),
      ERROR_CODES.INVALID_GLOBAL_SIGNATURE,
    );
  });

  it('拒绝预哈希算法标签 ED，避免签名语义出现第二种解释', () => {
    const blob = Buffer.from(blobOf(VECTOR_SIGNATURE_TEXT));
    blob[0] = 0x45;
    blob[1] = 0x44;
    expectCode(
      () =>
        verifyCatalogSignature({
          catalogBytes: CATALOG,
          signatureText: replaceBlob(VECTOR_SIGNATURE_TEXT, blob),
          publicKey: VECTOR_PUBLIC_KEY_TEXT,
        }),
      ERROR_CODES.UNSUPPORTED_ALGORITHM,
    );
  });
});

describe('签名文件格式', () => {
  it('容忍 CRLF 与缺失的最后一个换行', () => {
    for (const text of [VECTOR_SIGNATURE_TEXT.replace(/\n/g, '\r\n'), VECTOR_SIGNATURE_TEXT.slice(0, -1)]) {
      assert.equal(
        verifyCatalogSignature({ catalogBytes: CATALOG, signatureText: text, publicKey: VECTOR_PUBLIC_KEY_TEXT })
          .sequence,
        7,
      );
    }
  });

  it('拒绝多余空行和第五行内容', () => {
    for (const text of [`${VECTOR_SIGNATURE_TEXT}\n`, `${VECTOR_SIGNATURE_TEXT}extra\n`]) {
      expectCode(
        () => parseSignatureFile(text),
        ERROR_CODES.INVALID_SIGNATURE_FILE,
      );
    }
  });

  it('拒绝非规范 Base64 字符与补齐位', () => {
    const lines = splitLines(VECTOR_SIGNATURE_TEXT);
    lines[1] = `${lines[1].slice(0, 10)}-${lines[1].slice(11)}`;
    expectCode(() => parseSignatureFile(joinLines(lines)), ERROR_CODES.INVALID_SIGNATURE_FILE);

    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    // 74 字节签名块与 64 字节全局签名的最后一个数据字符分别有一段补齐位，
    // 翻转其最低位会得到“能解码但重编码不同”的非规范 Base64，必须拒绝。
    for (const [lineIndex, offsetFromEnd] of [
      [1, 2],
      [3, 3],
    ]) {
      const padLines = splitLines(VECTOR_SIGNATURE_TEXT);
      const index = padLines[lineIndex].length - offsetFromEnd;
      const char = padLines[lineIndex][index];
      assert.ok(alphabet.includes(char), '样本字符必须来自 Base64 字母表');
      padLines[lineIndex] =
        `${padLines[lineIndex].slice(0, index)}${alphabet[alphabet.indexOf(char) ^ 1]}${padLines[lineIndex].slice(index + 1)}`;
      expectCode(() => parseSignatureFile(joinLines(padLines)), ERROR_CODES.INVALID_SIGNATURE_FILE);
    }
  });

  it('拒绝签名块或全局签名长度错误', () => {
    const blob = blobOf(VECTOR_SIGNATURE_TEXT);
    expectCode(
      () => parseSignatureFile(replaceBlob(VECTOR_SIGNATURE_TEXT, blob.subarray(0, 73))),
      ERROR_CODES.INVALID_SIGNATURE_FILE,
    );
    expectCode(
      () => parseSignatureFile(replaceBlob(VECTOR_SIGNATURE_TEXT, Buffer.concat([blob, Buffer.from([0])]))),
      ERROR_CODES.INVALID_SIGNATURE_FILE,
    );
    expectCode(
      () => parseSignatureFile(replaceGlobal(VECTOR_SIGNATURE_TEXT, Buffer.alloc(63))),
      ERROR_CODES.INVALID_SIGNATURE_FILE,
    );
  });

  it('拒绝缺失的行前缀', () => {
    const noUntrusted = VECTOR_SIGNATURE_TEXT.replace('untrusted comment: ', 'comment: ');
    expectCode(() => parseSignatureFile(noUntrusted), ERROR_CODES.INVALID_SIGNATURE_FILE);
    const noTrusted = VECTOR_SIGNATURE_TEXT.replace('trusted comment: ', 'trusted: ');
    expectCode(() => parseSignatureFile(noTrusted), ERROR_CODES.INVALID_SIGNATURE_FILE);
  });

  it('拒绝注释里的 NUL、BOM 与尾随空格', () => {
    expectCode(() => parseSignatureFile(VECTOR_SIGNATURE_TEXT.replace('sequence=7', 'sequence=7\0')), ERROR_CODES.INVALID_SIGNATURE_FILE);
    expectCode(() => parseSignatureFile(`\uFEFF${VECTOR_SIGNATURE_TEXT}`), ERROR_CODES.INVALID_SIGNATURE_FILE);
    expectCode(
      () => parseSignatureFile(VECTOR_SIGNATURE_TEXT.replace('sequence=7\n', 'sequence=7 \n')),
      ERROR_CODES.INVALID_SIGNATURE_FILE,
    );
  });

  it('拒绝空、非字符串与超长签名文件', () => {
    expectCode(() => parseSignatureFile(''), ERROR_CODES.INVALID_SIGNATURE_FILE);
    expectCode(() => parseSignatureFile(Buffer.from(VECTOR_SIGNATURE_TEXT)), ERROR_CODES.INVALID_SIGNATURE_FILE);
    expectCode(
      () => parseSignatureFile('a'.repeat(MAX_SIGNATURE_FILE_BYTES + 1)),
      ERROR_CODES.INVALID_SIGNATURE_FILE,
    );
  });

  it('encodeSignatureFile 校验各段长度，避免发布侧拼出半截文件', () => {
    expectCode(
      () =>
        encodeSignatureFile({
          keyId: pair.keyId,
          signature: Buffer.alloc(63),
          trustedComment: 'runba-market catalog sequence=7',
          globalSignature: Buffer.alloc(64),
        }),
      ERROR_CODES.INVALID_INPUT,
    );
  });
});

describe('公钥文本', () => {
  it('接受裸 Base64 与两行 .pub，并保留注释', () => {
    // “裸 Base64”指 minisign 的 42 字节公钥块（算法 + key id + 公钥），不是 32 字节裸公钥；
    // 32 字节形式只在内存接口里传递，避免宿主配置里混用两种长度。
    const keyBlob = Buffer.concat([Buffer.from('Ed', 'ascii'), pair.keyId, pair.publicKey]);
    const raw = parsePublicKey(keyBlob.toString('base64'));
    const boxed = parsePublicKey(VECTOR_PUBLIC_KEY_TEXT.replace(/\n/g, '\r\n'));
    assert.ok(raw.publicKey.equals(pair.publicKey));
    assert.ok(boxed.publicKey.equals(pair.publicKey));
    assert.equal(boxed.keyIdHex, VECTOR_KEY_ID);
    assert.equal(boxed.untrustedComment, 'Runba market key 4C476354A75A4756');
  });

  it('拒绝非 Ed 标签、错误长度与多余行', () => {
    const blob = Buffer.concat([Buffer.from('Ed', 'ascii'), pair.keyId, pair.publicKey]);
    const ed = Buffer.from(blob);
    ed[1] = 0x44;
    expectCode(() => parsePublicKey(ed.toString('base64')), ERROR_CODES.INVALID_PUBLIC_KEY);
    expectCode(() => parsePublicKey(blob.subarray(0, 41).toString('base64')), ERROR_CODES.INVALID_PUBLIC_KEY);
    expectCode(() => parsePublicKey(`${VECTOR_PUBLIC_KEY_TEXT}extra\n`), ERROR_CODES.INVALID_PUBLIC_KEY);
    expectCode(() => parsePublicKey(`hello\n${blob.toString('base64')}\n`), ERROR_CODES.INVALID_PUBLIC_KEY);
    expectCode(() => parsePublicKey(`${VECTOR_PUBLIC_KEY_TEXT.slice(0, -2)}!\n`), ERROR_CODES.INVALID_PUBLIC_KEY);
  });
});

describe('序号与持久状态', () => {
  it('trusted comment 序号与目录序号必须一致，签名侧也不允许错配', () => {
    // 签名侧：目录 7、传入 8，必须在写出签名前失败，否则会产出自相矛盾的快照。
    expectCode(() => signCatalog(CATALOG, pair.privateKey, { sequence: 8 }), ERROR_CODES.SEQUENCE_MISMATCH);
    // 验签侧：低层签名器构造“签名成立但序号错配”的样本。
    const signatureText = signRaw(CATALOG, pair.privateKey, { sequence: 8 });
    expectCode(
      () =>
        verifyCatalogSignature({
          catalogBytes: CATALOG,
          signatureText,
          publicKey: VECTOR_PUBLIC_KEY_TEXT,
        }),
      ERROR_CODES.SEQUENCE_MISMATCH,
    );
  });

  it('签名和验签都拒绝非规范十进制序号词法', () => {
    const cases = [
      ['{"schemaVersion":1,"plugins":[]}', 'missing'],
      ['{"schemaVersion":1,"sequence":"8"}', 'not-number'],
      ['{"schemaVersion":1,"sequence":1.5}', 'not-integer'],
      ['{"schemaVersion":1,"sequence":0}', 'non-canonical'],
      ['{"schemaVersion":1,"sequence":-1}', 'non-canonical'],
      ['{"schemaVersion":1,"sequence":8.0}', 'non-canonical'],
      ['{"schemaVersion":1,"sequence":8e0}', 'non-canonical'],
      ['{"schemaVersion":1,"sequence":8E0}', 'non-canonical'],
      ['{"schemaVersion":1,"sequence":8.00}', 'non-canonical'],
      ['{"schemaVersion":1,"sequence":0.8e1}', 'non-canonical'],
      ['{"schemaVersion":1,"sequence":8e+0}', 'non-canonical'],
      ['{"schemaVersion":1,"sequence":9007199254740992}', 'unsafe'],
    ];
    for (const [json, reason] of cases) {
      const bytes = Buffer.from(`${json}\n`, 'utf8');
      // 签名侧：选项序号 8 本身合法，拒绝必须来自目录 token，而不是“参数错误”。
      expectSequenceReason(() => signCatalog(bytes, pair.privateKey, { sequence: 8 }), reason);
      // 验签侧：签名覆盖的就是这些字节，密码学上成立，客户端仍必须按词法拒绝。
      const signatureText = signRaw(bytes, pair.privateKey, { sequence: 8 });
      expectSequenceReason(
        () =>
          verifyCatalogSignature({
            catalogBytes: bytes,
            signatureText,
            publicKey: VECTOR_PUBLIC_KEY_TEXT,
          }),
        reason,
      );
    }
  });

  it('8.0 / 8e0 不会被 JS 数值归一后放行，并保留原始 token 便于诊断', () => {
    for (const token of ['8.0', '8e0', '8E0', '8.00', '0.8e1', '8e+0']) {
      const bytes = Buffer.from(`{"sequence":${token}}\n`, 'utf8');
      assert.throws(
        () => signCatalog(bytes, pair.privateKey, { sequence: 8 }),
        (error) => {
          assert.equal(error.code, ERROR_CODES.INVALID_SEQUENCE);
          assert.equal(error.details.reason, 'non-canonical');
          assert.equal(error.details.source, token);
          return true;
        },
      );
    }
  });

  it('规范十进制序号在签名、验签和接受路径上一致，包括两位数与安全整数上限', () => {
    const ring = createKeyRing([{ publicKey: VECTOR_PUBLIC_KEY_TEXT, status: 'active' }]);
    for (const sequence of [1, 7, 10, 100, MAX_SEQUENCE]) {
      const bytes = catalogBytes(sequence);
      const signed = signCatalog(bytes, pair.privateKey, { sequence });
      assert.equal(signed.trustedComment, `runba-market catalog sequence=${sequence}`);
      const verified = verifyCatalogSignature({
        catalogBytes: bytes,
        signatureText: signed.signatureText,
        publicKey: VECTOR_PUBLIC_KEY_TEXT,
      });
      assert.equal(verified.sequence, sequence);
      assert.equal(verified.catalog.sequence, sequence);
      const accepted = acceptCatalogSnapshot({
        catalogBytes: bytes,
        signatureText: signed.signatureText,
        keyRing: ring,
      });
      assert.equal(accepted.sequence, sequence);
      assert.equal(accepted.idempotent, false);
    }
  });

  it('只校验根对象的 sequence token，不扫描嵌套值或字符串内容', () => {
    // 这份样本故意不是合法目录（含多余字段），只用于证明词法检查按 holder 定位；
    // 目录结构校验由 P15 的 schema 完成，这里不复制它。
    const bytes = Buffer.from(
      '{"schemaVersion":1,"sequence":7,"plugins":[{"sequence":8.0}],"note":"value sequence: 9.0"}\n',
      'utf8',
    );
    const signed = signCatalog(bytes, pair.privateKey, { sequence: 7 });
    const verified = verifyCatalogSignature({
      catalogBytes: bytes,
      signatureText: signed.signatureText,
      publicKey: VECTOR_PUBLIC_KEY_TEXT,
    });
    assert.equal(verified.sequence, 7);
  });

  it('重复 sequence 以生效的最后一个为准，与 serde_json 的覆盖行为一致', () => {
    const lastCanonical = Buffer.from('{"sequence":8.5,"sequence":8}\n', 'utf8');
    const signed = signCatalog(lastCanonical, pair.privateKey, { sequence: 8 });
    assert.equal(
      verifyCatalogSignature({
        catalogBytes: lastCanonical,
        signatureText: signed.signatureText,
        publicKey: VECTOR_PUBLIC_KEY_TEXT,
      }).sequence,
      8,
    );

    const lastFloat = Buffer.from('{"sequence":8,"sequence":8.0}\n', 'utf8');
    expectSequenceReason(() => signCatalog(lastFloat, pair.privateKey, { sequence: 8 }), 'non-canonical');
    const signatureText = signRaw(lastFloat, pair.privateKey, { sequence: 8 });
    expectSequenceReason(
      () =>
        verifyCatalogSignature({
          catalogBytes: lastFloat,
          signatureText,
          publicKey: VECTOR_PUBLIC_KEY_TEXT,
        }),
      'non-canonical',
    );
  });

  it('签名侧拒绝非目录字节，验签侧对同类已签样本仍报目录错误', () => {
    for (const bytes of [
      Buffer.from('[]\n', 'utf8'),
      Buffer.from('not json\n', 'utf8'),
      Buffer.from('\uFEFF{"sequence":7}\n', 'utf8'),
      Buffer.from([0xff, 0xfe, 0x00]),
    ]) {
      expectCode(() => signCatalog(bytes, pair.privateKey, { sequence: 7 }), ERROR_CODES.INVALID_CATALOG);
      const signatureText = signRaw(bytes, pair.privateKey, { sequence: 7 });
      expectCode(
        () =>
          verifyCatalogSignature({
            catalogBytes: bytes,
            signatureText,
            publicKey: VECTOR_PUBLIC_KEY_TEXT,
          }),
        ERROR_CODES.INVALID_CATALOG,
      );
    }
  });

  const ring = createKeyRing([{ publicKey: VECTOR_PUBLIC_KEY_TEXT, status: 'active' }]);
  const vectorSigned = signCatalog(CATALOG, pair.privateKey, { sequence: 7 });

  it('序号低于已保存快照时拒绝回退', () => {
    const state = { lastSequence: 7, lastDigest: VECTOR_DIGEST };
    const older = signCatalog(catalogBytes(6), pair.privateKey, { sequence: 6 });
    expectCode(
      () =>
        acceptCatalogSnapshot({
          catalogBytes: catalogBytes(6),
          signatureText: older.signatureText,
          keyRing: ring,
          state,
        }),
      ERROR_CODES.SEQUENCE_ROLLBACK,
    );
  });

  it('回退样本被篡改时先报签名错误，不泄露本地序号', () => {
    const older = signCatalog(catalogBytes(6), pair.privateKey, { sequence: 6 });
    expectCode(
      () =>
        acceptCatalogSnapshot({
          catalogBytes: catalogBytes(6, ' '),
          signatureText: older.signatureText,
          keyRing: ring,
          state: { lastSequence: 7, lastDigest: VECTOR_DIGEST },
        }),
      ERROR_CODES.INVALID_SIGNATURE,
    );
  });

  it('同序号不同字节视为发布冲突', () => {
    expectCode(
      () =>
        acceptCatalogSnapshot({
          catalogBytes: catalogBytes(7, ' '),
          signatureText: signCatalog(catalogBytes(7, ' '), pair.privateKey, { sequence: 7 }).signatureText,
          keyRing: ring,
          state: { lastSequence: 7, lastDigest: VECTOR_DIGEST },
        }),
      ERROR_CODES.SEQUENCE_CONFLICT,
    );
  });

  it('合法同序同字节重试幂等，nextState 保持不变', () => {
    const state = { lastSequence: 7, lastDigest: VECTOR_DIGEST };
    const result = acceptCatalogSnapshot({
      catalogBytes: CATALOG,
      signatureText: vectorSigned.signatureText,
      keyRing: ring,
      state,
    });
    assert.equal(result.accepted, true);
    assert.equal(result.idempotent, true);
    assert.deepEqual(result.nextState, state);
    assert.equal(result.sequence, 7);
    assert.equal(result.catalog.sequence, 7);
  });

  it('更高序号接受并给出新状态；首次使用允许空状态', () => {
    const six = catalogBytes(6);
    const result = acceptCatalogSnapshot({
      catalogBytes: CATALOG,
      signatureText: vectorSigned.signatureText,
      keyRing: ring,
      state: { lastSequence: 6, lastDigest: digestCatalog(six) },
    });
    assert.equal(result.idempotent, false);
    assert.deepEqual(result.nextState, { lastSequence: 7, lastDigest: VECTOR_DIGEST });

    const first = acceptCatalogSnapshot({
      catalogBytes: CATALOG,
      signatureText: vectorSigned.signatureText,
      keyRing: ring,
    });
    assert.equal(first.idempotent, false);
    assert.deepEqual(first.nextState, { lastSequence: 7, lastDigest: VECTOR_DIGEST });
  });

  it('损坏或残缺的本地状态拒绝使用', () => {
    for (const state of [
      { lastSequence: 7 },
      { lastSequence: 0, lastDigest: VECTOR_DIGEST },
      { lastSequence: 7, lastDigest: VECTOR_DIGEST.toUpperCase() },
      { lastSequence: 7, lastDigest: 'abc' },
    ]) {
      expectCode(
        () =>
          acceptCatalogSnapshot({
            catalogBytes: CATALOG,
            signatureText: vectorSigned.signatureText,
            keyRing: ring,
            state,
          }),
        ERROR_CODES.INVALID_STATE,
      );
    }
    expectCode(
      () =>
        acceptCatalogSnapshot({
          catalogBytes: CATALOG,
          signatureText: vectorSigned.signatureText,
          keyRing: ring,
          state: 'v7',
        }),
      ERROR_CODES.INVALID_STATE,
    );
    // 多余字段不被当作损坏：状态由宿主保存，向前兼容时允许附加诊断字段。
    const result = acceptCatalogSnapshot({
      catalogBytes: CATALOG,
      signatureText: vectorSigned.signatureText,
      keyRing: ring,
      state: { lastSequence: 7, lastDigest: VECTOR_DIGEST, extra: 1 },
    });
    assert.equal(result.idempotent, true);
  });
});

describe('密钥环、撤销与轮换', () => {
  const oldKey = pair;
  const newKey = createKeyPairFromSeed(Buffer.alloc(32, 7));
  const oldSigned7 = signCatalog(catalogBytes(7), oldKey.privateKey, { sequence: 7 });
  const oldSigned8 = signCatalog(catalogBytes(8), oldKey.privateKey, { sequence: 8 });
  const newSigned8 = signCatalog(catalogBytes(8), newKey.privateKey, { sequence: 8 });

  it('轮换后的旧键只能验证到约定上界', () => {
    const ring = createKeyRing([
      { publicKey: oldKey.publicKeyText, status: 'retired', acceptedUpToSequence: 7 },
      { publicKey: newKey.publicKeyText, status: 'active' },
    ]);
    assert.equal(
      acceptCatalogSnapshot({ catalogBytes: catalogBytes(7), signatureText: oldSigned7.signatureText, keyRing: ring })
        .sequence,
      7,
    );
    expectCode(
      () =>
        acceptCatalogSnapshot({
          catalogBytes: catalogBytes(8),
          signatureText: oldSigned8.signatureText,
          keyRing: ring,
        }),
      ERROR_CODES.RETIRED_KEY,
    );
    assert.equal(
      acceptCatalogSnapshot({ catalogBytes: catalogBytes(8), signatureText: newSigned8.signatureText, keyRing: ring })
        .sequence,
      8,
    );
  });

  it('撤销键即使签名有效也拒绝', () => {
    const ring = createKeyRing([{ publicKey: oldKey.publicKeyText, status: 'revoked' }]);
    expectCode(
      () =>
        acceptCatalogSnapshot({ catalogBytes: CATALOG, signatureText: oldSigned7.signatureText, keyRing: ring }),
      ERROR_CODES.REVOKED_KEY,
    );
    // 撤销只影响“是否接受快照”，查找本身仍应成功，便于诊断显示是哪个键被撤销。
    assert.equal(ring.find(oldKey.keyId).status, 'revoked');
  });

  it('未知 key id 直接拒绝，不尝试其他键', () => {
    const ring = createKeyRing([{ publicKey: newKey.publicKeyText, status: 'active' }]);
    expectCode(
      () =>
        acceptCatalogSnapshot({ catalogBytes: CATALOG, signatureText: oldSigned7.signatureText, keyRing: ring }),
      ERROR_CODES.UNKNOWN_KEY,
    );
  });

  it('只允许 active 用于新序号，retired 必须声明上界', () => {
    expectCode(
      () => createKeyRing([{ publicKey: newKey.publicKeyText, status: 'retired' }]),
      ERROR_CODES.INVALID_KEYRING,
    );
    expectCode(
      () =>
        createKeyRing([
          { publicKey: newKey.publicKeyText, status: 'active', acceptedUpToSequence: 8 },
        ]),
      ERROR_CODES.INVALID_KEYRING,
    );
    expectCode(
      () => createKeyRing([{ publicKey: newKey.publicKeyText, status: 'expired' }]),
      ERROR_CODES.INVALID_KEYRING,
    );
  });

  it('拒绝空密钥环、重复键、伪造 key id 与非法公钥', () => {
    expectCode(() => createKeyRing([]), ERROR_CODES.INVALID_KEYRING);
    expectCode(
      () =>
        createKeyRing([
          { publicKey: newKey.publicKeyText, status: 'active' },
          { publicKey: newKey.publicKeyText, status: 'revoked' },
        ]),
      ERROR_CODES.INVALID_KEYRING,
    );
    expectCode(
      () => createKeyRing([{ publicKey: newKey.publicKeyText, keyId: '0000000000000000', status: 'active' }]),
      ERROR_CODES.INVALID_KEYRING,
    );
    expectCode(() => createKeyRing([{ publicKey: 'AAAA', status: 'active' }]), ERROR_CODES.INVALID_PUBLIC_KEY);
    expectCode(() => createKeyRing('active'), ERROR_CODES.INVALID_KEYRING);
  });

  it('密钥环接受小写 key id 声明与裸 32 字节公钥', () => {
    const ring = createKeyRing([
      { publicKey: newKey.publicKey, keyId: newKey.keyIdHex.toLowerCase(), status: 'active' },
    ]);
    assert.equal(ring.find(newKey.keyId).keyIdHex, newKey.keyIdHex);
    const result = acceptCatalogSnapshot({
      catalogBytes: catalogBytes(8),
      signatureText: newSigned8.signatureText,
      keyRing: ring,
    });
    assert.equal(result.sequence, 8);
    assert.equal(result.keyIdHex, newKey.keyIdHex);

    // 非 Buffer 的 Uint8Array 也应按字节视图接受，否则宿主从 IPC/DB 取出的字节会被误拒。
    const viewRing = createKeyRing([{ publicKey: new Uint8Array(newKey.publicKey), status: 'active' }]);
    assert.equal(viewRing.find(newKey.keyId).keyIdHex, newKey.keyIdHex);
  });

  it('acceptCatalogSnapshot 拒绝不是密钥环的对象', () => {
    expectCode(
      () => acceptCatalogSnapshot({ catalogBytes: CATALOG, signatureText: oldSigned7.signatureText, keyRing: {} }),
      ERROR_CODES.INVALID_KEYRING,
    );
  });

  it('轮换不阻断已保存状态的推进', () => {
    const ring = createKeyRing([
      { publicKey: oldKey.publicKeyText, status: 'retired', acceptedUpToSequence: 7 },
      { publicKey: newKey.publicKeyText, status: 'active' },
    ]);
    const step1 = acceptCatalogSnapshot({
      catalogBytes: catalogBytes(7),
      signatureText: oldSigned7.signatureText,
      keyRing: ring,
    });
    const step2 = acceptCatalogSnapshot({
      catalogBytes: catalogBytes(8),
      signatureText: newSigned8.signatureText,
      keyRing: ring,
      state: step1.nextState,
    });
    assert.equal(step2.sequence, 8);
    assert.equal(step2.keyIdHex, newKey.keyIdHex);
  });
});

describe('签名输入与错误用法', () => {
  it('拒绝空字节、非字节输入与超限目录', () => {
    expectCode(() => signCatalog(Buffer.alloc(0), pair.privateKey, { sequence: 1 }), ERROR_CODES.INVALID_INPUT);
    expectCode(() => signCatalog('{"sequence":1}', pair.privateKey, { sequence: 1 }), ERROR_CODES.INVALID_INPUT);
    expectCode(
      () => signCatalog(Buffer.alloc(MAX_CATALOG_BYTES + 1), pair.privateKey, { sequence: 1 }),
      ERROR_CODES.INVALID_INPUT,
    );
    expectCode(() => digestCatalog(Buffer.alloc(0)), ERROR_CODES.INVALID_INPUT);
  });

  it('拒绝缺失、越界与非整数序号', () => {
    for (const sequence of [undefined, 0, -1, 1.5, '7', MAX_SEQUENCE + 1, Number.NaN]) {
      expectCode(() => signCatalog(CATALOG, pair.privateKey, { sequence }), ERROR_CODES.INVALID_INPUT);
    }
  });

  it('拒绝会把内容注入签名文件头部的 untrusted comment', () => {
    for (const untrustedComment of ['line\ninjected', 'trailing ', '中文注释', '']) {
      expectCode(
        () => signCatalog(CATALOG, pair.privateKey, { sequence: 7, untrustedComment }),
        ERROR_CODES.INVALID_INPUT,
      );
    }
  });

  it('拒绝把公钥或其他对象当作私钥', () => {
    for (const privateKey of [pair.publicKey, 'ed25519', null]) {
      expectCode(() => signCatalog(CATALOG, privateKey, { sequence: 7 }), ERROR_CODES.INVALID_PRIVATE_KEY);
    }
    expectCode(() => createKeyPairFromSeed(Buffer.alloc(31)), ERROR_CODES.INVALID_SEED);
    expectCode(() => createKeyPairFromSeed('seed'), ERROR_CODES.INVALID_INPUT);
  });

  it('generateKeyPair 每次产生不同密钥且 id 与公钥一致', () => {
    const first = generateKeyPair();
    const second = generateKeyPair();
    assert.ok(!first.publicKey.equals(second.publicKey));
    assert.ok(first.keyId.equals(deriveKeyId(first.publicKey)));
    assert.equal(formatKeyId(first.keyId), first.keyIdHex);
    const parsed = parsePublicKey(first.publicKeyText);
    assert.ok(parsed.publicKey.equals(first.publicKey));
    const signed = signCatalog(CATALOG, first.privateKey, { sequence: 7 });
    assert.equal(
      verifyCatalogSignature({ catalogBytes: CATALOG, signatureText: signed.signatureText, publicKey: first.publicKey })
        .keyIdHex,
      first.keyIdHex,
    );
  });
});
