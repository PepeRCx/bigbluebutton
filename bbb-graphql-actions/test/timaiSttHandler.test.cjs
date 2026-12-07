// Run with: node --require ts-node/register --test test/timaiSttHandler.test.cjs
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { test } = require('node:test');
const { setImmediate: nextTurn } = require('node:timers/promises');

// Use the actual voice protocol code without a network or native audio encoding.
const upstreams = [];
class TestSocket extends EventEmitter {
  static OPEN = 1;
  static WebSocket = TestSocket;
  readyState = TestSocket.OPEN;
  sent = [];

  constructor(url) {
    super();
    if (url) upstreams.push(this);
  }

  send(data) { this.sent.push(JSON.parse(data)); }
  message(data) { this.emit('message', Buffer.from(JSON.stringify(data))); }
  close() {
    if (this.readyState !== TestSocket.OPEN) return;
    this.readyState = 3;
    this.emit('close', 1000);
  }
  terminate() { this.close(); }
}

require('ws');
require.cache[require.resolve('ws')].exports = TestSocket;
const config = require('../src/config');
const stt = require('../src/services/timaiSTT');

const translator = require('../src/services/timaiTranslator');
const sharedWork = require('../src/services/timaiTranslationWork');
const { initializeTimAISttWebSocket } = require('../src/websocket/timaiSttHandler');
const PENDING = 'TIMAI_TRANSLATION_PENDING';
const COMPLETE = 'TIMAI_TRANSLATION_COMPLETE';
const FAILED = 'TIMAI_TRANSLATION_FAILED';

function connect(t, voice, targetLocales, sourceLocale = 'en-US', sharedCommit) {
  const originalConfig = { ...config };
  Object.assign(config, {
    TRANSLATION_PROVIDER: 'tim-ai',
    TIMAI_STT_ENABLED: true,
    TIMAI_TRANSLATE_ENABLED: true,
    TIMAI_TRANSLATE_URL: 'ws://text.test',
    TIMAI_VOICE_TRANSLATE_ENABLED: voice,
    TIMAI_VOICE_TRANSLATE_URL: 'ws://voice.test',
  });
  t.after(() => Object.assign(config, originalConfig));
  t.mock.method(stt, 'isTimAISttEnabled', () => true);

  const sharedStarts = [];
  const sharedOutcomes = [];
  t.mock.method(sharedWork, 'beginTranslationWork', async (meetingId, speakerId, utteranceId, locales) => {
    sharedStarts.push({ meetingId, speakerId, utteranceId, locales });
    return targetLocales.filter((locale) => locales.includes(locale));
  });
  t.mock.method(sharedWork, 'settleTranslationWork', async (meetingId, speakerId, utteranceId, locale, text) => {
    sharedOutcomes.push({ meetingId, speakerId, utteranceId, locale, text });
    await sharedCommit;
  });

  const ws = new TestSocket();
  t.after(() => ws.close());
  const wss = new EventEmitter();
  const messages = [];
  initializeTimAISttWebSocket(wss, {
    publish: async (_, data) => { messages.push(JSON.parse(data).core.body); },
  });
  wss.emit('connection', ws, {
    url: `/?meetingId=meeting&moderatorUserId=moderator&senderUserId=speaker&locale=${sourceLocale}`,
    headers: { host: 'localhost' },
  });

  return {
    ws,
    sharedStarts,
    sharedOutcomes,
    messages,
    statuses: (locale) => messages.filter((body) => body.captionType && body.locale === locale),
  };
}

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

