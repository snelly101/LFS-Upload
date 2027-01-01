import type { AppContext } from '../context.js';
import { HttpError, badRequest, conflict, forbidden, notFound } from '../context.js';
import type { Queryable } from '../db.js';
import { audit, type AuditInput } from '../lib/audit.js';
import { hmacSha256, randomNumericCode, safeEqual } from '../lib/crypto.js';
import { SmsError } from '../lib/sms.js';

/**
 * Caller verification. A member of staff texts a six-digit code to a mobile number and types in the
 * code the caller reads back. The server, not the member of staff, decides whether it matches: the
 * code is never shown on screen and is stored only as a keyed hash.
 *
 * What a match shows: the caller can read texts sent to that number at this moment. It is only as
 * good as the number: staff must use the number already on the person's record.
 */

type Act = Omit<AuditInput, 'eventType'>;
interface User {
  id: string;
  email: string;
  role: string;
}

export interface CheckRow {
  id: string;
  user_id: string;
  phone_e164: string | null;
  phone_masked: string;
  phone_hmac: Buffer;
  reference: string;
  status: 'pending' | 'verified' | 'failed' | 'expired' | 'cancelled' | 'send_failed';
  code_hash: Buffer;
  attempts: number;
  max_attempts: number;
  sends: number;
  last_sent_at: Date | null;
  expires_at: Date;
  created_at: Date;
  finished_at: Date | null;
}

export const CODE_DIGITS = 6;
export const MAX_SENDS_PER_CHECK = 3;
export const RESEND_COOLDOWN_SECONDS = 30;
/** Per-number limits: a number cannot be texted over and over, whoever asks. */
const PER_NUMBER_15_MIN = 3;
const PER_NUMBER_DAY = 10;

/** Turn what staff typed into E.164. Numbers starting with a single 0 are taken to be in the default country. */
export function normalisePhone(raw: string, defaultCountryCode: string): string {
  let s = raw.trim().replace(/[\s().\-\u00a0]/g, '');
  if (s.startsWith('00')) s = '+' + s.slice(2);
  else if (s.startsWith('0')) s = defaultCountryCode + s.slice(1);
  // "+44 (0)7700 900123" is a common way of writing UK numbers.
  if (s.startsWith(defaultCountryCode + '0')) s = defaultCountryCode + s.slice(defaultCountryCode.length + 1);
  if (!/^\+[1-9]\d{7,14}$/.test(s)) throw badRequest('That does not look like a mobile number. Enter it as 07… or with the country code, e.g. +44…', 'bad_number');
  return s;
}

/** +447700900123 -> +44•••••••123: enough for staff to recognise the number, not enough to reuse it. */
export function maskPhone(e164: string): string {
  const head = e164.slice(0, 3);
  const tail = e164.slice(-3);
  return `${head}${'•'.repeat(Math.max(3, e164.length - 6))}${tail}`;
}

function phoneHmac(ctx: AppContext, e164: string): Buffer {
  return hmacSha256(ctx.config.serverKey, `caller-check-phone:${e164}`);
}
function codeHash(ctx: AppContext, checkId: string, code: string): Buffer {
  return hmacSha256(ctx.config.serverKey, `caller-check:${checkId}:${code}`);
}

/** May this person use caller verification right now? */
export async function availability(ctx: AppContext, q: Queryable, user: User): Promise<{ available: boolean; reason: 'ok' | 'off' | 'not_configured' | 'role' | 'not_chosen' }> {
  const s = await ctx.settings.get('callerCheck');
  if (!s.enabled) return { available: false, reason: 'off' };
  if (user.role !== 'sender' && user.role !== 'admin') return { available: false, reason: 'role' };
  if (s.access === 'chosen') {
    const m = await q.query(`SELECT 1 FROM caller_check_members WHERE user_id = $1`, [user.id]);
    if (!m.rowCount) return { available: false, reason: 'not_chosen' };
  }
  if (ctx.sms.describe() === 'smtp2go' && !(await ctx.settings.getSecret('sms.apiKey'))) return { available: false, reason: 'not_configured' };
  return { available: true, reason: 'ok' };
}

async function requireAvailable(ctx: AppContext, q: Queryable, user: User) {
  const a = await availability(ctx, q, user);
  if (a.available) return;
  if (a.reason === 'not_configured') throw new HttpError(503, 'Text messaging has not been set up yet. Ask an administrator.', 'sms_not_configured');
  throw forbidden('Caller verification is not available to you');
}

