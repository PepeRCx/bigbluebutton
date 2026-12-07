import { PoolClient } from 'pg';
import { TRANSLATION_PROVIDER } from '../config';
import { getPostgresPool } from '../imports/postgres';
import { ValidationError } from '../types/ValidationError';
import { getSupportedLocales, getTimAITranslateLanguageCode } from './timaiTranslator';

const TERMINAL_TTL = "interval '30 seconds'";
const PLAYBACK_TTL = "interval '2 minutes'";

// v_user already filters users who have left, expired, or never joined; exclude
// disconnected users during the grace period before they expire as well.
const eligibleListeners = `
    FROM v_user listener
    WHERE listener."meetingId" = $1 AND listener."userId" <> $2
      AND listener.disconnected IS NOT TRUE
      AND btrim(listener."captionLocale") = ANY($3::text[])`;

export function getTimAITargetLocales(sourceLocale: string, supportedLocales: string[]): string[] {
  const source = getTimAITranslateLanguageCode(sourceLocale);
  if (!source) return [];
  return supportedLocales.filter((locale) => {
    const target = getTimAITranslateLanguageCode(locale);
    return target && target !== source;
  });
}

export async function readTranslationTargets(meetingId: string, speakerId: string, targetLocales: string[]) {
  if (!targetLocales.length) return [];
  const { rows } = await getPostgresPool().query<{ locale: string }>(`
    SELECT DISTINCT btrim(listener."captionLocale") AS locale ${eligibleListeners}`,
  [meetingId, speakerId, targetLocales]);
  return rows.map(({ locale }) => locale);
}

export async function beginTranslationWork(
  meetingId: string, speakerId: string, utteranceId: string, targetLocales: string[],
): Promise<string[]> {
  if (!targetLocales.length) return [];
  const { rows } = await getPostgresPool().query<{ locale: string }>(`
    INSERT INTO timai_translation_work (
      "meetingId", "listenerId", "utteranceId", "speakerId", locale, state, "expiresAt"
    )
    SELECT $1::varchar, listener."userId", $4::text, $2::varchar, btrim(listener."captionLocale"), 'translating',
           now() + interval '40 seconds'
    ${eligibleListeners}
    ON CONFLICT DO NOTHING
    RETURNING locale`, [meetingId, speakerId, targetLocales, utteranceId]);
  return [...new Set(rows.map(({ locale }) => locale))];
}

// Serialize preference changes with the transition to playback. A disable cannot
// otherwise miss a translation that read the old preference but has not committed yet.
async function withPreferenceLock(meetingId: string, fn: (db: PoolClient) => Promise<void>) {
  const db = await getPostgresPool().connect();
  try {
    await db.query('BEGIN');
    await db.query("SELECT pg_advisory_xact_lock(hashtext('timai-playback'), hashtext($1))", [meetingId]);
    await fn(db);
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  } finally {
    db.release();
  }
}

export async function settleTranslationWork(
  meetingId: string, speakerId: string, utteranceId: string, locale: string, text?: string,
) {
  await withPreferenceLock(meetingId, async (db) => {
    await db.query(`
      WITH listeners AS (
        SELECT w."listenerId", $5::text IS NOT NULL AND w."expiresAt" > now() AS succeeded,
          EXISTS (
            SELECT 1 FROM v_user listener
            WHERE listener."meetingId" = w."meetingId" AND listener."userId" = w."listenerId"
              AND listener.disconnected IS NOT TRUE AND btrim(listener."captionLocale") = w.locale
          ) AS eligible,
          COALESCE(p.locale = w.locale AND p."expiresAt" > now(), false) AS audio,
          COALESCE(p."captionLocale" = w.locale AND p."captionExpiresAt" > now(), false) AS captions
        FROM timai_translation_work w
        LEFT JOIN timai_playback_preference p ON p."meetingId" = w."meetingId" AND p."userId" = w."listenerId"
        WHERE w."meetingId" = $1 AND w."speakerId" = $2 AND w."utteranceId" = $3
          AND w.locale = $4 AND w.state = 'translating'
      ), outcomes AS (
        SELECT "listenerId", succeeded, succeeded AND eligible AND audio AS playing,
          succeeded AND eligible AND captions AS "captionPending"
        FROM listeners
      )
      UPDATE timai_translation_work w SET
        state = CASE WHEN NOT o.succeeded THEN 'failed' WHEN o.playing THEN 'playing' ELSE 'ready' END,
        text = CASE WHEN o.playing THEN $5 ELSE NULL END, "captionPending" = o."captionPending",
        "updatedAt" = now(), "expiresAt" = now() + CASE WHEN o.playing OR o."captionPending"
          THEN ${PLAYBACK_TTL} ELSE ${TERMINAL_TTL} END
      FROM outcomes o WHERE w."meetingId" = $1 AND w."utteranceId" = $3
        AND w."listenerId" = o."listenerId" AND w."speakerId" = $2 AND w.locale = $4
        AND w.state = 'translating'`,
    [meetingId, speakerId, utteranceId, locale, text?.trim() || null]);
  });
}

