// @author kongweiguang

import assert from 'node:assert/strict';
import test from 'node:test';
import { MarketError } from '../scripts/errors.mjs';
import { parseToml } from '../scripts/toml.mjs';

function expectCode(run, code) {
  assert.throws(run, (error) => {
    assert.ok(error instanceof MarketError, `期望 MarketError，实际 ${error?.name}`);
    assert.equal(error.code, code);
    return true;
  });
}

test('TOML 解析支持登记所需的表、数组表、内联表、字符串和注释', () => {
  const parsed = parseToml(`# 注释
schemaVersion = 1
id = "runba.json-editor"
name = 'JSON 编辑器'
summary = "带 \\"引号\\" 与 # 井号"
enabled = true
count = 42
tags = [
  "json", # 行内注释
  'fmt',
]
publisher = { id = "runba", name = "Runba" }
localized = [ { locale = "en", name = "JSON", summary = "Edit" } ]
[[versions]]
version = "1.0.0"
size = 123
yanked = false
[[versions]]
version = "1.1.0"
size = 456
`, { source: 'sample.toml' });
  assert.equal(parsed.schemaVersion, 1);
  assert.equal(parsed.name, 'JSON 编辑器');
  assert.equal(parsed.summary, '带 "引号" 与 # 井号');
  assert.equal(parsed.enabled, true);
  assert.deepEqual(parsed.tags, ['json', 'fmt']);
  assert.deepEqual(parsed.publisher, { id: 'runba', name: 'Runba' });
  assert.equal(parsed.localized[0].locale, 'en');
  assert.equal(parsed.versions.length, 2);
  assert.equal(parsed.versions[0].version, '1.0.0');
  assert.equal(parsed.versions[1].size, 456);
});

test('TOML 支持转义、Unicode、CRLF 与空数组/空内联表', () => {
  const parsed = parseToml('a = "line\\n\\u4e2d\\U0001F600"\r\nb = []\r\nc = {}\r\n');
  assert.equal(parsed.a, 'line\n中😀');
  assert.deepEqual(parsed.b, []);
  assert.deepEqual(parsed.c, {});
});

test('TOML 拒绝重复键、重复表、未知值类型与危险语法', () => {
  expectCode(() => parseToml('a = 1\na = 2\n'), 'TOML_INVALID');
  expectCode(() => parseToml('[a]\nx = 1\n[a]\ny = 2\n'), 'TOML_INVALID');
  expectCode(() => parseToml('[[a]]\nx = 1\n[a]\ny = 2\n'), 'TOML_INVALID');
  expectCode(() => parseToml('a = 1.5\n'), 'TOML_INVALID');
  expectCode(() => parseToml('a = 2026-12-01\n'), 'TOML_INVALID');
  expectCode(() => parseToml('a = """multi"""\n'), 'TOML_INVALID');
  expectCode(() => parseToml('a = "unterminated\n'), 'TOML_INVALID');
  expectCode(() => parseToml('a = "\\q"\n'), 'TOML_INVALID');
  expectCode(() => parseToml('a = [1 2]\n'), 'TOML_INVALID');
  expectCode(() => parseToml('a = { x = 1, }\n'), 'TOML_INVALID');
  expectCode(() => parseToml('a = 9007199254740992\n'), 'TOML_INVALID');
});

test('TOML 拒绝 BOM、NUL、孤立 CR 与行尾垃圾', () => {
  expectCode(() => parseToml('\uFEFFa = 1\n'), 'TOML_INVALID');
  expectCode(() => parseToml('a = 1\0\n'), 'TOML_INVALID');
  expectCode(() => parseToml('a = 1\rb = 2\n'), 'TOML_INVALID');
  expectCode(() => parseToml('a = 1 extra\n'), 'TOML_INVALID');
  expectCode(() => parseToml('not-a-pair\n'), 'TOML_INVALID');
  expectCode(() => parseToml(Buffer.from('a = 1\n')), 'TOML_INVALID');
});