/** The words of the text. Fixed on purpose: this feature cannot be used to send arbitrary messages. */
export function messageFor(organisation: string, code: string): string {
  const org = organisation.trim() || 'us';
  return `${org}: your code is ${code}. Read it only to the ${org === 'us' ? '' : `${org} `}staff member you are on the phone with now. Not on a call with us? Ignore this text.`.replace(/\s{2,}/g, ' ');
}

export function view(ctx: AppContext, c: CheckRow) {
  const now = ctx.clock.now().getTime();
  const live = c.status === 'pending' && c.expires_at.getTime() > now;
  const resendAt = c.last_sent_at ? new Date(c.last_sent_at.getTime() + RESEND_COOLDOWN_SECONDS * 1000) : null;
  return {
    id: c.id,
    phoneMasked: c.phone_masked,
    reference: c.reference,
    // A pending check past its time reads as expired even before the sweep has marked it.
    status: c.status === 'pending' && !live ? ('expired' as const) : c.status,
    attemptsLeft: Math.max(0, c.max_attempts - c.attempts),
    expiresAt: c.expires_at.toISOString(),
    sendsLeft: Math.max(0, MAX_SENDS_PER_CHECK - c.sends),
    canResendAt: live && c.sends < MAX_SENDS_PER_CHECK && resendAt ? resendAt.toISOString() : null,
    createdAt: c.created_at.toISOString(),
    finishedAt: c.finished_at ? c.finished_at.toISOString() : null,
  };
}
export type CheckView = ReturnType<typeof view>;

async function finish(q: Queryable, id: string, status: CheckRow['status'], at: Date): Promise<CheckRow> {
  // Ending a check always forgets the full number.
  return (await q.query<CheckRow>(`UPDATE caller_checks SET status = $2, finished_at = $3, phone_e164 = NULL WHERE id = $1 RETURNING *`, [id, status, at])).rows[0]!;
}

/** Hand the text to the provider. On failure the check is closed and the reason kept for the audit log. */
async function deliver(ctx: AppContext, c: CheckRow, to: string, code: string, a: Act): Promise<CheckRow> {
  const b = await ctx.settings.get('branding');
  try {
    const res = await ctx.sms.send({ to, content: messageFor(b.organisationName || b.productName, code) });
    const row = (await ctx.db.query<CheckRow>(`UPDATE caller_checks SET provider_message_id = $2 WHERE id = $1 RETURNING *`, [c.id, res.id])).rows[0]!;
    await audit(ctx.db, { ...a, eventType: 'caller_check.code_sent', details: { check: c.id, to: c.phone_masked, providerStatus: res.status, send: c.sends, note: 'accepted by the text provider; delivery to the handset is not confirmed' } });
    return row;
  } catch (e) {
    const reason = e instanceof SmsError ? e.message : 'the text could not be sent';
    if (!(e instanceof SmsError)) ctx.log.error({ err: e }, 'sms send failed');
    await ctx.db.tx(async (t) => {
      await t.query(`SELECT 1 FROM caller_checks WHERE id = $1 FOR UPDATE`, [c.id]);
      await finish(t, c.id, 'send_failed', ctx.clock.now());
      await audit(t, { ...a, eventType: 'caller_check.send_failed', outcome: 'failure', details: { check: c.id, to: c.phone_masked, error: reason.slice(0, 300) } });
    });
    throw new HttpError(502, `The text could not be sent: ${reason}.`, 'sms_failed');
  }
}

