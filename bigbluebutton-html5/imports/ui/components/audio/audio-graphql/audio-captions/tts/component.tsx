import React, {
  useEffect, useLayoutEffect, useRef, useState,
} from 'react';
import { useMutation, useSubscription } from '@apollo/client';
import useVoiceTranslationEnable from '/imports/ui/core/local-states/useVoiceTranslationEnable';
import useAudioCaptionEnable from '/imports/ui/core/local-states/useAudioCaptionEnable';
import useTTSVolume from '/imports/ui/core/local-states/useTTSVolume';
import useOriginalSpeakerVolume from '/imports/ui/core/local-states/useOriginalSpeakerVolume';
import useCurrentUser from '/imports/ui/core/hooks/useCurrentUser';
import logger from '/imports/startup/client/logger';
import { Caption, GET_CAPTIONS, getCaptions } from '../live/queries';
import { TIMAI_TRANSLATION_COMPLETE, TIMAI_TRANSLATION_STATUS_TYPES } from '../translationStatusModel';
import {
  speakText,
  speakTimAITranslation,
  clearTTSQueue,
  stopTTSAudio,
  updateOriginalSpeakerVolume,
  usesTimAIPlayback,
  setTTSVolumeValue,
  restoreOriginalSpeakerVolume,
} from './service';
import {
  REPORT_TIMAI_PLAYBACK, SET_TIMAI_PLAYBACK, TIMAI_PLAYBACK, TimAIPlaybackData, reportTimAIPlaybackWithRetry,
} from './timaiPlayback';

const logPlaybackError = (logCode: string, message: string, error: unknown) => {
  logger.error({
    logCode,
    extraInfo: { errorMessage: error instanceof Error ? error.message : String(error) },
  }, message);
};

// Serialize changes even across session remounts. An in-flight enable must settle before
// its disable (and any next enable) so turning off or changing locale cannot leave it active.
let preferenceUpdates = Promise.resolve();
const updatePreferenceInOrder = (update: () => Promise<void>) => {
  preferenceUpdates = preferenceUpdates.then(update).catch((error: unknown) => {
    logPlaybackError('timai_playback_preference_error', 'Failed to update TIM-AI playback preference', error);
  });
};

const isValidLocale = (locale: string) => {
  if (!locale || /^(auto|disabled|browserLanguage)$/i.test(locale)) return false;
  try {
    return Intl.getCanonicalLocales(locale).length === 1;
  } catch {
    return false;
  }
};

const isUntranslatedCaption = (caption: Caption) => (
  !TIMAI_TRANSLATION_STATUS_TYPES.includes(caption.captionType)
  // The TIM-AI publisher also writes translations as AUDIO_TRANSCRIPTION, with
  // `-${locale}` appended to the source ID. The type alone cannot distinguish them.
  && !(caption.captionType === 'AUDIO_TRANSCRIPTION' && caption.captionId.endsWith(`-${caption.locale}`))
);

interface PlaybackSessionProps {
  userId: string;
  locale: string;
  timAI: boolean;
}

