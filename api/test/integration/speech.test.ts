/** The switch, the models and the microphone outside Iris Chat, and the app's recordings. */
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { WebSocket } from 'ws';
import { registerAdminSpeechRoutes } from '../../src/routes/admin/speech/index.js';
import { registerCompanionSpeech } from '../../src/routes/companion/speech.js';
import { ForbiddenError } from '../../src/http/errors.js';
import { ChatSandbox } from '../../src/services/chat/sandbox.js';
import { createSpeechService } from '../../src/services/speech/service.js';
import { sha256Hex } from '../../src/security/hash.js';
import { buildRouteApp } from '../helpers/build-route-app.js';
import { memoryOwner, type MemoryOwner } from '../helpers/memory-owner.js';
import { loadTestEnv } from '../helpers/test-keyring.js';
import { fakeVoice, type FakeVoice } from '../helpers/voice-service.js';

const at = (ms = 0) => new Date(Date.now() + ms).toISOString();

describe('speech outside Iris Chat', () => {
  let app: FastifyInstance, voice: FakeVoice, owner: MemoryOwner, page: string, allowed = true;
  const env = loadTestEnv();
  beforeAll(async () => {
    voice = await fakeVoice();
    const user = (id: number, accessLevel: string) => ({ id, username: `u${id}`, email: `u${id}@example.invalid`, name: `U${id}`, passwordHash: 'x', accessLevel, active: 1, createdAt: at(), updatedAt: at() });
    // Iris Chat is off: nothing here may depend on it.
    owner = memoryOwner({
      versions: [{ name: 'chat_enabled', version: '0', updatedAt: at() }],
      adminUsers: [user(1, 'owner')],
      adminSessions: [{ id: 1, userId: 1, tokenHash: sha256Hex('cookie'), createdAt: at(), lastSeenAt: at(), expiresAt: at(3_600_000) }],
    });
    app = await buildRouteApp();
    app.addHook('onRequest', async (req) => void Object.assign(req, { admin: { user: { id: 1 }, session: { id: 1 } } }));
    const ctx = { db: owner.db, env: { ...env, CHAT_VOICE_SOCKET: voice.socket }, keyring: {} } as never;
    await registerAdminSpeechRoutes(app, ctx);
    await registerCompanionSpeech(app, createSpeechService(ctx), async () => {
      if (!allowed) throw new ForbiddenError();
    });
    page = new URL(await app.listen({ port: 0, host: '127.0.0.1' })).host;
    vi.spyOn(ChatSandbox.prototype, 'available').mockResolvedValue(true);
    vi.spyOn(ChatSandbox.prototype, 'sound').mockResolvedValue(Buffer.from([1, 2]));
  });
  beforeEach(() => {
    Object.assign(voice, { state: 'ready', status: 200 });
    allowed = true;
  });
  afterAll(async () => {
    await app.close();
    await voice.close();
    owner.close();
    vi.restoreAllMocks();
  });
  const call = async (method: 'GET' | 'PUT' | 'POST', path: string, payload?: object) => (await app.inject({ method, url: `/admin/speech${path}`, ...(payload ? { payload } : {}) })).json();
  const dictate = async (headers: Record<string, string> = {}) => {
    const events: Array<Record<string, unknown>> = [], socket = new WebSocket(`ws://${page}/admin/speech/dictate`, { headers: { origin: `http://${page}`, cookie: `${env.ADMIN_SESSION_COOKIE}=cookie`, ...headers } });
    const closed = new Promise<{ code: number; reason: string }>((resolve) => socket.on('close', (code, reason) => resolve({ code, reason: reason.toString() })));
    socket.on('message', (data: Buffer) => void events.push(JSON.parse(data.toString()) as Record<string, unknown>));
    await new Promise((resolve, reject) => socket.on('open', resolve).on('error', reject));
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify({ type: 'start', mode: 'dictate' }));
    return { socket, events, closed };
  };

  it('has one switch for everything, and the models on request', async () => {
    expect(await call('GET', '')).toMatchObject({ enabled: true, state: 'ready' });
    expect(await call('PUT', '', { enabled: false })).toMatchObject({ enabled: false, state: 'off' });
    expect(await call('GET', '/status')).toMatchObject({ state: 'off' });
    expect(await call('PUT', '', { enabled: true })).toMatchObject({ enabled: true, state: 'ready' });
    voice.state = 'missing';
    expect(await call('GET', '/status')).toMatchObject({ state: 'missing' });
    expect(await call('POST', '/prepare')).toMatchObject({ enabled: true, state: 'downloading', bytes: 10, done: 4 });
  });
  it('turns a microphone into text until it is switched off', async () => {
    const { socket, events, closed } = await dictate();
    await vi.waitFor(() => expect(events).toContainEqual({ type: 'ready' }));
    expect(voice.orders[0]).toEqual({ type: 'listen', playing: false, patience: 0.9 });
    voice.tell({ type: 'heard', text: 'Bau bitte', final: false });
    voice.tell({ type: 'heard', text: 'Bau bitte das Haus.', final: true });
    socket.send(JSON.stringify({ type: 'finish' }));
    await vi.waitFor(() => expect(events.map((event) => event.text ?? event.type)).toEqual(['ready', 'Bau bitte', 'Bau bitte das Haus.', 'finished']));
    await call('PUT', '', { enabled: false });
    expect(await closed).toEqual({ code: 4003, reason: 'voice_off' });
    await call('PUT', '', { enabled: true });
  });
  it('lets no other page and nobody signed out near the microphone', async () => {
    await expect(dictate({ origin: 'https://evil.example' })).rejects.toThrow();
    expect((await (await dictate({ cookie: 'x=y' })).closed).code).toBe(4001);
    voice.state = 'missing';
    expect(await (await dictate()).closed).toEqual({ code: 4003, reason: 'voice_missing' });
  });
  it('takes a recording of the app', async () => {
    const send = async (payload: Buffer) => {
      const response = await app.inject({ method: 'POST', url: '/companion/v1/speech/transcriptions', headers: { 'content-type': 'audio/mp4' }, payload });
      return { ...response.json(), status: response.statusCode };
    };
    expect(await send(Buffer.from('ftyp'))).toMatchObject({ status: 200, text: 'Guten Morgen. Wie geht es dir?' });
    expect((await send(Buffer.alloc(0))).status).toBe(422);
    expect((await send(Buffer.alloc(25 * 1024 * 1024 + 1))).status).toBe(413);
    voice.state = 'missing';
    expect(await send(Buffer.from('ftyp'))).toMatchObject({ status: 409 });
    allowed = false;
    expect((await send(Buffer.from('ftyp'))).status).toBe(403);
  });
});
