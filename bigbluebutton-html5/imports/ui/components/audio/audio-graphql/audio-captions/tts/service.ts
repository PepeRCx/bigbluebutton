/**
 * Voice Translation (TTS) Service
 *
 * Handles text-to-speech audio playback for translated captions.
 * Features:
 * - Fetches TTS audio from server
 * - Manages audio playback with Web Audio API
 * - Handles interruption for new captions
 * - Mutes original speaker audio when TTS is active
 */

import logger from '/imports/startup/client/logger';

// TTS endpoint URL (proxied through nginx)
// Selects the appropriate endpoint based on the configured TTS provider
const getTTSEndpoint = (): string => {
  const SETTINGS = window.meetingClientSettings;
  const provider = SETTINGS?.public?.app?.audioCaptions?.tts?.provider || 'azure';
  if (provider === 'tim-ai') {
    return '/tim-ai/tts';
  }
  return '/tts';
};

interface TTSResponse {
  success: boolean;
  audio?: string;
  contentType?: string;
  error?: string;
}

interface TTSQueueItem {
  text: string;
  locale: string;
  isTimAITranslation: boolean;
  userId: string;
  resolve: (success: boolean) => void;
}

// Audio playback state
let currentAudioSource: AudioBufferSourceNode | null = null;
let audioContext: AudioContext | null = null;
let isPlaying = false;
let isTimAITranslationPlaying = false;
let timAITranslationPlayingUserId: string | null = null;

const setTimAITranslationPlaying = (playing: boolean, userId: string | null = null): void => {
  const nextUserId = playing ? userId : null;
  if (isTimAITranslationPlaying === playing && timAITranslationPlayingUserId === nextUserId) return;
  isTimAITranslationPlaying = playing;
  timAITranslationPlayingUserId = nextUserId;
  window.dispatchEvent(new CustomEvent('timaiTranslationPlaybackStateChanged', {
    detail: { isPlaying: playing, userId: nextUserId },
  }));
};
let ttsQueue: TTSQueueItem[] = [];
let playbackSessionId = 0;
let activeProcessingSessionId: number | null = null;

// Volume control state
let ttsGainNode: GainNode | null = null;
let currentTTSVolume: number = 1;
// Cache the user's preferred speaker level while voice translation is active.
// Temporary restores to 100% must not overwrite this preference.
let currentOriginalSpeakerVolume: number = 1;

/**
 * Gets or creates the AudioContext
 */
const getAudioContext = (): AudioContext => {
  if (!audioContext || audioContext.state === 'closed') {
    audioContext = new AudioContext();
  }
  return audioContext;
};

const resolveQueuedItems = (items: TTSQueueItem[], success: boolean): void => {
  items.forEach((item) => item.resolve(success));
};

const restoreOriginalSpeakerVolumeIfIdle = (): void => {
  if (!isPlaying && ttsQueue.length === 0 && activeProcessingSessionId === null) {
    setOriginalSpeakerVolumeValue(currentOriginalSpeakerVolume);
  }
};

/**
 * Stops any currently playing TTS audio
 */
export const stopTTSAudio = (): void => {
  playbackSessionId += 1;
  activeProcessingSessionId = null;
  if (currentAudioSource) {
    try {
      currentAudioSource.stop();
      currentAudioSource.disconnect();
    } catch (e) {
      // Ignore errors if already stopped
    }
    currentAudioSource = null;
  }
  isPlaying = false;
  setTimAITranslationPlaying(false);
};

export const clearTTSQueue = (): void => {
  const pendingItems = ttsQueue.splice(0);
  resolveQueuedItems(pendingItems, false);
  restoreOriginalSpeakerVolumeIfIdle();
};

/**
 * Converts base64 string to ArrayBuffer
 */
const base64ToArrayBuffer = (base64: string): ArrayBuffer => {
  const binaryString = atob(base64);
  const bytes = new Uint8Array(binaryString.length);
  for (let i = 0; i < binaryString.length; i++) {
    bytes[i] = binaryString.charCodeAt(i);
  }
  return bytes.buffer;
};

/**
 * Mutes or unmutes the original speaker audio (legacy function for compatibility)
 */
export const setOriginalSpeakerMuted = (muted: boolean): void => {
  // Use the new volume-based approach
  if (muted) {
    setOriginalSpeakerVolumeValue(currentOriginalSpeakerVolume);
  } else {
    setOriginalSpeakerVolumeValue(1);
  }
};

/**
 * Sets the original speaker volume (0-1 range)
 */
