import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createWaveformLevelTracker,
  expandSnippets,
  extractCorrections,
  buildCleanupPrompt,
  buildAgentCommandPrompt,
  detectAgentCommand,
  assertValidCleanupOutput,
  heuristicCleanup,
  computeDictationStats,
  isFillerOnly,
} from '../src/whispr-engine.js';
import { whisprTranscribe, whisprCleanup } from '../server/dictation.js';

test('adaptive RMS waveform tracker stays bounded and responds to speech', () => {
  const tracker = createWaveformLevelTracker(22);
  const quiet = tracker.next(0.001, 0.1);
  assert.equal(quiet.normalized, 0);
  assert.equal(quiet.heightPx, 2);

  const loud = tracker.next(0.08, 0.1);
  assert.ok(loud.normalized > 0.5, 'loud speech should normalize above 0.5');
  assert.ok(loud.heightPx <= 22 && loud.heightPx > 12);
});

test('Unicode-aware snippets expand triggers and template variables with single clock', () => {
  const snippets = [
    { trigger: 'my calendar', replacement: 'Book with {{first_name}} on {{date_iso}}' },
    { trigger: 'my email', replacement: '{{email}}' },
  ];
  const now = new Date(2026, 11, 27, 15, 30, 0);
  const out = expandSnippets('Please use my calendar soon.', snippets, {
    now,
    userName: 'Ahmed Tariq',
    userEmail: 'ahmed@example.com',
  });
  assert.equal(out, 'Please use Book with Ahmed on 2026-12-27 soon.');

  // Standalone trigger strips trailing STT full stop
  const solo = expandSnippets('my email.', snippets, { userEmail: 'ahmed@example.com' });
  assert.equal(solo, 'ahmed@example.com');
});

test('auto-learn dictionary extracts phonetic corrections while ignoring common words and rewrites', () => {
  const learned = extractCorrections(
    'We deployed capron using open whisper and propofol.',
    'We deployed Kapron using OpenWhispr and Propofol.',
    ['Propofol']
  );
  assert.ok(learned.includes('Kapron'));
  assert.ok(!learned.includes('Propofol'), 'already in dictionary');

  // >50% rewrite should return empty
  const rewrite = extractCorrections('hello world test', 'completely different sentence here', []);
  assert.deepEqual(rewrite, []);
});

test('offline heuristic cleanup handles backtrack, spoken punctuation, fillers, and dictionary casing', () => {
  const cleaned = heuristicCleanup(
    'um send the the report by thursday no wait friday period new line thanks kapron',
    { customDictionary: ['Kapron'], tone: 'formal' }
  );
  assert.equal(cleaned, 'Send the report by friday.\nThanks Kapron.');

  const casual = heuristicCleanup('Hello there.', { tone: 'very_casual' });
  assert.equal(casual, 'hello there');
});

test('cleanup output guard rejects duplicated transcripts, empty replies, and runaway outputs', () => {
  assert.equal(isFillerOnly('um uh er like'), true);
  assert.equal(isFillerOnly('send the report'), false);

  // Valid cleanup passes
  assert.equal(assertValidCleanupOutput('um send me the report', 'Send me the report.'), 'Send me the report.');

  // Empty reply to >=4 spoken words throws
  assert.throws(
    () => assertValidCleanupOutput('please send the quarterly financial report today', ''),
    /CLEANUP_EMPTY|returned nothing/i
  );

  // Duplicated transcript throws
  const sentence = 'send the quarterly report to the engineering team today';
  assert.throws(
    () => assertValidCleanupOutput(sentence, `${sentence} ${sentence}`),
    /duplicated/i
  );

  // Runaway output throws
  assert.throws(
    () =>
      assertValidCleanupOutput(
        'hello team',
        'Hello team, here is a long fabricated paragraph that the user never dictated at all during this session.'
      ),
    /far more text/i
  );
});

test('agent command detection and prompt builders include dictionary and tone', () => {
  const detected = detectAgentCommand('Hey Kapron, summarize this into 3 bullets', 'Kapron');
  assert.equal(detected.isCommand, true);
  assert.equal(detected.commandText, 'summarize this into 3 bullets');

  const cleanupPrompt = buildCleanupPrompt({
    agentName: 'Kapron',
    customDictionary: ['MClinicBot', 'OmniRoute'],
    toneStyle: { appCategory: 'email', tone: 'formal' },
  });
  assert.ok(cleanupPrompt.includes('MClinicBot, OmniRoute'));
  assert.ok(cleanupPrompt.includes('formal and polished'));

  const agentPrompt = buildAgentCommandPrompt({ agentName: 'Kapron' });
  assert.ok(agentPrompt.includes('"Kapron"'));
});

test('server whisprTranscribe blocks SSRF metadata/private URLs on custom provider', async () => {
  const dummyAudio = Buffer.from('fake-audio-bytes').toString('base64');
  await assert.rejects(
    () =>
      whisprTranscribe({
        input: {
          provider: 'custom',
          customUrl: 'http://169.254.169.254/latest/meta-data',
          mime: 'audio/webm',
          audio: dummyAudio,
        },
      }),
    /private|blocked|HTTPS|local|safe/i
  );

  // Valid mocked OpenAI transcription succeeds
  const res = await whisprTranscribe({
    input: {
      provider: 'openai',
      apiKey: 'sk-test-1234',
      model: 'whisper-1',
      mime: 'audio/webm',
      audio: dummyAudio,
      dictionary: ['Kapron'],
    },
    fetcher: async () => new Response(JSON.stringify({ text: 'Hello from Kapron' }), { status: 200 }),
  });
  assert.equal(res.text, 'Hello from Kapron');
});

test('server whisprCleanup falls back to offline heuristic when LLM hallucinates a duplicate', async () => {
  const raw = 'send the quarterly report to the engineering team today';
  const res = await whisprCleanup({
    input: {
      text: raw,
      cleanupMode: 'llm',
      provider: 'openai',
      apiKey: 'sk-test-1234',
      dictionary: ['Kapron'],
    },
    fetcher: async () =>
      new Response(
        JSON.stringify({
          choices: [{ message: { content: `${raw} ${raw}` } }],
        }),
        { status: 200 }
      ),
  });
  assert.equal(res.mode, 'guard-fallback');
  assert.equal(res.fallbackUsed, true);
  assert.ok(res.text.toLowerCase().includes('quarterly report'));
});

test('computeDictationStats calculates WPM and time saved', () => {
  const stats = computeDictationStats([
    { cleanedText: 'one two three four five six seven eight nine ten', durationMs: 5000 },
  ]);
  assert.equal(stats.sessions, 1);
  assert.equal(stats.totalWords, 10);
  assert.equal(stats.avgWpm, 120);
  assert.ok(stats.minutesSaved > 0);
});
