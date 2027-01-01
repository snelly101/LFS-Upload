import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Harness, type TestUser } from './harness.js';
import { Smtp2goSms, SmsError } from '../lib/sms.js';
import { maskPhone, messageFor, normalisePhone } from '../services/callerChecks.js';

const h = new Harness();
let staffUser: TestUser;
let otherUser: TestUser;
let staff = '';
let other = '';
let admin = '';
let auditor = '';

/** Save the caller-verification settings the way the admin page does. */
async function configure(value: Record<string, unknown>, secrets?: Record<string, string>) {
  const cur = (await h.api('GET', '/api/admin/settings', undefined, admin)).json.settings.callerCheck;
  const r = await h.api('PUT', '/api/admin/settings/callerCheck', { value: { ...cur, ...value }, reason: 'test', ...(secrets ? { secrets } : {}) }, admin);
  if (r.status !== 200) throw new Error(`settings save failed ${r.status} ${r.text}`);
  return r.json.value;
}
const codeIn = (text: string) => text.match(/code is (\d{6})\./)![1]!;
const lastText = () => h.sms.sent[h.sms.sent.length - 1]!;
const start = (cookie: string, phone: string, reference?: string) => h.api('POST', '/api/caller-checks', { phone, ...(reference ? { reference } : {}) }, cookie);
const wrongFor = (code: string) => (code === '000000' ? '111111' : '000000');

beforeAll(async () => {
  await h.start();
  staffUser = await h.createUser('sender');
  otherUser = await h.createUser('sender');
  staff = await h.login(staffUser);
  other = await h.login(otherUser);
  admin = await h.login(await h.createUser('admin'));
  auditor = await h.login(await h.createUser('auditor'));
});
afterAll(() => h.stop());

