import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import cookie from '@fastify/cookie';
import { envelopePlugin } from '../../../src/http/plugins/envelope.js';
import { requestIdPlugin } from '../../../src/http/plugins/request-id.js';
import { registerOpenAiCompatRoutes } from '../../../src/routes/v1/index.js';
import { ChatSandbox } from '../../../src/services/chat/sandbox.js';
import type { OpenAiKeyService } from '../../../src/services/openai-keys.js';
import { fakeVoice, type FakeVoice } from '../../helpers/voice-service.js';
import { memoryOwner, type MemoryOwner } from '../../helpers/memory-owner.js';

const key = `sk-cdx-${'d'.repeat(64)}`, headers = { authorization: `Bearer ${key}` };

describe('/v1/audio', () => {
  let app: FastifyInstance, voice: FakeVoice, owner: MemoryOwner, page: string;
  const sound = vi.spyOn(ChatSandbox.prototype, 'sound'), available = vi.spyOn(ChatSandbox.prototype, 'available');

  beforeAll(async () => {
    voice = await fakeVoice();
    owner = memoryOwner({ versions: [{ name: 'engine_codex_disabled', version: '1', updatedAt: '2026-01-01T00:00:00Z' }] });
    app = Fastify({ logger: false });
    app.decorateRequest('clientIp', '127.0.0.1');
    await app.register(cookie);
    await app.register(requestIdPlugin);
    await app.register(envelopePlugin);
    await registerOpenAiCompatRoutes(app, { db: owner.db, env: { CHAT_VOICE_SOCKET: voice.socket, CHAT_SANDBOX_SOCKET: '/nowhere' } as never, keyring: {} as never }, {
      keys: { findActiveByBearer: async (token: string) => (token === key ? { id: 4, engine: 'codex', source: null, fallback: null, backendEngine: null } : null), touch: async () => {} } as unknown as OpenAiKeyService,
      killSwitch: { isDisabled: async () => false, throwIfDisabled: async () => {} },
      adapter: null,
    });
    page = await app.listen({ port: 0, host: '127.0.0.1' });
  });
  beforeEach(() => {
    Object.assign(voice, { state: 'ready', status: 200 });
    voice.said.length = voice.heard.length = 0;
    available.mockResolvedValue(true);
    sound.mockResolvedValue(Buffer.from([1, 2]));
  });
  afterAll(async () => {
    await app.close();
    await voice.close();
    owner.close();
    vi.restoreAllMocks();
  });

  const transcribe = async (fields: Record<string, string> = {}, file: Blob | null = new Blob(['OggS…'])) => {
    const form = new FormData();
    for (const [name, value] of Object.entries({ model: 'whisper-1', ...fields })) form.append(name, value);
    if (file) form.append('file', file, 'memo.ogg');
    return fetch(`${page}/v1/audio/transcriptions`, { method: 'POST', headers, body: form });
  };
  const speak = (body: object, over: Record<string, string> = headers) => fetch(`${page}/v1/audio/speech`, { method: 'POST', headers: { 'content-type': 'application/json', ...over }, body: JSON.stringify({ model: 'tts-1', voice: 'alloy', input: 'Guten Morgen. Das ist ein Test und er ist kurz.', ...body }) });
  const error = async (response: Response) => ({ status: response.status, ...((await response.json()) as { error: { code: string; param?: string } }).error });

  it('writes down what a recording says, in every format', async () => {
    const plain = await transcribe();
    expect([plain.status, await plain.json()]).toEqual([200, { text: 'Guten Morgen. Wie geht es dir?' }]);
    expect(sound.mock.lastCall![0].bytes.toString()).toBe('OggS…');
    expect(voice.heard).toEqual([Buffer.from([1, 2])]);
    expect(await (await transcribe({ response_format: 'text' })).text()).toBe('Guten Morgen. Wie geht es dir?\n');
    expect(await (await transcribe({ response_format: 'srt' })).text()).toBe('1\n00:00:00,080 --> 00:00:01,500\nGuten Morgen.\n\n2\n00:00:01,500 --> 01:01:01,250\nWie geht es dir?\n\n');
    expect(await (await transcribe({ response_format: 'vtt' })).text()).toMatch(/^WEBVTT\n\n00:00:00\.080 --> 00:00:01\.500\nGuten Morgen\.\n/);
    expect(await (await transcribe({ response_format: 'verbose_json', 'timestamp_granularities[]': 'segment' })).json()).toMatchObject({ task: 'transcribe', language: 'german', duration: 3.5, segments: [{ id: 0, start: 0.08, end: 1.5, text: 'Guten Morgen.' }, { id: 1 }] });
  });
  it('names what has no effect and refuses what it cannot do', async () => {
    expect((await transcribe({ language: 'de', prompt: 'Iris' })).headers.get('x-gateway-ignored')).toBe('language, prompt');
    expect(await error(await transcribe({ stream: 'true' }))).toMatchObject({ status: 400, param: 'stream' });
    expect(await error(await transcribe({ 'timestamp_granularities[]': 'word' }))).toMatchObject({ status: 400, param: 'timestamp_granularities' });
    expect(await error(await transcribe({ response_format: 'diarized_json' }))).toMatchObject({ status: 400, param: 'response_format' });
    expect(await error(await transcribe({}, null))).toMatchObject({ status: 400, param: 'file' });
    expect(await error(await transcribe({}, new Blob([new Uint8Array(25 * 1024 * 1024 + 1)])))).toMatchObject({ status: 413, code: 'file_too_large' });
    sound.mockResolvedValue('too_long');
    expect(await error(await transcribe())).toMatchObject({ status: 400, code: 'speech_file_long' });
    sound.mockResolvedValue(null);
    expect(await error(await transcribe())).toMatchObject({ status: 400, code: 'speech_file_unreadable' });
  });
  it('speaks a text in whole sentences', async () => {
    const response = await speak({});
    expect([response.status, response.headers.get('content-type'), await response.text()]).toEqual([200, 'audio/mpeg', 'first second']);
    expect(voice.said).toEqual([{ pieces: ['Guten Morgen.', 'Das ist ein Test und er ist kurz.'], voice: 'F2', lang: 'de', speed: 1.05, format: 'mp3' }]);
    const other = await speak({ voice: 'm3', response_format: 'opus', speed: 4, instructions: 'whisper' });
    expect([other.headers.get('content-type'), other.headers.get('x-gateway-ignored')]).toEqual(['audio/ogg', 'instructions, speed']);
    expect(voice.said[1]).toMatchObject({ voice: 'M3', speed: 1.5, format: 'opus' });
    await other.text();
  });
  it('refuses a text it cannot speak', async () => {
    for (const [body, param] of [[{ input: 'x'.repeat(4097) }, 'input'], [{ voice: 'nobody' }, 'voice'], [{ response_format: 'exe' }, 'response_format'], [{ stream_format: 'sse' }, 'stream_format']] as const)
      expect(await error(await speak(body))).toMatchObject({ status: 400, param });
    expect(await error(await speak({ input: '---' }))).toMatchObject({ status: 400, code: 'speech_text_empty' });
  });
  it('says why it cannot answer, in a way no client repeats in vain', async () => {
    voice.state = 'missing';
    expect(await error(await speak({}))).toMatchObject({ status: 400, code: 'voice_missing' });
    expect(await error(await transcribe())).toMatchObject({ status: 400, code: 'voice_missing' });
    Object.assign(voice, { state: 'ready', status: 503 });
    expect(await error(await speak({}))).toMatchObject({ status: 503, code: 'speech_busy' });
    expect((await speak({}, { authorization: 'Bearer wrong' })).status).toBe(401);
  });
});
