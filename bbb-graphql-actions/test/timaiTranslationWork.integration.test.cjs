// From bbb-graphql-actions (requires pg_virtualenv and the PostgreSQL schema extensions):
// env -u PGPORT -u PGHOSTADDR -u PGSERVICE -u PGOPTIONS pg_virtualenv -v 14 node --require ts-node/register --test test/timaiTranslationWork.integration.test.cjs
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { resolve } = require('node:path');
const { test } = require('node:test');
const { Pool } = require('pg');

const env = process.env;
const clusterRoot = env.PG_CLUSTER_CONF_ROOT;

test('TIM-AI translation work and playback lifecycle in PostgreSQL', {
  skip: clusterRoot ? false : 'Run inside pg_virtualenv; see the command at the top of this file',
}, async (t) => {
  // Refuse to load schema or fixtures until the server is verified as disposable.
  assert.match(clusterRoot, /^\/tmp\/pg_virtualenv\.[^/]+\/postgresql$/);
  const { PGVERSION: version, PGPORT: port, PGUSER: user, PGPASSWORD: password } = env;
  assert.match(version, /^\d+$/);
  assert.match(port, /^\d+$/);
  assert.ok(user && password);
  assert.ok(!env.PGHOSTADDR, 'Unset PGHOSTADDR to prevent psql from overriding the Unix socket');
  const host = execFileSync('pg_conftool', ['-s', version, 'regress', 'show', 'unix_socket_directories'], {
    encoding: 'utf8',
  }).trim();
  assert.ok(host.startsWith('/'), 'Expected a PostgreSQL Unix socket directory');
  const database = 'timai_work_integration';
  const bootstrap = new Pool({ host, port: Number(port), user, password, database: 'postgres', connectionTimeoutMillis: 3000 });
  try {
    const { rows: [server] } = await bootstrap.query(`
      SELECT current_setting('data_directory') AS directory, inet_server_addr() IS NULL AS unix_socket`);
    assert.deepEqual(server, { directory: resolve(clusterRoot, '../data', version, 'regress'), unix_socket: true });
    await bootstrap.query('CREATE DATABASE timai_work_integration');
  } finally {
    await bootstrap.end();
  }
  execFileSync('psql', [
    '-X', '-q', '-v', 'ON_ERROR_STOP=1', '-h', host, '-p', port, '-U', user, '-d', database,
    '-f', resolve(__dirname, '../../bbb-graphql-server/bbb_schema.sql'),
  ]);

  Object.assign(env, {
    BBB_GRAPHQL_DB_HOST: host,
    BBB_GRAPHQL_DB_PORT: port,
    BBB_GRAPHQL_DB_USER: user,
    BBB_GRAPHQL_DB_PASSWORD: password,
    BBB_GRAPHQL_DB_NAME: database,
    BBB_PROPERTIES_FILE: '/dev/null',
    TRANSLATION_PROVIDER: 'tim-ai',
  });
  const { getPostgresPool } = require('../src/imports/postgres');
  const { beginTranslationWork, settleTranslationWork, readTranslationTargets, getTimAITargetLocales,
    handleTimAIPlaybackAction, cleanupExpiredTranslationWork } = require('../src/services/timaiTranslationWork');
  const pool = getPostgresPool();
  t.after(() => pool.end());

  // The disposable DB uses the production caption columns and shared-status view.
  await pool.query(`
    INSERT INTO meeting ("meetingId") VALUES ('meeting'), ('other-meeting');
    INSERT INTO "user" ("meetingId", "userId", "captionLocale", joined, "loggedOut") VALUES
      ('meeting', 'speaker', 'de-DE', true, false),
      ('meeting', 'audio', ' es-ES ', true, false),
      ('meeting', 'captions', 'es-ES', true, false),
      ('meeting', 'different-locale', 'fr-FR', true, false),
      ('meeting', 'not-joined', 'es-ES', false, false),
      ('meeting', 'logged-out', 'es-ES', true, true),
      ('other-meeting', 'elsewhere', 'es-ES', true, false);
    INSERT INTO "user" ("meetingId", "userId", "captionLocale", joined, "loggedOut", disconnected) VALUES
      ('meeting', 'disconnected', 'es-ES', true, false, true)`);

  const act = (name, userId, input, meetingId = 'meeting') => handleTimAIPlaybackAction(name, {
    'x-hasura-meetingid': meetingId,
    'x-hasura-userid': userId,
  }, input);
  const setPlayback = (enabled) => act('userSetTimAIPlayback', 'audio', { enabled, locale: 'es-ES' });
  const report = (userId, utteranceId, outcome = 'ended', meetingId) =>
    act('userReportTimAIPlayback', userId, { utteranceId, outcome }, meetingId);
  const begin = (utteranceId) => beginTranslationWork('meeting', 'speaker', utteranceId, ['es-ES']);
  const settle = (utteranceId) => settleTranslationWork('meeting', 'speaker', utteranceId, 'es-ES', ' Hola ');
  const rows = async (sql, params) => (await pool.query(sql, params)).rows;
  const work = (utteranceId) => rows(`
    SELECT "meetingId", "speakerId", "listenerId", locale, state, text
    FROM timai_translation_work WHERE "utteranceId" = $1 ORDER BY "listenerId"`, [utteranceId]);
  const playback = () => rows('SELECT "listenerId", "utteranceId", text FROM v_timai_playback');
  const item = (listenerId, state, text = null) => ({ meetingId: 'meeting', speakerId: 'speaker', listenerId, locale: 'es-ES', state, text });
  const translating = [item('audio', 'translating'), item('captions', 'translating')];
  const playing = [item('audio', 'playing', 'Hola'), item('captions', 'ready')];
  const ready = [item('audio', 'ready'), item('captions', 'ready')];

  assert.equal(await setPlayback(true), true);
  assert.deepEqual(await rows(`
    SELECT "userId", locale,
      "expiresAt" > now() AND "expiresAt" <= now() + interval '2 minutes' AS leased
    FROM timai_playback_preference`), [{ userId: 'audio', locale: 'es-ES', leased: true }]);

  assert.deepEqual(await begin('first'), ['es-ES'], 'one target locale for both listeners');
  assert.deepEqual(await work('first'), translating, 'snapshot excludes the speaker and other ineligible users');
  assert.deepEqual(await begin('first'), [], 'repeating begin creates no new work');
  await settle('first');
  assert.deepEqual(await work('first'), playing);
  assert.deepEqual(await playback(), [{ listenerId: 'audio', utteranceId: 'first', text: 'Hola' }]);

  assert.equal(await report('captions', 'first'), true);
  assert.equal(await report('audio', 'first', 'ended', 'other-meeting'), true);
  assert.equal(await report('audio', 'unknown-utterance'), true);
  assert.deepEqual(await work('first'), playing, 'wrong listener, meeting, or utterance cannot settle playback');
  assert.equal(await report('audio', 'first'), true);
  assert.deepEqual(await work('first'), ready, 'the owner can settle playback and clear its text');
  assert.deepEqual(await playback(), []);
  await begin('retry');
  await settle('retry');
  const firstTerminal = await rows(`SELECT * FROM timai_translation_work WHERE "utteranceId" = 'first'`);
  assert.equal(await report('audio', 'first'), true);
  assert.equal(await report('audio', 'first', 'failed'), true);
  assert.deepEqual(await rows(`SELECT * FROM timai_translation_work WHERE "utteranceId" = 'first'`), firstTerminal,
    'replayed and conflicting acknowledgments do not rewrite terminal state or timestamps');
  assert.deepEqual(await work('retry'), playing, 'an older ack cannot settle a newer utterance');
  const query = t.mock.method(pool, 'query', async () => { throw new Error('temporary database failure'); });
  try {
    await assert.rejects(report('audio', 'retry', 'failed'), /temporary database failure/);
  } finally {
    query.mock.restore();
  }
  assert.deepEqual(await work('retry'), playing);
  assert.equal(await report('audio', 'retry', 'failed'), true);
  assert.equal(await report('audio', 'retry'), true);
  assert.deepEqual(await work('retry'), [item('audio', 'failed'), item('captions', 'ready')]);

  assert.deepEqual(await begin('disable'), ['es-ES']);
  await settle('disable');
  assert.deepEqual(await work('disable'), playing);
  assert.equal(await setPlayback(false), true);
  assert.deepEqual(await work('disable'), ready, 'disabling also settles active playback');
  assert.deepEqual(await rows('SELECT * FROM timai_playback_preference'), []);
  assert.deepEqual(await playback(), []);

  assert.equal(await setPlayback(true), true);
  assert.deepEqual(await begin('disconnect'), ['es-ES']);
  await pool.query(`UPDATE "user" SET disconnected = true WHERE "meetingId" = 'meeting' AND "userId" = 'audio'`);
  await settle('disconnect');
  assert.deepEqual(await work('disconnect'), ready, 'a listener who disconnects while translating gets no playback');
  await pool.query(`UPDATE "user" SET disconnected = false WHERE "meetingId" = 'meeting' AND "userId" = 'audio'`);
  const expiry = await pool.query(`UPDATE timai_playback_preference SET "expiresAt" = now() - interval '1 second'`);
  assert.equal(expiry.rowCount, 1);
  assert.deepEqual(await begin('expired'), ['es-ES']);
  await settle('expired');
  assert.deepEqual(await work('expired'), ready, 'an expired lease does not enable playback');
  assert.deepEqual(await playback(), []);

  const preference = (enabled, channel, locale = 'es-ES', userId = 'audio') =>
    act('userSetTimAIPlayback', userId, { enabled, locale, channel });
  const active = async (utteranceId, userId = 'audio') => (await rows(`
    SELECT w.state, w.text, w."captionPending", w."expiresAt"::text AS deadline,
      w."expiresAt" > now() AND w."expiresAt" <= now() + interval '30 seconds' AS terminal,
      s.state AS shared
    FROM timai_translation_work w JOIN v_timai_translation_status s
      USING ("meetingId", "listenerId", "utteranceId")
    WHERE w."meetingId" = 'meeting' AND w."listenerId" = $1 AND w."utteranceId" = $2`,
  [userId, utteranceId]))[0];
  const assertGate = async (id, state, captionPending, userId) => {
    const row = await active(id, userId);
    const pending = state === 'playing' || captionPending;
    assert.equal(row.state, state);
    assert.equal(row.text, state === 'playing' ? 'Hola' : null);
    assert.equal(row.captionPending, captionPending);
    assert.equal(row.shared, pending ? 'playing' : state);
    assert.equal(row.terminal, !pending);
    return row.deadline;
  };
  const createWork = async (id) => { await begin(id); await settle(id); };

  await preference(true, 'captions', 'es-ES', 'captions');
  assert.deepEqual(await rows(`SELECT "captionLocale", "expiresAt" = '-infinity'::timestamptz AS "noAudio",
      "captionExpiresAt" > now() AND "captionExpiresAt" <= now() + interval '2 minutes' AS leased
    FROM timai_playback_preference WHERE "userId" = 'captions'`),
  [{ captionLocale: 'es-ES', noAudio: true, leased: true }]);
  await cleanupExpiredTranslationWork();
  await begin('captions-only');
  await report('captions', 'captions-only', 'caption-hidden');
  assert.equal((await active('captions-only', 'captions')).state, 'translating');
  await settle('captions-only');
  const captionDeadline = await assertGate('captions-only', 'ready', true, 'captions');
  assert.deepEqual(await playback(), [], 'captions-only work never enters the audio queue');
  await report('captions', 'captions-only');
  await report('audio', 'captions-only', 'caption-hidden');
  await report('captions', 'captions-only', 'caption-hidden', 'other-meeting');
  await report('captions', 'unknown', 'caption-hidden');
  assert.equal(await assertGate('captions-only', 'ready', true, 'captions'), captionDeadline);
  await report('captions', 'captions-only', 'caption-hidden');
  await assertGate('captions-only', 'ready', false, 'captions');
  const captionTerminal = await active('captions-only', 'captions');
  await report('captions', 'captions-only', 'caption-hidden');
  assert.deepEqual(await active('captions-only', 'captions'), captionTerminal);

  await preference(true, 'captions');
  await setPlayback(true);
  for (const [id, outcomes, intermediate] of [
    ['captions-first', ['caption-hidden', 'ended'], ['playing', false]],
    ['audio-first', ['ended', 'caption-hidden'], ['ready', true]],
    ['audio-failed', ['failed', 'caption-hidden'], ['failed', true]],
  ]) {
    await createWork(id);
    const deadline = await assertGate(id, 'playing', true);
    await report('audio', id, outcomes[0]);
    assert.equal(await assertGate(id, ...intermediate), deadline);
    await report('audio', id, outcomes[1]);
    await assertGate(id, id === 'audio-failed' ? 'failed' : 'ready', false);
  }
  await createWork('simultaneous');
  await Promise.all([report('audio', 'simultaneous'), report('audio', 'simultaneous', 'caption-hidden')]);
  await assertGate('simultaneous', 'ready', false);

  for (const enabled of [true, false]) {
    const id = enabled ? 'switch-captions' : 'disable-captions';
    await createWork(id);
    const deadline = await assertGate(id, 'playing', true);
    await preference(enabled, 'captions', 'de-DE');
    assert.equal(await assertGate(id, 'playing', false), deadline);
    await report('audio', id);
    await assertGate(id, 'ready', false);
    await createWork(`${id}-new`);
    await assertGate(`${id}-new`, 'playing', false);
    await report('audio', `${id}-new`);
    await preference(true, 'captions');
  }
  for (const enabled of [true, false]) {
    const id = enabled ? 'switch-audio' : 'disable-audio';
    await createWork(id);
    const deadline = await assertGate(id, 'playing', true);
    await preference(enabled, undefined, 'de-DE');
    assert.equal(await assertGate(id, 'ready', true), deadline);
    await report('audio', id, 'caption-hidden');
    await assertGate(id, 'ready', false);
    await createWork(`${id}-new`);
    await assertGate(`${id}-new`, 'ready', true);
    await report('audio', `${id}-new`, 'caption-hidden');
    await setPlayback(true);
  }

  await begin('translation-failed');
  await settleTranslationWork('meeting', 'speaker', 'translation-failed', 'es-ES', '   ');
  await assertGate('translation-failed', 'failed', false);
  await assertGate('translation-failed', 'failed', false, 'captions');
  await createWork('stale-work');
  await begin('stale-translation');
  await pool.query(`UPDATE timai_translation_work SET "expiresAt" = now() - interval '1 second'
    WHERE "utteranceId" IN ('stale-work', 'stale-translation')`);
  await report('captions', 'stale-work', 'caption-hidden');
  await cleanupExpiredTranslationWork();
  for (const id of ['stale-work', 'stale-translation']) {
    await assertGate(id, 'failed', false);
    await assertGate(id, 'failed', false, 'captions');
    await settle(id);
    await assertGate(id, 'failed', false, 'captions');
  }
  await pool.query(`UPDATE timai_translation_work SET "expiresAt" = now() - interval '1 second'
    WHERE "utteranceId" IN ('stale-work', 'stale-translation')`);
  await pool.query(`UPDATE timai_playback_preference SET "captionExpiresAt" = now() - interval '1 second'`);
  await cleanupExpiredTranslationWork();
  assert.deepEqual(await work('stale-work'), []);
  assert.deepEqual(await work('stale-translation'), []);
  assert.deepEqual(await rows(`SELECT "userId" FROM timai_playback_preference`), [{ userId: 'audio' }]);
  await createWork('expired-captions');
  await assertGate('expired-captions', 'playing', false);
  await assertGate('expired-captions', 'ready', false, 'captions');

  await pool.query(`
    INSERT INTO meeting ("meetingId") VALUES ('phases');
    INSERT INTO "user" ("meetingId", "userId", "captionLocale", joined, "loggedOut") VALUES
      ('phases', 'spanish', 'es-ES', true, false), ('phases', 'german', 'de-DE', true, false),
      ('phases', 'english', 'en-US', true, false), ('phases', 'same-source', 'es-ES', true, false)`);
  const locales = { spanish: 'es-ES', german: 'de-DE', english: 'en-US' };
  for (const [speaker, sourceLocale] of Object.entries(locales)) {
    // The microphone locale can differ from the speaker's caption preference.
    await pool.query(`UPDATE "user" SET "captionLocale" = CASE "userId"
      WHEN 'spanish' THEN 'es-ES' WHEN 'german' THEN 'de-DE' ELSE 'en-US' END
      WHERE "meetingId" = 'phases' AND "userId" <> 'same-source'`);
    const targets = Object.entries(locales).filter(([id]) => id !== speaker);
    await pool.query(`UPDATE "user" SET "captionLocale" = $1 WHERE "meetingId" = 'phases' AND "userId" = $2`,
      [targets[0][1], speaker]);
    await pool.query(`UPDATE "user" SET "captionLocale" = $1 WHERE "meetingId" = 'phases' AND "userId" = 'same-source'`,
      [sourceLocale]);
    const candidates = getTimAITargetLocales(sourceLocale, [...Object.values(locales), 'unsupported']);
    assert.deepEqual((await readTranslationTargets('phases', speaker, candidates)).sort(), [...candidates].sort());
    const utteranceId = `phase-${speaker}`;
    await Promise.all(targets.map(([id, locale]) => act('userSetTimAIPlayback', id, { enabled: true, locale }, 'phases')));
    await beginTranslationWork('phases', speaker, utteranceId, candidates);
    const phaseState = async () => Object.fromEntries((await work(utteranceId)).map((row) => [row.listenerId, row.state]));
    const [[first, fast], [second, slow]] = targets;
    assert.deepEqual(await phaseState(), { [first]: 'translating', [second]: 'translating' });
    assert.equal(await report(first, utteranceId, 'ended', 'phases'), true, 'an early ack is a no-op');
    await settleTranslationWork('phases', speaker, utteranceId, fast, 'translated');
    assert.deepEqual(await phaseState(), { [first]: 'playing', [second]: 'translating' });
    await settleTranslationWork('phases', speaker, utteranceId, slow, 'translated');
    assert.deepEqual(await phaseState(), { [first]: 'playing', [second]: 'playing' });
    assert.equal(await report(first, utteranceId, 'ended', 'phases'), true);
    assert.deepEqual(await phaseState(), { [first]: 'ready', [second]: 'playing' });
    assert.equal(await report(second, utteranceId, 'ended', 'phases'), true);
    assert.deepEqual(await phaseState(), { [first]: 'ready', [second]: 'ready' });
  }
});
