/**
 * WebSocket handler for Tim AI (OmniVoice) Speech-to-Text streaming
 *
 * Accepts raw Int16 PCM audio streams from browser clients,
 * batches them, sends to the OmniVoice HTTP STT endpoint,
 * and publishes transcripts to Redis for the BBB caption pipeline.
 * Uses the configured translation backend for real-time caption translation.
 */

import { randomUUID } from 'crypto';
import { WebSocket, WebSocketServer } from 'ws';
import { IncomingMessage } from 'http';
import { URL } from 'url';
import { RedisClientType } from 'redis';
import {
  TRANSLATION_PROVIDER,
  TIMAI_VOICE_TRANSLATE_ENABLED,
  TIMAI_STT_DUPLICATE_MAX_WORDS,
  TIMAI_STT_DUPLICATE_WINDOW_MS,
  TIMAI_STT_REPETITION_THRESHOLD,
} from '../config';
import {
  createSTTSession,
  isTimAISttEnabled,
  isLocaleSupported,
  STTSession,
} from '../services/timaiSTT';
import {
  createTimAIVoiceSession,
  TimAIVoiceSession,
  TIMAI_VOICE_UTTERANCE_WINDOW,
} from '../services/timaiVoiceTranslate';
import { translateTextForLocale } from '../services/timaiTranslator';
import {
  beginTranslationWork, getTimAITargetLocales, readTranslationTargets, settleTranslationWork,
} from '../services/timaiTranslationWork';
import { translateText, getSupportedLocales, isTranslationEnabled } from '../services/translationService';

const DUPLICATE_MAX_CHARS = 32;

interface STTConnection {
  ws: WebSocket;
  session: STTSession | TimAIVoiceSession | null;
  meetingId: string;
  moderatorUserId: string;
  senderUserId: string;
  locale: string;
  currentTranscriptId: string;
  lastPublishedTranscriptNormalized: string;
  lastPublishedTranscriptAt: number;
}

const connections = new Map<WebSocket, STTConnection>();

function generateTranscriptId(userId: string): string {
  return `${userId}-${randomUUID()}`;
}

function normalizeTranscript(transcript: string): string {
  return transcript.trim().toLowerCase().replace(/\s+/g, ' ');
}

function getWordCount(transcript: string): number {
  return transcript ? transcript.split(' ').length : 0;
}

function hasConsecutiveRepetition(transcript: string, minConsecutive: number = 3): boolean {
  const words = normalizeTranscript(transcript).split(' ');
  if (words.length < minConsecutive) {
    return false;
  }

  let consecutive = 1;
  for (let i = 1; i < words.length; i += 1) {
    if (words[i] === words[i - 1]) {
      consecutive += 1;
      if (consecutive >= minConsecutive) {
        return true;
      }
    } else {
      consecutive = 1;
    }
  }

  return false;
}

function hasExcessiveWordRepetition(
  transcript: string,
  threshold: number = TIMAI_STT_REPETITION_THRESHOLD,
): boolean {
  const words = normalizeTranscript(transcript).split(' ');
  if (words.length < 4) {
    return false;
  }

  const wordFrequency = new Map<string, number>();
  words.forEach((word) => {
    wordFrequency.set(word, (wordFrequency.get(word) || 0) + 1);
  });

  const maxFrequency = Math.max(...wordFrequency.values());
  return maxFrequency / words.length > threshold;
}

function shouldSuppressTranscript(connection: STTConnection, transcript: string): boolean {
  const normalizedTranscript = normalizeTranscript(transcript);
  if (!normalizedTranscript) {
    return false;
  }

  // Suppress obvious degenerate repetitions such as "hello hello hello".
  if (hasConsecutiveRepetition(transcript, 3)) {
    return true;
  }

  if (hasExcessiveWordRepetition(transcript)) {
    return true;
  }

  const wordCount = getWordCount(normalizedTranscript);
  const isShortPhrase = wordCount <= TIMAI_STT_DUPLICATE_MAX_WORDS
    || normalizedTranscript.length <= DUPLICATE_MAX_CHARS;

  if (!isShortPhrase) {
    return false;
  }

  const withinWindow = (Date.now() - connection.lastPublishedTranscriptAt) <= TIMAI_STT_DUPLICATE_WINDOW_MS;
  if (!withinWindow) {
    return false;
  }

  return normalizedTranscript === connection.lastPublishedTranscriptNormalized;
}

