export const GEMINI_MODEL = 'gemini-2.5-flash';
export const GEMINI_FALLBACK_MODEL = 'gemini-3.5-flash-lite';

export function geminiGenerationConfig(model, maxOutputTokens = 16384) {
  if (model === GEMINI_FALLBACK_MODEL) {
    return { maxOutputTokens, thinkingConfig: { thinkingLevel: 'MINIMAL' } };
  }
  return { temperature: 0.6, maxOutputTokens, thinkingConfig: { thinkingBudget: 0 } };
}
