import test from 'node:test';
import assert from 'node:assert/strict';
import registerGeminiNeon, { GEMINI_APP_MODELS } from '../gemini-neon.mjs';

test('explicit Gemini extension registers the Pro models of the loopback gateway with its own key', () => {
  const previousKey = process.env.GEMINI_GATEWAY_KEY;
  const providers = new Map();
  const pi = { registerProvider: (id, config) => providers.set(id, config) };

  try {
    delete process.env.GEMINI_GATEWAY_KEY;
    assert.throws(() => registerGeminiNeon(pi), /GEMINI_GATEWAY_KEY/);
    assert.equal(providers.size, 0);

    process.env.GEMINI_GATEWAY_KEY = 'test-gateway-key';
    registerGeminiNeon(pi);
    assert.deepEqual([...providers.keys()], ['gemini-app']);
    const provider = providers.get('gemini-app');
    assert.equal(provider.baseUrl, 'http://127.0.0.1:18989/v1');
    assert.equal(provider.apiKey, 'test-gateway-key');
    assert.equal(provider.api, 'openai-completions');
    assert.equal(provider.authHeader, true);
    assert.deepEqual(provider.models.map(model => model.id), ['gemini-neon', 'gemini-hydrogen', 'gemini-flash-lite']);
    assert.ok(!provider.models.some(model => model.id === 'gemini-carbon'));   // AI Ultra only
    for (const model of provider.models) {
      assert.equal(model.compat.maxTokensField, 'max_tokens');
      assert.deepEqual(model.input, ['text', 'image']);
    }
    assert.equal(provider.models.find(model => model.id === 'gemini-flash-lite').contextWindow, 128000);
    assert.equal(GEMINI_APP_MODELS.length, provider.models.length);
  } finally {
    if (previousKey === undefined) delete process.env.GEMINI_GATEWAY_KEY;
    else process.env.GEMINI_GATEWAY_KEY = previousKey;
  }
});
