import { useEffect, useRef, useState } from 'react';
import { Check, Copy, Mic, Send, Sparkles, Square, X, SlidersHorizontal } from 'lucide-react';
import { get } from './api.js';
import {
  WAVEFORM_BAR_COUNT,
  RESTING_WAVE_SILHOUETTE,
  countWords,
  createWaveformLevelTracker,
  detectAgentCommand,
  expandSnippets,
  heuristicCleanup,
  playStartCue,
  playStopCue,
} from './whispr-engine.js';

const POS_KEY = 'kapron:whispr-bubble-pos:v1';

function browserRecognitionCtor() {
  if (typeof window === 'undefined') return null;
  return window.SpeechRecognition || window.webkitSpeechRecognition || null;
}

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Could not read recorded audio.'));
    reader.onload = () => resolve(String(reader.result || '').split(',')[1] || '');
    reader.readAsDataURL(blob);
  });
}

function isLoopbackUrl(raw) {
  try {
    const u = new URL(raw);
    return ['localhost', '127.0.0.1', '::1', '[::1]'].includes(u.hostname);
  } catch {
    return false;
  }
}

export async function runWhisprCleanup({ rawText, whisprState, user, modeOverride = null, signal }) {
  const settings = whisprState.settings || {};
  const category = settings.activeCategory || 'work';
  const tone = whisprState.toneStyles?.[category] || 'formal';
  const toneStyle = settings.customStyle?.trim()
    ? { appCategory: category, customStyle: settings.customStyle.trim() }
    : { appCategory: category, tone };

  let clipboardText;
  try {
    if (navigator.clipboard?.readText && rawText && whisprState.snippets?.some((s) => s.replacement.includes('{{clipboard}}'))) {
      clipboardText = await navigator.clipboard.readText().catch(() => undefined);
    }
  } catch {}

  const snippetContext = {
    userName: user?.name || '',
    userEmail: user?.email || '',
    clipboard: clipboardText,
  };

  const detected = detectAgentCommand(rawText, settings.agentName || 'Kapron');
  const effectiveMode = modeOverride || (detected.isCommand ? 'agent' : settings.bubbleMode || 'dictate');

  if (settings.cleanupMode === 'off') {
    return {
      text: expandSnippets(rawText, whisprState.snippets, snippetContext),
      mode: 'raw',
      fallbackUsed: false,
    };
  }

  if (settings.cleanupMode === 'llm' && settings.cleanupApiKey?.trim()) {
    try {
      return await get('whispr/cleanup', {
        method: 'POST',
        signal,
        body: {
          text: rawText,
          mode: effectiveMode,
          cleanupMode: 'llm',
          provider: settings.cleanupProvider || 'openai',
          customUrl: settings.cleanupUrl || '',
          model: settings.cleanupModel || 'gpt-4o-mini',
          apiKey: settings.cleanupApiKey.trim(),
          language: settings.language || 'auto',
          agentName: settings.agentName || 'Kapron',
          dictionary: whisprState.dictionary || [],
          snippets: whisprState.snippets || [],
          toneStyle,
          snippetContext,
        },
      });
    } catch {
      // Fall back smoothly to offline heuristic cleanup
    }
  }

  const cleaned = heuristicCleanup(rawText, {
    customDictionary: whisprState.dictionary || [],
    tone: toneStyle.tone,
  });
  return {
    text: expandSnippets(cleaned, whisprState.snippets, snippetContext),
    mode: effectiveMode === 'agent' ? 'agent-heuristic' : 'heuristic',
    fallbackUsed: settings.cleanupMode === 'llm',
  };
}

