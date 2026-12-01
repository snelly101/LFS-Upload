import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { Harness } from './harness.js';

const h = new Harness();
let sender = '';
beforeAll(async () => {
  await h.start();
  sender = await h.login(await h.createUser('sender'));
});
afterAll(() => h.stop());

const AUDIT_LOCK = 727002;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('22. stopping access cannot be lost to a download that finishes at the same moment', () => {
  it('a finishing download waits for the grant row without holding the audit lock (no deadlock with "stop sharing")', async () => {
    // Large enough that the response cannot fit in socket buffers: the server pauses until we read it.
    const big = Buffer.alloc(48 * 1024 * 1024, 7);
    const s = await h.sendTransfer(sender, { files: { 'big.bin': big }, recipients: ['r@example.invalid'] });
    const token = s.tokens['r@example.invalid']!;
    const fileId = s.detail.files[0].id as string;
    const v = await h.verifyRecipient(token);
    const grantId = (await h.db.query<{ id: string }>(`SELECT id FROM recipient_grants WHERE transfer_id = $1`, [s.id])).rows[0]!.id;

    // The download has started (headers received, attempt reserved) but its body has not been read.
    const res = await h.raw(`/api/r/${token}/files/${fileId}`, { cookie: v.cookie });
    expect(res.status).toBe(200);

    let body: Promise<ArrayBuffer> | null = null;
    const auditLockFree = await h.db.tx(async (c) => {
      // What "stop sharing" does first: lock the recipient's grant row.
      await c.query(`UPDATE recipient_grants SET status = status WHERE id = $1`, [grantId]);
      // Now let the download run to its last byte; its completion bookkeeping needs the same grant row.
      body = res.arrayBuffer();
      for (let i = 0; i < 100; i++) {
        const blocked = (await h.db.query<{ n: number }>(`SELECT count(*)::int AS n FROM pg_stat_activity WHERE wait_event_type = 'Lock' AND datname = current_database()`)).rows[0]!.n;
        if (blocked > 0) break;
        await wait(50);
      }
      // The stopper's next step is an audit write. If the waiting download already held the audit
      // lock, this is the deadlock; it must be free.
      return (await c.query<{ free: boolean }>(`SELECT pg_try_advisory_xact_lock(${AUDIT_LOCK}) AS free`)).rows[0]!.free;
    });
    expect(auditLockFree).toBe(true);

    // Once the stopper's transaction is over, the download's bookkeeping completes normally.
    expect((await body!).byteLength).toBe(big.length);
    let done = false;
    for (let i = 0; i < 100 && !done; i++) {
      done = !!(await h.db.query<{ at: Date | null }>(`SELECT all_files_completed_at AS at FROM recipient_grants WHERE id = $1`, [grantId])).rows[0]!.at;
      if (!done) await wait(50);
    }
    expect(done).toBe(true);
  });

  it('stop sharing right after a download finishes succeeds every time', async () => {
    // Six rounds: enough to cross the two transactions in both orders while staying inside the code-request rate limit.
    for (let i = 0; i < 6; i++) {
      const s = await h.sendTransfer(sender, { recipients: [`loop${i}@example.invalid`] });
      const token = s.tokens[`loop${i}@example.invalid`]!;
      const v = await h.verifyRecipient(token);
      const fileId = s.detail.files[0].id as string;
      // Fire the download and the stop together; whichever order they land in, the stop must succeed.
      const [dl, rv] = await Promise.all([h.raw(`/api/r/${token}/files/${fileId}`, { cookie: v.cookie }), h.api('POST', `/api/transfers/${s.id}/revoke`, { reason: 'collision test' }, sender)]);
      await dl.arrayBuffer().catch(() => undefined);
      expect(rv.status, rv.text + h.logBuffer.filter((l) => l.includes('unhandled error')).join('')).toBe(200);
      expect(rv.json.status).toBe('revoked');
      expect((await h.api('GET', `/api/r/${token}/view`, undefined, v.cookie)).status).toBe(401);
    }
  });

  it('the transaction helper retries when the database cancels it to break a deadlock, and only then', async () => {
    let calls = 0;
    const out = await h.db.txRetry(async () => {
      calls++;
      if (calls < 3) throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
      return 'done';
    });
    expect(out).toBe('done');
    expect(calls).toBe(3);
    calls = 0;
    await expect(
      h.db.txRetry(async () => {
        calls++;
        throw Object.assign(new Error('unique violation'), { code: '23505' });
      }),
    ).rejects.toThrow('unique violation');
    expect(calls).toBe(1);
    calls = 0;
    await expect(
      h.db.txRetry(async () => {
        calls++;
        throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
      }, 3),
    ).rejects.toThrow('deadlock detected');
    expect(calls).toBe(3);
  });
});