async function publishTranscript(
  redisClient: RedisClientType,
  meetingId: string,
  userId: string,
  transcriptId: string,
  transcript: string,
  locale: string,
  isFinal: boolean
): Promise<void> {
  const eventName = 'UpdateTranscriptPubMsg';

  const redisPayload = {
    envelope: {
      name: eventName,
      routing: {
        meetingId,
        userId,
      },
      timestamp: Date.now(),
    },
    core: {
      header: {
        name: eventName,
        meetingId,
        userId,
      },
      body: {
        transcriptId,
        start: 0,
        end: transcript.length,
        text: transcript,
        transcript,
        locale,
        result: isFinal,
      },
    },
  };

  await redisClient.publish('to-akka-apps-redis-channel', JSON.stringify(redisPayload));
}

const TIMAI_TRANSLATION_PENDING = 'TIMAI_TRANSLATION_PENDING';
const TIMAI_TRANSLATION_FAILED = 'TIMAI_TRANSLATION_FAILED';
const TIMAI_TRANSLATION_CAPTION = 'TIMAI_TRANSLATION_COMPLETE';

async function publishTranslationCaption(
  redisClient: RedisClientType,
  meetingId: string,
  userId: string,
  transcriptId: string,
  transcript: string,
  locale: string,
  captionType: string,
): Promise<void> {
  const eventName = 'CaptionSubmitTranscriptPubMsg';
  const payload = {
    envelope: {
      name: eventName,
      routing: { meetingId, userId },
      timestamp: Date.now(),
    },
    core: {
      header: { name: eventName, meetingId, userId },
      body: { transcriptId, transcript, locale, captionType },
    },
  };

  await redisClient.publish('to-akka-apps-redis-channel', JSON.stringify(payload));
}

const TIMAI_VOICE_PENDING_TIMEOUT_MS = 30_000;
// Allow the text provider's 30-second timeout to settle first.
const TIMAI_TEXT_PENDING_TIMEOUT_MS = 35_000;

async function snapshotTargets(meetingId: string, speakerId: string, utteranceId: string,
  targetLocales: string[]): Promise<string[]> {
  try {
    return await beginTranslationWork(meetingId, speakerId, utteranceId, targetLocales);
  } catch (error) {
    console.error('[TimAI-STTHandler] Could not publish shared translation work:', error);
    // A rollout/write failure can leave v_user readable. Never use stale demand.
    return readTranslationTargets(meetingId, speakerId, targetLocales).catch((readError) => {
      console.error('[TimAI-STTHandler] Could not read active translation targets:', readError);
      return [];
    });
  }
}


function createTimAITranslation(
  redisClient: RedisClientType,
  meetingId: string,
  userId: string,
  utteranceId: string,
  locale: string,
  timeoutMs: number,
) {
  const transcriptId = `${utteranceId}-${locale}`;
  const publishStatus = (captionType: string, text = '') => publishTranslationCaption(
    redisClient, meetingId, userId, transcriptId, text, locale, captionType,
  );

  let resolveFinished!: () => void;
  const finished = new Promise<void>((resolve) => { resolveFinished = resolve; });
  let settled = false;
  let pendingPublished = false;
  const settle = async (captionType: string, text = '') => {
    if (settled) return;
    settled = true;
    clearTimeout(timeout);
    // Both Redis messages can create a visible caption. Commit the independent
    // gates before either can be rendered and acknowledged by a listener.
    try {
      await settleTranslationWork(meetingId, userId, utteranceId, locale, text);
    } catch (error) {
      console.error('[TimAI-STTHandler] Could not settle shared translation work:', error);
      // Do not publish renderable text that could be acknowledged against a
      // still-translating row. Shared cleanup will bound any outstanding work.
      captionType = TIMAI_TRANSLATION_FAILED;
      text = '';
    }
    if (captionType === TIMAI_TRANSLATION_CAPTION) {
      // Keep the transcript/recording event, but publish the typed caption last:
      // both handlers write the same caption ID and the typed row is the ack key.
      await publishTranscript(redisClient, meetingId, userId, transcriptId, text, locale, true).catch((error) => {
        console.error(`[TimAI-STTHandler] Failed to publish translated transcript ${transcriptId}:`, error);
      });
    }
    if (pendingPublished || captionType !== TIMAI_TRANSLATION_FAILED) {
      try {
        await publishStatus(captionType, text);
      } catch (error) {
        console.error(`[TimAI-STTHandler] Failed to publish ${captionType} for ${transcriptId}, retrying:`, error);
        await publishStatus(captionType, text).catch((retryError) => {
          console.error(`[TimAI-STTHandler] Failed to republish ${captionType} for ${transcriptId}:`, retryError);
        });
      }
    }
    resolveFinished();
  };
  const fail = () => settle(TIMAI_TRANSLATION_FAILED);
  const timeout = setTimeout(() => { void fail(); }, timeoutMs);
  timeout.unref();

  return {
    finished,
    publishPending: () => {
      if (settled || pendingPublished) return;
      pendingPublished = true;
      // The Redis client queues commands in invocation order. Do not gate the
      // translation or its deadline on the reply to this compatibility event.
      void publishStatus(TIMAI_TRANSLATION_PENDING).catch((error) => {
        console.error(`[TimAI-STTHandler] Failed to publish pending for ${transcriptId}:`, error);
      });
    },
    fail,
    complete: (text: string) => {
      const translated = text.trim();
      return translated ? settle(TIMAI_TRANSLATION_CAPTION, translated) : fail();
    },
  };
}

