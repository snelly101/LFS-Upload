import { useMemo, useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { get, post, patch, del, errorMessage } from '../../api';
import { useAuth } from '../../auth/AuthContext';
import { Badge } from '../../components/Status';
import { Dialog } from '../../components/Dialog';
import { Icon, Avatar } from '../../components/Icon';

interface Member {
  id: string;
  email: string;
  displayName: string;
}
interface Identity {
  id: string;
  email: string;
  displayName: string;
  enabled: boolean;
  members: Member[];
}
interface Person extends Member {
  role: 'sender' | 'auditor' | 'admin';
  status: string;
}

/**
 * Shared sending addresses: a mailbox such as a team address that named members of staff may send
 * from instead of their own. Only the people ticked here are offered the option when they send.
 */
export function SharedAddressesPage() {
  const qc = useQueryClient();
  const { withStepUp, me } = useAuth();
  const q = useQuery({ queryKey: ['admin-send-as'], queryFn: () => get<{ identities: Identity[] }>('/api/admin/sender-identities') });
  const people = useQuery({ queryKey: ['admin-users'], queryFn: () => get<{ users: Person[] }>('/api/admin/users') });
  const [add, setAdd] = useState({ email: '', displayName: '' });
  const [msg, setMsg] = useState<{ tone: 'ok' | 'err' | 'info'; text: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [editing, setEditing] = useState<Identity | null>(null);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [find, setFind] = useState('');
  const [removing, setRemoving] = useState<Identity | null>(null);

  const refresh = () => void qc.invalidateQueries({ queryKey: ['admin-send-as'] });
  const run = async (key: string, fn: () => Promise<unknown>, ok: string | ((r: unknown) => { tone: 'ok' | 'err'; text: string })) => {
    setBusy(key);
    setMsg(null);
    try {
      const r = await withStepUp(fn);
      setMsg(typeof ok === 'string' ? { tone: 'ok', text: ok } : ok(r));
      refresh();
      return true;
    } catch (e) {
      setMsg({ tone: 'err', text: errorMessage(e) });
      return false;
    } finally {
      setBusy(null);
    }
  };

  const create = (e: FormEvent) => {
    e.preventDefault();
    void run('add', () => post('/api/admin/sender-identities', add), `${add.email} added. Now choose who may send from it.`).then((ok) => ok && setAdd({ email: '', displayName: '' }));
  };
  const openMembers = (i: Identity) => {
    setEditing(i);
    setPicked(new Set(i.members.map((m) => m.id)));
    setFind('');
  };
  const saveMembers = (e: FormEvent) => {
    e.preventDefault();
    if (!editing) return;
    void run(`members:${editing.id}`, () => patch(`/api/admin/sender-identities/${editing.id}`, { memberIds: [...picked] }), `Updated who can send from ${editing.email}.`).then((ok) => ok && setEditing(null));
  };
  const test = (i: Identity) =>
    void run(`test:${i.id}`, () => post<{ ok: boolean; to: string; error?: string }>(`/api/admin/sender-identities/${i.id}/test`, {}), (r) => {
      const t = r as { ok: boolean; to: string; error?: string };
      return t.ok
        ? { tone: 'ok', text: `The mail server accepted a test from ${i.email}. It was sent to you at ${t.to}: check it arrives and is not marked as junk.` }
        : { tone: 'err', text: `The mail server refused to send from ${i.email}: ${t.error ?? 'unknown error'}. The address usually has to be allowed as a sender with your email provider first.` };
    });

  // Only people who can send at all can be given an address; show the ones already ticked first.
  const candidates = useMemo(() => {
    const term = find.trim().toLowerCase();
    return (people.data?.users ?? [])
      .filter((u) => (u.role === 'sender' || u.role === 'admin') && u.status !== 'disabled')
      .filter((u) => !term || u.email.toLowerCase().includes(term) || u.displayName.toLowerCase().includes(term))
      .sort((a, b) => Number(picked.has(b.id)) - Number(picked.has(a.id)) || a.email.localeCompare(b.email));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [people.data, find, editing]);

  return (
    <>
      {msg && <div className={`notice notice-${msg.tone}`} role={msg.tone === 'err' ? 'alert' : 'status'}>{msg.text}</div>}
      <div className="page-head">
        <div>
          <h1>Shared sending addresses</h1>
          <p style={{ maxWidth: '62ch' }}>
            Let chosen people send from a team mailbox instead of their own address. Recipients see the team's name and address, and replies go to that mailbox. The audit log still records which member of staff sent it.
          </p>
        </div>
      </div>

      <form className="card settings" onSubmit={create} aria-labelledby="sa-add-h">
        <h2 id="sa-add-h" style={{ fontSize: '1.2rem' }}>Add an address</h2>
        <p className="intro">Use a mailbox your organisation owns and reads. Your email provider must allow this service to send from it; the “Send a test to me” button below checks that.</p>
        <div className="row">
          <div className="field">
            <label htmlFor="sa-email">Email address</label>
            <input id="sa-email" className="input" type="email" required maxLength={254} value={add.email} onChange={(e) => setAdd({ ...add, email: e.target.value })} placeholder="team@yourorganisation.example" />
          </div>
          <div className="field">
            <label htmlFor="sa-name">Name recipients see</label>
            <input id="sa-name" className="input" required maxLength={120} value={add.displayName} onChange={(e) => setAdd({ ...add, displayName: e.target.value })} placeholder="e.g. Data Protection Team" />
          </div>
          <div className="field" style={{ flex: '0 0 auto', alignSelf: 'flex-end' }}>
            <button className="btn btn-primary" disabled={busy === 'add'}><Icon name="plus" size={16} />Add address</button>
          </div>
        </div>
      </form>

      {q.isError && <div className="notice notice-err">Could not load the addresses.</div>}
      {q.data && q.data.identities.length === 0 && (
        <div className="empty">
          <h2>No shared addresses yet</h2>
          <p>Until one is added and people are chosen, everyone sends as themselves.</p>
        </div>
      )}
      {q.data?.identities.map((i) => (
        <section className="card shared-addr" key={i.id} aria-labelledby={`sa-${i.id}`}>
          <div className="card-head">
            <div style={{ minWidth: 0 }}>
              <h2 id={`sa-${i.id}`} style={{ fontSize: '1.15rem', margin: 0, overflowWrap: 'anywhere' }}>{i.displayName}</h2>
              <div className="muted" style={{ overflowWrap: 'anywhere' }}>{i.email}</div>
            </div>
            {i.enabled ? <Badge tone="ok" label="In use" /> : <Badge tone="neutral" label="Switched off" />}
          </div>
          <h3 className="section-h" style={{ marginTop: 14 }}>
            {i.members.length === 0 ? 'Nobody can send from this address yet' : `${i.members.length} ${i.members.length === 1 ? 'person' : 'people'} can send from this address`}
          </h3>
          {i.members.length > 0 && (
            <ul className="member-list">
              {i.members.map((m) => (
                <li key={m.id}>
                  <Avatar text={m.displayName || m.email} size="sm" />
                  <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{m.displayName ? <>{m.displayName} <span className="muted small">{m.email}</span></> : m.email}</span>
                </li>
              ))}
            </ul>
          )}
          <div className="actions" style={{ marginTop: 16, marginBottom: 0 }}>
            <button type="button" className="btn btn-primary" onClick={() => openMembers(i)}><Icon name="users" size={16} />Choose who can use it</button>
            <button type="button" className="btn" disabled={busy === `test:${i.id}`} onClick={() => test(i)}><Icon name="mail" size={16} />{busy === `test:${i.id}` ? 'Sending…' : 'Send a test to me'}</button>
            <button type="button" className="btn" disabled={busy === `toggle:${i.id}`} onClick={() => void run(`toggle:${i.id}`, () => patch(`/api/admin/sender-identities/${i.id}`, { enabled: !i.enabled }), i.enabled ? `${i.email} switched off. Nobody is offered it until it is switched back on.` : `${i.email} switched on.`)}>
              {i.enabled ? 'Switch off' : 'Switch on'}
            </button>
            <button type="button" className="btn btn-danger push" onClick={() => setRemoving(i)}><Icon name="trash" size={16} />Remove</button>
          </div>
        </section>
      ))}

      <Dialog title={editing ? `Who can send from ${editing.email}` : ''} open={!!editing} onClose={() => setEditing(null)}>
        {editing && (
          <form onSubmit={saveMembers}>
            <p className="small muted">Only the people ticked here see the option when they send or request files. Auditors and disabled accounts cannot be chosen.</p>
            <div className="field">
              <label htmlFor="sa-find" className="visually-hidden">Find a person</label>
              <input id="sa-find" className="input" type="search" placeholder="Find a person" value={find} onChange={(e) => setFind(e.target.value)} />
            </div>
            <div className="pick-list" role="group" aria-label="People">
              {people.isLoading && <p className="muted">Loading…</p>}
              {candidates.map((u) => (
                <label className="check" key={u.id}>
                  <input
                    type="checkbox"
                    checked={picked.has(u.id)}
                    onChange={(e) => {
                      const next = new Set(picked);
                      if (e.target.checked) next.add(u.id);
                      else next.delete(u.id);
                      setPicked(next);
                    }}
                  />
                  <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>
                    {u.displayName || u.email}
                    {u.id === me?.user?.id ? ' (you)' : ''}
                    <small>{u.email}{u.role === 'admin' ? ' · administrator' : ''}</small>
                  </span>
                </label>
              ))}
              {!people.isLoading && candidates.length === 0 && <p className="muted">No one matches.</p>}
            </div>
            <div className="row" style={{ justifyContent: 'space-between', marginTop: 14 }}>
              <span className="small muted">{picked.size} chosen</span>
              <span className="row">
                <button type="button" className="btn" onClick={() => setEditing(null)}>Cancel</button>
                <button className="btn btn-primary" disabled={busy === `members:${editing.id}`}>Save</button>
              </span>
            </div>
          </form>
        )}
      </Dialog>

      <Dialog title={removing ? `Remove ${removing.email}` : ''} open={!!removing} onClose={() => setRemoving(null)}>
        {removing && (
          <>
            <p>Nobody will be able to send from this address any more. Transfers already sent from it keep showing it to their recipients, and unsent drafts that had it ticked will ask the sender to untick it.</p>
            <div className="row" style={{ justifyContent: 'flex-end' }}>
              <button type="button" className="btn" onClick={() => setRemoving(null)}>Cancel</button>
              <button type="button" className="btn btn-danger" disabled={busy === `del:${removing.id}`} onClick={() => void run(`del:${removing.id}`, () => del(`/api/admin/sender-identities/${removing.id}`), `${removing.email} removed.`).then((ok) => ok && setRemoving(null))}>
                Remove address
              </button>
            </div>
          </>
        )}
      </Dialog>
    </>
  );
}
