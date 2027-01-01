import { useEffect, useRef, useState, type FormEvent } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { get, post, errorMessage } from '../api';
import { Icon } from '../components/Icon';
import { fmt } from '../lib/time';

interface Status {
  available: boolean;
  reason: string;
  codeDigits: number;
  codeTtlSeconds: number;
  defaultCountryCode: string;
  allowedPrefixes: string[];
}
interface Check {
  id: string;
  phoneMasked: string;
  reference: string;
  status: 'pending' | 'verified' | 'failed' | 'expired' | 'cancelled' | 'send_failed';
  attemptsLeft: number;
  expiresAt: string;
  sendsLeft: number;
  canResendAt: string | null;
  createdAt: string;
  finishedAt: string | null;
}
type Outcome = 'verified' | 'wrong' | 'failed' | 'expired';

const WORDS: Record<Check['status'], { text: string; tone: 'ok' | 'err' | 'neutral' | 'progress' | 'warn' }> = {
  pending: { text: 'Waiting for code', tone: 'progress' },
  verified: { text: 'Matched', tone: 'ok' },
  failed: { text: 'Not matched', tone: 'err' },
  expired: { text: 'Ran out of time', tone: 'neutral' },
  cancelled: { text: 'Cancelled', tone: 'neutral' },
  send_failed: { text: 'Text not sent', tone: 'warn' },
};

/** Counts down to a moment, re-rendering once a second. */
function useSecondsUntil(iso: string | null): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!iso) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [iso]);
  return iso ? Math.max(0, Math.ceil((new Date(iso).getTime() - now) / 1000)) : 0;
}
const clock = (s: number) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

/**
 * Verify a caller: text a code to the mobile number on their record, ask them to read it out, and
 * type in what they say. The server checks it; the code is never shown here.
 */
