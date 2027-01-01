import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import type { AppContext } from '../context.js';
import { badRequest } from '../context.js';
import { actor, requireAuth } from '../auth/guards.js';
import { audit } from '../lib/audit.js';
import { SmsError } from '../lib/sms.js';
import * as C from '../services/callerChecks.js';

/** Caller verification: text a code to a mobile number, then check the code the caller reads back. */
export async function callerCheckRoutes(app: FastifyInstance, ctx: AppContext) {
  const signedIn = { preHandler: requireAuth(ctx) };
  const staff = { preHandler: requireAuth(ctx, { roles: ['sender', 'admin'] }) };
  const send = { preHandler: requireAuth(ctx, { roles: ['sender', 'admin'] }), config: { rateLimit: { max: 30, timeWindow: '10 minutes' } } };
  const guess = { preHandler: requireAuth(ctx, { roles: ['sender', 'admin'] }), config: { rateLimit: { max: 60, timeWindow: '10 minutes' } } };
  const admin = { preHandler: requireAuth(ctx, { roles: ['admin'] }) };
  const adminRecent = { preHandler: requireAuth(ctx, { roles: ['admin'], recent: true }) };
  const idParam = z.object({ id: z.string().uuid() });
  const me = (req: FastifyRequest) => req.auth!.user;

  /** Whether to show the feature to this person at all, and the few facts the page needs. */
  app.get('/api/caller-checks/status', signedIn, async (req) => {
    const a = await C.availability(ctx, ctx.db, me(req));
    const s = await ctx.settings.get('callerCheck');
    return { available: a.available, reason: a.reason, codeDigits: C.CODE_DIGITS, codeTtlSeconds: s.codeTtlSeconds, defaultCountryCode: s.defaultCountryCode, allowedPrefixes: s.allowedPrefixes };
  });

  app.get('/api/caller-checks', staff, async (req) => ({ checks: await C.recent(ctx, me(req)) }));

  app.post('/api/caller-checks', send, async (req, reply) => {
    const body = z.object({ phone: z.string().min(5).max(40), reference: z.string().max(120).optional() }).parse(req.body);
    const check = await C.startCheck(ctx, me(req), body, actor(req));
    reply.code(201);
    return { check };
  });

  app.post('/api/caller-checks/:id/resend', send, async (req) => ({ check: await C.resend(ctx, me(req), idParam.parse(req.params).id, actor(req)) }));

  app.post('/api/caller-checks/:id/confirm', guess, async (req) => {
    const { code } = z.object({ code: z.string().min(1).max(20) }).parse(req.body);
    return C.confirm(ctx, me(req), idParam.parse(req.params).id, code, actor(req));
  });

  app.post('/api/caller-checks/:id/cancel', staff, async (req) => ({ check: await C.cancel(ctx, me(req), idParam.parse(req.params).id, actor(req)) }));

  // ------------------------------------------------------------ administration
  /** Who may use it when access is limited to chosen people. */
  app.get('/api/admin/caller-check/members', admin, async () => {
    const r = await ctx.db.query<{ id: string; email: string; display_name: string }>(`SELECT u.id, u.email::text AS email, u.display_name FROM caller_check_members m JOIN users u ON u.id = m.user_id ORDER BY u.email`);
    return { members: r.rows.map((u) => ({ id: u.id, email: u.email, displayName: u.display_name })) };
  });

  app.put('/api/admin/caller-check/members', adminRecent, async (req) => {
    const { memberIds } = z.object({ memberIds: z.array(z.string().uuid()).max(2000) }).parse(req.body);
    const want = [...new Set(memberIds)];
    await ctx.db.tx(async (c) => {
      await c.query(`LOCK TABLE caller_check_members IN SHARE ROW EXCLUSIVE MODE`);
      const ok = await c.query<{ id: string; email: string }>(`SELECT id, email::text AS email FROM users WHERE id = ANY($1::uuid[]) AND role IN ('sender','admin')`, [want]);
      if (ok.rowCount !== want.length) throw badRequest('Only people with the sender or administrator role can be chosen', 'not_a_sender');
      const before = await c.query<{ id: string; email: string }>(`SELECT u.id, u.email::text AS email FROM caller_check_members m JOIN users u ON u.id = m.user_id`);
      const had = new Set(before.rows.map((r) => r.id));
      const added = ok.rows.filter((u) => !had.has(u.id));
      const removed = before.rows.filter((u) => !want.includes(u.id));
      for (const u of added) await c.query(`INSERT INTO caller_check_members(user_id, added_by) VALUES ($1,$2)`, [u.id, req.auth!.user.id]);
      if (removed.length) await c.query(`DELETE FROM caller_check_members WHERE user_id = ANY($1::uuid[])`, [removed.map((u) => u.id)]);
      if (added.length || removed.length) {
        await audit(c, { ...actor(req), eventType: 'admin.caller_check_members', details: { ...(added.length ? { allowed: added.map((u) => u.email) } : {}), ...(removed.length ? { withdrawn: removed.map((u) => u.email) } : {}) } });
      }
    });
    const r = await ctx.db.query<{ id: string; email: string; display_name: string }>(`SELECT u.id, u.email::text AS email, u.display_name FROM caller_check_members m JOIN users u ON u.id = m.user_id ORDER BY u.email`);
    return { members: r.rows.map((u) => ({ id: u.id, email: u.email, displayName: u.display_name })) };
  });

  /** Proves the provider accepts our key and sender. The number is typed by the administrator: use your own phone. */
  app.post('/api/admin/caller-check/test', { ...adminRecent, config: { rateLimit: { max: 10, timeWindow: '10 minutes' } } }, async (req) => {
    const { phone } = z.object({ phone: z.string().min(5).max(40) }).parse(req.body);
    const s = await ctx.settings.get('callerCheck');
    const b = await ctx.settings.get('branding');
    const to = C.normalisePhone(phone, s.defaultCountryCode);
    if (s.allowedPrefixes.length && !s.allowedPrefixes.some((p) => to.startsWith(p))) throw badRequest(`Texts can only be sent to numbers starting ${s.allowedPrefixes.join(', ')}`, 'number_not_allowed');
    try {
      const res = await ctx.sms.send({ to, content: `Test message from ${b.productName || b.organisationName || 'your file service'}. Text messaging is set up. No action is needed.` });
      await audit(ctx.db, { ...actor(req), eventType: 'admin.sms_test', details: { to: C.maskPhone(to), providerStatus: res.status } });
      return { ok: true, to: C.maskPhone(to), status: res.status };
    } catch (e) {
      const message = e instanceof SmsError ? e.message : 'the text could not be sent';
      if (!(e instanceof SmsError)) ctx.log.error({ err: e }, 'sms test failed');
      await audit(ctx.db, { ...actor(req), eventType: 'admin.sms_test', outcome: 'failure', details: { to: C.maskPhone(to), error: message.slice(0, 300) } });
      return { ok: false, to: C.maskPhone(to), error: message };
    }
  });
}
