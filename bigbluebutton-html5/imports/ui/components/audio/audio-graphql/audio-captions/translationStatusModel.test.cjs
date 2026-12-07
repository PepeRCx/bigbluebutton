/* eslint-env node, es2022 */
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const test = require('node:test');
const { runInNewContext } = require('node:vm');
// eslint-disable-next-line import/no-extraneous-dependencies -- test dependency.
const ts = require('typescript');

const { outputText } = ts.transpileModule(readFileSync(`${__dirname}/translationStatusModel.ts`, 'utf8'), {
  compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2018 },
});
const model = {};
runInNewContext(outputText, { exports: model });
const { getTranslationStatus, summarizeTranslationStatuses } = model;

const now = Date.parse('2026-08-22T12:00:00Z');
const at = (offset) => new Date(now + offset).toISOString();
const row = (listenerId, state, overrides = {}) => ({
  listenerId,
  state,
  locale: 'fr-FR',
  updatedAt: at(-100),
  expiresAt: at(500),
  utteranceId: 'utterance-1',
  ...overrides,
});

test('shows each language pair as pending until that listener finishes', () => {
  const participants = { spanish: 'es-ES', german: 'de-DE', english: 'en-US' };
  const dots = (rows) => {
    const { statuses } = summarizeTranslationStatuses(rows, now);
    return Object.entries(participants).map(([id, locale]) => {
      const state = getTranslationStatus(statuses, id, locale);
      return state === 'pending' || state === 'failed' ? 'red' : 'green';
    });
  };

  assert.deepEqual(dots([
    row('german', 'translating', { locale: participants.german }),
    row('english', 'translating', { locale: participants.english }),
  ]), ['green', 'red', 'red']);
  assert.deepEqual(dots([
    row('german', 'playing', { locale: participants.german }),
    row('english', 'ready', { locale: participants.english }),
  ]), ['green', 'red', 'green']);
  assert.deepEqual(dots([
    row('german', 'ready', { locale: participants.german }),
    row('english', 'ready', { locale: participants.english }),
  ]), ['green', 'green', 'green']);
  assert.deepEqual(dots([
    row('spanish', 'translating', { locale: participants.spanish }),
    row('english', 'translating', { locale: participants.english }),
  ]), ['red', 'green', 'red']);
});

test('keeps listeners independent even when they share a locale', () => {
  const { statuses } = summarizeTranslationStatuses([
    row('first', 'translating'),
    row('second', 'playing'),
    row('third', 'failed'),
    row('fourth', 'ready'),
  ], now);
  assert.equal(getTranslationStatus(statuses, 'first', 'fr-FR'), 'pending');
  assert.equal(getTranslationStatus(statuses, 'second', 'fr-FR'), 'pending');
  assert.equal(getTranslationStatus(statuses, 'third', 'fr-FR'), 'failed');
  assert.equal(getTranslationStatus(statuses, 'fourth', 'fr-FR'), 'ready');
  assert.equal(getTranslationStatus(statuses, 'fifth', 'fr-FR'), 'idle');
});

test('overlapping work stays pending until all active utterances settle or expire', () => {
  const rows = [
    row('listener', 'translating', { expiresAt: at(250) }),
    row('listener', 'ready', { utteranceId: 'utterance-3', updatedAt: at(-50) }),
    row('listener', 'playing', { utteranceId: 'utterance-2', expiresAt: at(300) }),
    row('listener', 'failed', { utteranceId: 'utterance-4', updatedAt: at(-75), expiresAt: at(600) }),
  ];
  const initial = summarizeTranslationStatuses(rows, now);
  assert.equal(initial.nextExpiry, now + 250);
  assert.equal(getTranslationStatus(initial.statuses, 'listener', 'fr-FR'), 'pending');

  const firstExpiry = summarizeTranslationStatuses(rows, now + 250);
  assert.equal(firstExpiry.nextExpiry, now + 300);
  assert.equal(getTranslationStatus(firstExpiry.statuses, 'listener', 'fr-FR'), 'pending');

  const next = summarizeTranslationStatuses(rows, now + 300);
  assert.equal(next.nextExpiry, now + 500);
  assert.equal(getTranslationStatus(next.statuses, 'listener', 'fr-FR'), 'failed');

  const terminalRows = rows.filter(({ state }) => state === 'ready' || state === 'failed');
  const final = summarizeTranslationStatuses(terminalRows, now + 600);
  assert.equal(final.nextExpiry, undefined);
  assert.equal(getTranslationStatus(final.statuses, 'listener', 'fr-FR'), 'idle');
});

test('uses the latest terminal outcome and ignores pending rows for the previous language', () => {
  const { statuses } = summarizeTranslationStatuses([
    row('listener', 'failed', { updatedAt: at(-50), utteranceId: 'utterance-2' }),
    row('listener', 'ready', { updatedAt: at(-100) }),
    row('listener', 'playing', { locale: 'es-ES', utteranceId: 'utterance-3' }),
  ], now);
  assert.equal(getTranslationStatus(statuses, 'listener', 'es-ES'), 'pending');
  assert.equal(getTranslationStatus(statuses, 'listener', ' fr-FR '), 'failed');
  assert.equal(getTranslationStatus(statuses, 'listener', 'en-US'), 'idle');
  assert.equal(getTranslationStatus(statuses, 'listener', null), 'idle');
});

test('a terminal update replaces pending immediately, without a client hold', () => {
  const before = summarizeTranslationStatuses([row('listener', 'playing')], now);
  const after = summarizeTranslationStatuses([row('listener', 'failed')], now + 1);
  assert.equal(getTranslationStatus(before.statuses, 'listener', 'fr-FR'), 'pending');
  assert.equal(getTranslationStatus(after.statuses, 'listener', 'fr-FR'), 'failed');
});
