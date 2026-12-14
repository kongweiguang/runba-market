// @author kongweiguang

import { MarketError } from './errors.mjs';

/**
 * 解析登记与分类所需的 TOML 子集。
 * 为什么不引入 npm 依赖：市场仓库要求 Node 24 零依赖即可运行，登记文件只需要
 * 字符串、整数、布尔、数组、内联表和数组表；手写受限解析器还能明确拒绝浮点、
 * 日期、多行字符串等未审核语法，避免不同 TOML 版本对边界产生第二种解释。
 * 支持：注释、基本/字面字符串、十进制整数、布尔、数组、内联表、[table]、[[table]]。
 */
export function parseToml(text, { source = '<toml>' } = {}) {
  if (typeof text !== 'string') {
    throw new MarketError('TOML_INVALID', `${source}: TOML 输入必须是字符串`);
  }
  if (text.includes('\uFEFF')) {
    throw new MarketError('TOML_INVALID', `${source}: TOML 不得包含 BOM`);
  }
  if (text.includes('\0')) {
    throw new MarketError('TOML_INVALID', `${source}: TOML 不得包含 NUL`);
  }
  const normalized = text.replace(/\r\n/g, '\n');
  if (normalized.includes('\r')) {
    throw new MarketError('TOML_INVALID', `${source}: TOML 只允许 LF 或 CRLF 换行`);
  }
  const parser = new TomlParser(normalized, source);
  return parser.parse();
}

class TomlParser {
  /** 保存规范化文本与当前表，行号只用于定位非法 TOML，不参与业务校验。 */
  constructor(text, source) {
    this.text = text;
    this.source = source;
    this.pos = 0;
    this.line = 1;
    this.root = {};
    this.current = this.root;
    this.definedTables = new Set();
    this.arrayTableNames = new Set();
  }

  /** 统一失败出口：保留来源文件和行号，便于第三方定位登记错误。 */
  fail(message) {
    throw new MarketError('TOML_INVALID', `${this.source}:${this.line}: ${message}`);
  }

  /** 扫描游标是否到达文本末尾。 */
  eof() {
    return this.pos >= this.text.length;
  }

  /** 查看当前字符但不移动游标，供各语法分支预读。 */
  peek() {
    return this.text[this.pos];
  }

  /** 前移一个字符并维护行号；调用前由解析器保证未越界。 */
  advance() {
    const char = this.text[this.pos];
    this.pos += 1;
    if (char === '\n') this.line += 1;
    return char;
  }

  /** 只跳过同行空格和制表符，避免把换行误吞进内联表等需要边界的结构。 */
  skipInlineWhitespace() {
    while (!this.eof() && (this.peek() === ' ' || this.peek() === '\t')) this.pos += 1;
  }

  /** 跳过 # 到行尾的注释；只在字符串外调用，避免截断含 # 的字符串。 */
  skipComment() {
    if (this.peek() !== '#') return;
    while (!this.eof() && this.peek() !== '\n') this.advance();
  }

  /** 跳过空白、换行与注释，供顶层语句分隔和多行数组使用。 */
  skipWhitespaceAndComments() {
    for (;;) {
      this.skipInlineWhitespace();
      if (this.peek() === '#') {
        this.skipComment();
        continue;
      }
      if (this.peek() === '\n') {
        this.advance();
        continue;
      }
      break;
    }
  }

  /** 强制一条语句只占一行；多行值由 parseArray 显式允许，防止漏逗号被静默拼接。 */
  expectLineEnd() {
    this.skipInlineWhitespace();
    this.skipComment();
    if (this.eof()) return;
    if (this.peek() === '\n') {
      this.advance();
      return;
    }
    this.fail(`行尾有多余内容 ${JSON.stringify(this.peek())}`);
  }

  /** 逐条解析顶层键值和表头，遇到任何未支持语法立即失败。 */
  parse() {
    while (!this.eof()) {
      this.skipWhitespaceAndComments();
      if (this.eof()) break;
      if (this.peek() === '[') {
        this.parseTableHeader();
      } else {
        this.parseKeyValue(this.current);
      }
      this.expectLineEnd();
    }
    return this.root;
  }

  /** 解析 [table] 与 [[array-table]]；重复定义或类型冲突直接拒绝。 */
  parseTableHeader() {
    this.advance();
    let array = false;
    if (this.peek() === '[') {
      array = true;
      this.advance();
    }
    this.skipInlineWhitespace();
    const name = this.parseKey();
    this.skipInlineWhitespace();
    if (this.peek() !== ']') this.fail('表头缺少 ]');
    this.advance();
    if (array) {
      if (this.peek() !== ']') this.fail('数组表头缺少 ]]');
      this.advance();
      if (this.arrayTableNames.has(name) === false) {
        if (this.definedTables.has(name)) this.fail(`表 ${name} 已定义为普通表`);
        this.arrayTableNames.add(name);
      }
      if (!Array.isArray(this.root[name])) this.root[name] = [];
      const entry = {};
      this.root[name].push(entry);
      this.current = entry;
      return;
    }
    if (this.arrayTableNames.has(name)) this.fail(`表 ${name} 已定义为数组表`);
    if (this.definedTables.has(name)) this.fail(`表 ${name} 重复定义`);
    if (Object.hasOwn(this.root, name)) this.fail(`表 ${name} 与已有键冲突`);
    const table = {};
    this.root[name] = table;
    this.definedTables.add(name);
    this.current = table;
  }

