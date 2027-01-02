/**
 * `/v1/audio/transcriptions` and `/v1/audio/speech` from the stack's own voice
 * service (docs/speech.md, "For programs"). No engine answers here, so neither a
 * backend nor its switch matters. With source `upstream` the request went to
 * OpenAI before these handlers; neither side ever steps in for the other.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest, preHandlerHookHandler } from 'fastify';
import { z } from 'zod';
import { ApiError } from '../../http/errors.js';
import { raw } from '../../http/reply.js';
import { nameIgnored } from '../../services/gateway-emulated/controls.js';
import { DEFAULT_VOICE, SPEECH_FORMATS, VOICES, type SpeechFormat, type SpeechService, type Transcript } from '../../services/speech/service.js';
import { languageOf } from '../../services/speech/spoken.js';

/** What OpenAI takes, and room for the other fields of the form. */
const AUDIO_BYTES = 25 * 1024 * 1024;
const FORM_BYTES = AUDIO_BYTES + 64 * 1024;
const JSON_BYTES = 64 * 1024;
const TEXT_CHARS = 4096;
/** OpenAI's voices are not ours: each of its names always means the same one of ours. */
const OPENAI_VOICES: Record<string, string> = {
  alloy: DEFAULT_VOICE, ash: 'M1', ballad: 'M2', cedar: 'M1', coral: 'F1', echo: 'M3', fable: 'M4', marin: 'F1', nova: 'F3', onyx: 'M5', sage: 'F4', shimmer: 'F5', verse: 'M2',
};
const MEDIA: Record<SpeechFormat, string> = { mp3: 'audio/mpeg', opus: 'audio/ogg', aac: 'audio/aac', flac: 'audio/flac', wav: 'audio/wav', pcm: 'audio/pcm' };
const TRANSCRIPT_FORMATS = ['json', 'text', 'verbose_json', 'srt', 'vtt'];

const bad = (message: string, param?: string, code = 'invalid_value', status = 400) => new ApiError(message, { status, code, type: 'invalid_request_error', ...(param ? { param } : {}) });

const speechSchema = z.object({
  model: z.string().optional(),
  input: z.string().min(1).max(TEXT_CHARS),
  voice: z.union([z.string(), z.object({ id: z.string() }).transform(({ id }) => id)]),
  response_format: z.enum(SPEECH_FORMATS).default('mp3'),
  speed: z.number().min(0.25).max(4).default(1),
  stream_format: z.literal('audio').optional(),
});

/** In a scope whose bodies nobody read (`installRawBodyPassthrough`): a forward takes them as they came. */
export function registerAudioRoutes(app: FastifyInstance, speech: Pick<SpeechService, 'transcribe' | 'speak'>, preHandler: preHandlerHookHandler[]): void {
  app.post('/v1/audio/transcriptions', { preHandler }, async (req, reply) => {
    const form = await formOf(req), file = form.get('file');
    if (!(file instanceof Blob)) throw bad('Send the recording as `file`', 'file', 'missing_required_parameter');
    if (file.size > AUDIO_BYTES) throw tooLarge();
    const text = (name: string) => form.getAll(name).filter((value): value is string => typeof value === 'string').at(-1) ?? '';
    const format = text('response_format') || 'json';
    if (!TRANSCRIPT_FORMATS.includes(format)) throw bad(`response_format must be one of ${TRANSCRIPT_FORMATS.join(', ')}`, 'response_format');
    if (text('stream') === 'true') throw bad('Transcriptions are not streamed here', 'stream', 'unsupported_parameter');
    if ([...form.getAll('timestamp_granularities[]'), ...form.getAll('timestamp_granularities')].includes('word')) throw bad('There are times for sentences, not for words', 'timestamp_granularities', 'unsupported_parameter');
    nameIgnored(reply, ['language', 'prompt', 'temperature', 'chunking_strategy', 'include[]'].filter((name) => form.has(name)));
    return transcript(reply, format, await speech.transcribe(Buffer.from(await file.arrayBuffer())).catch(permanent));
  });

  app.post('/v1/audio/speech', { preHandler }, async (req, reply) => {
    const body = jsonOf(await bodyOf(req, JSON_BYTES)), { data, error } = speechSchema.safeParse(body);
    if (!data) {
      const issue = error.issues[0]!;
      throw bad(`${issue.path.join('.') || 'body'}: ${issue.message}`, issue.path.join('.'));
    }
    const voice = (VOICES as readonly string[]).includes(data.voice.toUpperCase()) ? data.voice.toUpperCase() : OPENAI_VOICES[data.voice.toLowerCase()];
    if (!voice) throw bad(`voice must be one of ${[...VOICES, ...Object.keys(OPENAI_VOICES)].join(', ')}`, 'voice');
    const instructions = (body as { instructions?: unknown }).instructions;
    // 1 is the voice's own pace; what it can do around that is narrower than what the API allows.
    const speed = Math.min(1.5, Math.max(0.7, data.speed * 1.05));
    nameIgnored(reply, [...(instructions ? ['instructions'] : []), ...(speed === data.speed * 1.05 ? [] : ['speed'])]);
    const sound = await speech.speak(data.input, { voice, speed, format: data.response_format }).catch(permanent);
    return raw(reply).header('content-type', MEDIA[data.response_format]).send(sound);
  });
}