export const setOriginalSpeakerVolumeValue = (volume: number): void => {
  const SETTINGS = window.meetingClientSettings;
  const MEDIA_TAG = SETTINGS?.public?.media?.mediaTag?.replace(/#/g, '') || 'remoteMediaVideo';
  const mediaElement = document.getElementById(MEDIA_TAG) as HTMLMediaElement | null;

  const clampedVolume = Math.max(0, Math.min(1, volume));

  if (mediaElement) {
    mediaElement.volume = clampedVolume;
    logger.debug({
      logCode: 'tts_original_speaker_volume_set',
      extraInfo: { volume: clampedVolume },
    }, `Original speaker volume set to ${Math.round(clampedVolume * 100)}%`);
  }
};

/**
 * Updates the stored original speaker volume and applies it
 */
export const updateOriginalSpeakerVolume = (volume: number): void => {
  currentOriginalSpeakerVolume = Math.max(0, Math.min(1, volume));
  setOriginalSpeakerVolumeValue(currentOriginalSpeakerVolume);
};

/**
 * Sets the TTS voice volume (0-1 range)
 */
export const setTTSVolumeValue = (volume: number): void => {
  currentTTSVolume = Math.max(0, Math.min(1, volume));
  if (ttsGainNode) {
    ttsGainNode.gain.value = currentTTSVolume;
  }
  logger.debug({
    logCode: 'tts_volume_set',
    extraInfo: { volume: currentTTSVolume },
  }, `TTS volume set to ${Math.round(currentTTSVolume * 100)}%`);
};

/**
 * Restores original speaker to full volume
 */
export const restoreOriginalSpeakerVolume = (): void => {
  const SETTINGS = window.meetingClientSettings;
  const MEDIA_TAG = SETTINGS?.public?.media?.mediaTag?.replace(/#/g, '') || 'remoteMediaVideo';
  const mediaElement = document.getElementById(MEDIA_TAG) as HTMLMediaElement | null;

  if (mediaElement) {
    mediaElement.volume = 1;
    logger.debug({ logCode: 'tts_original_speaker_restored' }, 'Original speaker volume restored to 100%');
  }
};

/**
 * Fetches TTS audio from the server
 */
const TTS_REQUEST_TIMEOUT_MS = 30_000;
const TTS_RETRY_INITIAL_DELAY_MS = 1_000;
const TTS_RETRY_MAX_DELAY_MS = 30_000;

const waitForRetry = (delayMs: number): Promise<void> => new Promise((resolve) => {
  setTimeout(resolve, delayMs);
});

const fetchTTSAudio = async (
  text: string,
  locale: string,
  sessionId: number,
  attempt = 0,
): Promise<ArrayBuffer | null> => {
  if (sessionId !== playbackSessionId) {
    return null;
  }

  const endpoint = getTTSEndpoint();
  let retryable = false;
  let failureDetail = '';
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TTS_REQUEST_TIMEOUT_MS);

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ text, locale }),
      signal: controller.signal,
    });

    if (!response.ok) {
      const errorData = await response.json().catch(() => ({ error: 'Unknown error' }));
      failureDetail = `HTTP ${response.status}: ${errorData.error}`;
      retryable = response.status === 408 || response.status === 429 || response.status >= 500;
    } else {
      const data: TTSResponse = await response.json();
      if (data.success && data.audio) {
        const audio = base64ToArrayBuffer(data.audio);
        if (audio.byteLength > 44) {
          return audio;
        }
        failureDetail = 'TTS returned an empty or incomplete audio payload';
        retryable = true;
      } else {
        failureDetail = data.error || 'TTS response was not successful';
      }
    }
  } catch (error) {
    failureDetail = (error as Error).message || 'TTS request failed';
    retryable = true;
  } finally {
    clearTimeout(timeout);
  }

  logger.error({
    logCode: 'tts_fetch_error',
    extraInfo: {
      attempt: attempt + 1,
      retryable,
      error: failureDetail,
      locale,
    },
  }, retryable ? 'TTS request failed; retrying queued caption' : 'TTS request failed permanently');

  if (!retryable || sessionId !== playbackSessionId) {
    return null;
  }

  const delayMs = Math.min(TTS_RETRY_INITIAL_DELAY_MS * (2 ** attempt), TTS_RETRY_MAX_DELAY_MS);
  await waitForRetry(delayMs);
  return fetchTTSAudio(text, locale, sessionId, attempt + 1);
};

/**
 * Plays audio buffer using Web Audio API with volume control
 */
