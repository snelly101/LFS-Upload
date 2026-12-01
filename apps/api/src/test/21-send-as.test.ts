import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Harness, type TestUser } from './harness.js';

const h = new Harness();
let aliceUser: TestUser;
let bobUser: TestUser;
let alice = '';
let bob = '';
let admin = '';
let identityId = '';
const SHARED = 'data.protection@org.invalid';

beforeAll(async () => {
  await h.start();
  aliceUser = await h.createUser('sender');
  bobUser = await h.createUser('sender');
  alice = await h.login(aliceUser);
  bob = await h.login(bobUser);
  admin = await h.login(await h.createUser('admin'));
});
afterAll(() => h.stop());

describe('21. shared sending addresses: only the staff an administrator names may send from one', () => {
  it('only administrators can create an address or decide who may use it', async () => {
    expect((await h.api('POST', '/api/admin/sender-identities', { email: SHARED, displayName: 'Data Protection' }, alice)).status).toBe(403);
    expect((await h.api('GET', '/api/admin/sender-identities', undefined, alice)).status).toBe(403);
    const made = await h.api('POST', '/api/admin/sender-identities', { email: SHARED.toUpperCase(), displayName: ' Data Protection ' }, admin);
    expect(made.status).toBe(201);
    expect(made.json.identity).toMatchObject({ email: SHARED, displayName: 'Data Protection', enabled: true, members: [] });
    identityId = made.json.identity.id;
    expect((await h.api('POST', '/api/admin/sender-identities', { email: SHARED, displayName: 'Again' }, admin)).status).toBe(409);
    expect((await h.api('POST', '/api/admin/sender-identities', { email: 'not-an-address', displayName: 'x' }, admin)).status).toBe(400);
    // an auditor cannot be given a sending address: they cannot send at all
    const auditor = await h.createUser('auditor');
    expect((await h.api('PATCH', `/api/admin/sender-identities/${identityId}`, { memberIds: [auditor.id] }, admin)).status).toBe(400);
    const set = await h.api('PATCH', `/api/admin/sender-identities/${identityId}`, { memberIds: [aliceUser.id] }, admin);
    expect(set.status).toBe(200);
    expect(set.json.identity.members.map((m: { email: string }) => m.email)).toEqual([aliceUser.email]);
    const ev = await h.db.query<{ details: Record<string, unknown> }>(`SELECT details FROM audit_events WHERE event_type = 'admin.send_as_updated' ORDER BY id DESC LIMIT 1`);
    expect(ev.rows[0]!.details).toMatchObject({ address: SHARED, allowed: [aliceUser.email] });
  });

  it('the option is offered only to the people named, and refused server-side for everyone else', async () => {
    expect((await h.api('GET', '/api/transfers/policy', undefined, alice)).json.sendAs).toEqual([{ id: identityId, email: SHARED, displayName: 'Data Protection' }]);
    expect((await h.api('GET', '/api/transfers/policy', undefined, bob)).json.sendAs).toEqual([]);
    // Bob knows the id (say, from a colleague's screen): creating, editing and requesting with it are all refused.
    const refused = await h.api('POST', '/api/transfers', { title: 'Sneaky', sendAsIdentityId: identityId }, bob);
    expect(refused.status).toBe(403);
    expect(refused.json.code ?? refused.json.error?.code ?? refused.text).toMatch(/send_as_not_allowed/);
    const own = await h.api('POST', '/api/transfers', { title: 'Mine' }, bob);
    expect((await h.api('PATCH', `/api/transfers/${own.json.id}`, { sendAsIdentityId: identityId }, bob)).status).toBe(403);
    expect((await h.api('POST', '/api/requests', { title: 'Proof', emails: ['x@example.invalid'], sendAsIdentityId: identityId }, bob)).status).toBe(403);
    expect((await h.api('GET', `/api/transfers/${own.json.id}`, undefined, bob)).json.sendAs).toBeNull();
  });

  it('a permitted sender: mail comes from the shared address and recipients see its name, not the staff member', async () => {
    const before = h.mailer.sent.length;
    const sent = await h.sendTransfer(alice, { title: 'Your subject access request', recipients: ['subject@example.invalid'], body: { sendAsIdentityId: identityId } });
    expect(sent.detail.sendAs).toEqual({ email: SHARED, name: 'Data Protection' });
    const invite = h.mailer.sent.slice(before).find((m) => m.to === 'subject@example.invalid')!;
    expect(invite.from).toEqual({ name: 'Data Protection', address: SHARED });
    expect(invite.replyTo).toBe(SHARED);
    expect(invite.subject).toMatch(/^Data Protection has sent you files/);
    expect(invite.text).toContain(SHARED);
    expect(invite.text + invite.html + invite.subject).not.toContain(aliceUser.email);
    // the one-time code comes from the same address, and the page names the shared address only
    const mark = h.mailer.sent.length;
    const v = await h.verifyRecipient(sent.tokens['subject@example.invalid']!);
    const codeMail = h.mailer.sent.slice(mark).find((m) => /verification code/i.test(m.subject))!;
    expect(codeMail.from).toEqual({ name: 'Data Protection', address: SHARED });
    expect(v.view.senderName).toBe('Data Protection');
    expect(v.view.senderEmail).toBe(SHARED);
    expect(JSON.stringify(v.view)).not.toContain(aliceUser.email);
    // the owner and the audit trail still say who really sent it
    const detail = await h.api('GET', `/api/transfers/${sent.id}`, undefined, alice);
    expect(detail.json.senderEmail).toBe(aliceUser.email);
    const ev = await h.db.query<{ actor_email: string; details: Record<string, unknown> }>(`SELECT actor_email::text AS actor_email, details FROM audit_events WHERE transfer_id = $1 AND event_type = 'transfer.sent'`, [sent.id]);
    expect(ev.rows[0]!.actor_email).toBe(aliceUser.email);
    expect(ev.rows[0]!.details).toMatchObject({ sentFrom: SHARED });
    // notices to the staff member are ordinary service mail, not sent from the shared address
    const staffMail = h.mailer.sent.slice(before).filter((m) => m.to === aliceUser.email);
    for (const m of staffMail) expect(m.from).toBeUndefined();
  });

  it('an ordinary transfer is unchanged: no From override, the staff member is named', async () => {
    const before = h.mailer.sent.length;
    const sent = await h.sendTransfer(alice, { title: 'Ordinary', recipients: ['plain@example.invalid'] });
    const invite = h.mailer.sent.slice(before).find((m) => m.to === 'plain@example.invalid')!;
    expect(invite.from).toBeUndefined();
    expect(invite.text).toContain(aliceUser.email);
    expect(sent.detail.sendAs).toBeNull();
  });

  it('file requests can be asked from the shared address too', async () => {
    const before = h.mailer.sent.length;
    const r = await h.api('POST', '/api/requests', { title: 'Proof of identity', emails: ['asked@example.invalid'], sendAsIdentityId: identityId }, alice);
    expect(r.status).toBe(201);
    await h.worker.drain(['deliver_outbox']);
    const mail = h.mailer.sent.slice(before).find((m) => m.to === 'asked@example.invalid')!;
    expect(mail.from).toEqual({ name: 'Data Protection', address: SHARED });
    expect(mail.subject).toMatch(/Data Protection/);
    expect(mail.text + mail.html).not.toContain(aliceUser.email);
    const token = mail.text.match(/\/r\/([A-Za-z0-9_-]+)/)![1]!;
    const v = await h.verifyRecipient(token);
    expect(v.view.requesterName).toBe('Data Protection');
    expect(v.view.requesterEmail).toBe(SHARED);
  });

  it('permission is checked again at the moment of sending: a draft cannot outlive a withdrawn permission', async () => {
    const draft = await h.api('POST', '/api/transfers', { title: 'Drafted while allowed', sendAsIdentityId: identityId }, alice);
    expect(draft.status).toBe(201);
    await h.tusUpload(alice, draft.json.id, 'a.txt', Buffer.from('a'));
    await h.worker.drain();
    await h.api('PUT', `/api/transfers/${draft.json.id}/recipients`, { emails: ['late@example.invalid'] }, alice);
    // switched off for everyone
    expect((await h.api('PATCH', `/api/admin/sender-identities/${identityId}`, { enabled: false }, admin)).status).toBe(200);
    expect((await h.api('GET', '/api/transfers/policy', undefined, alice)).json.sendAs).toEqual([]);
    const blocked = await h.api('POST', `/api/transfers/${draft.json.id}/send`, {}, alice);
    expect(blocked.status).toBe(409);
    expect(blocked.text).toMatch(/no longer allowed to send from/);
    // back on, but Alice is taken off the list
    await h.api('PATCH', `/api/admin/sender-identities/${identityId}`, { enabled: true, memberIds: [] }, admin);
    expect((await h.api('POST', `/api/transfers/${draft.json.id}/send`, {}, alice)).status).toBe(409);
    // unticking lets it go as herself
    expect((await h.api('PATCH', `/api/transfers/${draft.json.id}`, { sendAsIdentityId: null }, alice)).status).toBe(200);
    const before = h.mailer.sent.length;
    expect((await h.api('POST', `/api/transfers/${draft.json.id}/send`, {}, alice)).status).toBe(200);
    await h.worker.drain(['deliver_outbox']);
    expect(h.mailer.sent.slice(before).find((m) => m.to === 'late@example.invalid')!.from).toBeUndefined();
  });

  it('removing the address keeps what was already sent as it was, and the test message only goes to the administrator', async () => {
    await h.api('PATCH', `/api/admin/sender-identities/${identityId}`, { memberIds: [aliceUser.id] }, admin);
    const sent = await h.sendTransfer(alice, { title: 'Before removal', recipients: ['kept@example.invalid'], body: { sendAsIdentityId: identityId } });
    const before = h.mailer.sent.length;
    const test = await h.api('POST', `/api/admin/sender-identities/${identityId}/test`, { to: 'someone.else@example.invalid' }, admin);
    expect(test.json.ok).toBe(true);
    const probe = h.mailer.sent.slice(before);
    expect(probe).toHaveLength(1);
    expect(probe[0]!.to).toBe(test.json.to);
    expect(probe[0]!.to).not.toBe('someone.else@example.invalid');
    expect(probe[0]!.from).toEqual({ name: 'Data Protection', address: SHARED });
    expect((await h.api('DELETE', `/api/admin/sender-identities/${identityId}`, undefined, alice)).status).toBe(403);
    expect((await h.api('DELETE', `/api/admin/sender-identities/${identityId}`, undefined, admin)).status).toBe(200);
    const detail = await h.api('GET', `/api/transfers/${sent.id}`, undefined, alice);
    expect(detail.json.sendAs).toEqual({ email: SHARED, name: 'Data Protection' });
    const v = await h.verifyRecipient(sent.tokens['kept@example.invalid']!);
    expect(v.view.senderEmail).toBe(SHARED);
  });
});