// Keyed by listener and locale: no snapshots or queued audio carry across sessions.
const PlaybackSession: React.FC<PlaybackSessionProps> = ({ userId, locale, timAI }) => {
  const [ttsVolume] = useTTSVolume();
  const [originalSpeakerVolume] = useOriginalSpeakerVolume();
  const [registered, setRegistered] = useState(false);
  const active = useRef(false);
  const seenCaptions = useRef(new Set<string>());
  const seenUtterances = useRef(new Set<string>());
  const skipCaptionSnapshot = useRef(true);
  const [setPlayback] = useMutation<{ userSetTimAIPlayback: boolean }>(SET_TIMAI_PLAYBACK);
  const [reportPlayback] = useMutation<{ userReportTimAIPlayback: boolean }>(REPORT_TIMAI_PLAYBACK);

  useLayoutEffect(() => {
    active.current = true;
    return () => {
      active.current = false;
      clearTTSQueue();
      stopTTSAudio();
      restoreOriginalSpeakerVolume();
    };
  }, []);

  useEffect(() => {
    if (!timAI) return undefined;

    let current = true;
    let attempted = false;
    const setPreference = async (enabled: boolean) => {
      const result = await setPlayback({ variables: { enabled, locale } });
      if (result.data?.userSetTimAIPlayback !== true) throw new Error('Preference update was not accepted');
    };

    const refresh = () => updatePreferenceInOrder(async () => {
      if (!current) return;
      attempted = true;
      await setPreference(true);
      if (current) setRegistered(true);
    });
    refresh();
    // A lease prevents a crashed or disconnected tab from opting into audio indefinitely.
    const timer = window.setInterval(refresh, 45_000);
    window.addEventListener('online', refresh);

    return () => {
      current = false;
      window.clearInterval(timer);
      window.removeEventListener('online', refresh);
      updatePreferenceInOrder(async () => {
        if (attempted) await setPreference(false);
      });
    };
  }, [locale, setPlayback, timAI]);

  useLayoutEffect(() => { setTTSVolumeValue(ttsVolume); }, [ttsVolume]);
  useLayoutEffect(() => { updateOriginalSpeakerVolume(originalSpeakerVolume); }, [originalSpeakerVolume]);

  useSubscription<getCaptions>(GET_CAPTIONS, {
    variables: { locale, excludeUserId: userId },
    onData: ({ data }) => {
      const captions = data.data?.caption;
      if (!active.current || !captions || (!timAI && !captions.length)) return;

      const skipSnapshot = skipCaptionSnapshot.current;
      skipCaptionSnapshot.current = false;
      captions.forEach((caption) => {
        if (!caption?.captionId || (timAI && !isUntranslatedCaption(caption))) return;
        if (seenCaptions.current.has(caption.captionId)) return;
        if (skipSnapshot || caption.captionText) seenCaptions.current.add(caption.captionId);
        if (skipSnapshot || !caption.captionText) return;

        speakText(caption.captionText, locale, caption.captionType === TIMAI_TRANSLATION_COMPLETE, caption.userId)
          .catch((error: unknown) => logPlaybackError('tts_speak_error', 'Failed to queue caption speech', error));
      });
    },
  });

  useSubscription<TimAIPlaybackData>(TIMAI_PLAYBACK, {
    skip: !timAI || !registered,
    fetchPolicy: 'no-cache',
    onError: (error) => logPlaybackError('timai_playback_subscription_error', 'TIM-AI playback subscription failed', error),
    onData: ({ data }) => {
      if (!active.current) return;

      // The first snapshot can already contain outstanding work. Process every snapshot,
      // deduplicating by the server-provided utterance ID, not by caption or speaker ID.
      const rows = [...(data.data?.timai_playback ?? [])]
        .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt));
      rows.forEach((row) => {
        if (!row.utteranceId || row.speakerId === userId || row.locale !== locale
          || seenUtterances.current.has(row.utteranceId)) return;
        seenUtterances.current.add(row.utteranceId);

        speakTimAITranslation(row.text, row.locale, row.speakerId).then(async (outcome) => {
          // Cancellation belongs to the old preference; disabling it or the server's
          // bounded timeout will settle unfinished work. Never report cancellation as ended.
          if (!active.current || outcome === 'cancelled') return;
          await reportTimAIPlaybackWithRetry(async () => {
            const result = await reportPlayback({ variables: { utteranceId: row.utteranceId, outcome } });
            if (result.data?.userReportTimAIPlayback !== true) throw new Error('Playback outcome was not accepted');
          }, () => active.current);
        }).catch((error: unknown) => {
          logPlaybackError('timai_playback_report_error', 'Failed to report TIM-AI playback outcome', error);
        });
      });
    },
  });

  return null;
};

const TTSController: React.FC = () => {
  const [voiceTranslationEnabled] = useVoiceTranslationEnable();
  const [audioCaptionsEnabled] = useAudioCaptionEnable();
  const { data: currentUser } = useCurrentUser((u) => ({ captionLocale: u.captionLocale, userId: u.userId }));
  const timAI = usesTimAIPlayback();
  const userId = currentUser?.userId ?? '';
  const locale = timAI ? currentUser?.captionLocale?.trim() ?? '' : currentUser?.captionLocale ?? 'en-US';

  if (!voiceTranslationEnabled || !audioCaptionsEnabled || !locale
    || (timAI && (!userId || !isValidLocale(locale)))) return null;

  const sessionKey = JSON.stringify([userId, locale, timAI]);
  return <PlaybackSession key={sessionKey} userId={userId} locale={locale} timAI={timAI} />;
};

export default TTSController;