export async function startCheck(ctx: AppContext, user: User, input: { phone: string; reference?: string }, a: Act): Promise<CheckView> {
  await requireAvailable(ctx, ctx.db, user);
  const s = await ctx.settings.get('callerCheck');
  const to = normalisePhone(input.phone, s.defaultCountryCode);
  if (s.allowedPrefixes.length && !s.allowedPrefixes.some((p) => to.startsWith(p))) {
    throw badRequest(`Texts can only be sent to numbers starting ${s.allowedPrefixes.join(', ')}. Ask an administrator if this number should be allowed.`, 'number_not_allowed');
  }
  const now = ctx.clock.now();
  const hm = phoneHmac(ctx, to);
  const code = randomNumericCode(CODE_DIGITS);
  const row = await ctx.db.tx(async (t) => {
    // One limit check at a time, so two simultaneous requests cannot both slip under a cap.
    await t.query(`SELECT pg_advisory_xact_lock(727003)`);
    const since = (mins: number) => new Date(now.getTime() - mins * 60_000);
    const n = async (sql: string, params: unknown[]) => (await t.query<{ n: number }>(sql, params)).rows[0]!.n;
    if ((await n(`SELECT COALESCE(sum(sends),0)::int AS n FROM caller_checks WHERE user_id = $1 AND created_at > $2`, [user.id, since(60)])) >= s.perUserHourlyLimit)
      throw new HttpError(429, `You have reached the limit of ${s.perUserHourlyLimit} texts an hour. Try again later.`, 'user_limit');
    if ((await n(`SELECT COALESCE(sum(sends),0)::int AS n FROM caller_checks WHERE created_at > $1`, [since(24 * 60)])) >= s.dailyLimit)
      throw new HttpError(429, 'The organisation has reached its daily limit for verification texts. Ask an administrator.', 'daily_limit');
    if ((await n(`SELECT COALESCE(sum(sends),0)::int AS n FROM caller_checks WHERE phone_hmac = $1 AND created_at > $2`, [hm, since(15)])) >= PER_NUMBER_15_MIN)
      throw new HttpError(429, 'That number has been sent several codes in the last few minutes. Wait a little before sending another.', 'number_limit');
    if ((await n(`SELECT COALESCE(sum(sends),0)::int AS n FROM caller_checks WHERE phone_hmac = $1 AND created_at > $2`, [hm, since(24 * 60)])) >= PER_NUMBER_DAY)
      throw new HttpError(429, 'That number has been sent the maximum number of codes for today.', 'number_limit');
    // A new check for the same number replaces any that this person still has open for it.
    const open = await t.query<{ id: string }>(`SELECT id FROM caller_checks WHERE user_id = $1 AND phone_hmac = $2 AND status = 'pending' FOR UPDATE`, [user.id, hm]);
    for (const o of open.rows) await finish(t, o.id, 'cancelled', now);
    const ins = (
      await t.query<CheckRow>(
        `INSERT INTO caller_checks(user_id, phone_e164, phone_masked, phone_hmac, reference, code_hash, max_attempts, sends, last_sent_at, expires_at, created_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,1,$8,$9,$8) RETURNING *`,
        [user.id, to, maskPhone(to), hm, (input.reference ?? '').trim().slice(0, 120), Buffer.alloc(32), s.maxAttempts, now, new Date(now.getTime() + s.codeTtlSeconds * 1000)],
      )
    ).rows[0]!;
    const withHash = (await t.query<CheckRow>(`UPDATE caller_checks SET code_hash = $2 WHERE id = $1 RETURNING *`, [ins.id, codeHash(ctx, ins.id, code)])).rows[0]!;
    await audit(t, { ...a, eventType: 'caller_check.started', details: { check: ins.id, to: withHash.phone_masked, ...(withHash.reference ? { reference: withHash.reference } : {}) } });
    return withHash;
  });
  return view(ctx, await deliver(ctx, row, to, code, a));
}

async function loadOwn(q: Queryable, user: User, id: string, lock = false): Promise<CheckRow> {
  const c = (await q.query<CheckRow>(`SELECT * FROM caller_checks WHERE id = $1 AND user_id = $2${lock ? ' FOR UPDATE' : ''}`, [id, user.id])).rows[0];
  if (!c) throw notFound('Check not found');
  return c;
}

/** Send a fresh code for the same check. The previous code stops working. */
export async function resend(ctx: AppContext, user: User, id: string, a: Act): Promise<CheckView> {
  await requireAvailable(ctx, ctx.db, user);
  const s = await ctx.settings.get('callerCheck');
  const now = ctx.clock.now();
  const code = randomNumericCode(CODE_DIGITS);
  const { row, to } = await ctx.db.tx(async (t) => {
    const c = await loadOwn(t, user, id, true);
    if (c.status !== 'pending' || !c.phone_e164) throw conflict('This check has finished. Start a new one.', 'finished');
    if (c.sends >= MAX_SENDS_PER_CHECK) throw new HttpError(429, 'No more codes can be sent for this check. Start a new one.', 'send_limit');
    if (c.last_sent_at && now.getTime() - c.last_sent_at.getTime() < RESEND_COOLDOWN_SECONDS * 1000) throw new HttpError(429, 'Wait a few seconds before sending another code.', 'cooldown');
    const r = (
      await t.query<CheckRow>(`UPDATE caller_checks SET code_hash = $2, attempts = 0, sends = sends + 1, last_sent_at = $3, expires_at = $4 WHERE id = $1 RETURNING *`, [
        c.id,
        codeHash(ctx, c.id, code),
        now,
        new Date(now.getTime() + s.codeTtlSeconds * 1000),
      ])
    ).rows[0]!;
    return { row: r, to: c.phone_e164 };
  });
  return view(ctx, await deliver(ctx, row, to, code, a));
}

