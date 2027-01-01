import { useMemo, useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { get, post, put, errorMessage } from '../../api';
import { useAuth } from '../../auth/AuthContext';
import { Dialog } from '../../components/Dialog';
import { Icon, Avatar } from '../../components/Icon';
import { Check, Choice, Group, ListField, NumField, SectionForm, TextField, useSettings } from './common';

interface Member {
  id: string;
  email: string;
  displayName: string;
}
interface Person extends Member {
  role: 'sender' | 'auditor' | 'admin';
  status: string;
}

const REGIONS: { value: 'eu' | 'eu2' | 'global' | 'us' | 'au'; label: string; host: string }[] = [
  { value: 'eu', label: 'Europe', host: 'eu-api.smtp2go.com' },
  { value: 'eu2', label: 'Europe (EEA-hosted only)', host: 'eu2-api.smtp2go.com' },
  { value: 'global', label: 'Automatic', host: 'api.smtp2go.com' },
  { value: 'us', label: 'United States', host: 'us-api.smtp2go.com' },
  { value: 'au', label: 'Australia', host: 'au-api.smtp2go.com' },
];

/** Caller verification by text message: SMTP2GO connection, rules and who may use it. */
export function CallerCheckSection() {
  const qc = useQueryClient();
  const { withStepUp, me } = useAuth();
  const settings = useSettings();
  const saved = settings.data?.settings.callerCheck;
  const members = useQuery({ queryKey: ['admin-caller-check-members'], queryFn: () => get<{ members: Member[] }>('/api/admin/caller-check/members') });
  const people = useQuery({ queryKey: ['admin-users'], queryFn: () => get<{ users: Person[] }>('/api/admin/users') });
  const [msg, setMsg] = useState<{ tone: 'ok' | 'err'; text: string } | null>(null);
  const [testTo, setTestTo] = useState('');
  const [testing, setTesting] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [find, setFind] = useState('');
  const [saving, setSaving] = useState(false);

  const test = (e: FormEvent) => {
    e.preventDefault();
    setTesting(true);
    setMsg(null);
    withStepUp(() => post<{ ok: boolean; to: string; status?: string; error?: string }>('/api/admin/caller-check/test', { phone: testTo }))
      .then((r) =>
        setMsg(
          r.ok
            ? { tone: 'ok', text: `SMTP2GO accepted a test text to ${r.to} (status: ${r.status}). Check that it arrives on the phone and what name or number it shows as coming from.` }
            : { tone: 'err', text: `The test text to ${r.to} was not sent: ${r.error}.` },
        ),
      )
      .catch((e2) => setMsg({ tone: 'err', text: errorMessage(e2) }))
      .finally(() => setTesting(false));
  };
  const openChooser = () => {
    setPicked(new Set((members.data?.members ?? []).map((m) => m.id)));
    setFind('');
    setChoosing(true);
  };
  const saveMembers = (e: FormEvent) => {
    e.preventDefault();
    setSaving(true);
    withStepUp(() => put('/api/admin/caller-check/members', { memberIds: [...picked] }))
      .then(() => {
        setMsg({ tone: 'ok', text: 'Updated who can verify callers.' });
        setChoosing(false);
        void qc.invalidateQueries({ queryKey: ['admin-caller-check-members'] });
      })
      .catch((e2) => setMsg({ tone: 'err', text: errorMessage(e2) }))
      .finally(() => setSaving(false));
  };
  const candidates = useMemo(() => {
    const term = find.trim().toLowerCase();
    return (people.data?.users ?? [])
      .filter((u) => (u.role === 'sender' || u.role === 'admin') && u.status !== 'disabled')
      .filter((u) => !term || u.email.toLowerCase().includes(term) || u.displayName.toLowerCase().includes(term))
      .sort((a, b) => Number(picked.has(b.id)) - Number(picked.has(a.id)) || a.email.localeCompare(b.email));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [people.data, find, choosing]);

  return (
    <>
      {msg && <div className={`notice notice-${msg.tone}`} role={msg.tone === 'err' ? 'alert' : 'status'}>{msg.text}</div>}
      <SectionForm
        section="callerCheck"
        title="Caller verification"
        sensitive
        intro="Lets staff text a one-time code to a caller's mobile and check the code the caller reads back. Texts are sent through your SMTP2GO account and cost what SMTP2GO charges per message."
        impact="A match shows the caller can read texts sent to that number right now. It is only as good as the number, so staff are told to use the one already on the person's record."
        render={(d, set) => {
          const region = REGIONS.find((r) => r.value === d.apiRegion) ?? REGIONS[0]!;
          return (
            <>
              <Group title="SMTP2GO" note="Create an API key in SMTP2GO (Sending → API Keys) that is allowed to send SMS, and make sure SMS is enabled on the account.">
                <p className="small" style={{ margin: '0 0 10px' }}>API key: <strong>{d.apiKeySet ? 'saved' : 'not set'}</strong> <span className="muted">(never shown again once saved; enter or replace it at the bottom of this form)</span></p>
                <div className="field">
                  <label htmlFor="cc-region">Account region</label>
                  <select id="cc-region" className="select" style={{ maxWidth: 320 }} value={d.apiRegion} onChange={(e) => set({ apiRegion: e.target.value as typeof d.apiRegion })}>
                    {REGIONS.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}
                  </select>
                  <span className="hint">This server must be able to reach <code>{region.host}</code> on port 443. Ask whoever manages the firewall if a test text cannot be sent.</span>
                </div>
                <TextField id="cc-sender" label="Sender name or number" value={d.sender} onChange={(v) => set({ sender: v.slice(0, 20) })} placeholder="Leave empty to let SMTP2GO choose" hint="What the text shows as coming from. It must be a sender your SMTP2GO account is allowed to use; names are usually limited to 11 letters or digits." />
              </Group>
              <Group title="Who can use it">
                <Check label="Turn caller verification on" checked={d.enabled} onChange={(v) => set({ enabled: v })} hint="Adds a Verify page for the people below." />
                <Choice
                  legend="Available to"
                  value={d.access}
                  onChange={(v) => set({ access: v })}
                  options={[
                    { value: 'senders', label: 'Everyone who can send files' },
                    { value: 'chosen', label: 'Only people I choose', hint: 'Pick them with the button below the form, after saving.' },
                  ]}
                />
              </Group>
              <Group title="The code" note="Codes are always six digits and are never shown to staff: they type in what the caller says and the service checks it.">
                <NumField id="cc-ttl" label="A code works for" value={Math.round(d.codeTtlSeconds / 60)} min={2} max={30} suffix="minutes" onChange={(v) => set({ codeTtlSeconds: Math.round(v) * 60 })} />
                <NumField id="cc-tries" label="Wrong codes allowed before the check is closed" value={d.maxAttempts} min={1} max={10} onChange={(v) => set({ maxAttempts: v })} />
              </Group>
              <Group title="Numbers and limits" note="These keep the cost predictable and stop the service being used to text numbers it should not.">
                <TextField id="cc-cc" label="Country for numbers typed with a leading 0" mono value={d.defaultCountryCode} onChange={(v) => set({ defaultCountryCode: v.trim() })} hint="For the UK, +44: 07700 900123 is sent to +447700900123." />
                <ListField id="cc-prefix" label="Only text numbers that start with" mono value={d.allowedPrefixes} onChange={(v) => set({ allowedPrefixes: v })} normalise={(x) => x.replace(/[^\d+]/g, '')} emptyMeans="any number in any country" hint="+447 allows UK mobiles only. Add other prefixes one per line." />
                <NumField id="cc-user" label="Texts one person may send in an hour" value={d.perUserHourlyLimit} min={1} max={500} onChange={(v) => set({ perUserHourlyLimit: v })} />
                <NumField id="cc-day" label="Texts the whole organisation may send in a day" value={d.dailyLimit} min={1} max={100000} onChange={(v) => set({ dailyLimit: v })} hint="One number can be sent at most 3 codes in 15 minutes and 10 in a day, whoever asks." />
              </Group>
            </>
          );
        }}
        secretsRender={(s, set) => (
          <div className="field"><label htmlFor="cc-key">New SMTP2GO API key</label><input id="cc-key" className="input" type="password" autoComplete="off" value={s.apiKey ?? ''} onChange={(e) => set('apiKey', e.target.value)} placeholder="api-…" /><span className="hint">Leave empty to keep the current one.</span></div>
        )}
      />

      {saved?.access === 'chosen' && (
        <section className="card" aria-labelledby="cc-who-h">
          <h2 id="cc-who-h" style={{ fontSize: '1.15rem' }}>{members.data?.members.length ? `${members.data.members.length} ${members.data.members.length === 1 ? 'person' : 'people'} can verify callers` : 'Nobody has been chosen yet'}</h2>
          {(members.data?.members.length ?? 0) > 0 && (
            <ul className="member-list">
              {members.data!.members.map((m) => (
                <li key={m.id}><Avatar text={m.displayName || m.email} size="sm" /><span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{m.displayName ? <>{m.displayName} <span className="muted small">{m.email}</span></> : m.email}</span></li>
              ))}
            </ul>
          )}
          <div className="actions" style={{ marginTop: 16, marginBottom: 0 }}>
            <button type="button" className="btn btn-primary" onClick={openChooser}><Icon name="users" size={16} />Choose who can use it</button>
          </div>
        </section>
      )}

      <form className="card settings" onSubmit={test} aria-labelledby="cc-test-h">
        <h2 id="cc-test-h" style={{ fontSize: '1.15rem' }}>Send a test text</h2>
        <p className="intro">Sends one short message to the number you type, using the saved settings. Use your own mobile. Save any changes above first.</p>
        <div className="row">
          <div className="field"><label htmlFor="cc-test">Your mobile number</label><input id="cc-test" className="input" type="tel" required value={testTo} onChange={(e) => setTestTo(e.target.value)} placeholder="07…" style={{ maxWidth: 280 }} /></div>
          <div className="field" style={{ flex: '0 0 auto', alignSelf: 'flex-end' }}><button className="btn" disabled={testing || !testTo.trim()}><Icon name="send" size={16} />{testing ? 'Sending…' : 'Send test text'}</button></div>
        </div>
      </form>

      <Dialog title="Who can verify callers" open={choosing} onClose={() => setChoosing(false)}>
        <form onSubmit={saveMembers}>
          <p className="small muted">Only the people ticked here see the Verify page. Auditors and disabled accounts cannot be chosen.</p>
          <div className="field"><label htmlFor="cc-find" className="visually-hidden">Find a person</label><input id="cc-find" className="input" type="search" placeholder="Find a person" value={find} onChange={(e) => setFind(e.target.value)} /></div>
          <div className="pick-list" role="group" aria-label="People">
            {candidates.map((u) => (
              <label className="check" key={u.id}>
                <input type="checkbox" checked={picked.has(u.id)} onChange={(e) => { const next = new Set(picked); if (e.target.checked) next.add(u.id); else next.delete(u.id); setPicked(next); }} />
                <span style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{u.displayName || u.email}{u.id === me?.user?.id ? ' (you)' : ''}<small>{u.email}{u.role === 'admin' ? ' · administrator' : ''}</small></span>
              </label>
            ))}
            {!people.isLoading && candidates.length === 0 && <p className="muted">No one matches.</p>}
          </div>
          <div className="row" style={{ justifyContent: 'space-between', marginTop: 14 }}>
            <span className="small muted">{picked.size} chosen</span>
            <span className="row"><button type="button" className="btn" onClick={() => setChoosing(false)}>Cancel</button><button className="btn btn-primary" disabled={saving}>Save</button></span>
          </div>
        </form>
      </Dialog>
    </>
  );
}
