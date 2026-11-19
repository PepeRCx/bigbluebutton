import {
  createContext,
  useEffect,
  useRef,
  useState,
} from 'react';
import useAudioCaptionEnable from '/imports/ui/core/local-states/useAudioCaptionEnable';
import useCurrentUser from '/imports/ui/core/hooks/useCurrentUser';
import useDeduplicatedSubscription from '/imports/ui/core/hooks/useDeduplicatedSubscription';
import { GET_CAPTIONS, getCaptions } from './live/queries';
import AudioCaptionsService from './service';

export const TIMAI_TRANSLATION_PENDING = 'TIMAI_TRANSLATION_PENDING';
export const TIMAI_TRANSLATION_FAILED = 'TIMAI_TRANSLATION_FAILED';
export const TIMAI_TRANSLATION_COMPLETE = 'TIMAI_TRANSLATION_COMPLETE';

export type TimAITranslationState = 'pending' | 'ready' | 'completed';
export type TimAITranslationStatusMap = Map<string, TimAITranslationState>;

export const TimAITranslationStatusContext = createContext<TimAITranslationStatusMap>(new Map());

const COMPLETION_INDICATOR_MS = 1000;

const useTimAITranslationStatuses = (): TimAITranslationStatusMap => {
  const [audioCaptionsEnabled] = useAudioCaptionEnable();
  const { data: currentUser } = useCurrentUser((user) => ({
    captionLocale: user.captionLocale,
    userId: user.userId,
  }));
  const currentUserId = currentUser?.userId ?? '';
  const isTimAIProvider = AudioCaptionsService.isTimAi();
  const visibleCompletedCaptionsRef = useRef<Map<string, string>>(new Map());
  const previousLocaleRef = useRef(currentUser?.captionLocale);
  const completionTimersRef = useRef<Map<string, number>>(new Map());
  const [completedUserIds, setCompletedUserIds] = useState<Set<string>>(new Set());
  const [playingUserId, setPlayingUserId] = useState<string | null>(null);

  const { data } = useDeduplicatedSubscription<getCaptions>(GET_CAPTIONS, {
    variables: {
      locale: currentUser?.captionLocale ?? 'en-US',
      excludeUserId: currentUserId,
    },
    skip: !isTimAIProvider || !audioCaptionsEnabled || !currentUser?.captionLocale || !currentUserId,
  });

  useEffect(() => {
    const onPlaybackStateChange = (event: Event) => {
      if (event instanceof CustomEvent) {
        setPlayingUserId(event.detail?.isPlaying ? event.detail?.userId ?? null : null);
      }
    };
    window.addEventListener('timaiTranslationPlaybackStateChanged', onPlaybackStateChange);
    return () => window.removeEventListener('timaiTranslationPlaybackStateChanged', onPlaybackStateChange);
  }, []);

  useEffect(() => {
    if (audioCaptionsEnabled) return;
    visibleCompletedCaptionsRef.current.clear();
    completionTimersRef.current.forEach((timer) => window.clearTimeout(timer));
    completionTimersRef.current.clear();
    setCompletedUserIds(new Set());
    setPlayingUserId(null);
  }, [audioCaptionsEnabled]);

  useEffect(() => {
    if (previousLocaleRef.current === currentUser?.captionLocale) return;
    previousLocaleRef.current = currentUser?.captionLocale;
    visibleCompletedCaptionsRef.current.clear();
    completionTimersRef.current.forEach((timer) => window.clearTimeout(timer));
    completionTimersRef.current.clear();
    setCompletedUserIds(new Set());
    setPlayingUserId(null);
  }, [currentUser?.captionLocale]);

  useEffect(() => () => {
    completionTimersRef.current.forEach((timer) => window.clearTimeout(timer));
    completionTimersRef.current.clear();
  }, []);

  useEffect(() => {
    const captions = data?.caption;
    if (!captions) return;

    const pendingUserIds = new Set(
      captions
        .filter((caption) => caption.captionType === TIMAI_TRANSLATION_PENDING && caption.userId)
        .map((caption) => caption.userId),
    );
    pendingUserIds.forEach((userId) => {
      const existingTimer = completionTimersRef.current.get(userId);
      if (existingTimer) window.clearTimeout(existingTimer);
      completionTimersRef.current.delete(userId);
      setCompletedUserIds((previous) => {
        if (!previous.has(userId)) return previous;
        const next = new Set(previous);
        next.delete(userId);
        return next;
      });
    });

    const visibleCompletedCaptions = new Map(
      captions
        .filter((caption) => caption.captionType === TIMAI_TRANSLATION_COMPLETE
          && !!caption.captionText
          && !!caption.userId)
        .map((caption) => [caption.captionId, caption.userId]),
    );
    visibleCompletedCaptionsRef.current.forEach((userId, captionId) => {
      if (visibleCompletedCaptions.has(captionId) || pendingUserIds.has(userId)) return;

      setCompletedUserIds((previous) => new Set(previous).add(userId));
      const existingTimer = completionTimersRef.current.get(userId);
      if (existingTimer) window.clearTimeout(existingTimer);
      const timer = window.setTimeout(() => {
        setCompletedUserIds((previous) => {
          const next = new Set(previous);
          next.delete(userId);
          return next;
        });
        completionTimersRef.current.delete(userId);
      }, COMPLETION_INDICATOR_MS);
      completionTimersRef.current.set(userId, timer);
    });
    visibleCompletedCaptionsRef.current = visibleCompletedCaptions;
  }, [data]);

  const statuses: TimAITranslationStatusMap = new Map();
  if (isTimAIProvider && audioCaptionsEnabled && data?.caption) {
    data.caption.forEach((caption) => {
      if (caption.captionType === TIMAI_TRANSLATION_PENDING && caption.userId) {
        statuses.set(caption.userId, 'pending');
      }
    });
    completedUserIds.forEach((userId) => {
      if (!statuses.has(userId)) statuses.set(userId, 'completed');
    });
    data.caption.forEach((caption) => {
      if (caption.captionType === TIMAI_TRANSLATION_COMPLETE
        && caption.captionText
        && caption.userId
        && !statuses.has(caption.userId)) {
        statuses.set(caption.userId, 'ready');
      }
    });
  }
  if (isTimAIProvider && playingUserId) statuses.set(playingUserId, 'ready');

  return statuses;
};

export default useTimAITranslationStatuses;
