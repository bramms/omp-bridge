// Load explicitly with `omp -e /path/to/gemini-neon.mjs --model gemini-app/gemini-neon`.
// Models of the local gemini-app2api 1.13.1 gateway (Gemini App quota of a Google AI Pro account). Carbon is left out:
// the gateway answers MODEL_DOWNGRADE_REJECTED for it on Pro, it exists only for AI Ultra accounts.
// The gateway accepts temperature and max_tokens for compatibility but does not apply them; tools go through its
// prompt protocol, not native function calling.
const PRO_REASONING = { mode: 'effort', efforts: ['low', 'medium', 'high'] };
const COMPAT = {
  supportsStore: false,
  supportsDeveloperRole: false,
  supportsReasoningEffort: true,
  maxTokensField: 'max_tokens',
};

export const GEMINI_APP_MODELS = Object.freeze([
  { id: 'gemini-neon', name: 'Gemini 4 Neon (Gemini App)', contextWindow: 512000, maxTokens: 16384 },
  { id: 'gemini-hydrogen', name: 'Gemini 4 Hydrogen (Gemini App)', contextWindow: 512000, maxTokens: 16384 },
  { id: 'gemini-flash-lite', name: 'Gemini Flash-Lite (Gemini App)', contextWindow: 128000, maxTokens: 8192 },
]);

export default function registerGeminiNeon(pi) {
  const apiKey = process.env.GEMINI_GATEWAY_KEY?.trim();
  if (!apiKey || /\s/.test(apiKey)) {
    throw new Error('Gemini App: задайте GEMINI_GATEWAY_KEY (ключ локального gemini-app2api).');
  }

  pi.registerProvider('gemini-app', {
    baseUrl: 'http://127.0.0.1:18989/v1',
    apiKey,
    api: 'openai-completions',
    authHeader: true,
    models: GEMINI_APP_MODELS.map(model => ({
      ...model,
      reasoning: true,
      thinking: PRO_REASONING,
      input: ['text', 'image'],
      compat: { ...COMPAT },
    })),
  });
}
