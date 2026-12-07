import { OpusEncoder } from '@discordjs/opus';
import WebSocket from 'ws';
import { TIMAI_VOICE_TRANSLATE_URL } from '../config';
import { BBB_TO_TIMAI_LANGUAGE, TIMAI_TO_BBB_LOCALE } from './timaiLocales';

const SAMPLE_RATE = 16000;
const FRAME_DURATION_MS = 20;
const SAMPLES_PER_FRAME = (SAMPLE_RATE * FRAME_DURATION_MS) / 1000;
const FRAME_BYTES = SAMPLES_PER_FRAME * 2;
const READY_TIMEOUT_MS = 15000;
const END_TIMEOUT_MS = 30000;
export const TIMAI_VOICE_UTTERANCE_WINDOW = 256;

interface VoiceMessage {
  type?: string;
  message?: string;
  text?: string;
  utterance_id?: string;
  is_final?: boolean;
}

export interface TimAIVoiceCallbacks {
  onTranscript: (text: string, sequence: number) => void | Promise<void>;
  onTranslationStarted: (targetLocale: string, sequence: number) => void | Promise<void>;
  onTranslationError: (targetLocale: string, sequence: number) => void | Promise<void>;
  onTranslation: (text: string, targetLocale: string, sequence: number) => void | Promise<void>;
  onTargetClosed: (targetLocale: string) => void | Promise<void>;
  onError: (error: string) => void | Promise<void>;
}

export interface TimAIVoiceSession {
  pushAudio: (audioData: Buffer) => void;
  endStream: () => Promise<void>;
  stop: () => void;
}

function reportCallbackError(callbacks: TimAIVoiceCallbacks, error: unknown): void {
  const message = error instanceof Error ? error.message : String(error);
  void Promise.resolve().then(() => callbacks.onError(message)).catch(() => undefined);
}

interface VoiceUtterance {
  sequence: number;
  started: boolean;
  terminal: boolean;
}

interface TargetConnection {
  targetLanguage: string;
  socket: WebSocket;
  utterances: Map<string, VoiceUtterance>;
  currentSequence: number;
  ready: boolean;
  done: boolean;
  resolveReady: () => void;
  rejectReady: (error: Error) => void;
  resolveDone: () => void;
  readyPromise: Promise<void>;
  donePromise: Promise<void>;
}

function createTargetConnection(
  sourceLanguage: string,
  targetLanguage: string,
  callbacks: TimAIVoiceCallbacks,
): TargetConnection {
  const socket = new WebSocket(TIMAI_VOICE_TRANSLATE_URL);
  let resolveReady!: () => void;
  let rejectReady!: (error: Error) => void;
  let resolveDone!: () => void;

  const readyPromise = new Promise<void>((resolve, reject) => {
    resolveReady = resolve;
    rejectReady = reject;
  });
  const donePromise = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const connection: TargetConnection = {
    targetLanguage,
    socket,
    utterances: new Map(),
    currentSequence: 0,
    ready: false,
    done: false,
    resolveReady,
    rejectReady,
    resolveDone,
    readyPromise,
    donePromise,
  };

  let callbackQueue = Promise.resolve();
  const queueCallback = (callback: () => void | Promise<void>) => {
    callbackQueue = callbackQueue
      .then(callback)
      .catch((error: unknown) => reportCallbackError(callbacks, error));
  };

  const targetLocale = TIMAI_TO_BBB_LOCALE[targetLanguage];
  const failUtterance = (utterance: VoiceUtterance) => {
    if (!utterance.terminal && targetLocale) {
      queueCallback(() => callbacks.onTranslationError(targetLocale, utterance.sequence));
    }
    utterance.terminal = true;
  };

  const finishTarget = (error?: Error) => {
    if (connection.done) return;
    connection.done = true;
    clearTimeout(readyTimeout);
    if (!connection.ready) {
      connection.rejectReady(error || new Error(`Tim AI v2 closed before ready for ${targetLanguage}`));
    } else if (error) {
      reportCallbackError(callbacks, error);
    }
    connection.utterances.forEach(failUtterance);
    connection.utterances.clear();
    if (targetLocale) queueCallback(() => callbacks.onTargetClosed(targetLocale));
    // Let final/error callbacks already received drain before endStream returns.
    void callbackQueue.then(connection.resolveDone);
  };

  const readyTimeout = setTimeout(() => {
    finishTarget(new Error(`Timed out connecting to Tim AI v2 for ${targetLanguage}`));
    socket.terminate();
  }, READY_TIMEOUT_MS);

  socket.on('open', () => {
    socket.send(JSON.stringify({
      language: sourceLanguage,
      target: targetLanguage,
      sample_rate: SAMPLE_RATE,
    }));
  });

  socket.on('message', (data) => {
    if (connection.done) return;
    let message: VoiceMessage;
    try {
      message = JSON.parse(data.toString()) as VoiceMessage;
      if (!message || typeof message.type !== 'string') throw new Error('Missing message type');
    } catch {
      finishTarget(new Error(`Invalid Tim AI v2 response for target ${targetLanguage}`));
      socket.terminate();
      return;
    }

    if (message.type === 'ready') {
      if (!connection.ready) {
        connection.ready = true;
        clearTimeout(readyTimeout);
        connection.resolveReady();
      }
      return;
    }

    if (message.type === 'error') {
      finishTarget(new Error(message.message || `Tim AI v2 failed for target ${targetLanguage}`));
      socket.terminate();
      return;
    }

    if (message.type === 'done') {
      finishTarget();
      return;
    }

    const { utterance_id: utteranceId, text } = message;
    if (!connection.ready || !utteranceId) return;
    const utterance = connection.utterances.get(utteranceId);
    if (message.type === 'transcript' && message.is_final && typeof text === 'string' && text.trim()) {
      if (utterance) return; // Keep recent terminal IDs too, so a replay cannot reopen them.
      const sequence = ++connection.currentSequence;
      connection.utterances.set(utteranceId, { sequence, started: false, terminal: false });
      if (connection.utterances.size > TIMAI_VOICE_UTTERANCE_WINDOW) {
        const oldest = connection.utterances.entries().next().value;
        if (oldest) {
          const [id, record] = oldest;
          failUtterance(record);
          connection.utterances.delete(id);
        }
      }
      queueCallback(() => callbacks.onTranscript(text, sequence));
      return;
    }

    if (!targetLocale || !utterance || utterance.terminal) return;
    if (message.type === 'translation_started' && !utterance.started) {
      utterance.started = true;
      queueCallback(() => callbacks.onTranslationStarted(targetLocale, utterance.sequence));
    } else if (message.type === 'translation_error' || (message.type === 'translation' && message.is_final)) {
      if (message.type === 'translation' && typeof text === 'string' && text.trim()) {
        utterance.terminal = true;
        queueCallback(() => callbacks.onTranslation(text, targetLocale, utterance.sequence));
      } else {
        failUtterance(utterance);
      }
    }
  });

  socket.on('error', (error) => {
    finishTarget(error);
    socket.terminate();
  });
  socket.on('close', () => finishTarget());

  return connection;
}

