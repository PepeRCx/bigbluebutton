import React, { useEffect, useRef } from 'react';
import { useMutation } from '@apollo/client';
import { Caption, GET_CAPTIONS, getCaptions } from './queries';
import logger from '/imports/startup/client/logger';

import Styled from './styles';
import useAudioCaptionEnable from '/imports/ui/core/local-states/useAudioCaptionEnable';
import useCurrentUser from '/imports/ui/core/hooks/useCurrentUser';
import { splitTranscript } from '../service';
import useDeduplicatedSubscription from '/imports/ui/core/hooks/useDeduplicatedSubscription';
import connectionStatus from '/imports/ui/core/graphql/singletons/connectionStatus';
import {
  TIMAI_TRANSLATION_PENDING,
  TIMAI_TRANSLATION_FAILED,
} from '../translationStatus';
import {
  REPORT_TIMAI_PLAYBACK, SET_TIMAI_CAPTION_DISPLAY, reportTimAIPlaybackWithRetry, visibleTimAIUtterances,
} from '../tts/timaiPlayback';

let captionPreferenceUpdates = Promise.resolve();
const logCaptionReportError = (error: unknown) => {
  logger.error({
    logCode: 'timai_caption_report_error',
    extraInfo: { errorMessage: error instanceof Error ? error.message : String(error) },
  }, 'Failed to report TIM-AI caption display state');
};

const TimAICaptionAcks = ({ locale, captions }: { locale: string; captions?: Caption[] }) => {
  const [setPreference] = useMutation<{ userSetTimAIPlayback: boolean }>(SET_TIMAI_CAPTION_DISPLAY);
  const [report] = useMutation<{ userReportTimAIPlayback: boolean }>(REPORT_TIMAI_PLAYBACK);
  const active = useRef(false);
  const previous = useRef(new Set<string>());

  useEffect(() => {
    active.current = true;
    let current = true;
    let attempted = false;
    const update = (enabled: boolean) => {
      // Serialize across locale changes: an old lease must be disabled before a new one is set.
      captionPreferenceUpdates = captionPreferenceUpdates.then(async () => {
        if (enabled && !current) return;
        if (!enabled && !attempted) return;
        attempted = true;
        const result = await setPreference({ variables: { enabled, locale, channel: 'captions' } });
        if (result.data?.userSetTimAIPlayback !== true) throw new Error('Caption preference was not accepted');
      }).catch(logCaptionReportError);
    };
    const refresh = () => update(true);
    refresh();
    const timer = window.setInterval(refresh, 45000);
    window.addEventListener('online', refresh);
    return () => {
      active.current = false;
      current = false;
      window.clearInterval(timer);
      window.removeEventListener('online', refresh);
      update(false);
    };
  }, [locale, setPreference]);

  useEffect(() => {
    // No snapshot during a connection error is not evidence that a caption expired.
    if (!captions) return;
    const visible = visibleTimAIUtterances(captions, locale);
    const disappeared = [...previous.current].filter((id) => !visible.has(id));
    previous.current = visible;
    disappeared.forEach((utteranceId) => {
      reportTimAIPlaybackWithRetry(async () => {
        const result = await report({ variables: { utteranceId, outcome: 'caption-hidden' } });
        if (result.data?.userReportTimAIPlayback !== true) throw new Error('Caption outcome was not accepted');
      }, () => active.current).catch(logCaptionReportError);
    });
  }, [captions, locale, report]);

  return null;
};

interface AudioCaptionsLiveProps {
  captions: Caption[];
}

const AudioCaptionsLive: React.FC<AudioCaptionsLiveProps> = ({ captions }) => (
  <Styled.Wrapper>
    {captions.map((caption) => {
      const { user, captionText } = caption;
      return (
        <Styled.CaptionWrapper key={caption.captionId}>
          {!user ? null : (
            <Styled.UserAvatarWrapper>
              <Styled.UserAvatar
                avatar={user.avatar}
                color={user.color}
                moderator={user.isModerator}
              >
                {user.avatar ? '' : user.name.slice(0, 2)}
              </Styled.UserAvatar>
            </Styled.UserAvatarWrapper>
          )}
          <Styled.Captions hasContent>{captionText}</Styled.Captions>
          <Styled.VisuallyHidden aria-atomic aria-live="polite">
            {captionText}
          </Styled.VisuallyHidden>
        </Styled.CaptionWrapper>
      );
    })}
  </Styled.Wrapper>
);

const AudioCaptionsLiveContainer: React.FC = () => {
  const {
    data: currentUser,
  } = useCurrentUser((u) => ({
    captionLocale: u.captionLocale,
    userId: u.userId,
  }));
  const [audioCaptionsEnable] = useAudioCaptionEnable();
  const currentUserId = currentUser?.userId ?? '';
  const timAI = window.meetingClientSettings.public.app.audioCaptions.provider === 'tim-ai';
  const locale = timAI ? currentUser?.captionLocale?.trim() : currentUser?.captionLocale;

  const {
    data: AudioCaptionsLiveData,
    loading: AudioCaptionsLiveLoading,
    error: AudioCaptionsLiveError,
  } = useDeduplicatedSubscription<getCaptions>(GET_CAPTIONS, {
    variables: {
      locale: locale ?? 'en-US',
      excludeUserId: currentUserId,
    },
    skip: !audioCaptionsEnable || !locale,
  });

  if (AudioCaptionsLiveError) {
    connectionStatus.setSubscriptionFailed(true);
    logger.error(
      {
        logCode: 'subscription_Failed',
        extraInfo: {
          error: AudioCaptionsLiveError,
        },
      },
      'Subscription failed to load',
    );
  }

  const captions = !AudioCaptionsLiveLoading && !AudioCaptionsLiveError && audioCaptionsEnable
    ? AudioCaptionsLiveData?.caption?.filter((caption) => caption.locale === locale
      && caption.captionType !== TIMAI_TRANSLATION_PENDING
      && caption.captionType !== TIMAI_TRANSLATION_FAILED
      && caption.captionText)
    : undefined;

  return (
    <>
      {timAI && audioCaptionsEnable && currentUserId && locale ? (
        <TimAICaptionAcks key={JSON.stringify([currentUserId, locale])} locale={locale} captions={captions} />
      ) : null}
      {captions && <AudioCaptionsLive captions={captions.flatMap((caption) => splitTranscript(caption))} />}
    </>
  );
};

export default AudioCaptionsLiveContainer;
