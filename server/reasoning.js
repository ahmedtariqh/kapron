/**
 * DeepSeek / Claude / Gemini reasoning trace extraction and parser.
 * Splits <think>...</think> or <thinking>...</thinking> blocks (including
 * partial streaming blocks) from visible assistant answers.
 */
export function splitReasoning(rawText = '') {
  const text = String(rawText ?? '');
  if (!text) return {reasoning: '', answer: '', thinkingInProgress: false};

  const parts = [];
  let answer = text;
  let thinkingInProgress = false;

  // Match all complete <think>...</think> or <thinking>...</thinking> blocks
  const closedRe = /<(think|thinking)>([\s\S]*?)<\/\1>/gi;
  answer = answer.replace(closedRe, (_m, _tag, inner) => {
    const cleaned = inner.trim();
    if (cleaned) parts.push(cleaned);
    return '';
  });

  // Handle streaming unclosed <think> or <thinking> at the tail
  const openMatch = answer.match(/<(think|thinking)>([\s\S]*)$/i);
  if (openMatch) {
    thinkingInProgress = true;
    const partial = openMatch[2].trim();
    if (partial) parts.push(partial);
    answer = answer.slice(0, openMatch.index);
  }

  return {
    reasoning: parts.join('\n\n').trim(),
    answer: answer.trimStart(),
    thinkingInProgress,
  };
}

/**
 * Extracts native streaming reasoning deltas across providers:
 * - Gemini: candidates[0].content.parts with part.thought === true
 * - DeepSeek / OpenRouter / OpenAI-compatible: choices[0].delta.reasoning_content or delta.reasoning
 * - Anthropic / Claude: delta.thinking
 */
export function extractReasoning(provider, event) {
  if (!event || typeof event !== 'object') return '';
  if (provider === 'gemini') {
    return event.candidates?.[0]?.content?.parts
      ?.filter(p => p?.thought === true && typeof p.text === 'string')
      .map(p => p.text)
      .join('') ?? '';
  }
  const delta = event.choices?.[0]?.delta;
  if (typeof delta?.reasoning_content === 'string') return delta.reasoning_content;
  if (typeof delta?.reasoning === 'string') return delta.reasoning;
  if (typeof event.delta?.thinking === 'string') return event.delta.thinking;
  return '';
}
