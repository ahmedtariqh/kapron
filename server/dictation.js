import { assertSafeRemoteUrl, redactSecrets } from './secrets.js';
import {
  assertValidCleanupOutput,
  buildAgentCommandPrompt,
  buildCleanupPrompt,
  detectAgentCommand,
  expandSnippets,
  heuristicCleanup,
  isFillerOnly,
} from '../src/whispr-engine.js';

const AUDIO_FORMATS = {
  'audio/webm': 'webm',
  'audio/ogg': 'ogg',
  'audio/mp4': 'mp4',
  'audio/wav': 'wav',
  'audio/mpeg': 'mp3',
  'audio/m4a': 'm4a',
};

const PROVIDER_STT_ENDPOINTS = {
  openai: 'https://api.openai.com/v1/audio/transcriptions',
  groq: 'https://api.groq.com/openai/v1/audio/transcriptions',
};

const PROVIDER_LLM_ENDPOINTS = {
  openai: 'https://api.openai.com/v1/chat/completions',
  groq: 'https://api.groq.com/openai/v1/chat/completions',
};

const problem = (status, message) => Object.assign(new Error(message), { status });

function resolveSttEndpoint(provider, customUrl) {
  if (provider === 'custom') {
    if (typeof customUrl !== 'string' || !customUrl.trim()) {
      throw problem(400, 'Custom STT provider requires a valid HTTPS base URL.');
    }
    const base = assertSafeRemoteUrl(customUrl.trim(), 'Custom STT URL').replace(/\/+$/, '');
    return base.endsWith('/audio/transcriptions') ? base : `${base}/audio/transcriptions`;
  }
  const url = PROVIDER_STT_ENDPOINTS[provider];
  if (!url) throw problem(400, 'Unsupported STT provider.');
  return url;
}

function resolveLlmEndpoint(provider, customUrl) {
  if (provider === 'custom') {
    if (typeof customUrl !== 'string' || !customUrl.trim()) {
      throw problem(400, 'Custom cleanup provider requires a valid HTTPS base URL.');
    }
    const base = assertSafeRemoteUrl(customUrl.trim(), 'Custom cleanup URL').replace(/\/+$/, '');
    return base.endsWith('/chat/completions') ? base : `${base}/chat/completions`;
  }
  const url = PROVIDER_LLM_ENDPOINTS[provider];
  if (!url) throw problem(400, 'Unsupported cleanup provider.');
  return url;
}

export async function whisprTranscribe({ input, request, fetcher = fetch }) {
  const provider = String(input?.provider || 'openai').trim().toLowerCase();
  const mime = String(input?.mime || '').split(';')[0].trim().toLowerCase();
  if (!Object.hasOwn(AUDIO_FORMATS, mime)) {
    throw problem(400, 'Unsupported audio format.');
  }
  if (typeof input?.audio !== 'string' || !input.audio.length || input.audio.length > 5600000) {
    throw problem(400, 'Audio payload must be base64 under 4 MB.');
  }
  let bytes;
  try {
    bytes = Uint8Array.from(atob(input.audio), (c) => c.charCodeAt(0));
  } catch {
    throw problem(400, 'Invalid base64 audio data.');
  }
  if (!bytes.length || bytes.length > 4194304) {
    throw problem(400, 'Recording exceeded 4 MB.');
  }

  const endpoint = resolveSttEndpoint(provider, input.customUrl);
  const apiKey = typeof input.apiKey === 'string' ? input.apiKey.trim() : '';
  if (provider !== 'custom' && !apiKey) {
    throw problem(400, `An API key is required for ${provider} transcription.`);
  }

  const model =
    typeof input.model === 'string' && input.model.trim()
      ? input.model.trim().slice(0, 120)
      : provider === 'groq'
        ? 'whisper-large-v3-turbo'
        : 'whisper-1';

  const form = new FormData();
  form.set('file', new Blob([bytes], { type: mime }), `dictation.${AUDIO_FORMATS[mime]}`);
  form.set('model', model);
  const language = typeof input.language === 'string' ? input.language.trim() : 'auto';
  if (language && language !== 'auto') form.set('language', language.slice(0, 16));
  if (Array.isArray(input.dictionary) && input.dictionary.length) {
    const promptHint = input.dictionary
      .map((w) => String(w).trim())
      .filter(Boolean)
      .slice(0, 60)
      .join(', ');
    if (promptHint) form.set('prompt', promptHint.slice(0, 800));
  }

  const headers = {};
  if (apiKey) headers.authorization = `Bearer ${apiKey}`;

  let response;
  try {
    response = await fetcher(
      new Request(endpoint, {
        method: 'POST',
        headers,
        body: form,
        redirect: 'error',
        signal: request?.signal
          ? AbortSignal.any([request.signal, AbortSignal.timeout(40000)])
          : AbortSignal.timeout(40000),
      })
    );
  } catch (err) {
    throw problem(502, redactSecrets(`Transcription request failed: ${err?.message || 'network error'}`, [apiKey]));
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    throw problem(
      response.status === 429 ? 429 : 422,
      `Transcription provider returned HTTP ${response.status}. Check model name, URL, and API key.`
    );
  }

  let data;
  try {
    data = await response.json();
  } catch {
    throw problem(422, 'Transcription provider returned non-JSON response.');
  }

  const text = typeof data?.text === 'string' ? data.text.trim().slice(0, 24000) : '';
  return { text, model, provider };
}

