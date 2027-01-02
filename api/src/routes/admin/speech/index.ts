/** Hearing and speaking for the whole fleet (docs/speech.md): the switch, the models, and the microphone of the console outside Iris Chat. */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { ForbiddenError, ValidationError } from '../../../http/errors.js';
import { ownerRuntimeFor } from '../../../control-plane/state/runtime.js';
import { AdminEventsService } from '../../../services/admin-events.js';
import { SettingsService } from '../../../services/settings.js';
import { Dictation } from '../../../services/speech/dictation.js';
import { createSpeechService, SPEECH_ENABLED_FLAG, speechEnabled } from '../../../services/speech/service.js';
import { sameOrigin, whileSignedIn } from '../../../ws/guard.js';
import { registerWebsocketTransport } from '../../../ws/transport.js';
import type { RouteContext } from '../../index.js';
import { voiceSocket } from '../../voice-socket.js';

const startSchema = z.strictObject({ type: z.literal('start'), mode: z.literal('dictate') });

export async function registerAdminSpeechRoutes(app: FastifyInstance, ctx: RouteContext): Promise<void> {
  const speech = createSpeechService(ctx), on = () => speechEnabled(ownerRuntimeFor(ctx.db).state.snapshot());
  const view = async () => ({ enabled: on(), ...(await speech.state()) });
  app.get('/admin/speech', { preHandler: app.requireAdmin }, view);
  app.put('/admin/speech', { preHandler: app.requireAdmin }, async (req) => {
    const { data } = z.strictObject({ enabled: z.boolean() }).safeParse(req.body);
    if (!data) throw new ValidationError('enabled must be true or false', { param: 'enabled' });
    await new SettingsService(ctx.db).set(SPEECH_ENABLED_FLAG, data.enabled ? '1' : '0');
    await new AdminEventsService(ctx.db).record({ type: 'speech.module', payload: { user_id: req.admin!.user.id, enabled: data.enabled } });
    return view();
  });
  app.post('/admin/speech/prepare', { preHandler: app.requireAdmin }, async () => ({ enabled: on(), ...(await speech.prepare()) }));
  /** For whoever writes to agents: whether the microphone works. */
  app.get('/admin/speech/status', { preHandler: app.requireAdmin }, async () => ({ state: (await speech.state()).state }));

  await registerWebsocketTransport(app);
  app.get('/admin/speech/dictate', {
    websocket: true,
    preHandler: [app.requireAdmin, async (req: FastifyRequest) => {
      if (!sameOrigin(req.headers.origin, req.headers.host, ctx.env.PUBLIC_BASE_URL)) throw new ForbiddenError('Origin not allowed', 'origin_not_allowed');
    }],
  }, voiceSocket(app, {
    user: (req) => req.admin!.user.id,
    watch: (req, end) => whileSignedIn(ctx, req, 'agent_portal.read', () => (on() ? end(4001, 'signed out') : end(4003, 'voice_off')), on),
    begin: (_req, order, browser) => {
      if (!startSchema.safeParse(order).success) throw new ValidationError('Unknown order');
      return new Dictation(speech, browser);
    },
  }));
}
