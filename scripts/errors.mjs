// @author kongweiguang

/**
 * 市场流水线统一错误：所有失败都带稳定错误码，测试、CLI 与工作流按码判断，
 * 不依赖会随翻译或文案调整的 message。details 只放可公开的诊断字段，绝不包含私钥材料。
 */
export class MarketError extends Error {
  /** 冻结细节字段，防止调用方后续修改诊断信息造成日志与断言不一致。 */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'MarketError';
    this.code = code;
    this.details = Object.freeze({ ...details });
  }
}

/**
 * 把任意异常包装成带稳定码的 MarketError。
 * 为什么要包装：fetch、fs、zlib 的原生错误码在 Windows 上可能不同，调用方需要
 * 区分“网络/文件失败”和“签名/内容不可信”，同时保留原始 message 供排障。
 */
export function wrapMarketError(error, code, message) {
  if (error instanceof MarketError) return error;
  return new MarketError(code, `${message}: ${error instanceof Error ? error.message : String(error)}`);
}