export async function whisprCleanup({ input, request, fetcher = fetch }) {
  const rawText = typeof input?.text === 'string' ? input.text.trim().slice(0, 24000) : '';
  if (!rawText) return { text: '', mode: 'empty', fallbackUsed: false };

  const customDictionary = Array.isArray(input.dictionary) ? input.dictionary : [];
  const snippets = Array.isArray(input.snippets) ? input.snippets : [];
  const toneStyle = input.toneStyle || null;
  const agentName = typeof input.agentName === 'string' && input.agentName.trim() ? input.agentName.trim() : 'Kapron';
  const requestedMode = input.mode === 'agent' ? 'agent' : 'dictate';
  const detected = detectAgentCommand(rawText, agentName);
  const isAgent = requestedMode === 'agent' || detected.isCommand;
  const cleanupMode = input.cleanupMode || 'heuristic';

  if (cleanupMode === 'off') {
    return {
      text: expandSnippets(rawText, snippets, input.snippetContext || {}),
      mode: 'raw',
      fallbackUsed: false,
    };
  }

  if (cleanupMode === 'heuristic' || !input.apiKey) {
    const cleaned = heuristicCleanup(rawText, { customDictionary, tone: toneStyle?.tone });
    return {
      text: expandSnippets(cleaned, snippets, input.snippetContext || {}),
      mode: isAgent ? 'agent-heuristic' : 'heuristic',
      fallbackUsed: cleanupMode === 'llm',
    };
  }

  if (!isAgent && isFillerOnly(rawText)) {
    return { text: '', mode: 'filler-only', fallbackUsed: false };
  }

  const provider = String(input.provider || 'openai').trim().toLowerCase();
  const endpoint = resolveLlmEndpoint(provider, input.customUrl);
  const apiKey = String(input.apiKey || '').trim();
  const model =
    typeof input.model === 'string' && input.model.trim()
      ? input.model.trim().slice(0, 120)
      : provider === 'groq'
        ? 'llama-3.3-70b-versatile'
        : 'gpt-4o-mini';

  const systemPrompt = isAgent
    ? buildAgentCommandPrompt({ agentName, customDictionary, toneStyle })
    : buildCleanupPrompt({ agentName, language: input.language || 'auto', customDictionary, toneStyle });

  const userContent = isAgent ? detected.commandText || rawText : `<transcript>\n${rawText}\n</transcript>`;

  let response;
  try {
    response = await fetcher(
      new Request(endpoint, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
        },
        body: JSON.stringify({
          model,
          temperature: isAgent ? 0.4 : 0.1,
          messages: [
            { role: 'system', content: systemPrompt },
            { role: 'user', content: userContent },
          ],
        }),
        redirect: 'error',
        signal: request?.signal
          ? AbortSignal.any([request.signal, AbortSignal.timeout(30000)])
          : AbortSignal.timeout(30000),
      })
    );
  } catch (err) {
    const fallback = expandSnippets(
      heuristicCleanup(rawText, { customDictionary, tone: toneStyle?.tone }),
      snippets,
      input.snippetContext || {}
    );
    return {
      text: fallback,
      mode: 'heuristic-fallback',
      fallbackUsed: true,
      warning: redactSecrets(err?.message || 'Cleanup network error', [apiKey]),
    };
  }

  if (!response.ok) {
    await response.body?.cancel().catch(() => {});
    const fallback = expandSnippets(
      heuristicCleanup(rawText, { customDictionary, tone: toneStyle?.tone }),
      snippets,
      input.snippetContext || {}
    );
    return {
      text: fallback,
      mode: 'heuristic-fallback',
      fallbackUsed: true,
      warning: `Cleanup provider returned HTTP ${response.status}. Used offline cleanup.`,
    };
  }

  let data;
  try {
    data = await response.json();
  } catch {
    const fallback = expandSnippets(
      heuristicCleanup(rawText, { customDictionary, tone: toneStyle?.tone }),
      snippets,
      input.snippetContext || {}
    );
    return { text: fallback, mode: 'heuristic-fallback', fallbackUsed: true };
  }

  const candidate = String(data?.choices?.[0]?.message?.content ?? '').trim();
  if (!isAgent) {
    try {
      const validated = assertValidCleanupOutput(rawText, candidate);
      return {
        text: expandSnippets(validated, snippets, input.snippetContext || {}),
        mode: 'llm',
        fallbackUsed: false,
      };
    } catch (guardErr) {
      const fallback = expandSnippets(
        heuristicCleanup(rawText, { customDictionary, tone: toneStyle?.tone }),
        snippets,
        input.snippetContext || {}
      );
      return {
        text: fallback,
        mode: 'guard-fallback',
        fallbackUsed: true,
        warning: guardErr.message,
      };
    }
  }

  return {
    text: expandSnippets(candidate || rawText, snippets, input.snippetContext || {}),
    mode: 'agent',
    fallbackUsed: false,
  };
}
