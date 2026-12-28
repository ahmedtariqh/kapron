import { useMemo, useRef, useState } from 'react';
import {
  Activity,
  BookOpen,
  Check,
  Copy,
  Mic,
  NotebookPen,
  Palette,
  Plus,
  Send,
  SlidersHorizontal,
  Smartphone,
  Sparkles,
  Square,
  SquareSlash,
  Trash2,
  Wand2,
} from 'lucide-react';
import {
  TONE_APP_CATEGORIES,
  computeDictationStats,
  countWords,
  expandSnippets,
  extractCorrections,
  heuristicCleanup,
  playStartCue,
  playStopCue,
  SNIPPET_PICKER_VARIABLES,
} from './whispr-engine.js';
import { runWhisprCleanup, transcribeWithWhispr } from './floating-bubble.jsx';

const TABS = [
  { id: 'home', label: 'Home & History', Icon: Activity },
  { id: 'dictionary', label: 'Dictionary', Icon: BookOpen },
  { id: 'snippets', label: 'Snippets', Icon: SquareSlash },
  { id: 'styles', label: 'Tone & Style', Icon: Palette },
  { id: 'models', label: 'Models & STT', Icon: SlidersHorizontal },
  { id: 'notes', label: 'Voice Notes', Icon: NotebookPen },
];

const TONES = [
  { id: 'formal', label: 'Formal', desc: 'Complete sentences, polished punctuation' },
  { id: 'casual', label: 'Casual', desc: 'Friendly everyday contractions' },
  { id: 'very_casual', label: 'Very Casual', desc: 'Lowercase, light texting punctuation' },
  { id: 'excited', label: 'Excited', desc: 'Warm, energetic tone' },
];

const CATEGORY_META = {
  personal: { label: 'Personal Messages', examples: 'WhatsApp, SMS, Telegram' },
  work: { label: 'Work Chat', examples: 'Slack, Teams, Kapron Chat' },
  email: { label: 'Email', examples: 'Gmail, Outlook, Drafts' },
  other: { label: 'Notes & Docs', examples: 'Docs, Code comments, Canvas' },
};

