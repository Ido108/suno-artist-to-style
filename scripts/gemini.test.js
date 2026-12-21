const test = require('node:test');
const assert = require('node:assert/strict');
const { generationConfig, answerText } = require('../server/gemini');

test('Helium options are sent without sampling parameters', () => {
  for (const thinkingLevel of ['minimal', 'low', 'medium', 'high', 'xhigh']) {
    assert.deepEqual(generationConfig('gemini-helium', 0.7, 500, { thinkingLevel, maxOutputTokens: 99999 }), {
      thinkingConfig: { thinkingLevel: thinkingLevel.toUpperCase() }, maxOutputTokens: 65536
    });
  }
  assert.deepEqual(generationConfig('gemini-helium', 0.7, 500), {
    thinkingConfig: { thinkingLevel: 'HIGH' }, maxOutputTokens: 8192
  });
  assert.deepEqual(generationConfig('gemini-2.5-flash', 0.7, 500), { temperature: 0.7, maxOutputTokens: 500 });
});

test('Style output skips thoughts and combines answer parts', () => {
  const parts = [{ text: 'skip', thought: true }, { text: 'synth' }, { text: ' pop' }];
  assert.equal(answerText({ candidates: [{ content: { parts } }] }), 'synth pop');
});