type TimAITranslation = ReturnType<typeof createTimAITranslation>;
type TextTranslationOrder = {
  snapshots: Promise<unknown>;
  targets: Map<string, Promise<void>>;
};

async function publishTranslations(
  redisClient: RedisClientType,
  meetingId: string,
  userId: string,
  baseTranscriptId: string,
  transcript: string,
  sourceLocale: string,
  order: TextTranslationOrder,
): Promise<void> {
  if (!isTranslationEnabled() || !transcript.trim()) {
    return;
  }

  const supportedLocales = getSupportedLocales();
  if (!supportedLocales.includes(sourceLocale)) {
    return;
  }

  try {
    if (TRANSLATION_PROVIDER === 'tim-ai') {
      const snapshot = order.snapshots.then(() => snapshotTargets(
        meetingId, userId, baseTranscriptId, getTimAITargetLocales(sourceLocale, supportedLocales),
      ));
      order.snapshots = snapshot;
      const targetLocales = await snapshot;
      if (targetLocales.length === 0) {
        console.info(`[TimAI-STTHandler] Translation skipped: no demanded target locales for meetingId=${meetingId}`);
      }
      await Promise.all(targetLocales.map(async (locale) => {
        const work = createTimAITranslation(
          redisClient, meetingId, userId, baseTranscriptId, locale,
          TIMAI_TEXT_PENDING_TIMEOUT_MS,
        );
        work.publishPending();
        // Fetch concurrently, but don't expose newer audio before older work
        // for this locale settles. Other locales have independent queues.
        const previous = order.targets.get(locale);
        const tail = Promise.all([previous, work.finished]).then(() => {
          if (order.targets.get(locale) === tail) order.targets.delete(locale);
        });
        order.targets.set(locale, tail);
        try {
          const text = await translateTextForLocale(transcript, sourceLocale, locale);
          if (text) {
            await previous;
            await work.complete(text);
          } else await work.fail();
        } catch (error) {
          console.error(`[TimAI-STTHandler] Tim AI text translation failed for ${locale}:`, error);
          await work.fail();
        }
      }));
      return;
    }

    const targetLocales = supportedLocales.filter((locale) => locale !== sourceLocale);
    const translations = await translateText(transcript, sourceLocale, targetLocales);
    for (const translation of translations) {
      await publishTranscript(
        redisClient,
        meetingId,
        userId,
        `${baseTranscriptId}-${translation.locale}`,
        translation.text,
        translation.locale,
        true
      );
    }
  } catch (error) {
    console.error('[TimAI-STTHandler] Translation error:', error);
  }
}