export async function handleTimAIPlaybackAction(
  actionName: string, session: Record<string, unknown>, input: Record<string, unknown>,
): Promise<boolean> {
  if (actionName !== 'userSetTimAIPlayback' && actionName !== 'userReportTimAIPlayback') return false;
  const meetingId = session['x-hasura-meetingid'];
  const userId = session['x-hasura-userid'];
  if (TRANSLATION_PROVIDER !== 'tim-ai' || typeof meetingId !== 'string' || !meetingId
    || typeof userId !== 'string' || !userId) {
    throw new ValidationError('TIM-AI playback is unavailable for this session', 403);
  }

  if (actionName === 'userSetTimAIPlayback') {
    const { enabled, locale, channel } = input;
    if (typeof enabled !== 'boolean' || typeof locale !== 'string'
      || (channel != null && channel !== 'captions')
      || (enabled && !getSupportedLocales().includes(locale))) {
      throw new ValidationError('Invalid playback preference', 400);
    }
    const captions = channel === 'captions';
    await withPreferenceLock(meetingId, async (db) => {
      if (enabled) {
        await db.query(captions ? `
          INSERT INTO timai_playback_preference ("meetingId", "userId", locale, "expiresAt",
            "captionLocale", "captionExpiresAt")
          SELECT $1::varchar, $2::varchar, $3::text, '-infinity'::timestamptz, $3::text, now() + ${PLAYBACK_TTL}
          FROM v_user WHERE "meetingId" = $1 AND "userId" = $2
          ON CONFLICT ("meetingId", "userId") DO UPDATE SET
            "captionLocale" = EXCLUDED."captionLocale", "captionExpiresAt" = EXCLUDED."captionExpiresAt"` : `
          INSERT INTO timai_playback_preference ("meetingId", "userId", locale, "expiresAt")
          SELECT $1::varchar, $2::varchar, $3::text, now() + ${PLAYBACK_TTL}
          FROM v_user WHERE "meetingId" = $1 AND "userId" = $2
          ON CONFLICT ("meetingId", "userId") DO UPDATE
            SET locale = EXCLUDED.locale, "expiresAt" = EXCLUDED."expiresAt"`, [meetingId, userId, locale]);
      } else {
        await db.query(`UPDATE timai_playback_preference SET ${captions
          ? '"captionLocale" = NULL, "captionExpiresAt" = NULL'
          : '"expiresAt" = \'-infinity\''}
          WHERE "meetingId" = $1 AND "userId" = $2`, [meetingId, userId]);
        await db.query(`DELETE FROM timai_playback_preference WHERE "meetingId" = $1 AND "userId" = $2
          AND "expiresAt" <= now() AND ("captionExpiresAt" IS NULL OR "captionExpiresAt" <= now())`,
        [meetingId, userId]);
      }
      // Only retire work for this channel. The other gate keeps its original deadline.
      await db.query(`UPDATE timai_translation_work SET ${captions ? '"captionPending" = false' : "state = 'ready', text = NULL"},
        "updatedAt" = now(), "expiresAt" = CASE WHEN ${captions ? "state = 'playing'" : '"captionPending"'}
          THEN "expiresAt" ELSE now() + ${TERMINAL_TTL} END
        WHERE "meetingId" = $1 AND "listenerId" = $2 AND ${captions ? '"captionPending"' : "state = 'playing'"}
          AND "expiresAt" > now() AND (NOT $3::boolean OR locale <> $4)`, [meetingId, userId, enabled, locale]);
    });
  } else {
    const { utteranceId, outcome } = input;
    if (typeof utteranceId !== 'string' || !utteranceId || utteranceId.length > 100
      || (outcome !== 'ended' && outcome !== 'failed' && outcome !== 'caption-hidden')) {
      throw new ValidationError('Invalid playback outcome', 400);
    }
    // Only the authenticated listener can settle their own outstanding playback.
    // Unknown/already settled work is a successful no-op; let DB errors propagate for retry.
    const key = [meetingId, userId, utteranceId];
    if (outcome === 'caption-hidden') {
      await getPostgresPool().query(`UPDATE timai_translation_work SET "captionPending" = false,
        "updatedAt" = now(), "expiresAt" = CASE WHEN state = 'playing'
          THEN "expiresAt" ELSE now() + ${TERMINAL_TTL} END
        WHERE "meetingId" = $1 AND "listenerId" = $2 AND "utteranceId" = $3
          AND "captionPending" AND "expiresAt" > now()`, key);
    } else {
      await getPostgresPool().query(`UPDATE timai_translation_work SET state = $4, text = NULL,
        "updatedAt" = now(), "expiresAt" = CASE WHEN "captionPending"
          THEN "expiresAt" ELSE now() + ${TERMINAL_TTL} END
        WHERE "meetingId" = $1 AND "listenerId" = $2 AND "utteranceId" = $3
          AND state = 'playing' AND "expiresAt" > now()`,
      [...key, outcome === 'ended' ? 'ready' : 'failed']);
    }
  }
  return true;
}

export async function cleanupExpiredTranslationWork() {
  const db = getPostgresPool();
  await db.query(`UPDATE timai_translation_work SET state = 'failed', text = NULL, "captionPending" = false,
    "updatedAt" = now(), "expiresAt" = now() + ${TERMINAL_TTL}
    WHERE "expiresAt" <= now() AND (state IN ('translating', 'playing') OR "captionPending")`);
  await db.query(`DELETE FROM timai_translation_work
    WHERE "expiresAt" <= now() AND state IN ('ready', 'failed') AND NOT "captionPending"`);
  await db.query(`DELETE FROM timai_playback_preference
    WHERE "expiresAt" <= now() AND ("captionExpiresAt" IS NULL OR "captionExpiresAt" <= now())`);
}

export function startTranslationWorkCleanup() {
  if (TRANSLATION_PROVIDER !== 'tim-ai') return;
  let running = false;
  const timer = setInterval(async () => {
    if (running) return;
    running = true;
    try {
      await cleanupExpiredTranslationWork();
    } catch (error) {
      console.error('[TimAI] Failed to expire translation work:', error);
    } finally {
      running = false;
    }
  }, 5000);
  timer.unref();
}