export async function transcribeWithWhispr({ blob, mime, whisprState, signal }) {
  const settings = whisprState.settings || {};
  const provider = settings.sttProvider || 'browser';
  const language = settings.language || 'auto';
  const dictionary = whisprState.dictionary || [];

  if (provider === 'local' || (provider === 'custom' && isLoopbackUrl(settings.customUrl))) {
    const base = (provider === 'local' ? settings.localUrl || 'http://127.0.0.1:8788' : settings.customUrl).replace(/\/+$/, '');
    const endpoint = base.endsWith('/audio/transcriptions') ? base : `${base}/v1/audio/transcriptions`;
    const form = new FormData();
    const ext = (mime || 'audio/webm').split('/')[1]?.split(';')[0] || 'webm';
    form.set('file', blob, `dictation.${ext}`);
    form.set('model', settings.sttModel || 'base');
    if (language && language !== 'auto') form.set('language', language);
    if (dictionary.length) form.set('prompt', dictionary.slice(0, 60).join(', '));
    const headers = {};
    if (settings.sttApiKey?.trim()) headers.Authorization = `Bearer ${settings.sttApiKey.trim()}`;
    const res = await fetch(endpoint, { method: 'POST', headers, body: form, signal });
    if (!res.ok) throw new Error(`Local STT returned HTTP ${res.status}. Is companion/whisper_server.py running?`);
    const data = await res.json();
    return { text: String(data?.text || '').trim(), model: data?.model || settings.sttModel || 'local' };
  }

  const audio = await blobToBase64(blob);
  return get('whispr/transcribe', {
    method: 'POST',
    signal,
    body: {
      provider,
      customUrl: settings.customUrl || '',
      model: settings.sttModel || (provider === 'groq' ? 'whisper-large-v3-turbo' : 'whisper-1'),
      apiKey: settings.sttApiKey || '',
      mime: (mime || 'audio/webm').split(';')[0],
      audio,
      language,
      dictionary,
    },
  });
}

function insertIntoActiveElement(text) {
  const el = document.activeElement;
  if (el && (el.tagName === 'TEXTAREA' || (el.tagName === 'INPUT' && ['text', 'search', 'email', 'url'].includes(el.type)))) {
    const start = el.selectionStart ?? el.value.length;
    const end = el.selectionEnd ?? el.value.length;
    const next = el.value.slice(0, start) + (start > 0 && !/\s$/.test(el.value.slice(0, start)) ? ' ' : '') + text + el.value.slice(end);
    const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
    if (setter) setter.call(el, next);
    else el.value = next;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    return true;
  }
  return false;
}

function clampPos(x, y) {
  const w = typeof window !== 'undefined' ? window.innerWidth : 1024;
  const h = typeof window !== 'undefined' ? window.innerHeight : 768;
  return {
    x: Math.max(12, Math.min(w - 150, x)),
    y: Math.max(60, Math.min(h - 76, y)),
  };
}