export async function createTimAIVoiceSession(
  sourceLocale: string,
  targetLocales: string[],
  callbacks: TimAIVoiceCallbacks,
): Promise<TimAIVoiceSession> {
  const sourceLanguage = BBB_TO_TIMAI_LANGUAGE[sourceLocale];
  if (!sourceLanguage) {
    throw new Error(`Unsupported Tim AI source locale: ${sourceLocale}`);
  }

  const targetLanguages = [...new Set(targetLocales
    .map((locale) => BBB_TO_TIMAI_LANGUAGE[locale])
    .filter((language): language is string => !!language && language !== sourceLanguage))];

  if (targetLanguages.length === 0) {
    throw new Error(`No Tim AI v2 targets available for source locale ${sourceLocale}`);
  }

  const connections = targetLanguages.map((target) =>
    createTargetConnection(sourceLanguage, target, callbacks));

  try {
    const readiness = await Promise.allSettled(connections.map(({ readyPromise }) => readyPromise));
    if (!connections.some(({ ready, done }) => ready && !done)) {
      const failed = readiness.find((result) => result.status === 'rejected');
      if (failed?.status === 'rejected') throw failed.reason;
      throw new Error('All Tim AI v2 targets closed during startup');
    }
  } catch (error) {
    connections.forEach(({ socket }) => socket.terminate());
    throw error;
  }

  let encoder: OpusEncoder;
  try {
    encoder = new OpusEncoder(SAMPLE_RATE, 1);
  } catch (error) {
    connections.forEach(({ socket }) => socket.terminate());
    throw error;
  }
  let pendingPcm = Buffer.alloc(0);
  let stopped = false;

  const sendPcmFrame = (pcmFrame: Buffer) => {
    try {
      const opusPacket = encoder.encode(pcmFrame);
      connections.forEach(({ socket, ready, done }) => {
        if (ready && !done && socket.readyState === WebSocket.OPEN) {
          socket.send(opusPacket);
        }
      });
    } catch (error) {
      reportCallbackError(callbacks, error);
    }
  };

  const sendPendingFrames = (flushPartial = false) => {
    while (pendingPcm.length >= FRAME_BYTES) {
      sendPcmFrame(pendingPcm.subarray(0, FRAME_BYTES));
      pendingPcm = pendingPcm.subarray(FRAME_BYTES);
    }

    if (flushPartial && pendingPcm.length > 0) {
      const paddedFrame = Buffer.alloc(FRAME_BYTES);
      pendingPcm.copy(paddedFrame);
      pendingPcm = Buffer.alloc(0);
      sendPcmFrame(paddedFrame);
    }
  };

  return {
    pushAudio: (audioData: Buffer) => {
      if (stopped || audioData.length === 0) {
        return;
      }
      pendingPcm = pendingPcm.length
        ? Buffer.concat([pendingPcm, audioData])
        : Buffer.from(audioData);
      sendPendingFrames();
    },

    endStream: async () => {
      if (stopped) {
        return;
      }
      sendPendingFrames(true);
      stopped = true;

      let timeout: ReturnType<typeof setTimeout> | undefined;
      try {
        connections.forEach(({ socket, done }) => {
          if (!done && socket.readyState === WebSocket.OPEN) {
            socket.send(JSON.stringify({ type: 'end' }));
          }
        });

        await Promise.race([
          Promise.all(connections.map(({ donePromise }) => donePromise)),
          new Promise<void>((resolve) => { timeout = setTimeout(resolve, END_TIMEOUT_MS); }),
        ]);
      } finally {
        clearTimeout(timeout);
        connections.forEach(({ socket }) => socket.terminate());
      }
    },

    stop: () => {
      stopped = true;
      connections.forEach(({ socket }) => socket.terminate());
    },
  };
}
