import { gql } from '@apollo/client';
import type { Caption } from '../live/queries';
import { TIMAI_TRANSLATION_COMPLETE } from '../translationStatusModel';

export const visibleTimAIUtterances = (
  captions: readonly Pick<Caption, 'captionId' | 'captionType' | 'captionText' | 'locale' | 'userId'>[],
  locale: string,
) => {
  const visible = new Set<string>();
  const suffix = `-${locale}`;
  captions.forEach((caption) => {
    if (caption.locale !== locale || !caption.captionText || !caption.captionId.endsWith(suffix)) return;
    const utteranceId = caption.captionId.slice(0, -suffix.length);
    // The recording transcript and the typed caption can write the same ID.
    // Count either representation while it is on screen.
    if (caption.captionType === TIMAI_TRANSLATION_COMPLETE || (
      caption.captionType === 'AUDIO_TRANSCRIPTION'
      && utteranceId.startsWith(`${caption.userId}-`)
      && /^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/i.test(utteranceId.slice(caption.userId.length + 1))
    )) visible.add(utteranceId);
  });
  return visible;
};

// Retry only the mutation, never the audio. Server-side terminal transitions are idempotent.
// Bound retries so a broken connection doesn't leave an indefinite loop for each utterance.
const reportRetryDelays = [1_000, 2_000, 4_000, 8_000, 15_000, 30_000, 30_000];

export const reportTimAIPlaybackWithRetry = async (
  report: () => Promise<void>,
  isActive: () => boolean,
  wait = (delay: number) => new Promise<void>((resolve) => window.setTimeout(resolve, delay)),
) => {
  for (let attempt = 0; isActive(); attempt += 1) {
    try {
      await report(); // eslint-disable-line no-await-in-loop -- Wait for the result before deciding whether to retry.
      return;
    } catch (error) {
      if (!isActive()) return;
      const delay = reportRetryDelays[attempt];
      if (delay === undefined) throw error;
      await wait(delay); // eslint-disable-line no-await-in-loop -- Apply backoff between attempts.
    }
  }
};

export interface TimAIPlaybackRow {
  utteranceId: string;
  speakerId: string;
  locale: string;
  text: string;
  createdAt: string;
}

export interface TimAIPlaybackData {
  timai_playback: TimAIPlaybackRow[];
}

export const TIMAI_PLAYBACK = gql`
  subscription TimAIPlayback {
    timai_playback {
      utteranceId
      speakerId
      locale
      text
      createdAt
    }
  }
`;

export const SET_TIMAI_PLAYBACK = gql`
  mutation UserSetTimAIPlayback($enabled: Boolean!, $locale: String!) {
    userSetTimAIPlayback(enabled: $enabled, locale: $locale)
  }
`;

// BBB's mutation middleware does not unquote inline GraphQL string arguments.
export const SET_TIMAI_CAPTION_DISPLAY = gql`
  mutation UserSetTimAICaptionDisplay($enabled: Boolean!, $locale: String!, $channel: String!) {
    userSetTimAIPlayback(enabled: $enabled, locale: $locale, channel: $channel)
  }
`;

export const REPORT_TIMAI_PLAYBACK = gql`
  mutation UserReportTimAIPlayback($utteranceId: String!, $outcome: String!) {
    userReportTimAIPlayback(utteranceId: $utteranceId, outcome: $outcome)
  }
`;