export function FloatingBubble({
  whisprState,
  onUpdateWhispr,
  user,
  onInsertToChat,
  onSendToChat,
  onOpenWhispr,
}) {
  const settings = whisprState?.settings || {};
  const [status, setStatus] = useState('idle'); // idle | recording | processing | ready
  const [bars, setBars] = useState(() => RESTING_WAVE_SILHOUETTE.slice(0, WAVEFORM_BAR_COUNT));
  const [liveText, setLiveText] = useState('');
  const [finalText, setFinalText] = useState('');
  const [error, setError] = useState('');
  const [copied, setCopied] = useState(false);
  const [showCard, setShowCard] = useState(false);
  const [pos, setPos] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(POS_KEY) || 'null');
      if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) return clampPos(saved.x, saved.y);
    } catch {}
    const w = typeof window !== 'undefined' ? window.innerWidth : 1024;
    const h = typeof window !== 'undefined' ? window.innerHeight : 768;
    return clampPos(w - 166, h - 108);
  });

  const sessionRef = useRef(null);
  const dragRef = useRef(null);
  const lastFocusedRef = useRef(null);

  useEffect(() => {
    const onResize = () => setPos((p) => clampPos(p.x, p.y));
    const onFocusIn = (e) => {
      if (e.target && (e.target.tagName === 'TEXTAREA' || e.target.tagName === 'INPUT')) {
        lastFocusedRef.current = e.target;
      }
    };
    window.addEventListener('resize', onResize);
    window.addEventListener('focusin', onFocusIn);
    return () => {
      window.removeEventListener('resize', onResize);
      window.removeEventListener('focusin', onFocusIn);
      cleanupSession(true);
    };
  }, []);

  // Global hotkey listener (default Alt+Space)
  useEffect(() => {
    if (!settings.bubbleEnabled) return;
    const onKeyDown = (e) => {
      const combo = String(settings.hotkey || 'Alt+Space').toLowerCase();
      const wantAlt = combo.includes('alt');
      const wantCtrl = combo.includes('ctrl');
      const wantShift = combo.includes('shift');
      const keyMatch = combo.endsWith('space') ? e.code === 'Space' : e.key.toLowerCase() === combo.split('+').pop();
      if (keyMatch && e.altKey === wantAlt && e.ctrlKey === wantCtrl && e.shiftKey === wantShift) {
        e.preventDefault();
        if (status === 'recording') stopRecording();
        else if (status === 'idle' || status === 'ready') startRecording();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [settings.bubbleEnabled, settings.hotkey, status, whisprState]);

  function cleanupSession(abort = false) {
    const cur = sessionRef.current;
    sessionRef.current = null;
    if (!cur) return;
    if (abort) cur.controller?.abort();
    if (cur.raf) cancelAnimationFrame(cur.raf);
    if (cur.timer) clearTimeout(cur.timer);
    if (cur.recognition) {
      cur.recognition.onend = null;
      try { cur.recognition.abort(); } catch {}
    }
    if (cur.recorder?.state === 'recording') {
      try { cur.recorder.stop(); } catch {}
    }
    cur.stream?.getTracks().forEach((t) => t.stop());
    cur.audioCtx?.close().catch(() => {});
  }

  function startMeter(stream, cur) {
    try {
      const Ctor = window.AudioContext || window.webkitAudioContext;
      if (!Ctor) return;
      const ctx = new Ctor();
      cur.audioCtx = ctx;
      const src = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 256;
      src.connect(analyser);
      const data = new Float32Array(analyser.fftSize);
      const tracker = createWaveformLevelTracker(22);
      const ring = new Array(WAVEFORM_BAR_COUNT).fill(2);
      let lastTick = performance.now();

      const tick = (now) => {
        if (sessionRef.current !== cur) return;
        if (now - lastTick >= 70) {
          const dt = (now - lastTick) / 1000;
          lastTick = now;
          analyser.getFloatTimeDomainData(data);
          let sum = 0;
          for (let i = 0; i < data.length; i++) sum += data[i] * data[i];
          const rms = Math.sqrt(sum / data.length);
          const sample = tracker.next(rms, dt);
          ring.shift();
          ring.push(Math.round(sample.heightPx));
          setBars([...ring]);
        }
        cur.raf = requestAnimationFrame(tick);
      };
      cur.raf = requestAnimationFrame(tick);
    } catch {}
  }

  async function finalizeTranscript(rawText, startedAt) {
    const durationMs = Math.max(500, Date.now() - startedAt);
    const cleanedRaw = String(rawText || '').trim();
    if (!cleanedRaw) {
      setStatus('idle');
      setError('No speech detected. Try again.');
      setShowCard(true);
      return;
    }

    setStatus('processing');
    try {
      const res = await runWhisprCleanup({ rawText: cleanedRaw, whisprState, user });
      const finalOut = res.text || cleanedRaw;
      setFinalText(finalOut);
      setLiveText('');
      setStatus('ready');
      setShowCard(true);

      const words = countWords(finalOut);
      const wpm = durationMs >= 1000 ? Math.round((words / durationMs) * 60000) : 0;
      const entry = {
        id: crypto.randomUUID(),
        rawText: cleanedRaw,
        cleanedText: finalOut,
        words,
        durationMs,
        wpm,
        mode: res.mode || settings.bubbleMode || 'dictate',
        provider: settings.sttProvider || 'browser',
        createdAt: new Date().toISOString(),
      };
      onUpdateWhispr((prev) => ({
        ...prev,
        history: [entry, ...(prev.history || [])].slice(0, 150),
      }));

      if (settings.autoInsert && finalOut) {
        if (lastFocusedRef.current && document.body.contains(lastFocusedRef.current)) {
          lastFocusedRef.current.focus();
          if (!insertIntoActiveElement(finalOut)) {
            onInsertToChat?.(finalOut);
          }
        } else {
          onInsertToChat?.(finalOut);
        }
      }
    } catch (err) {
      setError(err?.message || 'Cleanup failed.');
      setFinalText(cleanedRaw);
      setStatus('ready');
      setShowCard(true);
    }
  }

  async function startRecording() {
    if (sessionRef.current) return;
    setError('');
    setLiveText('');
    setFinalText('');
    setCopied(false);

    const cur = { controller: new AbortController(), startedAt: Date.now() };
    sessionRef.current = cur;
    playStartCue(settings.audioCues !== false);

    const provider = settings.sttProvider || 'browser';
    const Recognition = browserRecognitionCtor();

    if (provider === 'browser') {
      if (!Recognition) {
        cleanupSession(true);
        setError('Browser SpeechRecognition is unavailable. Switch to Local Whisper or OpenAI/Groq in Whispr Models.');
        setShowCard(true);
        return;
      }
      try {
        // Optional mic stream purely for live waveform RMS
        if (navigator.mediaDevices?.getUserMedia) {
          navigator.mediaDevices
            .getUserMedia({ audio: true })
            .then((stream) => {
              if (sessionRef.current === cur) {
                cur.stream = stream;
                startMeter(stream, cur);
              } else {
                stream.getTracks().forEach((t) => t.stop());
              }
            })
            .catch(() => {});
        }
        const rec = new Recognition();
        cur.recognition = rec;
        rec.continuous = true;
        rec.interimResults = true;
        rec.lang =
          settings.language && settings.language !== 'auto'
            ? settings.language
            : navigator.language || 'en-US';
        let collected = '';
        rec.onresult = (event) => {
          if (sessionRef.current !== cur) return;
          let full = '';
          for (let i = 0; i < event.results.length; i++) {
            full += event.results[i][0].transcript + ' ';
          }
          collected = full.trim();
          setLiveText(collected);
        };
        rec.onerror = (ev) => {
          if (sessionRef.current !== cur) return;
          cleanupSession(false);
          setStatus('idle');
          setError(ev.error === 'not-allowed' ? 'Microphone permission denied.' : `Dictation error: ${ev.error}`);
          setShowCard(true);
        };
        rec.onend = () => {
          if (sessionRef.current !== cur) return;
          const startedAt = cur.startedAt;
          cleanupSession(false);
          playStopCue(settings.audioCues !== false);
          finalizeTranscript(collected, startedAt);
        };
        rec.start();
        setStatus('recording');
        setShowCard(true);
        cur.timer = setTimeout(() => {
          try { rec.stop(); } catch {}
        }, 90000);
      } catch (err) {
        cleanupSession(true);
        setStatus('idle');
        setError(err?.message || 'Could not start speech recognition.');
        setShowCard(true);
      }
      return;
    }

    // Audio MediaRecorder path for Local Whisper / OpenAI / Groq / Custom ASR
    try {
      if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
        throw new Error('Microphone recording is not supported in this browser.');
      }
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true },
        video: false,
      });
      if (sessionRef.current !== cur) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }
      cur.stream = stream;
      startMeter(stream, cur);

      const mime = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus'].find((t) =>
        MediaRecorder.isTypeSupported(t)
      );
      const recorder = new MediaRecorder(stream, { ...(mime ? { mimeType: mime } : {}), audioBitsPerSecond: 64000 });
      cur.recorder = recorder;
      const chunks = [];
      recorder.ondataavailable = (ev) => {
        if (ev.data.size > 0) chunks.push(ev.data);
      };
      recorder.onstop = async () => {
        const startedAt = cur.startedAt;
        const mimeType = recorder.mimeType || chunks[0]?.type || 'audio/webm';
        cleanupSession(false);
        playStopCue(settings.audioCues !== false);
        if (!chunks.length) {
          setStatus('idle');
          setError('No audio captured.');
          return;
        }
        setStatus('processing');
        try {
          const blob = new Blob(chunks, { type: mimeType });
          const stt = await transcribeWithWhispr({ blob, mime: mimeType, whisprState, signal: cur.controller.signal });
          await finalizeTranscript(stt.text, startedAt);
        } catch (err) {
          setStatus('idle');
          setError(err?.message || 'Transcription failed.');
          setShowCard(true);
        }
      };
      recorder.start(400);
      setStatus('recording');
      setShowCard(true);
      cur.timer = setTimeout(() => {
        if (recorder.state === 'recording') recorder.stop();
      }, 90000);
    } catch (err) {
      cleanupSession(true);
      setStatus('idle');
      setError(err?.name === 'NotAllowedError' ? 'Microphone permission denied.' : err?.message || 'Mic error.');
      setShowCard(true);
    }
  }

  function stopRecording() {
    const cur = sessionRef.current;
    if (!cur) return;
    if (cur.recognition) {
      try { cur.recognition.stop(); } catch {}
    } else if (cur.recorder?.state === 'recording') {
      try { cur.recorder.stop(); } catch {}
    }
  }

  function cancelRecording() {
    cleanupSession(true);
    setStatus('idle');
    setLiveText('');
    setShowCard(false);
  }

  function onPointerDown(e) {
    if (e.button !== 0 && e.pointerType === 'mouse') return;
    e.currentTarget.setPointerCapture?.(e.pointerId);
    dragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      origX: pos.x,
      origY: pos.y,
      moved: false,
    };
  }

  function onPointerMove(e) {
    if (!dragRef.current) return;
    const dx = e.clientX - dragRef.current.startX;
    const dy = e.clientY - dragRef.current.startY;
    if (Math.abs(dx) > 6 || Math.abs(dy) > 6) dragRef.current.moved = true;
    if (dragRef.current.moved) {
      setPos(clampPos(dragRef.current.origX + dx, dragRef.current.origY + dy));
    }
  }

  function onPointerUp() {
    if (!dragRef.current) return;
    const moved = dragRef.current.moved;
    dragRef.current = null;
    if (moved) {
      try { localStorage.setItem(POS_KEY, JSON.stringify(pos)); } catch {}
      return;
    }
    if (status === 'recording') stopRecording();
    else if (status === 'processing') return;
    else startRecording();
  }

  if (!settings.bubbleEnabled) return null;

  const isAgent = settings.bubbleMode === 'agent';
  const isRecording = status === 'recording';
  const isProcessing = status === 'processing';

  return (
    <div
      className="whispr-floating-root"
      style={{ left: `${pos.x}px`, top: `${pos.y}px` }}
    >
      {showCard && (liveText || finalText || error || isRecording || isProcessing) && (
        <div className="whispr-bubble-card" role="dialog" aria-label="Whispr Dictation">
          <div className="whispr-bubble-card-head">
            <span className={'whispr-mode-pill' + (isAgent ? ' agent' : '')}>
              {isAgent ? <Sparkles size={12} /> : <Mic size={12} />}
              {isAgent ? `Agent (${settings.agentName || 'Kapron'})` : 'Whispr Dictate'}
            </span>
            <div className="whispr-bubble-head-actions">
              <button
                type="button"
                className="whispr-icon-btn"
                title="Switch Dictate / Agent mode"
                onClick={() =>
                  onUpdateWhispr((prev) => ({
                    ...prev,
                    settings: { ...prev.settings, bubbleMode: isAgent ? 'dictate' : 'agent' },
                  }))
                }
              >
                <Sparkles size={13} />
              </button>
              <button type="button" className="whispr-icon-btn" title="Open Whispr Hub" onClick={() => { setShowCard(false); onOpenWhispr?.(); }}>
                <SlidersHorizontal size={13} />
              </button>
              <button type="button" className="whispr-icon-btn" title="Close" onClick={() => (isRecording ? cancelRecording() : setShowCard(false))}>
                <X size={13} />
              </button>
            </div>
          </div>

          {error && <p className="whispr-bubble-error">{error}</p>}

          {isRecording && (
            <p className="whispr-bubble-live" dir="auto">
              {liveText || 'Listening… speak naturally (say "wait no" to backtrack)'}
            </p>
          )}

          {isProcessing && <p className="whispr-bubble-live">Cleaning & formatting transcript…</p>}

          {!isRecording && !isProcessing && finalText && (
            <>
              <p className="whispr-bubble-final" dir="auto">{finalText}</p>
              <div className="whispr-bubble-actions">
                <button
                  type="button"
                  className="button secondary"
                  onClick={() => {
                    onInsertToChat?.(finalText);
                    setShowCard(false);
                  }}
                >
                  Insert
                </button>
                <button
                  type="button"
                  className="button secondary"
                  onClick={() => {
                    navigator.clipboard?.writeText(finalText).catch(() => {});
                    setCopied(true);
                    setTimeout(() => setCopied(false), 1400);
                  }}
                >
                  {copied ? <Check size={13} /> : <Copy size={13} />} {copied ? 'Copied' : 'Copy'}
                </button>
                {onSendToChat && (
                  <button
                    type="button"
                    className="button primary"
                    onClick={() => {
                      onSendToChat(finalText);
                      setShowCard(false);
                    }}
                  >
                    <Send size={13} /> Send
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      )}

      <div
        className={`whispr-pill state-${status}${isAgent ? ' agent-mode' : ''}`}
        role="button"
        tabIndex={0}
        aria-label={isRecording ? 'Stop dictation' : 'Start Whispr dictation (drag to move)'}
        title={`Whispr (${settings.hotkey || 'Alt+Space'}) — tap to dictate, drag to move`}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            if (isRecording) stopRecording();
            else if (!isProcessing) startRecording();
          }
        }}
      >
        <span className="whispr-pill-icon">
          {isRecording ? <Square size={14} /> : isAgent ? <Sparkles size={15} /> : <Mic size={15} />}
        </span>
        <span className="whispr-pill-wave" aria-hidden="true">
          {bars.map((h, idx) => (
            <span
              key={idx}
              className="whispr-wave-bar"
              style={{
                height: `${isRecording ? h : Math.max(3, Math.round(RESTING_WAVE_SILHOUETTE[idx] * 0.55))}px`,
                opacity: isRecording ? 0.92 : 0.45,
              }}
            />
          ))}
        </span>
      </div>
    </div>
  );
}
