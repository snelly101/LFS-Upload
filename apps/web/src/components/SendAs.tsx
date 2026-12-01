/** A shared address this person has been allowed to send from (see Administration → Shared sending addresses). */
export interface SendAsChoice {
  id: string;
  email: string;
  displayName: string;
}

/**
 * "Send from the team mailbox" control for the composers. Renders nothing for people who have not
 * been given a shared address, which is nearly everyone. One address is a tick box; several are a list.
 * The server checks the permission again on every save and at the moment of sending.
 */
export function SendAsControl({ choices, value, onChange, label, verb }: { choices: SendAsChoice[]; value: string | null; onChange: (id: string | null) => void; label: string; verb: 'Send' | 'Ask' }) {
  if (!choices.length) return null;
  const chosen = choices.find((c) => c.id === value) ?? null;
  const only = choices.length === 1 ? choices[0]! : null;
  return (
    <div className="composer-line sendas">
      <span className="lbl" id="sendas-lbl">{label}</span>
      <div>
        {only ? (
          <label className="check">
            <input type="checkbox" checked={!!chosen} onChange={(e) => onChange(e.target.checked ? only.id : null)} />
            <span>
              {verb} from {only.email}
              <small>{chosen ? `Recipients will see “${only.displayName}” and that address instead of yours, and replies go there. You are still recorded as the sender in the audit log.` : `Otherwise it goes in your own name.`}</small>
            </span>
          </label>
        ) : (
          <>
            <select className="select" aria-labelledby="sendas-lbl" value={value ?? ''} onChange={(e) => onChange(e.target.value || null)}>
              <option value="">Me, in my own name</option>
              {choices.map((c) => (
                <option key={c.id} value={c.id}>{c.displayName} ({c.email})</option>
              ))}
            </select>
            {chosen && <span className="hint">Recipients will see “{chosen.displayName}” and that address instead of yours, and replies go there. You are still recorded as the sender in the audit log.</span>}
          </>
        )}
      </div>
    </div>
  );
}
