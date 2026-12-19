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
    assert.deepEqual(provider.models.map(model => model.id),
      ['gemini-neon', 'gemini-helium', 'gemini-helium-low', 'gemini-flash-lite']);
    assert.ok(!provider.models.some(model => model.id === 'gemini-carbon'));   // AI Ultra only
    for (const model of provider.models) {
      assert.equal(model.compat.maxTokensField, 'max_tokens');
      assert.deepEqual(model.input, ['text', 'image']);
    }
    const byId = id => provider.models.find(model => model.id === id);
    // The gateway's advisory context budgets (/v1/models of 1.18.0).
    assert.equal(byId('gemini-neon').contextWindow, 256000);
    assert.equal(byId('gemini-helium').contextWindow, 256000);
    assert.equal(byId('gemini-helium-low').contextWindow, 128000);
    assert.equal(byId('gemini-flash-lite').contextWindow, 128000);
    // Effort reaches the gateway only where it changes the thinking level.
    for (const id of ['gemini-neon', 'gemini-helium']) {
      assert.equal(byId(id).reasoning, true);
      assert.deepEqual(byId(id).thinking.efforts, ['low', 'medium', 'high']);
      assert.equal(byId(id).compat.supportsReasoningEffort, true);
    }
    for (const id of ['gemini-helium-low', 'gemini-flash-lite']) {
      assert.equal(byId(id).reasoning, false);
      assert.equal(byId(id).thinking, undefined);
      assert.equal(byId(id).compat.supportsReasoningEffort, false);
    }
    assert.equal(GEMINI_APP_MODELS.length, provider.models.length);
  } finally {
    if (previousKey === undefined) delete process.env.GEMINI_GATEWAY_KEY;
    else process.env.GEMINI_GATEWAY_KEY = previousKey;
  }
});