test('text targets publish independently and finals at the same time use distinct IDs', async (t) => {
  let callbacks;
  t.mock.method(Date, 'now', () => 1234);
  t.mock.method(stt, 'createSTTSession', (_, handlers) => {
    callbacks = handlers;
    return { stop() {}, async endStream() {} };
  });
  const slow = deferred();
  const failed = deferred();
  t.mock.method(translator, 'translateTextForLocale', async (text, _, locale) => {
    if (locale === 'de-DE') return 'fertig';
    if (locale === 'es-ES') return text.startsWith('First') ? slow.promise : 'segundo';
    return failed.promise;
  });
  const { ws, statuses } = connect(t, false, ['de-DE', 'es-ES', 'fr-FR']);
  await callbacks.onRecognizing('First');
  const first = callbacks.onRecognized('First utterance');
  const second = callbacks.onRecognized('Second utterance');
  await nextTurn();

  const [interim, ...finals] = ws.sent.filter(({ transcriptId }) => transcriptId);
  assert.equal(interim.transcriptId, finals[0].transcriptId);
  assert.notEqual(finals[0].transcriptId, finals[1].transcriptId);
  assert.deepEqual(statuses('de-DE').map(({ captionType }) => captionType), [PENDING, PENDING, COMPLETE, COMPLETE]);
  assert.deepEqual(statuses('es-ES').map(({ captionType }) => captionType), [PENDING, PENDING]);
  failed.reject(new Error('provider rejected translation'));
  await nextTurn();
  assert.deepEqual(statuses('fr-FR').map(({ captionType }) => captionType), [PENDING, PENDING, FAILED, FAILED]);
  assert.deepEqual(statuses('es-ES').map(({ captionType }) => captionType), [PENDING, PENDING]);
  slow.resolve('listo');
  await Promise.all([first, second]);
  assert.deepEqual(statuses('es-ES').filter(({ captionType }) => captionType === COMPLETE)
    .map(({ transcript }) => transcript), ['listo', 'segundo']);
  for (const { transcriptId } of finals) {
    assert.deepEqual(statuses('es-ES').filter((s) => s.transcriptId === `${transcriptId}-es-ES`)
      .map(({ captionType }) => captionType), [PENDING, COMPLETE]);
  }
});

test('text provider settles on final without waiting for socket done; partial-only done fails', async (t) => {
  connect(t, false, []);
  const final = translator.translateTextForLocale('hola', 'es-ES', 'en-US');
  const partial = translator.translateTextForLocale('hola', 'es-ES', 'de-DE');
  const [english, german] = upstreams.splice(0);
  for (const socket of [english, german]) {
    socket.emit('open');
    socket.message({ type: 'ready' });
    socket.message({ type: 'partial', text: 'unfinished' });
  }
  english.message({ type: 'final', text: 'hello' });
  assert.equal(await final, 'hello');
  assert.deepEqual(english.sent.map((frame) => Object.keys(frame)), [['source', 'target'], ['text'], ['type']]);
  const rejected = assert.rejects(partial, /without a final result/);
  german.message({ type: 'done' });
  await rejected;
});

test('voice settles a target that closes before starting without interrupting other targets', async (t) => {
  const { sharedStarts, sharedOutcomes } = connect(t, true, ['de-DE', 'es-ES']);
  const targets = upstreams.splice(0);
  t.after(() => targets.forEach((target) => target.close()));
  for (const target of targets) {
    target.emit('open');
    target.message({ type: 'ready' });
  }
  await nextTurn();
  const german = targets.find((target) => target.sent[0].target === 'de');
  const spanish = targets.find((target) => target.sent[0].target === 'es');
  spanish.message({ type: 'transcript', utterance_id: 'one', is_final: true, text: 'source words' });
  await nextTurn();
  assert.equal(sharedStarts.length, 1);
  german.close();
  await nextTurn();
  assert.deepEqual(sharedOutcomes.map(({ locale, text }) => [locale, text]), [['de-DE', '']]);
  spanish.message({ type: 'translation', utterance_id: 'one', is_final: true, text: 'listo' });
  await nextTurn();
  assert.deepEqual(sharedOutcomes.map(({ locale, text }) => [locale, text]), [['de-DE', ''], ['es-ES', 'listo']]);
});