async function handleConnection(
  ws: WebSocket,
  req: IncomingMessage,
  redisClient: RedisClientType
): Promise<void> {
  const url = new URL(req.url || '', `http://${req.headers.host}`);
  const meetingId = url.searchParams.get('meetingId');
  const moderatorUserId = url.searchParams.get('moderatorUserId');
  const senderUserId = url.searchParams.get('senderUserId');
  const locale = url.searchParams.get('locale');

  console.info(`[TimAI-STTHandler] New connection: meetingId=${meetingId}, moderatorUserId=${moderatorUserId}, senderUserId=${senderUserId}, locale=${locale}`);

  if (!meetingId || !moderatorUserId || !senderUserId || !locale) {
    console.error('[TimAI-STTHandler] Missing required parameters');
    ws.close(4001, 'Missing required parameters: meetingId, moderatorUserId, senderUserId, locale');
    return;
  }

  if (!isTimAISttEnabled()) {
    console.error('[TimAI-STTHandler] Tim AI STT is not enabled');
    ws.close(4002, 'Tim AI STT service is not available');
    return;
  }

  if (!isLocaleSupported(locale)) {
    console.error(`[TimAI-STTHandler] Unsupported locale: ${locale}`);
    ws.close(4003, `Unsupported locale: ${locale}`);
    return;
  }

  const connection: STTConnection = {
    ws,
    session: null,
    meetingId,
    moderatorUserId,
    senderUserId,
    locale,
    currentTranscriptId: generateTranscriptId(senderUserId),
    lastPublishedTranscriptNormalized: '',
    lastPublishedTranscriptAt: 0,
  };

  connections.set(ws, connection);

  let session: STTSession | TimAIVoiceSession | null = null;
  let voiceClosed = false;
  const textOrder: TextTranslationOrder = { snapshots: Promise.resolve(), targets: new Map() };
  let newestVoiceSequence = 0;
  const closedVoiceTargets = new Set<string>();
  type VoiceUtterance = Promise<Map<string, TimAITranslation>>;
  const voiceUtterances = new Map<number, VoiceUtterance | null>();
  const failVoiceUtterance = (utterance: VoiceUtterance | null) => {
    void utterance?.then((translations) => translations.forEach((work) => { void work.fail(); }));
  };

  // Install the close listener before waiting for Tim AI v2 readiness.
  ws.once('close', async (code: number) => {
    console.info(`[TimAI-STTHandler] Connection closed: code=${code}`);
    connections.delete(ws);
    const activeSession = connection.session;
    try {
      await activeSession?.endStream();
    } catch (error) {
      console.error('[TimAI-STTHandler] Error closing session:', error);
    } finally {
      voiceClosed = true;
      voiceUtterances.forEach(failVoiceUtterance);
      voiceUtterances.clear();
      activeSession?.stop();
    }
  });

  ws.on('error', (error: Error) => {
    console.error('[TimAI-STTHandler] WebSocket error:', error);
  });

  if (
    TRANSLATION_PROVIDER === 'tim-ai'
    && TIMAI_VOICE_TRANSLATE_ENABLED
    && isTranslationEnabled()
  ) {
    // V2 needs one stream per possible language and has no retarget command.
    // Keep streams warm for mid-session changes; only snapshotted targets publish work.
    const allTargetLocales = getTimAITargetLocales(locale, getSupportedLocales());

    try {
      session = await createTimAIVoiceSession(locale, allTargetLocales, {
        onTranscript: async (text, sequence) => {
          if (voiceClosed || voiceUtterances.has(sequence)
            || sequence <= newestVoiceSequence - TIMAI_VOICE_UTTERANCE_WINDOW) return;

          newestVoiceSequence = Math.max(sequence, newestVoiceSequence);
          for (const [oldSequence, utterance] of voiceUtterances) {
            if (oldSequence <= newestVoiceSequence - TIMAI_VOICE_UTTERANCE_WINDOW) {
              failVoiceUtterance(utterance);
              voiceUtterances.delete(oldSequence);
            }
          }

          const transcriptId = shouldSuppressTranscript(connection, text) ? null : connection.currentTranscriptId;
          const translations = transcriptId
            ? snapshotTargets(meetingId, senderUserId, transcriptId,
              allTargetLocales.filter((target) => !closedVoiceTargets.has(target)))
              .then((targets) => new Map(targets.map((target) => [target, createTimAITranslation(
                redisClient, meetingId, senderUserId, transcriptId, target, TIMAI_VOICE_PENDING_TIMEOUT_MS,
              )])))
            : null;
          voiceUtterances.set(sequence, translations);
          connection.currentTranscriptId = generateTranscriptId(senderUserId);
          if (!transcriptId) return;
          const normalizedTranscript = normalizeTranscript(text);
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'final', text, transcriptId, locale }));
          }

          try {
            await publishTranscript(
              redisClient,
              meetingId,
              moderatorUserId,
              transcriptId,
              text,
              locale,
              true,
            );
            connection.lastPublishedTranscriptNormalized = normalizedTranscript;
            connection.lastPublishedTranscriptAt = Date.now();
          } catch (error) {
            console.error('[TimAI-STTHandler] Failed to publish v2 transcript:', error);
          }

        },
        onTranslationStarted: async (targetLocale, sequence) => {
          const utterance = voiceUtterances.get(sequence);
          const work = (await utterance)?.get(targetLocale);
          if (!voiceClosed && ws.readyState === WebSocket.OPEN && voiceUtterances.get(sequence) === utterance) {
            work?.publishPending();
          }
        },
        onTranslationError: async (targetLocale, sequence) => {
          await (await voiceUtterances.get(sequence))?.get(targetLocale)?.fail();
        },
        onTranslation: async (text, targetLocale, sequence) => {
          const utterance = voiceUtterances.get(sequence);
          const work = (await utterance)?.get(targetLocale);
          if (!voiceClosed && voiceUtterances.get(sequence) === utterance) await work?.complete(text);
        },
        onTargetClosed: (targetLocale) => {
          closedVoiceTargets.add(targetLocale);
          // The target's callback queue has drained; any other snapshotted work
          // for it cannot complete, even if it never reported translation_started.
          voiceUtterances.forEach((utterance) => {
            void utterance?.then((translations) => translations.get(targetLocale)?.fail());
          });
        },
        onError: (error) => {
          console.error('[TimAI-STTHandler] Tim AI v2 error:', error);
          if (ws.readyState === WebSocket.OPEN) {
            ws.send(JSON.stringify({ type: 'error', error }));
          }
        },
      });
    } catch (error) {
      console.error('[TimAI-STTHandler] Failed to connect to Tim AI v2:', error);
      ws.close(4005, 'Failed to connect to Tim AI v2 voice translation service');
      connections.delete(ws);
      return;
    }

    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'session_started' }));
    }
  } else {
    session = createSTTSession(locale, {
    onRecognizing: async (text, resultId) => {
      const transcriptId = connection.currentTranscriptId;

      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({
          type: 'interim',
          text,
          transcriptId,
          locale,
        }));
      }

      try {
        await publishTranscript(
          redisClient,
          meetingId,
          moderatorUserId,
          transcriptId,
          text,
          locale,
          false
        );
      } catch (error) {
        console.error('[TimAI-STTHandler] Failed to publish interim transcript:', error);
      }
    },

    onRecognized: async (text, resultId) => {
      const normalizedTranscript = normalizeTranscript(text);
      const transcriptId = connection.currentTranscriptId;
      connection.currentTranscriptId = generateTranscriptId(senderUserId);

      if (shouldSuppressTranscript(connection, text)) {
        console.info(
          `[TimAI-STTHandler] Suppressed duplicate transcript for senderUserId=${senderUserId} `
          + `locale=${locale} text="${normalizedTranscript}"`,
        );
        return;
      }

      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({
          type: 'final',
          text,
          transcriptId,
          locale,
        }));
      }

      try {
        await publishTranscript(
          redisClient,
          meetingId,
          moderatorUserId,
          transcriptId,
          text,
          locale,
          true
        );

        await publishTranslations(
          redisClient,
          meetingId,
          TRANSLATION_PROVIDER === 'tim-ai' ? senderUserId : moderatorUserId,
          transcriptId,
          text,
          locale,
          textOrder,
        );

        connection.lastPublishedTranscriptNormalized = normalizedTranscript;
        connection.lastPublishedTranscriptAt = Date.now();
      } catch (error) {
        console.error('[TimAI-STTHandler] Failed to publish transcript:', error);
      }
    },

    onError: (error) => {
      console.error('[TimAI-STTHandler] STT session error:', error);
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({
          type: 'error',
          error,
        }));
      }
    },

    onSessionStarted: () => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({
          type: 'session_started',
        }));
      }
    },

    onSessionStopped: () => {
      if (ws.readyState === WebSocket.OPEN) {
        ws.send(JSON.stringify({
          type: 'session_stopped',
        }));
      }
    },
    });
  }

  if (!session) {
    console.error('[TimAI-STTHandler] Failed to create STT session');
    ws.close(4004, 'Failed to create STT session');
    connections.delete(ws);
    return;
  }

  if (ws.readyState !== WebSocket.OPEN) {
    session.stop();
    connections.delete(ws);
    return;
  }
  connection.session = session;

  ws.send(JSON.stringify({
    type: 'ready',
    locale,
  }));

  ws.on('message', (data: Buffer) => {
    if (connection.session) {
      connection.session.pushAudio(data);
    }
  });
}

export function initializeTimAISttWebSocket(
  wss: WebSocketServer,
  redisClient: RedisClientType
): void {
  wss.on('connection', (ws: WebSocket, req: IncomingMessage) => {
    void handleConnection(ws, req, redisClient);
  });

  console.info('[TimAI-STTHandler] WebSocket handler initialized');
}

export function getActiveConnectionCount(): number {
  return connections.size;
}

export default {
  initializeTimAISttWebSocket,
  getActiveConnectionCount,
};
