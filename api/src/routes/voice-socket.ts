/** What every microphone of a console page or a phone has in common: who may keep it open, how many, and when it is over. */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { WebSocket } from 'ws';
import { ApiError, ValidationError } from '../http/errors.js';
import type { Browser, VoiceLine } from '../services/speech/line.js';
import { whileThere } from '../ws/guard.js';

/** Microphones and loudspeakers of one user at the same time. */
const MAX_TALKS = 3;
type Line = VoiceLine & { open(): Promise<void> };

export interface VoiceSocketOptions {
  user(req: FastifyRequest): number;
  /** Calls `end` once this user may no longer speak here; null when that is already so (see `ws/guard.ts`). */
  watch(req: FastifyRequest, end: (code: number, reason: string) => void): (() => void) | null;
  /** The first message says what it is for. */
  begin(req: FastifyRequest, order: unknown, browser: Browser, failed: (error: unknown) => void): Line;
}

/** Closes with 4001 (signed out) or 4003 and a reason; what goes over it is docs/speech.md, "The socket". */
export function voiceSocket(app: FastifyInstance, options: VoiceSocketOptions): (socket: WebSocket, req: FastifyRequest) => void {
  const talks = new Map<number, number>(), open = new Set<() => void>();
  app.addHook('preClose', async () => {
    for (const end of [...open]) end();
  });
  return (socket, req) => {
    const userId = options.user(req);
    let line: Line | undefined, unwatch: (() => void) | null = null, closed = false;
    const end = (code = 1000, reason = '') => {
      if (closed) return;
      closed = true;
      unping();
      unwatch?.();
      open.delete(end);
      const left = (talks.get(userId) ?? 1) - 1;
      if (left > 0) talks.set(userId, left);
      else talks.delete(userId);
      line?.end();
      try { socket.close(code, reason.slice(0, 120)); } catch { /* already gone */ }
    };
    const failed = (error: unknown) => {
      if (!(error instanceof ApiError)) req.log.error({ err: error }, 'voice failed');
      end(4003, error instanceof ApiError ? error.code : 'voice_failed');
    };
    const unping = whileThere(socket, () => end());
    talks.set(userId, (talks.get(userId) ?? 0) + 1);
    open.add(end);
    socket.on('close', () => end());
    socket.on('error', () => end());
    unwatch = options.watch(req, end);
    if (!unwatch) return;
    if (talks.get(userId)! > MAX_TALKS) return end(4003, 'voice_busy');
    socket.on('message', (data: Buffer, binary: boolean) => {
      try {
        if (binary) return line?.microphone(data);
        const order: unknown = JSON.parse(data.toString('utf8'));
        if (line) return line.order(order);
        line = options.begin(req, order, {
          json: (event) => { if (!closed) socket.send(JSON.stringify(event)); },
          sound: (bytes) => { if (!closed) socket.send(bytes, { binary: true }); },
          close: (code, reason) => (code === 1000 ? end() : end(4003, reason)),
        }, failed);
        line.open().catch(failed);
      } catch (error) {
        failed(error instanceof SyntaxError ? new ValidationError('Not JSON') : error);
      }
    });
  };
}
