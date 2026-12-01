/** Provider-confirmed compatibility names for the official DeepSeek endpoint. */
export const DEEPSEEK_FLASH_MODEL = 'deepseek-flash';
export const DEEPSEEK_FLASH_LEGACY_MODELS = [
  'deepseek-v4-flash',
  'deepseek-v4-flash-vision-exp',
] as const;
export const DEEPSEEK_FLASH_PRICE_EFFECTIVE_DATE = '2026-09-10';

export function canonicalDeepSeekModel(model: string): string {
  return DEEPSEEK_FLASH_LEGACY_MODELS.some(alias => alias === model) ? DEEPSEEK_FLASH_MODEL : model;
}

/** Resolve the request name only for the official OpenAI-compatible endpoint. */
export function resolveRequestModel(model: string, baseUrl: string): string {
  const canonical = canonicalDeepSeekModel(model);
  if (canonical === model) return model;
  const url = URL.parse(baseUrl);
  const official = url?.origin === 'https://api.deepseek.com'
    && !url.username && !url.password && !url.search && !url.hash
    && /^\/(?:v1\/?)?$/.test(url.pathname);
  return official ? canonical : model;
}