test('voice pending settles once on duplicate events, timeout, target error and disconnect', async (t) => {
  const deadlines = [];
  const realSetTimeout = global.setTimeout;
  t.mock.method(global, 'setTimeout', (fn, ms, ...args) => {
    if (ms === 30_000) deadlines.push(fn);
    return realSetTimeout(fn, ms, ...args);
  });
  const { ws, statuses, sharedStarts, sharedOutcomes } = connect(t, true, ['de-DE', 'es-ES']);
  const targets = upstreams.splice(0);
  assert.equal(targets.length, 3);
  for (const target of targets) {
    target.emit('open');
    target.message({ type: 'ready' });
  }
  await nextTurn();
  const targetByCode = (code) => targets.find((target) => target.sent[0].target === code);
  const german = targetByCode('de');
  const spanish = targetByCode('es');
  const speech = (utterance_id) => ({ type: 'transcript', utterance_id, is_final: true, text: `speech ${utterance_id}` });
  const start = (utterance_id) => ({ type: 'translation_started', utterance_id });
  const done = (utterance_id) => ({ type: 'translation', utterance_id, is_final: true, text: 'translated' });
  const states = (locale) => statuses(locale).map(({ captionType }) => captionType);

  german.message(speech('one'));
  german.message(start('one'));
  german.message(start('one'));
  german.message(done('one'));
  german.message(speech('one'));
  german.message(start('one'));
  german.message({ type: 'translation_error', utterance_id: 'one' });
  await nextTurn();
  assert.deepEqual(states('de-DE'), [PENDING, COMPLETE]);
  assert.equal(sharedStarts.length, 1);
  const [{ utteranceId, speakerId, locales }] = sharedStarts;
  assert.equal(speakerId, 'speaker');
  assert.ok(locales.includes('de-DE') && locales.includes('es-ES') && !locales.includes('en-US'));
  assert.deepEqual(sharedOutcomes.map(({ utteranceId: id, locale, text }) => [id, locale, text]),
    [[utteranceId, 'de-DE', 'translated']]);

  german.message(speech('two'));
  german.message(start('two'));
  await nextTurn();
  assert.deepEqual(states('de-DE'), [PENDING, COMPLETE, PENDING]);
  deadlines.at(-2)(); // German's deadline precedes Spanish's for this snapshot.
  german.message(done('two'));
  german.message(start('two'));
  await nextTurn();
  assert.deepEqual(states('de-DE'), [PENDING, COMPLETE, PENDING, FAILED]);

  spanish.message(speech('one'));
  spanish.message(start('one'));
  german.message(speech('three'));
  german.message(start('three'));
  await nextTurn();
  german.message({ type: 'error', message: 'target unavailable' });
  await nextTurn();
  assert.deepEqual(states('de-DE'), [PENDING, COMPLETE, PENDING, FAILED, PENDING, FAILED]);
  assert.deepEqual(states('es-ES'), [PENDING]);

  ws.close();
  spanish.message(speech('two'));
  spanish.message(start('two'));
  targets.forEach((target) => target.message({ type: 'done' }));
  await nextTurn();
  assert.deepEqual(states('es-ES'), [PENDING, FAILED]);
  assert.equal(statuses('es-ES')[0].transcriptId, statuses('es-ES')[1].transcriptId);
  assert.ok(sharedOutcomes.some(({ utteranceId: id, locale, text }) =>
    id === utteranceId && locale === 'es-ES' && !text));
});

test('a failed shared settlement never publishes renderable translated captions', async (t) => {
  let callbacks;
  t.mock.method(stt, 'createSTTSession', (_, handlers) => {
    callbacks = handlers;
    return { stop() {}, async endStream() {} };
  });
  t.mock.method(translator, 'translateTextForLocale', async () => 'listo');
  const commit = deferred();
  const { messages, sharedOutcomes } = connect(t, false, ['es-ES'], 'en-US', commit.promise);
  const completed = callbacks.onRecognized('source words');
  await nextTurn();
  assert.equal(sharedOutcomes.length, 1);
  commit.reject(new Error('shared commit failed'));
  await completed;
  assert.deepEqual(messages.filter(({ locale }) => locale === 'es-ES')
    .map(({ captionType, transcript }) => [captionType, transcript]), [[PENDING, ''], [FAILED, '']]);
});

