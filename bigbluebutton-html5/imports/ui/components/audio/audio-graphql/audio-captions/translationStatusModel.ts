// Legacy caption types still used by live captions and TTS, not by the shared indicator.
export const TIMAI_TRANSLATION_PENDING = 'TIMAI_TRANSLATION_PENDING';
export const TIMAI_TRANSLATION_FAILED = 'TIMAI_TRANSLATION_FAILED';
export const TIMAI_TRANSLATION_COMPLETE = 'TIMAI_TRANSLATION_COMPLETE';

export const TIMAI_TRANSLATION_STATUS_TYPES = [
  TIMAI_TRANSLATION_PENDING,
  TIMAI_TRANSLATION_FAILED,
  TIMAI_TRANSLATION_COMPLETE,
];

export type TimAITranslationState = 'pending' | 'failed' | 'ready' | 'idle';

type LocaleStatus = {
  state: Exclude<TimAITranslationState, 'idle'>;
  updatedAt: number;
};

export type TimAITranslationStatusMap = ReadonlyMap<string, ReadonlyMap<string, LocaleStatus>>;

export interface TranslationStatusRow {
  listenerId: string;
  locale: string;
  state: 'translating' | 'playing' | 'ready' | 'failed';
  updatedAt: string;
  expiresAt: string;
  utteranceId: string;
}

export const summarizeTranslationStatuses = (rows: readonly TranslationStatusRow[], now: number) => {
  const statuses = new Map<string, Map<string, LocaleStatus>>();
  let nextExpiry: number | undefined;

  rows.forEach((row) => {
    const expiresAt = Date.parse(row.expiresAt);
    if (!Number.isFinite(expiresAt)) return;
    const active = row.state === 'translating' || row.state === 'playing';
    const timedOut = expiresAt <= now;
    if (timedOut && !active) return;
    if (!timedOut) nextExpiry = Math.min(nextExpiry ?? Infinity, expiresAt);

    const locale = row.locale.trim();
    let listenerStatuses = statuses.get(row.listenerId);
    if (!listenerStatuses) {
      listenerStatuses = new Map();
      statuses.set(row.listenerId, listenerStatuses);
    }

    const previous = listenerStatuses.get(locale);
    if (previous?.state === 'pending') return;

    // Keep timed-out work red until the server replaces or removes it, rather than
    // briefly showing green between the local deadline and the cleanup update.
    const activeState = timedOut ? 'failed' : 'pending';
    const state = row.state === 'ready' || row.state === 'failed' ? row.state : activeState;
    const updatedAt = timedOut ? expiresAt : Date.parse(row.updatedAt);
    if (state === 'pending' || !previous || updatedAt > previous.updatedAt
      || (updatedAt === previous.updatedAt && state === 'ready')) {
      listenerStatuses.set(locale, { state, updatedAt });
    }
  });

  return { statuses, nextExpiry };
};

export const getTranslationStatus = (
  statuses: TimAITranslationStatusMap,
  listenerId: string,
  locale?: string | null,
): TimAITranslationState => {
  const currentLocale = locale?.trim();
  return currentLocale ? statuses.get(listenerId)?.get(currentLocale)?.state ?? 'idle' : 'idle';
};
