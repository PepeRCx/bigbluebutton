/* eslint-env node, es2022 */
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { setImmediate: nextTurn } = require('node:timers/promises');
const test = require('node:test');
const { runInNewContext } = require('node:vm');
// eslint-disable-next-line import/no-extraneous-dependencies -- test dependency.
const ts = require('typescript');

const { outputText } = ts.transpileModule(readFileSync(`${__dirname}/service.ts`, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2018 },
});

function makeService({
  fetch, decode, resume, start,
} = {}) {
  const sources = [];
  const events = [];
  const timers = new Map();
  const exports = {};
  class AudioContext {
    constructor() {
      this.sources = sources;
      this.state = resume ? 'suspended' : 'running';
      this.resume = resume;
      this.decodeAudioData = decode ?? (async () => ({}));
    }

    createGain() {
      return { context: this, gain: {}, connect() {} };
    }

    createBufferSource() {
      const source = {
        onended: null,
        connect() {},
        disconnect() {},
        start() { start?.(); },
        stop() { this.onended?.(); }, // Browsers can emit ended on explicit stop.
      };
      this.sources.push(source);
      return source;
    }
  }
  runInNewContext(outputText, {
    exports,
    require: () => ({ default: { debug() {}, error() {}, info() {} } }),
    fetch: fetch ?? (async () => ({
      ok: true,
      json: async () => ({ success: true, audio: Buffer.alloc(64).toString('base64') }),
    })),
    window: { dispatchEvent: (event) => events.push(event.detail) },
    document: { getElementById: () => null },
    atob,
    AudioContext,
    AbortController,
    CustomEvent,
    setTimeout(fn, delay) {
      const id = Symbol('timer');
      timers.set(id, { fn, delay });
      return id;
    },
    clearTimeout: (id) => timers.delete(id),
  });
  return {
    service: exports, sources, events, timers,
  };
}

test('only natural playback completion resolves ended, keeping queue order', async () => {
  const { service, sources, events } = makeService();
  const first = service.speakTimAITranslation('first', 'en-US', 'speaker1');
  const second = service.speakTimAITranslation('second', 'en-US', 'speaker2');
  await nextTurn();
  assert.equal(sources.length, 1);
  assert.equal(events.at(-1).userId, 'speaker1');
  sources[0].onended();
  assert.equal(await first, 'ended');
  await nextTurn();
  assert.equal(sources.length, 2);
  assert.equal(events.at(-1).userId, 'speaker2');
  sources[1].onended();
  assert.equal(await second, 'ended');
  assert.equal(events.at(-1).isPlaying, false);
});

test('clearing and stopping cancel pending and playing audio without reporting ended', async () => {
  const { service, sources } = makeService();
  const playing = service.speakTimAITranslation('playing', 'en-US', 'speaker');
  const pending = service.speakTimAITranslation('pending', 'en-US', 'speaker');
  await nextTurn();
  service.clearTTSQueue();
  service.stopTTSAudio();
  assert.equal(await playing, 'cancelled');
  assert.equal(await pending, 'cancelled');
  assert.equal(sources[0].onended, null);
  assert.equal(service.isTTSPlaying(), false);
});

test('stopping during synthesis aborts its request', async () => {
  let requestSignal;
  const { service, sources } = makeService({
    fetch: (_url, { signal }) => {
      requestSignal = signal;
      return new Promise(() => {});
    },
  });
  const result = service.speakTimAITranslation('text', 'en-US', 'speaker');
  service.stopTTSAudio();
  assert.equal(await result, 'cancelled');
  assert.equal(requestSignal.aborted, true);
  assert.equal(sources.length, 0);
});

test('permanent synthesis, decode, and start errors resolve failed', async () => {
  const fail = () => { throw new Error('audio error'); };
  const setups = [
    { fetch: async () => ({ ok: false, status: 400, json: async () => ({}) }) },
    { decode: fail },
    { start: fail },
  ];
  await Promise.all(setups.map(async (setup) => {
    const { service } = makeService(setup);
    assert.equal(await service.speakTimAITranslation('text', 'en-US', 'speaker'), 'failed');
    assert.equal(service.isTTSPlaying(), false);
  }));
});

test('a stalled autoplay resume fails on deadline and cannot start after timing out', async () => {
  let resumePlayback;
  const { service, sources, timers } = makeService({
    resume: () => new Promise((resolve) => { resumePlayback = resolve; }),
  });
  const result = service.speakTimAITranslation('text', 'en-US', 'speaker');
  await nextTurn();
  const [deadline] = timers.values();
  assert.equal(deadline.delay, 60000);
  deadline.fn();
  assert.equal(await result, 'failed');
  resumePlayback();
  await nextTurn();
  assert.equal(sources.length, 0);
});
