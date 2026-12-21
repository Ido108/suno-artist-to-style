function generationConfig(model, temperature, maxTokens, options = {}) {
  if (model !== 'gemini-helium') return { temperature, maxOutputTokens: maxTokens };

  // Thinking counts against the output limit. Leave room beyond the short style text.
  const level = String(options.thinkingLevel || 'high').toUpperCase();
  const limit = Number(options.maxOutputTokens);
  return {
    thinkingConfig: { thinkingLevel: ['MINIMAL', 'LOW', 'MEDIUM', 'HIGH', 'XHIGH'].includes(level) ? level : 'HIGH' },
    maxOutputTokens: Number.isInteger(limit) && limit > 0 ? Math.min(limit, 65536) : 8192
  };
}

function answerText(data) {
  const parts = data.candidates?.[0]?.content?.parts || [];
  return parts.filter(part => !part.thought && part.text).map(part => part.text).join('');
}

module.exports = { generationConfig, answerText };
