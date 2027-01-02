/** Dictation of the app in messages to agents (docs/speech.md): the recording is the body, the answer is what it says. Nothing is kept, so a repeat is harmless. */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { ValidationError } from '../../http/errors.js';
import type { Capability } from '../../security/capabilities.js';
import type { SpeechService } from '../../services/speech/service.js';

const RECORDING_BYTES = 25 * 1024 * 1024;

export async function registerCompanionSpeech(app: FastifyInstance, speech: Pick<SpeechService, 'transcribe'>, auth: (req: FastifyRequest, capability: Capability) => Promise<unknown>): Promise<void> {
  await app.register(async (app) => {
    app.removeAllContentTypeParsers();
    app.addContentTypeParser('*', { parseAs: 'buffer', bodyLimit: RECORDING_BYTES }, (_req, body, done) => done(null, body));
    app.post('/companion/v1/speech/transcriptions', {
      bodyLimit: RECORDING_BYTES,
      // Before the body is read: a stranger sends no 25 MB.
      onRequest: async (req) => void (await auth(req, 'agent_portal.manage')),
    }, async (req) => {
      if (!Buffer.isBuffer(req.body) || !req.body.length) throw new ValidationError('Send the recording as the request body');
      const { text } = await speech.transcribe(req.body);
      return { text };
    });
  });
}