export function WhisprHub({ whisprState, onUpdateWhispr, user, onInsertToChat, onSendToChat, onToast }) {
  const [tab, setTab] = useState('home');
  const [recording, setRecording] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [padText, setPadText] = useState('');
  const [rawPadText, setRawPadText] = useState('');
  const [error, setError] = useState('');
  const [search, setSearch] = useState('');

  // Dictionary state
  const [newWord, setNewWord] = useState('');
  // Snippet state
  const [snipTrigger, setSnipTrigger] = useState('');
  const [snipReplacement, setSnipReplacement] = useState('');
  const [snipTest, setSnipTest] = useState('Send this on today date. my signoff');
  // Models health check
  const [localHealth, setLocalHealth] = useState(null);
  // Notes state
  const [activeNoteId, setActiveNoteId] = useState(() => whisprState.notes?.[0]?.id || null);

  const recRef = useRef(null);
  const settings = whisprState.settings || {};
  const stats = useMemo(() => computeDictationStats(whisprState.history || []), [whisprState.history]);

  function updateSettings(patch) {
    onUpdateWhispr((prev) => ({ ...prev, settings: { ...prev.settings, ...patch } }));
  }

  function stopPadRecording() {
    const cur = recRef.current;
    if (!cur) return;
    if (cur.recognition) {
      try { cur.recognition.stop(); } catch {}
    } else if (cur.recorder?.state === 'recording') {
      try { cur.recorder.stop(); } catch {}
    }
  }

  async function finishPad(rawText, startedAt) {
    const durationMs = Math.max(500, Date.now() - startedAt);
    setRecording(false);
    const trimmed = String(rawText || '').trim();
    if (!trimmed) {
      setError('No speech detected.');
      return;
    }
    setRawPadText(trimmed);
    setProcessing(true);
    try {
      const res = await runWhisprCleanup({ rawText: trimmed, whisprState, user });
      const finalOut = res.text || trimmed;
      setPadText(finalOut);
      const words = countWords(finalOut);
      const wpm = durationMs >= 1000 ? Math.round((words / durationMs) * 60000) : 0;
      const entry = {
        id: crypto.randomUUID(),
        rawText: trimmed,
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
      if (tab === 'notes' && activeNoteId) {
        onUpdateWhispr((prev) => ({
          ...prev,
          notes: (prev.notes || []).map((n) =>
            n.id === activeNoteId
              ? { ...n, body: (n.body ? n.body + '\n\n' : '') + finalOut, updatedAt: new Date().toISOString() }
              : n
          ),
        }));
      }
    } catch (err) {
      setError(err?.message || 'Cleanup failed.');
      setPadText(trimmed);
    } finally {
      setProcessing(false);
    }
  }

  async function startPadRecording() {
    if (recording || processing) return;
    setError('');
    const startedAt = Date.now();
    playStartCue(settings.audioCues !== false);
    const provider = settings.sttProvider || 'browser';

    if (provider === 'browser') {
      const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!Recognition) {
        setError('Browser SpeechRecognition is unavailable here. Choose Local Whisper or OpenAI/Groq in Models & STT.');
        return;
      }
      const rec = new Recognition();
      recRef.current = { recognition: rec };
      rec.continuous = true;
      rec.interimResults = true;
      rec.lang = settings.language && settings.language !== 'auto' ? settings.language : navigator.language || 'en-US';
      let collected = '';
      rec.onresult = (ev) => {
        let full = '';
        for (let i = 0; i < ev.results.length; i++) full += ev.results[i][0].transcript + ' ';
        collected = full.trim();
        setPadText(collected);
      };
      rec.onerror = (ev) => {
        recRef.current = null;
        setRecording(false);
        setError(ev.error === 'not-allowed' ? 'Microphone permission denied.' : `Speech error: ${ev.error}`);
      };
      rec.onend = () => {
        recRef.current = null;
        playStopCue(settings.audioCues !== false);
        finishPad(collected, startedAt);
      };
      rec.start();
      setRecording(true);
      return;
    }

    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
      const mime = ['audio/webm;codecs=opus', 'audio/mp4', 'audio/ogg;codecs=opus'].find((t) => MediaRecorder.isTypeSupported(t));
      const recorder = new MediaRecorder(stream, { ...(mime ? { mimeType: mime } : {}), audioBitsPerSecond: 64000 });
      recRef.current = { recorder, stream };
      const chunks = [];
      recorder.ondataavailable = (ev) => { if (ev.data.size > 0) chunks.push(ev.data); };
      recorder.onstop = async () => {
        stream.getTracks().forEach((t) => t.stop());
        recRef.current = null;
        playStopCue(settings.audioCues !== false);
        setRecording(false);
        if (!chunks.length) { setError('No audio captured.'); return; }
        setProcessing(true);
        try {
          const mimeType = recorder.mimeType || chunks[0]?.type || 'audio/webm';
          const blob = new Blob(chunks, { type: mimeType });
          const stt = await transcribeWithWhispr({ blob, mime: mimeType, whisprState });
          await finishPad(stt.text, startedAt);
        } catch (err) {
          setProcessing(false);
          setError(err?.message || 'Transcription failed.');
        }
      };
      recorder.start(400);
      setRecording(true);
    } catch (err) {
      setError(err?.name === 'NotAllowedError' ? 'Microphone permission denied.' : err?.message || 'Mic error.');
    }
  }

  function learnFromPadEdit() {
    const learned = extractCorrections(rawPadText, padText, whisprState.dictionary || []);
    if (!learned.length) {
      onToast?.('No new vocabulary corrections detected.');
      return;
    }
    onUpdateWhispr((prev) => ({
      ...prev,
      dictionary: [...new Set([...(prev.dictionary || []), ...learned])],
      autoLearned: [...new Set([...(prev.autoLearned || []), ...learned])],
    }));
    onToast?.(`Learned ${learned.length} term(s): ${learned.join(', ')}`);
  }

  function addDictionaryTerms() {
    const parts = newWord
      .split(/[\n,]+/)
      .map((s) => s.trim())
      .filter((s) => s.length >= 2);
    if (!parts.length) return;
    onUpdateWhispr((prev) => ({
      ...prev,
      dictionary: [...new Set([...(prev.dictionary || []), ...parts])],
    }));
    setNewWord('');
    onToast?.(`Added ${parts.length} term(s) to dictionary`);
  }

  function addSnippet() {
    const trig = snipTrigger.trim();
    const rep = snipReplacement.trim();
    if (!trig || !rep) return;
    onUpdateWhispr((prev) => ({
      ...prev,
      snippets: [{ id: crypto.randomUUID(), trigger: trig, replacement: rep }, ...(prev.snippets || [])],
    }));
    setSnipTrigger('');
    setSnipReplacement('');
    onToast?.('Snippet saved');
  }

  async function probeLocalStt() {
    const base = (settings.localUrl || 'http://127.0.0.1:8788').replace(/\/+$/, '');
    setLocalHealth({ status: 'checking' });
    try {
      const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(4000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      setLocalHealth({ status: 'ok', backend: data.backend || 'connected', model: data.model || 'ready' });
    } catch (err) {
      setLocalHealth({ status: 'error', message: err?.message || 'Unreachable' });
    }
  }

  function createNote() {
    const id = crypto.randomUUID();
    const note = {
      id,
      title: `Voice Note ${(whisprState.notes?.length || 0) + 1}`,
      body: '',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    onUpdateWhispr((prev) => ({ ...prev, notes: [note, ...(prev.notes || [])] }));
    setActiveNoteId(id);
  }

  const filteredHistory = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = whisprState.history || [];
    if (!q) return list;
    return list.filter(
      (item) =>
        (item.cleanedText || '').toLowerCase().includes(q) ||
        (item.rawText || '').toLowerCase().includes(q)
    );
  }, [whisprState.history, search]);

  const activeNote = (whisprState.notes || []).find((n) => n.id === activeNoteId) || whisprState.notes?.[0] || null;

  return (
    <section className="page whispr-page">
      <header className="page-head whispr-head">
        <div>
          <p className="eyebrow">OPENWHISPR-POWERED DICTATION</p>
          <h1>Whispr Studio</h1>
          <p className="hint">
            Local, custom, or BYOK voice dictation with floating bubble, backtrack cleanup, custom dictionary, voice snippets, and tone presets.
          </p>
        </div>
        <div className="whispr-head-controls">
          <label className="whispr-toggle">
            <input
              type="checkbox"
              checked={settings.bubbleEnabled !== false}
              onChange={(e) => updateSettings({ bubbleEnabled: e.target.checked })}
            />
            <span>Floating Bubble ({settings.hotkey || 'Alt+Space'})</span>
          </label>
        </div>
      </header>

      <nav className="whispr-tabs" aria-label="Whispr sections">
        {TABS.map(({ id, label, Icon }) => (
          <button
            key={id}
            type="button"
            className={'whispr-tab' + (tab === id ? ' active' : '')}
            onClick={() => setTab(id)}
          >
            <Icon size={15} />
            <span>{label}</span>
          </button>
        ))}
      </nav>

      {error && (
        <p className="form-error" role="alert">
          {error}
        </p>
      )}

      {tab === 'home' && (
        <div className="whispr-section">
          <div className="whispr-stats-grid">
            <div className="whispr-stat-card">
              <span>Average Speed</span>
              <strong>{stats.avgWpm || '—'} WPM</strong>
            </div>
            <div className="whispr-stat-card">
              <span>Words Dictated</span>
              <strong>{stats.totalWords.toLocaleString()}</strong>
            </div>
            <div className="whispr-stat-card">
              <span>Time Saved</span>
              <strong>{stats.minutesSaved} min</strong>
            </div>
            <div className="whispr-stat-card">
              <span>Sessions</span>
              <strong>{stats.sessions}</strong>
            </div>
          </div>

          <div className="whispr-pad-card">
            <div className="whispr-pad-bar">
              <div className="whispr-mode-switch">
                <button
                  type="button"
                  className={'button ' + (settings.bubbleMode !== 'agent' ? 'primary' : 'secondary')}
                  onClick={() => updateSettings({ bubbleMode: 'dictate' })}
                >
                  <Mic size={14} /> Dictate
                </button>
                <button
                  type="button"
                  className={'button ' + (settings.bubbleMode === 'agent' ? 'primary' : 'secondary')}
                  onClick={() => updateSettings({ bubbleMode: 'agent' })}
                >
                  <Sparkles size={14} /> Agent ({settings.agentName || 'Kapron'})
                </button>
              </div>
              <div className="whispr-pad-btns">
                {recording ? (
                  <button type="button" className="button danger" onClick={stopPadRecording}>
                    <Square size={15} /> Stop
                  </button>
                ) : (
                  <button type="button" className="button primary" disabled={processing} onClick={startPadRecording}>
                    <Mic size={15} /> {processing ? 'Cleaning…' : 'Start Dictation'}
                  </button>
                )}
              </div>
            </div>

            <textarea
              className="whispr-pad-textarea"
              rows={5}
              dir="auto"
              placeholder='Click "Start Dictation", press Alt+Space, or tap the floating bubble. Try saying: "Send the report Thursday no wait Friday period"'
              value={padText}
              onChange={(e) => setPadText(e.target.value)}
            />

            <div className="whispr-pad-footer">
              <button
                type="button"
                className="button secondary"
                disabled={!padText.trim()}
                onClick={() => {
                  const cleaned = heuristicCleanup(padText, {
                    customDictionary: whisprState.dictionary || [],
                    tone: whisprState.toneStyles?.[settings.activeCategory || 'work'],
                  });
                  setPadText(expandSnippets(cleaned, whisprState.snippets || [], { userName: user?.name || '', userEmail: user?.email || '' }));
                  onToast?.('Applied offline cleanup & snippets');
                }}
              >
                <Wand2 size={14} /> Re-clean
              </button>
              {rawPadText && padText && rawPadText !== padText && (
                <button type="button" className="button secondary" onClick={learnFromPadEdit}>
                  <BookOpen size={14} /> Auto-learn edits
                </button>
              )}
              <button
                type="button"
                className="button secondary"
                disabled={!padText.trim()}
                onClick={() => {
                  navigator.clipboard?.writeText(padText).catch(() => {});
                  onToast?.('Copied transcript');
                }}
              >
                <Copy size={14} /> Copy
              </button>
              <button
                type="button"
                className="button secondary"
                disabled={!padText.trim()}
                onClick={() => onInsertToChat?.(padText.trim())}
              >
                Insert in Chat
              </button>
              <button
                type="button"
                className="button primary"
                disabled={!padText.trim()}
                onClick={() => onSendToChat?.(padText.trim())}
              >
                <Send size={14} /> Send to Kapron
              </button>
            </div>
          </div>

          <div className="whispr-history-block">
            <div className="whispr-history-head">
              <h2>Recent Transcripts</h2>
              <input
                type="search"
                placeholder="Search history…"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
            {!filteredHistory.length ? (
              <p className="hint">Your local dictation history appears here (stored privately on this device).</p>
            ) : (
              <ul className="whispr-history-list">
                {filteredHistory.map((item) => (
                  <li key={item.id} className="whispr-history-item">
                    <p dir="auto">{item.cleanedText}</p>
                    <div className="whispr-history-meta">
                      <span>
                        {new Date(item.createdAt).toLocaleString()} · {item.words} words
                        {item.wpm ? ` · ${item.wpm} WPM` : ''} · {item.provider}
                      </span>
                      <div className="whispr-history-actions">
                        <button
                          type="button"
                          className="button secondary"
                          onClick={() => {
                            navigator.clipboard?.writeText(item.cleanedText).catch(() => {});
                            onToast?.('Copied');
                          }}
                        >
                          <Copy size={13} />
                        </button>
                        <button
                          type="button"
                          className="button secondary"
                          onClick={() => onInsertToChat?.(item.cleanedText)}
                        >
                          Chat
                        </button>
                        <button
                          type="button"
                          className="button secondary"
                          onClick={() =>
                            onUpdateWhispr((prev) => ({
                              ...prev,
                              history: (prev.history || []).filter((h) => h.id !== item.id),
                            }))
                          }
                        >
                          <Trash2 size={13} />
                        </button>
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}

      {tab === 'dictionary' && (
        <div className="whispr-section">
          <div className="whispr-card">
            <h2>Custom Dictionary</h2>
            <p className="hint">
              Add names, medical/technical terms, or brand spellings. Sent as Whisper prompt hints and enforced during cleanup.
            </p>
            <div className="whispr-inline-form">
              <input
                type="text"
                placeholder="Add terms separated by commas (e.g., Kapron, Propofol, OpenWhispr)"
                value={newWord}
                onChange={(e) => setNewWord(e.target.value)}
                onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); addDictionaryTerms(); } }}
              />
              <button type="button" className="button primary" onClick={addDictionaryTerms}>
                <Plus size={15} /> Add
              </button>
            </div>
            <div className="whispr-chip-list">
              {(whisprState.dictionary || []).map((word) => {
                const isAuto = (whisprState.autoLearned || []).includes(word);
                return (
                  <span key={word} className="whispr-dict-chip">
                    <span>{word}</span>
                    {isAuto && <em title="Auto-learned from your edit">auto</em>}
                    <button
                      type="button"
                      aria-label={`Remove ${word}`}
                      onClick={() =>
                        onUpdateWhispr((prev) => ({
                          ...prev,
                          dictionary: (prev.dictionary || []).filter((w) => w !== word),
                          autoLearned: (prev.autoLearned || []).filter((w) => w !== word),
                        }))
                      }
                    >
                      ×
                    </button>
                  </span>
                );
              })}
            </div>
          </div>
        </div>
      )}

      {tab === 'snippets' && (
        <div className="whispr-section">
          <div className="whispr-card">
            <h2>Voice Snippets</h2>
            <p className="hint">Speak a trigger phrase to expand text and live variables automatically.</p>
            <div className="whispr-snippet-form">
              <label>
                Spoken Trigger
                <input
                  type="text"
                  placeholder="e.g., my calendar"
                  value={snipTrigger}
                  onChange={(e) => setSnipTrigger(e.target.value)}
                />
              </label>
              <label>
                Expanded Text
                <textarea
                  rows={3}
                  placeholder="e.g., Book a time with {{first_name}} on {{date_long}}: https://cal.com/..."
                  value={snipReplacement}
                  onChange={(e) => setSnipReplacement(e.target.value)}
                />
              </label>
              <div className="whispr-var-chips">
                {SNIPPET_PICKER_VARIABLES.map((v) => (
                  <button
                    key={v.name}
                    type="button"
                    className="whispr-var-chip"
                    title={v.desc}
                    onClick={() => setSnipReplacement((s) => `${s}{{${v.name}}}`)}
                  >
                    {`{{${v.name}}}`}
                  </button>
                ))}
              </div>
              <button type="button" className="button primary" onClick={addSnippet}>
                <Plus size={15} /> Save Snippet
              </button>
            </div>

            <ul className="whispr-snippet-list">
              {(whisprState.snippets || []).map((snip) => (
                <li key={snip.id} className="whispr-snippet-row">
                  <div>
                    <strong>"{snip.trigger}"</strong>
                    <pre>{snip.replacement}</pre>
                  </div>
                  <button
                    type="button"
                    className="button secondary"
                    onClick={() =>
                      onUpdateWhispr((prev) => ({
                        ...prev,
                        snippets: (prev.snippets || []).filter((s) => s.id !== snip.id),
                      }))
                    }
                  >
                    <Trash2 size={14} />
                  </button>
                </li>
              ))}
            </ul>

            <div className="whispr-test-box">
              <label>
                Live Expansion Preview
                <input type="text" value={snipTest} onChange={(e) => setSnipTest(e.target.value)} />
              </label>
              <p className="whispr-preview-out">
                {expandSnippets(snipTest, whisprState.snippets || [], {
                  userName: user?.name || 'Ahmed',
                  userEmail: user?.email || 'you@example.com',
                })}
              </p>
            </div>
          </div>
        </div>
      )}

      {tab === 'styles' && (
        <div className="whispr-section">
          <div className="whispr-card">
            <h2>Tone & Style</h2>
            <p className="hint">Pick your active context and writing tone per app category (ported from OpenWhispr).</p>
            <div className="whispr-style-grid">
              {TONE_APP_CATEGORIES.map((cat) => (
                <div
                  key={cat}
                  className={'whispr-style-box' + (settings.activeCategory === cat ? ' selected' : '')}
                >
                  <div className="whispr-style-box-head">
                    <div>
                      <strong>{CATEGORY_META[cat].label}</strong>
                      <small>{CATEGORY_META[cat].examples}</small>
                    </div>
                    <button
                      type="button"
                      className={'button ' + (settings.activeCategory === cat ? 'primary' : 'secondary')}
                      onClick={() => updateSettings({ activeCategory: cat })}
                    >
                      {settings.activeCategory === cat ? <><Check size={13} /> Active</> : 'Use'}
                    </button>
                  </div>
                  <div className="whispr-tone-pills">
                    {TONES.map((t) => (
                      <button
                        key={t.id}
                        type="button"
                        className={'whispr-tone-pill' + (whisprState.toneStyles?.[cat] === t.id ? ' active' : '')}
                        title={t.desc}
                        onClick={() =>
                          onUpdateWhispr((prev) => ({
                            ...prev,
                            toneStyles: { ...(prev.toneStyles || {}), [cat]: t.id },
                          }))
                        }
                      >
                        {t.label}
                      </button>
                    ))}
                  </div>
                </div>
              ))}
            </div>
            <label style={{ marginTop: '14px', display: 'block' }}>
              Custom Style Override (optional)
              <textarea
                rows={2}
                placeholder="e.g., Write concise clinical SOAP bullet points in English."
                value={settings.customStyle || ''}
                onChange={(e) => updateSettings({ customStyle: e.target.value })}
              />
            </label>
          </div>
        </div>
      )}

      {tab === 'models' && (
        <div className="whispr-section">
          <div className="whispr-card">
            <h2>Speech-to-Text (STT) Model</h2>
            <div className="whispr-form-grid">
              <label>
                STT Provider
                <select
                  value={settings.sttProvider || 'browser'}
                  onChange={(e) => updateSettings({ sttProvider: e.target.value })}
                >
                  <option value="browser">Browser Web Speech (Free, Instant)</option>
                  <option value="local">Local Companion (Whisper / Parakeet / whisper.cpp)</option>
                  <option value="openai">OpenAI (whisper-1 / gpt-4o-transcribe)</option>
                  <option value="groq">Groq (whisper-large-v3-turbo)</option>
                  <option value="custom">Custom OpenAI-Compatible ASR Endpoint</option>
                </select>
              </label>

              <label>
                Spoken Language
                <select value={settings.language || 'auto'} onChange={(e) => updateSettings({ language: e.target.value })}>
                  <option value="auto">Automatic</option>
                  <option value="en">English</option>
                  <option value="ar">Arabic (العربية)</option>
                  <option value="ar-EG">Arabic (Egypt)</option>
                  <option value="es">Spanish</option>
                  <option value="fr">French</option>
                  <option value="de">German</option>
                </select>
              </label>

              {settings.sttProvider === 'local' && (
                <label className="full">
                  Local Companion URL
                  <div className="whispr-inline-form">
                    <input
                      type="url"
                      value={settings.localUrl || 'http://127.0.0.1:8788'}
                      onChange={(e) => updateSettings({ localUrl: e.target.value })}
                    />
                    <button type="button" className="button secondary" onClick={probeLocalStt}>
                      Test Connection
                    </button>
                  </div>
                  {localHealth && (
                    <small className={localHealth.status === 'ok' ? 'hint' : 'form-error'}>
                      {localHealth.status === 'checking'
                        ? 'Checking…'
                        : localHealth.status === 'ok'
                          ? `Connected: ${localHealth.backend} (${localHealth.model})`
                          : `Offline (${localHealth.message}). Run: python3 companion/whisper_server.py`}
                    </small>
                  )}
                </label>
              )}

              {settings.sttProvider === 'custom' && (
                <label className="full">
                  Custom ASR Base URL
                  <input
                    type="url"
                    placeholder="https://your-asr-server.example.com/v1"
                    value={settings.customUrl || ''}
                    onChange={(e) => updateSettings({ customUrl: e.target.value })}
                  />
                </label>
              )}

              {settings.sttProvider !== 'browser' && (
                <>
                  <label>
                    STT Model ID
                    <input
                      type="text"
                      placeholder="whisper-1 / whisper-large-v3-turbo / small"
                      value={settings.sttModel || ''}
                      onChange={(e) => updateSettings({ sttModel: e.target.value })}
                    />
                  </label>
                  <label>
                    STT API Key (stored locally on this device)
                    <input
                      type="password"
                      placeholder="sk-… / gsk_…"
                      value={settings.sttApiKey || ''}
                      onChange={(e) => updateSettings({ sttApiKey: e.target.value })}
                    />
                  </label>
                </>
              )}
            </div>
          </div>

          <div className="whispr-card">
            <h2>AI Cleanup & Voice Agent</h2>
            <div className="whispr-form-grid">
              <label>
                Cleanup Mode
                <select
                  value={settings.cleanupMode || 'heuristic'}
                  onChange={(e) => updateSettings({ cleanupMode: e.target.value })}
                >
                  <option value="heuristic">Offline Heuristic (0 MB, Instant, Zero API)</option>
                  <option value="llm">AI LLM Cleanup (OpenWhispr Guarded Pipeline)</option>
                  <option value="off">Off (Raw Transcript + Snippets only)</option>
                </select>
              </label>

              <label>
                Voice Agent Wake Name
                <input
                  type="text"
                  value={settings.agentName || 'Kapron'}
                  onChange={(e) => updateSettings({ agentName: e.target.value })}
                />
              </label>

              {settings.cleanupMode === 'llm' && (
                <>
                  <label>
                    Cleanup Provider
                    <select
                      value={settings.cleanupProvider || 'openai'}
                      onChange={(e) => updateSettings({ cleanupProvider: e.target.value })}
                    >
                      <option value="openai">OpenAI</option>
                      <option value="groq">Groq</option>
                      <option value="custom">Custom OpenAI-Compatible</option>
                    </select>
                  </label>
                  <label>
                    Cleanup Model
                    <input
                      type="text"
                      value={settings.cleanupModel || 'gpt-4o-mini'}
                      onChange={(e) => updateSettings({ cleanupModel: e.target.value })}
                    />
                  </label>
                  {settings.cleanupProvider === 'custom' && (
                    <label className="full">
                      Custom Cleanup Base URL
                      <input
                        type="url"
                        placeholder="https://openrouter.ai/api/v1"
                        value={settings.cleanupUrl || ''}
                        onChange={(e) => updateSettings({ cleanupUrl: e.target.value })}
                      />
                    </label>
                  )}
                  <label className="full">
                    Cleanup API Key (stored locally on this device)
                    <input
                      type="password"
                      placeholder="sk-…"
                      value={settings.cleanupApiKey || ''}
                      onChange={(e) => updateSettings({ cleanupApiKey: e.target.value })}
                    />
                  </label>
                </>
              )}

              <label>
                Global Shortcut
                <input
                  type="text"
                  value={settings.hotkey || 'Alt+Space'}
                  onChange={(e) => updateSettings({ hotkey: e.target.value })}
                />
              </label>

              <label className="whispr-toggle">
                <input
                  type="checkbox"
                  checked={settings.audioCues !== false}
                  onChange={(e) => updateSettings({ audioCues: e.target.checked })}
                />
                <span>Audio Start/Stop Chimes</span>
              </label>

              <label className="whispr-toggle">
                <input
                  type="checkbox"
                  checked={settings.autoInsert !== false}
                  onChange={(e) => updateSettings({ autoInsert: e.target.checked })}
                />
                <span>Auto-insert into active field / chat</span>
              </label>
            </div>
          </div>

          <div className="whispr-card">
            <h2><Smartphone size={16} style={{ verticalAlign: 'middle', marginRight: 6 }} />Native Android Floating Bubble</h2>
            <p className="hint">
              Kapron ships with a Capacitor Android shell (<code>capacitor.config.json</code> + Kotlin <code>FloatingBubbleService.kt</code>) that renders a system-wide floating dictation bubble over WhatsApp, Gmail, and any Android app using your exact same web bundle and local/custom models. See <code>docs/MOBILE_NATIVE_BUILD.md</code>.
            </p>
          </div>
        </div>
      )}

      {tab === 'notes' && (
        <div className="whispr-section">
          <div className="whispr-notes-layout">
            <div className="whispr-notes-sidebar">
              <button type="button" className="button primary" onClick={createNote}>
                <Plus size={14} /> New Voice Note
              </button>
              {(whisprState.notes || []).map((n) => (
                <button
                  key={n.id}
                  type="button"
                  className={'whispr-note-item' + (activeNote?.id === n.id ? ' active' : '')}
                  onClick={() => setActiveNoteId(n.id)}
                >
                  <strong>{n.title}</strong>
                  <small>{countWords(n.body)} words</small>
                </button>
              ))}
            </div>
            <div className="whispr-notes-editor">
              {!activeNote ? (
                <p className="hint">Create a voice note to dictate and append cleaned paragraphs hands-free.</p>
              ) : (
                <>
                  <div className="whispr-pad-bar">
                    <input
                      type="text"
                      value={activeNote.title}
                      onChange={(e) =>
                        onUpdateWhispr((prev) => ({
                          ...prev,
                          notes: (prev.notes || []).map((n) =>
                            n.id === activeNote.id ? { ...n, title: e.target.value } : n
                          ),
                        }))
                      }
                    />
                    {recording ? (
                      <button type="button" className="button danger" onClick={stopPadRecording}>
                        <Square size={14} /> Stop
                      </button>
                    ) : (
                      <button type="button" className="button primary" disabled={processing} onClick={startPadRecording}>
                        <Mic size={14} /> Append Voice
                      </button>
                    )}
                  </div>
                  <textarea
                    className="whispr-pad-textarea"
                    rows={10}
                    dir="auto"
                    value={activeNote.body}
                    onChange={(e) =>
                      onUpdateWhispr((prev) => ({
                        ...prev,
                        notes: (prev.notes || []).map((n) =>
                          n.id === activeNote.id ? { ...n, body: e.target.value, updatedAt: new Date().toISOString() } : n
                        ),
                      }))
                    }
                  />
                  <div className="whispr-pad-footer">
                    <button
                      type="button"
                      className="button secondary"
                      onClick={() => {
                        navigator.clipboard?.writeText(activeNote.body).catch(() => {});
                        onToast?.('Copied note');
                      }}
                    >
                      <Copy size={14} /> Copy
                    </button>
                    <button
                      type="button"
                      className="button primary"
                      disabled={!activeNote.body.trim()}
                      onClick={() => onSendToChat?.(`Summarize and extract action items from this voice note:\n\n${activeNote.body}`)}
                    >
                      <Send size={14} /> Summarize in Chat
                    </button>
                  </div>
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
