import { HttpError } from '../context.js';
import type { Queryable } from '../db.js';

/** A shared address a member of staff may send from. */
export interface SendAsChoice {
  id: string;
  email: string;
  displayName: string;
}

/** Shared addresses this user is allowed to send from. Disabled addresses are never offered. */
export async function identitiesFor(q: Queryable, userId: string): Promise<SendAsChoice[]> {
  const r = await q.query<{ id: string; email: string; display_name: string }>(
    `SELECT i.id, i.email::text AS email, i.display_name
       FROM sender_identities i JOIN sender_identity_members m ON m.identity_id = i.id
      WHERE m.user_id = $1 AND i.enabled
      ORDER BY i.display_name, i.email`,
    [userId],
  );
  return r.rows.map((i) => ({ id: i.id, email: i.email, displayName: i.display_name }));
}

/**
 * Check that this user may send from the requested shared address. `null`/`undefined` means
 * "send as myself". Refuses with 403 for an address the user was not given, or one that is disabled:
 * the tick box in the browser is a convenience, this is the control.
 */
export async function resolveSendAs(q: Queryable, userId: string, identityId: string | null | undefined): Promise<SendAsChoice | null> {
  if (!identityId) return null;
  const r = await q.query<{ id: string; email: string; display_name: string }>(
    `SELECT i.id, i.email::text AS email, i.display_name
       FROM sender_identities i JOIN sender_identity_members m ON m.identity_id = i.id
      WHERE i.id = $1 AND m.user_id = $2 AND i.enabled`,
    [identityId, userId],
  );
  const i = r.rows[0];
  if (!i) throw new HttpError(403, 'You are not allowed to send from that address', 'send_as_not_allowed');
  return { id: i.id, email: i.email, displayName: i.display_name };
}

/** The name and address recipients are shown: the shared address when one was used, else the staff member. */
export function publicSender(t: { send_as_email: string | null; send_as_name: string | null }, user: { display_name: string; email: string }): { display_name: string; email: string } {
  return t.send_as_email ? { display_name: t.send_as_name || t.send_as_email, email: t.send_as_email } : user;
}