describe('23. caller verification by text: a code is texted, the caller reads it back, the server decides', () => {
  it('is off until an administrator turns it on, and changing it needs a reason', async () => {
    expect((await h.api('GET', '/api/caller-checks/status', undefined, staff)).json).toMatchObject({ available: false, reason: 'off' });
    expect((await start(staff, '07700 900123')).status).toBe(403);
    expect(h.sms.sent).toHaveLength(0);
    const cur = (await h.api('GET', '/api/admin/settings', undefined, admin)).json.settings.callerCheck;
    expect(cur).toMatchObject({ enabled: false, apiKeySet: false, allowedPrefixes: ['+447'], defaultCountryCode: '+44' });
    expect((await h.api('PUT', '/api/admin/settings/callerCheck', { value: { ...cur, enabled: true } }, admin)).status).toBe(400);
    expect((await h.api('PUT', '/api/admin/settings/callerCheck', { value: { ...cur, enabled: true }, reason: 'x' }, staff)).status).toBe(403);
    const saved = await configure({ enabled: true }, { apiKey: 'api-SECRETKEYVALUE0000000000000000' });
    expect(saved.apiKeySet).toBe(true);
    // the key can be saved but never read back
    const after = await h.api('GET', '/api/admin/settings', undefined, admin);
    expect(after.text).not.toContain('SECRETKEYVALUE');
    expect((await h.api('GET', '/api/caller-checks/status', undefined, staff)).json).toMatchObject({ available: true, codeDigits: 6 });
    expect((await h.api('GET', '/api/caller-checks/status', undefined, auditor)).json.available).toBe(false);
    expect((await start(auditor, '07700 900123')).status).toBe(403);
  });

  it('texts a six-digit code, never shows it to staff, and confirms only the right code', async () => {
    const r = await start(staff, '07700 900123', 'CASE-1042');
    expect(r.status).toBe(201);
    const sms = lastText();
    expect(sms.to).toBe('+447700900123');
    const code = codeIn(sms.content);
    expect(sms.content).toContain('Read it only to');
    expect(sms.content.length).toBeLessThanOrEqual(160);
    // staff see a masked number and no code
    expect(r.json.check).toMatchObject({ phoneMasked: '+44•••••••123', status: 'pending', attemptsLeft: 5, reference: 'CASE-1042' });
    expect(r.text).not.toContain(code);
    expect(r.text).not.toContain('7700900123');
    const row = (await h.db.query<{ code_hash: Buffer; phone_e164: string | null }>(`SELECT code_hash, phone_e164 FROM caller_checks WHERE id = $1`, [r.json.check.id])).rows[0]!;
    expect(row.code_hash.toString('utf8')).not.toContain(code);
    expect(row.code_hash).toHaveLength(32);
    expect(row.phone_e164).toBe('+447700900123');

    const wrong = await h.api('POST', `/api/caller-checks/${r.json.check.id}/confirm`, { code: wrongFor(code) }, staff);
    expect(wrong.json).toMatchObject({ result: 'wrong', check: { attemptsLeft: 4, status: 'pending' } });
    // somebody else cannot see or answer this check
    expect((await h.api('POST', `/api/caller-checks/${r.json.check.id}/confirm`, { code }, other)).status).toBe(404);
    expect((await h.api('GET', '/api/caller-checks', undefined, other)).json.checks).toEqual([]);
    // spoken with spaces: still the same six digits
    const ok = await h.api('POST', `/api/caller-checks/${r.json.check.id}/confirm`, { code: `${code.slice(0, 3)} ${code.slice(3)}` }, staff);
    expect(ok.json).toMatchObject({ result: 'verified', check: { status: 'verified' } });
    // once finished: the number is forgotten and the code cannot be used again
    const done = (await h.db.query<{ phone_e164: string | null; status: string }>(`SELECT phone_e164, status FROM caller_checks WHERE id = $1`, [r.json.check.id])).rows[0]!;
    expect(done).toEqual({ phone_e164: null, status: 'verified' });
    expect((await h.api('POST', `/api/caller-checks/${r.json.check.id}/confirm`, { code }, staff)).status).toBe(409);
    // the audit trail names the member of staff and the masked number; never the code or the full number
    const ev = await h.db.query<{ event_type: string; actor_email: string; details: Record<string, unknown> }>(`SELECT event_type, actor_email::text AS actor_email, details FROM audit_events WHERE details->>'check' = $1 ORDER BY id`, [r.json.check.id]);
    expect(ev.rows.map((e) => e.event_type)).toEqual(['caller_check.started', 'caller_check.code_sent', 'caller_check.wrong_code', 'caller_check.verified']);
    expect(ev.rows.every((e) => e.actor_email === staffUser.email)).toBe(true);
    const dump = JSON.stringify(ev.rows);
    expect(dump).toContain('+44•••••••123');
    expect(dump).toContain('CASE-1042');
    expect(dump).not.toContain(code);
    expect(dump).not.toContain('7700900123');
  });

  it('closes the check after too many wrong codes; the right code no longer works', async () => {
    await configure({ maxAttempts: 2 });
    const r = await start(staff, '+44 7700 900200');
    const code = codeIn(lastText().content);
    const id = r.json.check.id;
    expect((await h.api('POST', `/api/caller-checks/${id}/confirm`, { code: wrongFor(code) }, staff)).json.result).toBe('wrong');
    expect((await h.api('POST', `/api/caller-checks/${id}/confirm`, { code: wrongFor(code) }, staff)).json).toMatchObject({ result: 'failed', check: { status: 'failed', attemptsLeft: 0 } });
    expect((await h.api('POST', `/api/caller-checks/${id}/confirm`, { code }, staff)).status).toBe(409);
    await configure({ maxAttempts: 5 });
  });

  it('a code stops working when its time is up', async () => {
    await configure({ codeTtlSeconds: 120 });
    const r = await start(staff, '07700 900201');
    const code = codeIn(lastText().content);
    h.clock.advance(121_000);
    const listed = (await h.api('GET', '/api/caller-checks', undefined, staff)).json.checks.find((c: { id: string }) => c.id === r.json.check.id);
    expect(listed).toMatchObject({ status: 'expired' });
    expect((await h.api('POST', `/api/caller-checks/${r.json.check.id}/confirm`, { code }, staff)).json).toMatchObject({ result: 'expired' });
    // and the housekeeping pass closes ones nobody came back to, forgetting the number
    const r2 = await start(staff, '07700 900202');
    h.clock.advance(121_000);
    await h.worker.schedulePeriodic();
    await h.worker.drain(['expire_sweep']);
    expect((await h.db.query(`SELECT status, phone_e164 FROM caller_checks WHERE id = $1`, [r2.json.check.id])).rows[0]).toEqual({ status: 'expired', phone_e164: null });
    await configure({ codeTtlSeconds: 600 });
  });

  it('a replacement code cancels the previous one, with a pause between sends and a cap', async () => {
    const r = await start(staff, '07700 900203');
    const first = codeIn(lastText().content);
    const id = r.json.check.id;
    expect((await h.api('POST', `/api/caller-checks/${id}/resend`, {}, staff)).status).toBe(429);
    h.clock.advance(31_000);
    const again = await h.api('POST', `/api/caller-checks/${id}/resend`, {}, staff);
    expect(again.status).toBe(200);
    const second = codeIn(lastText().content);
    if (second !== first) expect((await h.api('POST', `/api/caller-checks/${id}/confirm`, { code: first }, staff)).json.result).toBe('wrong');
    h.clock.advance(31_000);
    expect((await h.api('POST', `/api/caller-checks/${id}/resend`, {}, staff)).status).toBe(200);
    h.clock.advance(31_000);
    expect((await h.api('POST', `/api/caller-checks/${id}/resend`, {}, staff)).status).toBe(429);
    expect((await h.api('POST', `/api/caller-checks/${id}/confirm`, { code: codeIn(lastText().content) }, staff)).json.result).toBe('verified');
  });

  it('only sensible, permitted numbers can be texted', async () => {
    const before = h.sms.sent.length;
    expect((await start(staff, 'not a number')).status).toBe(400);
    expect((await start(staff, '0113 496 0000')).json.error).toBe('number_not_allowed'); // UK landline
    expect((await start(staff, '+33 6 12 34 56 78')).json.error).toBe('number_not_allowed'); // another country
    expect((await start(staff, '+1 900 555 0100')).json.error).toBe('number_not_allowed');
    expect(h.sms.sent.length).toBe(before);
    expect(normalisePhone('07700 900123', '+44')).toBe('+447700900123');
    expect(normalisePhone('+44 (0)7700-900.123', '+44')).toBe('+447700900123');
    expect(normalisePhone('0044 7700 900123', '+44')).toBe('+447700900123');
    expect(() => normalisePhone('12345', '+44')).toThrow();
    expect(maskPhone('+447700900123')).toBe('+44•••••••123');
    expect(messageFor('Together Housing', '123456')).toBe('Together Housing: your code is 123456. Read it only to the Together Housing staff member you are on the phone with now. Not on a call with us? Ignore this text.');
    // plain GSM characters only, so it stays a single text
    expect(/^[\x20-\x7e]+$/.test(messageFor('Together Housing', '123456'))).toBe(true);
  });

  it('a number cannot be texted over and over, and each member of staff has an hourly limit', async () => {
    const number = '07700 900300';
    // three codes to one number in a quarter of an hour is the limit, whoever sends them
    expect((await start(staff, number)).status).toBe(201);
    expect((await start(other, number)).status).toBe(201);
    expect((await start(staff, number)).status).toBe(201);
    const blocked = await start(other, number);
    expect(blocked.status).toBe(429);
    expect(blocked.json.error).toBe('number_limit');
    // starting again for the same number closed this person's earlier open check
    const mine = (await h.api('GET', '/api/caller-checks', undefined, staff)).json.checks.filter((c: { phoneMasked: string }) => c.phoneMasked === maskPhone('+447700900300'));
    expect(mine.map((c: { status: string }) => c.status).sort()).toEqual(['cancelled', 'pending']);
    const used = (await h.db.query<{ n: number }>(`SELECT COALESCE(sum(sends),0)::int AS n FROM caller_checks WHERE user_id = $1 AND created_at > $2`, [otherUser.id, new Date(h.clock.now().getTime() - 3_600_000)])).rows[0]!.n;
    await configure({ perUserHourlyLimit: used });
    const capped = await start(other, '07700 900301');
    expect(capped.status).toBe(429);
    expect(capped.json.error).toBe('user_limit');
    await configure({ perUserHourlyLimit: 30 });
  });

  it('if the provider refuses the text, staff are told, the check is closed and nothing is left waiting', async () => {
    h.sms.failNext = new SmsError('the API key was not accepted', 'http_401');
    const r = await start(staff, '07700 900400');
    expect(r.status).toBe(502);
    expect(r.json.message).toContain('the API key was not accepted');
    const row = (await h.db.query<{ status: string; phone_e164: string | null }>(`SELECT status, phone_e164 FROM caller_checks WHERE phone_masked = $1`, [maskPhone('+447700900400')])).rows[0]!;
    expect(row).toEqual({ status: 'send_failed', phone_e164: null });
    const ev = await h.db.query(`SELECT 1 FROM audit_events WHERE event_type = 'caller_check.send_failed' AND outcome = 'failure'`);
    expect(ev.rowCount).toBe(1);
  });

  it('can be limited to people an administrator chooses', async () => {
    await configure({ access: 'chosen' });
    expect((await h.api('GET', '/api/caller-checks/status', undefined, staff)).json).toMatchObject({ available: false, reason: 'not_chosen' });
    expect((await start(staff, '07700 900500')).status).toBe(403);
    expect((await h.api('PUT', '/api/admin/caller-check/members', { memberIds: [staffUser.id] }, staff)).status).toBe(403);
    const auditorUser = await h.createUser('auditor');
    expect((await h.api('PUT', '/api/admin/caller-check/members', { memberIds: [auditorUser.id] }, admin)).status).toBe(400);
    const set = await h.api('PUT', '/api/admin/caller-check/members', { memberIds: [staffUser.id] }, admin);
    expect(set.json.members.map((m: { email: string }) => m.email)).toEqual([staffUser.email]);
    expect((await h.api('GET', '/api/caller-checks/status', undefined, staff)).json.available).toBe(true);
    expect((await h.api('GET', '/api/caller-checks/status', undefined, other)).json.available).toBe(false);
    expect((await start(staff, '07700 900500')).status).toBe(201);
    expect((await start(other, '07700 900501')).status).toBe(403);
    const ev = await h.db.query<{ details: Record<string, unknown> }>(`SELECT details FROM audit_events WHERE event_type = 'admin.caller_check_members' ORDER BY id DESC LIMIT 1`);
    expect(ev.rows[0]!.details).toEqual({ allowed: [staffUser.email] });
    await configure({ access: 'senders' });
  });

  it('the administrator test text goes only to the number typed, and is recorded with the number masked', async () => {
    const before = h.sms.sent.length;
    expect((await h.api('POST', '/api/admin/caller-check/test', { phone: '07700 900600' }, staff)).status).toBe(403);
    const t = await h.api('POST', '/api/admin/caller-check/test', { phone: '07700 900600' }, admin);
    expect(t.json).toMatchObject({ ok: true, to: maskPhone('+447700900600') });
    expect(h.sms.sent.slice(before).map((m) => m.to)).toEqual(['+447700900600']);
    expect(lastText().content).toMatch(/^Test message from /);
    h.sms.failNext = new SmsError('the API key is not allowed to send text messages', 'http_403');
    expect((await h.api('POST', '/api/admin/caller-check/test', { phone: '07700 900600' }, admin)).json).toMatchObject({ ok: false, error: 'the API key is not allowed to send text messages' });
  });
});

