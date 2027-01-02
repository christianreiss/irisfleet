/** The `chat-voice` sidecar (docs/speech.md): what is said becomes text, and text becomes sound. Everything in Iris that hears or speaks goes through here. */
import { request, type IncomingMessage } from 'node:http';
import { WebSocket } from 'ws';
import { ownerRuntimeFor } from '../../control-plane/state/runtime.js';
import type { OwnerStateSnapshot } from '../../control-plane/state/store.js';
import type { Env } from '../../env.js';
import { ApiError, ConflictError } from '../../http/errors.js';
import type { RouteContext } from '../../routes/index.js';
import { ChatSandbox } from '../chat/sandbox.js';
import { isTruthyFlagValue } from '../settings.js';
import { languageOf, Sentences } from './spoken.js';

/** Fleet switch, default on. The name is from the time when only Iris Chat spoke. */
export const SPEECH_ENABLED_FLAG = 'chat_voice_enabled';
export const speechEnabled = (snapshot: OwnerStateSnapshot): boolean => isTruthyFlagValue(snapshot.setting(SPEECH_ENABLED_FLAG), true);

export interface SpeechState {
  /** `missing`: the models were never downloaded. */
  state: 'off' | 'unreachable' | 'missing' | 'downloading' | 'ready';
  bytes: number;
  done: number;
  error: string | null;
  voices: string[];
}
export interface Transcript {
  text: string;
  /** Sentences, in seconds from the start. */
  segments: Array<{ start: number; end: number; text: string }>;
  duration: number;
}
export const SPEECH_FORMATS = ['mp3', 'opus', 'aac', 'flac', 'wav', 'pcm'] as const;
export type SpeechFormat = (typeof SPEECH_FORMATS)[number];
export const VOICES = ['F1', 'F2', 'F3', 'F4', 'F5', 'M1', 'M2', 'M3', 'M4', 'M5'] as const;
export const DEFAULT_VOICE = 'F2';
const NOBODY: SpeechState = { state: 'unreachable', bytes: 0, done: 0, error: null, voices: [] };
/** A recording of 15 minutes takes about two, and others may be before it. */
const HEAR_MS = 10 * 60_000;
/** Until the first sentence: the models may have to be loaded, and other texts be before it. */
const SAY_MS = 2 * 60_000;

export class SpeechService {
  constructor(
    private readonly env: Pick<Env, 'CHAT_VOICE_SOCKET' | 'CHAT_SANDBOX_SOCKET'>,
    private readonly enabled: () => boolean,
    /** Opens recordings: they come from outside, and a decoder is no place for trust. */
    private readonly sandbox: Pick<ChatSandbox, 'available' | 'sound'> = new ChatSandbox(env),
  ) {}

  async state(): Promise<SpeechState> {
    if (!this.enabled()) return { ...NOBODY, state: 'off' };
    return this.call('GET', '/health', undefined, 2000).then(({ body }) => view(body), () => NOBODY);
  }
  /** Downloads the models, once. */
  async prepare(): Promise<SpeechState> {
    if (!this.enabled()) return { ...NOBODY, state: 'off' };
    return view((await this.call('POST', '/prepare', undefined, 5000)).body);
  }
  /** One conversation: a microphone and a loudspeaker. */
  async open(): Promise<WebSocket> {
    await this.ready();
    return new WebSocket(`ws+unix:${this.env.CHAT_VOICE_SOCKET}:/session`, { maxPayload: 16 * 1024 * 1024, perMessageDeflate: false });
  }
  /** What a recording of any kind says. It is not kept. */
  async transcribe(bytes: Buffer): Promise<Transcript> {
    await this.ready();
    if (!(await this.sandbox.available())) throw new ApiError('Recordings cannot be opened right now', { status: 503, code: 'sandbox_unreachable' });
    const sound = await this.sandbox.sound({ name: 'recording', bytes });
    if (!sound) throw wrong('This recording cannot be read', 'speech_file_unreadable');
    if (sound === 'too_long') throw wrong('A recording may have at most 15 minutes', 'speech_file_long');
    const { status, body } = await this.call('POST', '/hear', sound, HEAR_MS);
    if (status !== 200) throw refused(status);
    return body as Transcript;
  }
  /** A text as one sound file, sent while it is being made. Whoever takes it ends it by destroying the stream. */
  async speak(text: string, { voice, speed, format }: { voice: string; speed: number; format: SpeechFormat }): Promise<IncomingMessage> {
    const sentences = Sentences.whole(), pieces = [...sentences.feed(text), ...sentences.end()];
    if (!pieces.length) throw wrong('There is nothing to say in this text', 'speech_text_empty');
    await this.ready();
    const answer = await this.send('POST', '/say', Buffer.from(JSON.stringify({ pieces, voice, speed, format, lang: languageOf(text) })), SAY_MS);
    if (answer.statusCode === 200) return answer;
    answer.resume();
    throw refused(answer.statusCode ?? 0);
  }

  private async ready(): Promise<void> {
    const { state } = await this.state();
    if (state === 'off') throw new ApiError('Speech is switched off', { status: 503, code: 'voice_off' });
    if (state === 'missing' || state === 'downloading') throw missing();
    if (state !== 'ready') throw unreachable();
  }
  /** `timeout` counts until the answer begins. */
  private send(method: string, path: string, body: Buffer | undefined, timeout: number): Promise<IncomingMessage> {
    return new Promise<IncomingMessage>((resolve, reject) => {
      const call = request({ socketPath: this.env.CHAT_VOICE_SOCKET, method, path, headers: { host: 'chat-voice', 'content-length': body?.length ?? 0 } });
      const timer = setTimeout(() => call.destroy(new Error('no answer in time')), timeout);
      call.on('response', (response) => {
        clearTimeout(timer);
        resolve(response);
      });
      call.on('error', (error) => {
        clearTimeout(timer);
        reject(error);
      });
      call.end(body);
    }).catch(() => {
      throw unreachable();
    });
  }
  private async call(method: string, path: string, body: Buffer | undefined, timeout: number): Promise<{ status: number; body: unknown }> {
    const answer = await this.send(method, path, body, timeout), status = answer.statusCode ?? 0;
    answer.setTimeout(timeout, () => answer.destroy(new Error('no answer in time')));
    try {
      const parts: Buffer[] = [];
      for await (const part of answer) parts.push(part as Buffer);
      return { status, body: status === 200 ? JSON.parse(Buffer.concat(parts).toString('utf8')) : null };
    } catch {
      throw unreachable();
    }
  }
}
/** For everything but Iris Chat, which also asks its own switch. */
export function createSpeechService(ctx: Pick<RouteContext, 'db' | 'env'>): SpeechService {
  return new SpeechService(ctx.env, () => speechEnabled(ownerRuntimeFor(ctx.db).state.snapshot()));
}
const wrong = (message: string, code: string) => new ApiError(message, { status: 400, code, type: 'invalid_request_error' });
const missing = () => new ConflictError('Speech is not set up yet', 'voice_missing');
const unreachable = () => new ApiError('The voice service does not answer', { status: 503, code: 'voice_unreachable' });
const refused = (status: number) => (status === 409 ? missing() : status === 503 ? new ApiError('The voice service has enough to do; try again in a moment', { status: 503, code: 'speech_busy' }) : unreachable());
function view(body: unknown): SpeechState {
  const { state, bytes, done, error, voices } = body as SpeechState;
  return { state, bytes, done, error: error || null, voices };
}
