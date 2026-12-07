/* eslint-env node, es2022 */
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const test = require('node:test');
const { runInNewContext } = require('node:vm');
// eslint-disable-next-line import/no-extraneous-dependencies -- test dependency.
const ts = require('typescript');

const { outputText } = ts.transpileModule(readFileSync(`${__dirname}/timaiPlayback.ts`, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2018 },
});
const playback = {};
runInNewContext(outputText, {
  exports: playback,
  require: (path) => (path === '@apollo/client'
    ? { gql: (strings) => strings.join('') }
    : { TIMAI_TRANSLATION_COMPLETE: 'TIMAI_TRANSLATION_COMPLETE' }),
});
const {
  SET_TIMAI_CAPTION_DISPLAY, reportTimAIPlaybackWithRetry, visibleTimAIUtterances,
} = playback;

test('passes the caption channel by variable so BBB middleware forwards an unquoted string', () => {
  assert.match(SET_TIMAI_CAPTION_DISPLAY, /\$channel: String!/);
  assert.match(SET_TIMAI_CAPTION_DISPLAY, /userSetTimAIPlayback\(enabled: \$enabled, locale: \$locale, channel: \$channel\)/);
});

const utteranceId = 'speaker-id-dfc00000-0000-4000-8000-000000000001';
const caption = {
  userId: 'speaker-id',
  captionText: 'Hallo',
  captionId: `${utteranceId}-de-DE`,
  captionType: 'TIMAI_TRANSLATION_COMPLETE',
  locale: 'de-DE',
};

test('tracks a displayed translation by utterance ID even if its caption type changes', () => {
  assert.deepEqual([...visibleTimAIUtterances([caption], 'de-DE')], [utteranceId]);
  assert.deepEqual([...visibleTimAIUtterances([{ ...caption, captionType: 'AUDIO_TRANSCRIPTION' }], 'de-DE')], [utteranceId]);
  assert.equal(visibleTimAIUtterances([], 'de-DE').size, 0);
});

test('ignores pending, unrelated, or unrendered captions', () => {
  const rows = [
    { ...caption, captionType: 'TIMAI_TRANSLATION_PENDING' },
    { ...caption, captionText: '' },
    { ...caption, locale: 'es-ES' },
    { ...caption, captionType: 'AUDIO_TRANSCRIPTION', captionId: utteranceId },
    { ...caption, captionType: 'AUDIO_TRANSCRIPTION', captionId: 'manual-de-DE' },
  ];
  assert.equal(visibleTimAIUtterances(rows, 'de-DE').size, 0);
});

test('retries transient playback report failures and stops after success', async () => {
  const waits = [];
  let attempts = 0;
  await reportTimAIPlaybackWithRetry(async () => {
    attempts += 1;
    if (attempts < 3) throw new Error('network');
  }, () => true, async (delay) => { waits.push(delay); });
  assert.equal(attempts, 3);
  assert.deepEqual(waits, [1000, 2000]);
});

test('does not retry after the playback session closes', async () => {
  let active = true;
  let attempts = 0;
  await reportTimAIPlaybackWithRetry(async () => {
    attempts += 1;
    throw new Error('network');
  }, () => active, async () => { active = false; });
  assert.equal(attempts, 1);
});

test('surfaces persistent playback report failures after bounded retries', async () => {
  const waits = [];
  const failure = new Error('network');
  let attempts = 0;
  await assert.rejects(reportTimAIPlaybackWithRetry(async () => {
    attempts += 1;
    throw failure;
  }, () => true, async (delay) => { waits.push(delay); }), failure);
  assert.equal(attempts, 8);
  assert.equal(waits.reduce((total, delay) => total + delay, 0), 90000);
});