describe('23b. the SMTP2GO text client speaks the documented API (against a local stand-in, never the real service)', () => {
  let server: http.Server;
  let base = '';
  const seen: { url: string; key: string | undefined; type: string | undefined; body: Record<string, unknown> }[] = [];
  let reply: { status: number; body: unknown; delayMs?: number } = { status: 200, body: {} };

  beforeAll(async () => {
    server = http.createServer((req, res) => {
      let raw = '';
      req.on('data', (c) => (raw += c));
      req.on('end', () => {
        seen.push({ url: req.url ?? '', key: req.headers['x-smtp2go-api-key'] as string | undefined, type: req.headers['content-type'], body: raw ? (JSON.parse(raw) as Record<string, unknown>) : {} });
        setTimeout(() => {
          res.writeHead(reply.status, { 'Content-Type': 'application/json' });
          res.end(typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body));
        }, reply.delayMs ?? 0);
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v3`;
    await h.settings.setSecret(h.db, 'sms.apiKey', 'api-LOCALTESTKEY', null);
    h.settings.invalidate();
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it('sends destination, content and sender with the key in the header, and reads the message id and status', async () => {
    await configure({ sender: 'TogetherHsg' });
    reply = { status: 200, body: { request_id: 'r1', data: { statuses: { queued: 1 }, total_sent: 1, messages: [{ destination: '+447700900123', message_id: 'd6b0e06d', status: 'queued' }] } } };
    const out = await new Smtp2goSms(h.settings, base).send({ to: '+447700900123', content: 'hello' });
    expect(out).toEqual({ id: 'd6b0e06d', status: 'queued' });
    const call = seen[seen.length - 1]!;
    expect(call.url).toBe('/v3/sms/send');
    expect(call.key).toBe('api-LOCALTESTKEY');
    expect(call.type).toContain('application/json');
    expect(call.body).toEqual({ destination: ['+447700900123'], content: 'hello', sender: 'TogetherHsg' });
    // no sender configured: the field is left out so the provider picks one
    await configure({ sender: '' });
    reply = { status: 200, body: { request_id: 'r2', data: { statuses: { queued: 1 }, total_sent: 1 } } };
    expect(await new Smtp2goSms(h.settings, base).send({ to: '+447700900123', content: 'hello' })).toEqual({ id: null, status: 'queued' });
    expect(seen[seen.length - 1]!.body).toEqual({ destination: ['+447700900123'], content: 'hello' });
  });

  it('turns provider errors into plain messages in both documented shapes, without leaking the key', async () => {
    const client = new Smtp2goSms(h.settings, base);
    reply = { status: 400, body: { request_id: 'r3', data: { error: 'You do not have permission to access this API endpoint', error_code: 'E_ApiResponseCodes.ENDPOINT_PERMISSION_DENIED' } } };
    const e1 = await client.send({ to: '+447700900123', content: 'x' }).catch((e) => e as SmsError);
    expect(e1).toBeInstanceOf(SmsError);
    expect((e1 as SmsError).message).toContain('You do not have permission to access this API endpoint');
    expect((e1 as SmsError).message).toContain('ENDPOINT_PERMISSION_DENIED');
    reply = { status: 401, body: { error: 'Invalid API key', error_code: 'E_ApiResponseCodes.API_EXCEPTION' } };
    const e2 = (await client.send({ to: '+447700900123', content: 'x' }).catch((e) => e)) as SmsError;
    expect(e2.message).toContain('the API key was not accepted');
    expect(e2.message).toContain('Invalid API key');
    expect(e2.message).not.toContain('LOCALTESTKEY');
    reply = { status: 503, body: 'upstream unavailable' };
    expect(((await client.send({ to: '+447700900123', content: 'x' }).catch((e) => e)) as SmsError).message).toContain('try again shortly');
    // HTTP 200 that sent nothing is still a failure for the person waiting on the phone
    reply = { status: 200, body: { request_id: 'r4', data: { statuses: { rejected: 1 }, total_sent: 0, messages: [{ destination: '+447700900123', message_id: 'x', status: 'rejected' }] } } };
    expect(((await client.send({ to: '+447700900123', content: 'x' }).catch((e) => e)) as SmsError).code).toBe('not_sent');
  });

  it('gives up on a provider that does not answer, and says so when it cannot be reached or no key is saved', async () => {
    reply = { status: 200, body: { data: { total_sent: 1 } }, delayMs: 400 };
    expect(((await new Smtp2goSms(h.settings, base, 100).send({ to: '+447700900123', content: 'x' }).catch((e) => e)) as SmsError).code).toBe('timeout');
    expect(((await new Smtp2goSms(h.settings, 'http://127.0.0.1:1/v3').send({ to: '+447700900123', content: 'x' }).catch((e) => e)) as SmsError).code).toBe('unreachable');
    await h.settings.setSecret(h.db, 'sms.apiKey', null, null);
    h.settings.invalidate();
    expect(((await new Smtp2goSms(h.settings, base).send({ to: '+447700900123', content: 'x' }).catch((e) => e)) as SmsError).code).toBe('not_configured');
  });
});