  /** 在当前表解析 key = value，拒绝同表重复键。 */
  parseKeyValue(target) {
    const key = this.parseKey();
    this.skipInlineWhitespace();
    if (this.peek() !== '=') this.fail(`键 ${key} 后缺少 =`);
    this.advance();
    this.skipInlineWhitespace();
    if (Object.hasOwn(target, key)) this.fail(`键 ${key} 重复`);
    target[key] = this.parseValue();
  }

  /** 解析裸键或带引号键；登记字段简短，不接受会引入歧义的复杂键路径。 */
  parseKey() {
    const char = this.peek();
    if (char === '"') return this.parseBasicString();
    if (char === "'") return this.parseLiteralString();
    const start = this.pos;
    while (!this.eof() && /[A-Za-z0-9_-]/u.test(this.peek())) this.pos += 1;
    if (this.pos === start) this.fail('缺少键名');
    return this.text.slice(start, this.pos);
  }

  /** 只接受登记所需的标量、数组和内联表，显式拒绝浮点、日期和多行字符串。 */
  parseValue() {
    const char = this.peek();
    if (char === '"') return this.parseBasicString();
    if (char === "'") return this.parseLiteralString();
    if (char === '[') return this.parseArray();
    if (char === '{') return this.parseInlineTable();
    const start = this.pos;
    while (!this.eof() && !/[\s,\]\}#]/u.test(this.peek())) this.pos += 1;
    if (this.pos === start) this.fail('缺少值');
    const token = this.text.slice(start, this.pos);
    if (token === 'true') return true;
    if (token === 'false') return false;
    if (/^[+-]?(?:0|[1-9][0-9]*)$/u.test(token)) {
      const value = Number(token);
      if (!Number.isSafeInteger(value)) this.fail(`整数超出安全范围 ${token}`);
      return value;
    }
    this.fail(`不支持的值 ${JSON.stringify(token)}（仅支持字符串、整数、布尔、数组、内联表）`);
  }

  /** 解析带转义基本字符串，拒绝控制字符与孤立 Unicode 代理项。 */
  parseBasicString() {
    this.advance();
    let value = '';
    for (;;) {
      if (this.eof()) this.fail('字符串未闭合');
      const char = this.advance();
      if (char === '"') return value;
      if (char === '\n') this.fail('字符串不得跨行');
      if (char === '\\') {
        if (this.eof()) this.fail('转义序列不完整');
        const escape = this.advance();
        const simple = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', '"': '"', '\\': '\\' };
        if (Object.hasOwn(simple, escape)) {
          value += simple[escape];
          continue;
        }
        if (escape === 'u' || escape === 'U') {
          const length = escape === 'u' ? 4 : 8;
          let hex = '';
          for (let index = 0; index < length; index += 1) {
            if (this.eof() || !/[0-9a-fA-F]/u.test(this.peek())) this.fail('Unicode 转义位数不足');
            hex += this.advance();
          }
          const codePoint = Number.parseInt(hex, 16);
          if (!Number.isInteger(codePoint) || codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
            this.fail(`Unicode 转义非法 ${hex}`);
          }
          value += String.fromCodePoint(codePoint);
          continue;
        }
        this.fail(`不支持的转义 \\${escape}`);
      }
      const code = char.codePointAt(0);
      if (code < 0x20 && char !== '\t') this.fail('字符串包含控制字符');
      if (code === 0x7f) this.fail('字符串包含控制字符');
      value += char;
    }
  }

  /** 解析字面字符串，不做转义解释以保持路径/文本原样。 */
  parseLiteralString() {
    this.advance();
    let value = '';
    for (;;) {
      if (this.eof()) this.fail('字面字符串未闭合');
      const char = this.advance();
      if (char === "'") return value;
      if (char === '\n') this.fail('字面字符串不得跨行');
      const code = char.codePointAt(0);
      if ((code < 0x20 && char !== '\t') || code === 0x7f) this.fail('字面字符串包含控制字符');
      value += char;
    }
  }

  /** 解析可跨行数组，允许尾逗号和注释但要求元素间逗号。 */
  parseArray() {
    this.advance();
    const array = [];
    for (;;) {
      this.skipWhitespaceAndComments();
      if (this.peek() === ']') {
        this.advance();
        return array;
      }
      if (this.eof()) this.fail('数组未闭合');
      array.push(this.parseValue());
      this.skipWhitespaceAndComments();
      if (this.peek() === ',') {
        this.advance();
        continue;
      }
      if (this.peek() === ']') {
        this.advance();
        return array;
      }
      this.fail('数组元素之间缺少逗号');
    }
  }

  /** 解析单行内联表；拒绝跨行和尾逗号，保证登记不会因排版产生不同解释。 */
  parseInlineTable() {
    this.advance();
    const table = {};
    this.skipInlineWhitespace();
    if (this.peek() === '}') {
      this.advance();
      return table;
    }
    for (;;) {
      this.skipInlineWhitespace();
      if (this.peek() === '\n') this.fail('内联表不得跨行');
      const key = this.parseKey();
      this.skipInlineWhitespace();
      if (this.peek() !== '=') this.fail(`内联表键 ${key} 后缺少 =`);
      this.advance();
      this.skipInlineWhitespace();
      if (Object.hasOwn(table, key)) this.fail(`内联表键 ${key} 重复`);
      table[key] = this.parseValue();
      this.skipInlineWhitespace();
      if (this.peek() === ',') {
        this.advance();
        this.skipInlineWhitespace();
        if (this.peek() === '}') this.fail('内联表不允许多余逗号');
        continue;
      }
      if (this.peek() === '}') {
        this.advance();
        return table;
      }
      this.fail('内联表成员之间缺少逗号或 }');
    }
  }
}