/** SDKs repeat a 409 and a 503; asking again does not set up the service. */
function permanent(error: unknown): never {
  if (error instanceof ApiError && (error.code === 'voice_missing' || error.code === 'voice_off')) throw bad(`${error.message} on this server`, undefined, error.code);
  throw error;
}

const tooLarge = () => bad('A recording may have at most 25 MB', 'file', 'file_too_large', 413);
async function bodyOf(req: FastifyRequest, limit: number): Promise<Buffer> {
  const parts: Buffer[] = [];
  let size = 0;
  if (Number(req.headers['content-length'] ?? 0) > limit) throw tooLarge();
  for await (const part of req.raw) {
    size += (part as Buffer).length;
    if (size > limit) throw tooLarge();
    parts.push(part as Buffer);
  }
  return Buffer.concat(parts);
}
function jsonOf(body: Buffer): unknown {
  try {
    const value: unknown = JSON.parse(body.toString('utf8'));
    if (value && typeof value === 'object') return value;
  } catch { /* said below */ }
  throw bad('Send a JSON object');
}
async function formOf(req: FastifyRequest): Promise<FormData> {
  const type = req.headers['content-type'] ?? '';
  if (!/^multipart\/form-data\s*;/i.test(type)) throw bad('Send multipart/form-data with the recording as `file`', 'file');
  const body = await bodyOf(req, FORM_BYTES);
  return new Response(new Uint8Array(body), { headers: { 'content-type': type } }).formData().catch(() => {
    throw bad('This is not valid multipart/form-data');
  });
}

function transcript(reply: FastifyReply, format: string, { text, segments, duration }: Transcript): unknown {
  switch (format) {
    case 'json':
      return { text };
    case 'verbose_json': {
      const language = languageOf(text);
      return {
        task: 'transcribe', text, duration,
        language: language === 'na' ? 'unknown' : new Intl.DisplayNames(['en'], { type: 'language' }).of(language)!.toLowerCase(),
        // The model gives no such numbers; clients expect the fields.
        segments: segments.map((segment, id) => ({ id, seek: 0, ...segment, tokens: [], temperature: 0, avg_logprob: 0, compression_ratio: 0, no_speech_prob: 0 })),
      };
    }
    case 'text':
      return raw(reply).type('text/plain; charset=utf-8').send(`${text}\n`);
    case 'srt':
      return raw(reply).type('application/x-subrip; charset=utf-8').send(segments.map((segment, at) => `${at + 1}\n${clock(segment.start, ',')} --> ${clock(segment.end, ',')}\n${segment.text}\n\n`).join(''));
    default:
      return raw(reply).type('text/vtt; charset=utf-8').send(`WEBVTT\n\n${segments.map((segment) => `${clock(segment.start, '.')} --> ${clock(segment.end, '.')}\n${segment.text}\n\n`).join('')}`);
  }
}
function clock(seconds: number, point: string): string {
  const all = Math.round(seconds * 1000), two = (value: number) => String(Math.floor(value)).padStart(2, '0');
  return `${two(all / 3_600_000)}:${two((all / 60_000) % 60)}:${two((all / 1000) % 60)}${point}${String(all % 1000).padStart(3, '0')}`;
}