for (const voice of [false, true]) {
  test(`${voice ? 'voice' : 'text'}: no renderable translated caption before shared work commits`, async (t) => {
    let callbacks;
    t.mock.method(stt, 'createSTTSession', (_, handlers) => {
      callbacks = handlers;
      return { stop() {}, async endStream() {} };
    });
    t.mock.method(translator, 'translateTextForLocale', async () => 'listo');
    const commit = deferred();
    const { messages, sharedOutcomes } = connect(t, voice, ['es-ES'], 'en-US', commit.promise);
    let completed;
    if (voice) {
      const targets = upstreams.splice(0);
      t.after(() => targets.forEach((target) => target.close()));
      for (const target of targets) {
        target.emit('open');
        target.message({ type: 'ready' });
      }
      const spanish = targets.find((target) => target.sent[0].target === 'es');
      spanish.message({ type: 'transcript', utterance_id: 'one', is_final: true, text: 'source words' });
      spanish.message({ type: 'translation_started', utterance_id: 'one' });
      spanish.message({ type: 'translation', utterance_id: 'one', is_final: true, text: 'listo' });
    } else {
      completed = callbacks.onRecognized('source words');
    }
    await nextTurn();
    assert.equal(sharedOutcomes.length, 1);
    const { utteranceId } = sharedOutcomes[0];
    const captionId = `${utteranceId}-es-ES`;
    const translated = () => messages.filter(({ locale }) => locale === 'es-ES');
    assert.deepEqual(translated().map(({ captionType, transcript }) => [captionType, transcript]), [[PENDING, '']]);
    commit.resolve();
    await completed;
    await nextTurn();
    assert.deepEqual(translated().map(({ transcriptId, captionType, transcript }) => [transcriptId, captionType, transcript]), [
      [captionId, PENDING, ''],
      [captionId, undefined, 'listo'],
      [captionId, COMPLETE, 'listo'],
    ]);
  });

  test(`${voice ? 'voice' : 'text'}: Spanish, German and English speaker phases only settle eligible targets`, async (t) => {
    const languages = { 'es-ES': 'es', 'de-DE': 'de', 'en-US': 'en' };
    for (const [sourceLocale, source] of Object.entries(languages)) {
      await t.test(sourceLocale, async (phase) => {
        const [fast, slow] = Object.keys(languages).filter((locale) => locale !== sourceLocale);
        const result = deferred();
        let sttCallbacks;
        phase.mock.method(stt, 'createSTTSession', (_, callbacks) => {
          sttCallbacks = callbacks;
          return { stop() {}, async endStream() {} };
        });
        const translate = phase.mock.method(translator, 'translateTextForLocale', async (_, __, target) =>
          target === fast ? 'fast result' : result.promise);
        const { statuses, sharedStarts, sharedOutcomes } = connect(phase, voice, Object.keys(languages), sourceLocale);
        let completeSlow;
        let completed;
        if (voice) {
          const targets = upstreams.splice(0);
          for (const target of targets) {
            target.emit('open');
            assert.equal(target.sent[0].language, source);
            assert.notEqual(target.sent[0].target, source);
            target.message({ type: 'ready' });
            target.message({ type: 'transcript', utterance_id: 'source', is_final: true, text: 'source words' });
            target.message({ type: 'translation_started', utterance_id: 'source' });
          }
          const finish = (code, text) => targets.find((target) => target.sent[0].target === code)
            .message({ type: 'translation', utterance_id: 'source', is_final: true, text });
          finish('fr', 'no listener');
          finish(languages[fast], 'fast result');
          completeSlow = () => finish(languages[slow], 'slow result');
          phase.after(() => targets.forEach((target) => target.close()));
        } else {
          completed = sttCallbacks.onRecognized('source words');
          completeSlow = () => result.resolve('slow result');
        }
        await nextTurn();
        const types = (locale) => statuses(locale).map(({ captionType }) => captionType);
        assert.deepEqual(types(sourceLocale), []);
        assert.deepEqual(types('fr-FR'), []);
        assert.deepEqual(types(fast), [PENDING, COMPLETE]);
        assert.deepEqual(types(slow), [PENDING]);
        assert.equal(sharedStarts.length, 1);
        assert.ok(!sharedStarts[0].locales.includes(sourceLocale));
        assert.deepEqual(sharedOutcomes.map(({ locale }) => locale), [fast]);
        completeSlow();
        await completed;
        await nextTurn();
        assert.deepEqual(types(slow), [PENDING, COMPLETE]);
        assert.deepEqual(sharedOutcomes.map(({ locale, utteranceId }) => [locale, utteranceId]),
          [fast, slow].map((locale) => [locale, sharedStarts[0].utteranceId]));
        if (!voice) assert.deepEqual(translate.mock.calls.map(({ arguments: args }) => args[2]), [fast, slow]);
      });
    }
  });
}