export type ConfirmResult = { result: 'verified' | 'wrong' | 'failed' | 'expired'; check: CheckView };

/** Compare what the caller read out with the code that was sent. Wrong guesses are counted and capped. */
export async function confirm(ctx: AppContext, user: User, id: string, said: string, a: Act): Promise<ConfirmResult> {
  const digits = said.replace(/\D/g, '');
  return ctx.db.tx(async (t) => {
    const c = await loadOwn(t, user, id, true);
    const now = ctx.clock.now();
    if (c.status !== 'pending') throw conflict('This check has already finished. Start a new one.', 'finished');
    if (c.expires_at.getTime() <= now.getTime()) {
      const done = await finish(t, c.id, 'expired', now);
      await audit(t, { ...a, eventType: 'caller_check.expired', outcome: 'info', details: { check: c.id, to: c.phone_masked } });
      return { result: 'expired' as const, check: view(ctx, done) };
    }
    if (digits.length !== CODE_DIGITS) throw badRequest(`Enter the ${CODE_DIGITS} digits the caller reads out`, 'bad_code');
    if (safeEqual(codeHash(ctx, c.id, digits), c.code_hash)) {
      const done = await finish(t, c.id, 'verified', now);
      await audit(t, { ...a, eventType: 'caller_check.verified', details: { check: c.id, to: c.phone_masked, ...(c.reference ? { reference: c.reference } : {}), attempts: c.attempts + 1 } });
      return { result: 'verified' as const, check: view(ctx, done) };
    }
    const attempts = c.attempts + 1;
    if (attempts >= c.max_attempts) {
      await t.query(`UPDATE caller_checks SET attempts = $2 WHERE id = $1`, [c.id, attempts]);
      const done = await finish(t, c.id, 'failed', now);
      await audit(t, { ...a, eventType: 'caller_check.failed', outcome: 'denied', details: { check: c.id, to: c.phone_masked, ...(c.reference ? { reference: c.reference } : {}), reason: 'too many wrong codes' } });
      return { result: 'failed' as const, check: view(ctx, done) };
    }
    const upd = (await t.query<CheckRow>(`UPDATE caller_checks SET attempts = $2 WHERE id = $1 RETURNING *`, [c.id, attempts])).rows[0]!;
    await audit(t, { ...a, eventType: 'caller_check.wrong_code', outcome: 'denied', details: { check: c.id, to: c.phone_masked, attemptsLeft: c.max_attempts - attempts } });
    return { result: 'wrong' as const, check: view(ctx, upd) };
  });
}

export async function cancel(ctx: AppContext, user: User, id: string, a: Act): Promise<CheckView> {
  return ctx.db.tx(async (t) => {
    const c = await loadOwn(t, user, id, true);
    if (c.status !== 'pending') return view(ctx, c);
    const done = await finish(t, c.id, 'cancelled', ctx.clock.now());
    await audit(t, { ...a, eventType: 'caller_check.cancelled', outcome: 'info', details: { check: c.id, to: c.phone_masked } });
    return view(ctx, done);
  });
}

export async function recent(ctx: AppContext, user: User): Promise<CheckView[]> {
  const r = await ctx.db.query<CheckRow>(`SELECT * FROM caller_checks WHERE user_id = $1 ORDER BY created_at DESC LIMIT 15`, [user.id]);
  return r.rows.map((c) => view(ctx, c));
}

/** Housekeeping: close checks whose time has passed (forgetting the number) and drop old rows. The audit log keeps the record. */
export async function sweep(ctx: AppContext): Promise<void> {
  const now = ctx.clock.now();
  await ctx.db.query(`UPDATE caller_checks SET status = 'expired', finished_at = $1, phone_e164 = NULL WHERE status = 'pending' AND expires_at <= $1`, [now]);
  await ctx.db.query(`DELETE FROM caller_checks WHERE created_at < $1`, [new Date(now.getTime() - 30 * 24 * 3_600_000)]);
}