const playAudioBuffer = async (
  audioBuffer: ArrayBuffer,
  sessionId: number,
  isTimAITranslation: boolean,
  userId: string,
): Promise<boolean> => {
  const ctx = getAudioContext();

  // Resume context if suspended (due to browser autoplay policies)
  if (ctx.state === 'suspended') {
    await ctx.resume();
  }

  // Decode audio data
  const decodedAudio = await ctx.decodeAudioData(audioBuffer);
  if (sessionId !== playbackSessionId) {
    return false;
  }

  // Create GainNode for volume control if needed
  if (!ttsGainNode || ttsGainNode.context !== ctx) {
    ttsGainNode = ctx.createGain();
    ttsGainNode.connect(ctx.destination);
  }
  ttsGainNode.gain.value = currentTTSVolume;

  // Create and configure source
  const source = ctx.createBufferSource();
  source.buffer = decodedAudio;
  source.connect(ttsGainNode);

  // Track playback state
  currentAudioSource = source;
  isPlaying = true;
  setTimAITranslationPlaying(isTimAITranslation, isTimAITranslation ? userId : null);

  return new Promise<boolean>((resolve) => {
    source.onended = () => {
      isPlaying = false;
      if (currentAudioSource === source) {
        currentAudioSource = null;
        setTimAITranslationPlaying(false);
      }
      resolve(sessionId === playbackSessionId);
    };

    source.start(0);
  });
};

const processQueue = async (sessionId: number): Promise<void> => {
  while (sessionId === playbackSessionId) {
    const item = ttsQueue.shift();

    if (!item) {
      break;
    }

    const audioBuffer = await fetchTTSAudio(item.text, item.locale, sessionId);

    if (sessionId !== playbackSessionId) {
      item.resolve(false);
      break;
    }

    if (!audioBuffer) {
      item.resolve(false);
      continue;
    }

    try {
      const played = await playAudioBuffer(audioBuffer, sessionId, item.isTimAITranslation, item.userId);
      item.resolve(played && sessionId === playbackSessionId);
    } catch (error) {
      setTimAITranslationPlaying(false);
      logger.error({
        logCode: 'tts_play_error',
        extraInfo: { errorMessage: (error as Error).message },
      }, 'Failed to play TTS audio');
      item.resolve(false);
    }
  }

  if (activeProcessingSessionId === sessionId) {
    activeProcessingSessionId = null;
  }

  restoreOriginalSpeakerVolumeIfIdle();
};

const startQueueProcessing = (): void => {
  if (ttsQueue.length === 0) {
    restoreOriginalSpeakerVolumeIfIdle();
    return;
  }

  if (activeProcessingSessionId === playbackSessionId) {
    return;
  }

  const sessionId = playbackSessionId;
  activeProcessingSessionId = sessionId;

  void processQueue(sessionId);
};

/**
 * Main function to speak text using TTS
 * Handles queueing, muting original speaker, and playback
 */
export const speakText = async (
  text: string,
  locale: string,
  isTimAITranslation = false,
  userId = '',
): Promise<boolean> => {
  if (!text.trim()) {
    return false;
  }

  logger.info({
    logCode: 'tts_speak_request',
    extraInfo: { text: text.substring(0, 50), locale },
  }, 'TTS speak request');

  setOriginalSpeakerMuted(true);

  return new Promise<boolean>((resolve) => {
    ttsQueue.push({
      text,
      locale,
      isTimAITranslation,
      userId,
      resolve: (success) => {
        if (success) {
          logger.info({ logCode: 'tts_speak_success' }, 'TTS audio playing');
        }
        resolve(success);
      },
    });

    startQueueProcessing();
  });
};

/**
 * Checks if TTS is currently playing
 */
export const isTTSPlaying = (): boolean => isPlaying || ttsQueue.length > 0;

export const isTimAITranslationTTSPlaying = (): boolean => isTimAITranslationPlaying;

/**
 * Checks if TTS service is available
 */
export const checkTTSAvailability = async (): Promise<boolean> => {
  const SETTINGS = window.meetingClientSettings;
  const provider = SETTINGS?.public?.app?.audioCaptions?.tts?.provider || 'azure';
  const healthPath = provider === 'tim-ai' ? '/tim-ai/tts/health' : '/tts/health';
  try {
    const response = await fetch(healthPath);
    const data = await response.json();
    return data.enabled === true;
  } catch {
    return false;
  }
};

export default {
  speakText,
  stopTTSAudio,
  clearTTSQueue,
  setOriginalSpeakerMuted,
  setOriginalSpeakerVolumeValue,
  updateOriginalSpeakerVolume,
  setTTSVolumeValue,
  restoreOriginalSpeakerVolume,
  isTTSPlaying,
  checkTTSAvailability,
};
