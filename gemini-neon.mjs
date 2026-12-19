// Load explicitly with `omp -e /path/to/gemini-neon.mjs --model gemini-app/gemini-neon`.
// Models of the local gemini-app2api 1.18.0 gateway (Gemini App quota of a Google AI Pro account, separate from the
// Antigravity quota). Carbon is left out: on Pro accounts the gateway answers MODEL_DOWNGRADE_REJECTED for it.
// The legacy id gemini-hydrogen still works on the gateway as an alias of gemini-helium.
// The gateway accepts temperature and max_tokens for compatibility but does not apply them; tools go through its
// prompt protocol, not native function calling.
//
// Effort: the gateway maps low -> Gemini thinking level 1 and medium, high, xhigh -> level 2 (extended synchronous
// thinking, the default). So OMP has two real settings: --thinking low, or anything from medium up. OMP sends
// off and minimal as low. gemini-helium-low is pinned to level 1 by the gateway and ignores any effort.
const EFFORTS = { mode: 'effort', efforts: ['low', 'medium', 'high'] };
const COMPAT = {
  supportsStore: false,
  supportsDeveloperRole: false,
  supportsReasoningEffort: true,
  maxTokensField: 'max_tokens',
};

// contextWindow follows the gateway's /v1/models: an advisory budget below Google's silent tail truncation.
export const GEMINI_APP_MODELS = Object.freeze([
  { id: 'gemini-neon', name: 'Gemini 4 Neon (Gemini App)', contextWindow: 256000, maxTokens: 16384, thinking: EFFORTS },
  { id: 'gemini-helium', name: 'Gemini Helium (Gemini App)', contextWindow: 256000, maxTokens: 16384, thinking: EFFORTS },
  { id: 'gemini-helium-low', name: 'Gemini Helium, low thinking (Gemini App)', contextWindow: 128000, maxTokens: 16384 },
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
    models: GEMINI_APP_MODELS.map(({ thinking, ...model }) => ({
      ...model,
      reasoning: Boolean(thinking),
      ...(thinking ? { thinking } : {}),
      input: ['text', 'image'],
      compat: { ...COMPAT, supportsReasoningEffort: Boolean(thinking) },
    })),
  });
}
