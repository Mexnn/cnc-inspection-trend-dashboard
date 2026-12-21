import { Router } from 'express';
import { rateLimit } from 'express-rate-limit';
import { z } from 'zod';
import { requireAdmin, requireSession, type SessionLookup } from '../auth/authorization.js';
import { csrfProtection } from '../auth/csrf.js';
import type { AuthConfig } from '../auth/router.js';
import type { createFormMonitorStore } from './store.js';

const path = '/api/v1/admin/form-notices';
const claim = z.strictObject({});
const shown = z.strictObject({ eventId: z.uuid(), token: z.uuid() });
const acknowledge = z.strictObject({ eventId: z.uuid(), claimToken: z.uuid().optional() });
type Store = Pick<ReturnType<typeof createFormMonitorStore>, 'claim' | 'shown' | 'acknowledge'>;

export function formNoticeRouter(config: AuthConfig, lookup: SessionLookup, store: Store) {
  const router = Router();
  router.use(path, (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); },
    requireSession(config, lookup), requireAdmin,
    rateLimit({ windowMs: 900_000, limit: 180, standardHeaders: 'draft-8', legacyHeaders: false,
      keyGenerator: (_req, res) => res.locals.user.userId as string,
      handler: (_req, res) => res.status(429).json({ error: { code: 'FORM_NOTICE_RATE_LIMIT' } }),
    }),
    csrfProtection({ ...config, secret: config.csrfSecret }, request => {
      const sessionId: unknown = request.res?.locals.sessionId;
      return typeof sessionId === 'string' ? sessionId : 'anonymous';
    }));
  for (const [action, schema] of [['claim', claim], ['shown', shown], ['acknowledge', acknowledge]] as const) {
    router.post(path + '/' + action, async (req, res) => {
      const input = schema.safeParse(req.body);
      if (!input.success || Object.keys(req.query).length)
        return res.status(400).json({ error: { code: 'INVALID_REQUEST' } });
      const actor = res.locals.user.userId as string;
      try {
        if ('token' in input.data)
          return await store.shown(actor, input.data.eventId, input.data.token)
            ? res.json({ data: true }) : res.status(409).json({ error: { code: 'FORM_NOTICE_CLAIM_EXPIRED' } });
        if ('eventId' in input.data)
          return await store.acknowledge(actor, input.data.eventId, ...(input.data.claimToken ? [input.data.claimToken] : []))
            ? res.json({ data: true }) : res.status(404).json({ error: { code: 'NOT_FOUND' } });
        return res.json({ data: await store.claim(actor) });
      } catch {
        return res.status(503).json({ error: { code: 'FORM_NOTICE_UNAVAILABLE' } });
      }
    });
  }
  return router;
}
