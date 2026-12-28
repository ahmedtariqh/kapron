# Competitor Reverse Engineering (REA): OpenWhispr -> Kapron

> Attribution: Portions of Kapron's Whispr dictation engine (`src/whispr-engine.js`, `src/floating-bubble.jsx`, `src/whispr.jsx`) are adapted from [OpenWhispr/openwhispr](https://github.com/OpenWhispr/openwhispr), licensed under the MIT License (Copyright (c) 2024 OpenWhispr Team).

---

## 1. Deep Reconnaissance

- **Target:** `OpenWhispr/openwhispr` (14.2k+ GitHub stars, MIT License, `https://openwhispr.com/`)
- **Surface Area:**
  - **Desktop App (Repo Root):** Electron + React + Vite + SQLite (`better-sqlite3`), with a persistent transparent floating dictation pill (`VoicePill.tsx`), full Control Panel (`ControlPanelSidebar.tsx` + `controlPanelNav.ts`), and local model runners (`whisper.cpp`, NVIDIA Parakeet via `sherpa-onnx` / CoreML, Cohere ONNX, `llama.cpp`).
  - **Mobile App (`openwhispr-mobile/`):** Separate Expo / React Native codebase with iOS custom keyboard extension (`plugins/keyboard-extension`), `whisper.rn`, `llama.rn`, and Live Activity. Note that its native modules are heavily iOS-first (`ios/` folders across custom Expo modules), leaving Android system-wide floating overlay dictation under-served.
  - **Navigation Model (`src/components/controlPanelNav.ts`):** Single source of truth sidebar: `Home`, `Insights`, `Chat`, `Notes`, `Upload`, `Dictionary`, `Snippets`, `Tone & Style`, `Transforms`, `Integrations`.

---

## 2. Core Architecture & Working Logic Extracted

OpenWhispr's dictation quality comes from five concrete, self-contained engineering subsystems rather than magic prompts:

1. **Adaptive RMS Waveform (`src/components/dictation/waveformMath.ts`):**
   - 19 visible 2px bars with 2px gaps (4px integer pitch prevents subpixel jitter).
   - Rolling noise-floor tracker (`NOISE_FLOOR_MIN = 0.0018`, `NOISE_FLOOR_MAX = 0.007`) and decaying peak (`PEAK_DECAY_TAU_SEC = 3.2`) with `LEVEL_EXPONENT = 0.68` so both quiet Bluetooth HFP headsets and hot desktop mics get smooth, full-range bar travel.
2. **Unicode-Aware Snippet Engine (`src/utils/snippets.ts`):**
   - Longest-trigger-first regex with Unicode word boundaries (`(?<=^|[\s\p{P}\p{S}])...(?=$|[\s\p{P}\p{S}])`).
   - Template variable resolution (`{{date}}`, `{{date_iso}}`, `{{date_long}}`, `{{time}}`, `{{datetime}}`, `{{weekday}}`, `{{timezone}}`, `{{clipboard}}`, `{{name}}`, `{{first_name}}`, `{{email}}`) with a single clock per dictation.
   - Standalone trigger detection strips STT-added trailing full stops so dictated emails/URLs land cleanly.
3. **Auto-Learn Dictionary (`src/utils/correctionLearner.js`):**
   - Word-level LCS alignment between pasted transcript and user-edited field value.
   - Extracts 1-to-1 substitutions where edit distance ratio `<= 0.65`, word length `>= 3`, not a common stopword, and total edits `<= 50%` of the utterance (distinguishing vocabulary fixes from full rewrites).
4. **Hallucination-Guarded AI Cleanup (`src/locales/en/prompts.json`, `src/config/prompts/toneStyle.ts`, `src/utils/cleanupOutput.ts`):**
   - Wraps raw speech in `<transcript>...</transcript>` and explicitly instructs the LLM that the speaker is never talking to the model (preventing prompt injection from dictated questions).
   - Handles filler removal, self-corrections/backtracking (`"wait no"`, `"I meant"`, `"scratch that"`), spoken punctuation, and per-app Tone & Style (`formal`, `casual`, `very_casual`, `excited` across `personal`, `work`, `email`, `other`).
   - Post-validation (`assertValidCleanupOutput`, `assertPlausibleCleanupOutput`) rejects duplicated transcripts, empty replies to real speech, runaway outputs (>1.5x length), and dictionary prompt leaks, safely keeping the original text.
5. **Audio Cues (`src/utils/dictationCues.js`):**
   - Synthesizes clean dual-note Web Audio sine blips (C5->E5 on start, D5->A4 on stop) with attack/release ramps and Bluetooth sink wake lead-in.

---

## 3. Unfair Advantages of OpenWhispr

- **Zero-friction floating pill UX:** Always visible, morphs smoothly from compact idle orb to live waveform pill to thinking glow.
- **Safety-checked cleanup:** Most dictation wrappers blindly trust LLM cleanup; OpenWhispr's `cleanupOutput.ts` catches hallucinations, repeats, and dictionary leaks before pasting.
- **Local + BYOK + Self-Hosted parity:** Works with local `whisper.cpp`/Parakeet, OpenAI/Groq/Deepgram/ElevenLabs/Cohere, or any custom OpenAI-compatible ASR server.

---

## 4. Drawbacks & Vulnerabilities to Exploit in Kapron

| OpenWhispr Drawback | Kapron Enhancement |
|---|---|
| **Heavy Electron desktop + separate iOS-centric Expo mobile repo** (two completely separate codebases to maintain). | **Single React 19 + Workers + Capacitor codebase:** Kapron runs in any browser/PWA with zero login, AND packages into a native Android APK via Capacitor with a lightweight Kotlin `SYSTEM_ALERT_WINDOW` floating bubble service. |
| **Account/cloud sync gates** for several workspace/sync features. | **100% local-first IndexedDB (`kapron-local-hybrid`)** for history, dictionary, snippets, styles, notes, and settings—zero account required. |
| **No offline heuristic cleanup fallback** when neither cloud LLM nor local `llama.cpp` is downloaded. | **Built-in instant heuristic cleanup engine** (filler stripping, backtrack resolution, spoken punctuation, dictionary spelling repair) works offline with 0 MB downloads. |
| **Standalone dictation silo** disconnected from autonomous agent teams, sandboxes, and MCP tools. | **Voice Agent Command Mode wired directly into Kapron:** Dictate into any chat/editor, or toggle Agent Mode (`"Hey Kapron..."`) to execute commands, draft replies, or trigger `/kapron` agent teams. |

---

## 5. Mobile Native Strategy: Why Capacitor + Kotlin Overlay Beats Flutter

Rewriting Kapron (React 19, Canvas, Office DOCX/XLSX/PPTX/PDF generators, MCP, Agents, Sandboxes, IndexedDB local-first sync) in Flutter would duplicate ~100% of the application code and permanently fork future updates.

Instead, Kapron uses **Capacitor (Android)** wrapping the exact same `dist/` web bundle plus a focused native Kotlin module (`mobile/android/.../FloatingBubbleService.kt` + `FloatingBubblePlugin.kt`):
- **True system-wide Android floating bubble** (`TYPE_APPLICATION_OVERLAY` / `SYSTEM_ALERT_WINDOW`) over WhatsApp, Gmail, Slack, Chrome, or any app.
- **Zero codebase duplication:** Every UI, model, snippet, dictionary, and Kapron agent improvement ships to web, PWA, and Android simultaneously.
- **Direct local/custom STT:** Connects directly to local Whisper/Parakeet servers on LAN/Tailscale/Termux (e.g., Life OS server) or cloud BYOK endpoints.