export default function VerifyPage() {
  const qc = useQueryClient();
  const status = useQuery({ queryKey: ['caller-check-status'], queryFn: () => get<Status>('/api/caller-checks/status') });
  const recent = useQuery({ queryKey: ['caller-checks'], queryFn: () => get<{ checks: Check[] }>('/api/caller-checks'), enabled: status.data?.available === true });
  const [phone, setPhone] = useState('');
  const [reference, setReference] = useState('');
  const [check, setCheck] = useState<Check | null>(null);
  const [said, setSaid] = useState('');
  const [outcome, setOutcome] = useState<Outcome | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const codeInput = useRef<HTMLInputElement>(null);
  const phoneInput = useRef<HTMLInputElement>(null);
  const live = useRef<HTMLDivElement>(null);
  const left = useSecondsUntil(check?.status === 'pending' ? check.expiresAt : null);
  const resendIn = useSecondsUntil(check?.status === 'pending' ? check.canResendAt : null);
  const digits = status.data?.codeDigits ?? 6;
  const timedOut = !!check && check.status === 'pending' && left === 0;

  const say = (t: string) => {
    if (live.current) live.current.textContent = t;
  };
  const refresh = () => void qc.invalidateQueries({ queryKey: ['caller-checks'] });
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setErr(null);
    try {
      await fn();
    } catch (e) {
      setErr(errorMessage(e));
    } finally {
      setBusy(false);
      refresh();
    }
  };

  const send = (e: FormEvent) => {
    e.preventDefault();
    void run(async () => {
      const r = await post<{ check: Check }>('/api/caller-checks', { phone, reference: reference.trim() || undefined });
      setCheck(r.check);
      setSaid('');
      setOutcome(null);
      say(`Code sent to ${r.check.phoneMasked}.`);
      setTimeout(() => codeInput.current?.focus(), 50);
    });
  };
  const confirm = (e: FormEvent) => {
    e.preventDefault();
    if (!check) return;
    void run(async () => {
      const r = await post<{ result: Outcome; check: Check }>(`/api/caller-checks/${check.id}/confirm`, { code: said });
      setCheck(r.check);
      setOutcome(r.result);
      if (r.result === 'wrong') {
        setSaid('');
        say(`That code does not match. ${r.check.attemptsLeft} ${r.check.attemptsLeft === 1 ? 'try' : 'tries'} left.`);
        codeInput.current?.focus();
      } else say(r.result === 'verified' ? 'The code matches.' : r.result === 'failed' ? 'Too many wrong codes. The check is closed.' : 'The code ran out of time.');
    });
  };
  const resend = () =>
    check &&
    void run(async () => {
      const r = await post<{ check: Check }>(`/api/caller-checks/${check.id}/resend`, {});
      setCheck(r.check);
      setSaid('');
      setOutcome(null);
      say('A new code has been sent. The earlier code no longer works.');
      codeInput.current?.focus();
    });
  const startAgain = (keepNumber: boolean) => {
    if (check?.status === 'pending') void post(`/api/caller-checks/${check.id}/cancel`, {}).catch(() => undefined).finally(refresh);
    setCheck(null);
    setOutcome(null);
    setSaid('');
    setErr(null);
    if (!keepNumber) {
      setPhone('');
      setReference('');
    }
    setTimeout(() => phoneInput.current?.focus(), 50);
  };

  if (status.isLoading) return <div className="loading" role="status">Loading…</div>;
  if (!status.data?.available) {
    return (
      <div className="empty">
        <h2>Caller verification is not available</h2>
        <p>{status.data?.reason === 'not_configured' ? 'Text messaging has not been set up yet. Ask an administrator.' : status.data?.reason === 'not_chosen' ? 'An administrator has limited this to chosen people. Ask them if you need it.' : 'It has not been turned on for this service.'}</p>
      </div>
    );
  }

  const done = check && (check.status !== 'pending' || timedOut);
  return (
    <div className="verify">
      <div ref={live} className="visually-hidden" aria-live="polite" />
      <h1 className="lede">Verify a caller</h1>
      <p className="lede-sub">Text a one-time code to the mobile number you already hold for them, and ask them to read it back to you.</p>
      {err && <div className="notice notice-err" role="alert">{err}</div>}

      {!check && (
        <form className="card verify-card" onSubmit={send} aria-labelledby="vf-h">
          <span className="hero-ico" aria-hidden="true"><Icon name="phone" size={26} /></span>
          <h2 id="vf-h">Who are you speaking to?</h2>
          <div className="field">
            <label htmlFor="vf-phone">Mobile number on their record</label>
            <input ref={phoneInput} id="vf-phone" className="input verify-phone" type="tel" inputMode="tel" autoComplete="off" required autoFocus value={phone} onChange={(e) => setPhone(e.target.value)} placeholder={status.data.defaultCountryCode === '+44' ? '07… or +44 7…' : `${status.data.defaultCountryCode} …`} />
            <span className="hint">Use the number you already hold, not one the caller gives you now: a code sent to a number they choose proves nothing.</span>
          </div>
          <div className="field">
            <label htmlFor="vf-ref">Your reference <span className="muted" style={{ fontWeight: 400 }}>(optional)</span></label>
            <input id="vf-ref" className="input" maxLength={120} value={reference} onChange={(e) => setReference(e.target.value)} placeholder="e.g. a case or tenancy number" />
            <span className="hint">Kept in the audit log with this check. A reference is better than a name.</span>
          </div>
          <button className="btn btn-primary btn-lg" disabled={busy || !phone.trim()}>{busy ? 'Sending…' : 'Text the code'}<Icon name="send" /></button>
        </form>
      )}

      {check && !done && (
        <form className="card verify-card" onSubmit={confirm} aria-labelledby="vc-h">
          <span className="hero-ico" aria-hidden="true"><Icon name="mail" size={26} /></span>
          <h2 id="vc-h">Code sent to {check.phoneMasked}</h2>
          <p className="verify-script">Say: <q>I have just sent a {digits}-digit code by text to the mobile number we hold for you. Please read it out to me.</q></p>
          <div className="field">
            <label htmlFor="vc-code">The code they read out</label>
            <input ref={codeInput} id="vc-code" className="input code-input" inputMode="numeric" autoComplete="off" pattern="[0-9 ]*" maxLength={digits + 2} value={said} onChange={(e) => setSaid(e.target.value.replace(/[^\d ]/g, ''))} aria-describedby="vc-state" />
          </div>
          {outcome === 'wrong' && <div className="notice notice-err" role="alert"><strong>That code does not match</strong>{check.attemptsLeft} {check.attemptsLeft === 1 ? 'try' : 'tries'} left. Ask them to read it again slowly.</div>}
          <p id="vc-state" className="small muted num">The code works for another {clock(left)}.</p>
          <div className="actions">
            <button className="btn btn-primary btn-lg" disabled={busy || said.replace(/\D/g, '').length !== digits}>{busy ? 'Checking…' : 'Check code'}</button>
            <button type="button" className="btn" disabled={busy || !check.canResendAt || resendIn > 0} onClick={() => resend()}>
              {check.sendsLeft === 0 ? 'No more codes for this check' : resendIn > 0 ? `Send a new code in ${resendIn}s` : 'Send a new code'}
            </button>
            <button type="button" className="btn btn-ghost push" onClick={() => startAgain(false)}>Cancel</button>
          </div>
        </form>
      )}

      {check && done && (
        <section className={`card verify-card verify-result ${check.status === 'verified' ? 'is-ok' : 'is-no'}`} role="status" aria-labelledby="vr-h">
          {check.status === 'verified' ? (
            <>
              <span className="success-mark" aria-hidden="true"><Icon name="check" size={28} /></span>
              <h2 id="vr-h">The code matches</h2>
              <p>The caller has the phone for <strong>{check.phoneMasked}</strong> with them now{check.reference ? <> (reference {check.reference})</> : null}. This has been recorded.</p>
              <p className="small muted">A match shows they can read texts sent to that number. Carry on with your usual checks if your procedure needs more than that.</p>
            </>
          ) : (
            <>
              <span className="hero-ico off" aria-hidden="true"><Icon name="alert" size={26} /></span>
              <h2 id="vr-h">{check.status === 'failed' ? 'Not verified: too many wrong codes' : check.status === 'send_failed' ? 'The text could not be sent' : 'Not verified: the code ran out of time'}</h2>
              <p>{check.status === 'failed' ? 'Treat this caller as unverified. Do not tell them which digits were wrong.' : 'The caller has not been verified. You can send a fresh code and try again.'}</p>
            </>
          )}
          <div className="actions">
            {check.status !== 'verified' && <button type="button" className="btn btn-primary" onClick={() => startAgain(true)}>Try again with the same number</button>}
            <button type="button" className={`btn ${check.status === 'verified' ? 'btn-primary' : ''}`} onClick={() => startAgain(false)}>Verify another caller</button>
          </div>
        </section>
      )}

      {(recent.data?.checks.length ?? 0) > 0 && (
        <section aria-labelledby="vh-h">
          <h2 id="vh-h" className="section-h">Your recent checks</h2>
          <ul className="files-plain verify-recent">
            {recent.data!.checks.map((c) => (
              <li key={c.id}>
                <span className="row-ico" aria-hidden="true"><Icon name="phone" size={18} /></span>
                <span>
                  <span className="num" style={{ fontWeight: 600 }}>{c.phoneMasked}</span>
                  <span className="small muted" style={{ display: 'block' }}>{fmt(c.createdAt)}{c.reference ? ` · ${c.reference}` : ''}</span>
                </span>
                <span className={`status status-${WORDS[c.status].tone}`}>{WORDS[c.status].text}</span>
              </li>
            ))}
          </ul>
          <p className="hint" style={{ marginTop: 8 }}>Only the last three digits of a number are kept once a check ends. The full record is in the audit log.</p>
        </section>
      )}
    </div>
  );
}
