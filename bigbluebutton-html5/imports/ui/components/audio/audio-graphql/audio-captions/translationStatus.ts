import {
  createContext,
  createElement,
  type ReactNode,
  useContext,
  useEffect,
  useReducer,
} from 'react';
import { gql } from '@apollo/client';
import { defineMessages } from 'react-intl';
import useDeduplicatedSubscription from '/imports/ui/core/hooks/useDeduplicatedSubscription';
import {
  getTranslationStatus,
  summarizeTranslationStatuses,
  type TimAITranslationStatusMap,
  type TranslationStatusRow,
} from './translationStatusModel';

export {
  TIMAI_TRANSLATION_PENDING,
  TIMAI_TRANSLATION_FAILED,
  TIMAI_TRANSLATION_COMPLETE,
} from './translationStatusModel';

interface TimAITranslationStatuses {
  timai_translation_status: TranslationStatusRow[];
}

// Hasura scopes the snapshot to the meeting. Rely on server-side pruning rather than a
// global row limit, which could drop an active listener or an overlapping utterance.
const GET_TIMAI_TRANSLATION_STATUSES = gql`
  subscription getTimAITranslationStatuses {
    timai_translation_status(order_by: [{listenerId: asc}, {utteranceId: asc}]) {
      listenerId
      locale
      state
      updatedAt
      expiresAt
      utteranceId
    }
  }
`;

const TimAITranslationStatusContext = createContext<TimAITranslationStatusMap | null>(null);

export const translationStatusMessages = defineMessages({
  pending: {
    id: 'app.audio.captions.translation.inProgress',
    defaultMessage: 'Translation in progress',
  },
  failed: {
    id: 'app.audio.captions.translation.failed',
    defaultMessage: 'Translation failed',
  },
  ready: {
    id: 'app.audio.captions.translation.ready',
    defaultMessage: 'Translation ready',
  },
  idle: {
    id: 'app.audio.captions.translation.idle',
    defaultMessage: 'No translation pending',
  },
});

export const useTimAITranslationStatus = (participantId: string, locale?: string | null) => {
  const statuses = useContext(TimAITranslationStatusContext);
  return statuses ? getTranslationStatus(statuses, participantId, locale) : undefined;
};

export const TimAITranslationStatusProvider = ({ children }: { children: ReactNode }) => {
  // Use meeting configuration, not a viewer's local transcription or playback preferences.
  const enabled = window.meetingClientSettings.public.app.audioCaptions.provider === 'tim-ai';
  const { data, error } = useDeduplicatedSubscription<TimAITranslationStatuses>(
    GET_TIMAI_TRANSLATION_STATUSES,
    { skip: !enabled },
  );
  const [, refreshExpiry] = useReducer((revision: number) => revision + 1, 0);
  // An empty server snapshot means idle. A missing snapshot does not.
  const rows = enabled && !error ? data?.timai_translation_status : undefined;
  const snapshot = rows ? summarizeTranslationStatuses(rows, Date.now()) : undefined;
  const nextExpiry = snapshot?.nextExpiry;

  useEffect(() => {
    if (nextExpiry === undefined) return undefined;

    const timeout = window.setTimeout(refreshExpiry, Math.max(1, nextExpiry - Date.now()));
    return () => window.clearTimeout(timeout);
  }, [nextExpiry]);

  return createElement(TimAITranslationStatusContext.Provider, { value: snapshot?.statuses ?? null }, children);
};
