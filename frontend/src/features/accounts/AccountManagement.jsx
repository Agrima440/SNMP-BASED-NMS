import { useEffect, useMemo, useState } from 'react';
import { KeyRound, Pencil, Plus, Search, ShieldCheck, Trash2, UserRound, X } from 'lucide-react';
import '../organizations/management.css';

async function request(apiFetch, url, options = {}) {
  const response = await apiFetch(url, options);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Request failed (${response.status}).`);
  return body;
}

export default function AccountManagement({ apiFetch, apiBase, currentUser, onChanged }) {
  const [users, setUsers] = useState([]);
  const [query, setQuery] = useState('');
  const [modal, setModal] = useState(null);
  const [form, setForm] = useState({ username: '', full_name: '', role: 'viewer', active: true, password: '' });
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);
  async function load() { setUsers(await request(apiFetch, `${apiBase}/api/accounts`)); }
  useEffect(() => { load().catch((issue) => setError(issue.message)); }, []);
  const visible = useMemo(() => users.filter((user) => `${user.username} ${user.full_name} ${user.role}`.toLowerCase().includes(query.toLowerCase())), [users, query]);
  function open(record = null) { setModal(record || { creating: true }); setForm(record ? { username: record.username, full_name: record.full_name || '', role: record.role, active: record.active, password: '' } : { username: '', full_name: '', role: users.some((user) => user.role === 'admin' && user.active) ? 'viewer' : 'admin', active: true, password: '' }); setError(''); }
  const set = (key, value) => setForm((current) => ({ ...current, [key]: value }));
  async function submit(event) {
    event.preventDefault(); setBusy(true); setError('');
    const editing = Boolean(modal && !modal.creating); const url = editing ? `${apiBase}/api/accounts/${encodeURIComponent(modal.username)}` : `${apiBase}/api/accounts`;
    const payload = { full_name: form.full_name, role: form.role, active: form.active };
    if (!editing) { payload.username = form.username; payload.password = form.password; }
    else if (form.password) payload.password = form.password;
    try { await request(apiFetch, url, { method: editing ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) }); setModal(null); setNotice(editing ? 'Account updated.' : 'Account created.'); await load(); onChanged?.(); }
    catch (issue) { setError(issue.message); }
    finally { setBusy(false); }
  }
  async function remove(user) {
    if (!window.confirm(`Permanently delete the account ${user.username}?`)) return;
    try { await request(apiFetch, `${apiBase}/api/accounts/${encodeURIComponent(user.username)}`, { method: 'DELETE' }); setNotice('Account deleted.'); await load(); }
    catch (issue) { setError(issue.message); }
  }
  return <section className="panel page-panel management-page">
    <div className="management-hero account-hero"><div className="management-hero-icon"><ShieldCheck size={20}/></div><div><span className="eyebrow">ACCESS CONTROL</span><h2>Account &amp; role management</h2><p>Create staff accounts and grant only the access level their work needs.</p></div><button className="button button-primary" onClick={() => open()}><Plus size={15}/> Add account</button></div>
    <div className="management-summary"><div><b>{users.length}</b><span>Total accounts</span></div><div><b>{users.filter((user) => user.active).length}</b><span>Active accounts</span></div><div><b>{users.filter((user) => user.role === 'admin' && user.active).length}</b><span>Administrators</span></div><div><b>{users.filter((user) => user.role === 'operator' && user.active).length}</b><span>Operators</span></div></div>
    {notice && <div className="management-notice">{notice}<button onClick={() => setNotice('')} aria-label="Dismiss"><X size={14}/></button></div>}{error && !modal && <div className="form-error management-error" role="alert">{error}<button onClick={() => setError('')} aria-label="Dismiss"><X size={14}/></button></div>}
    <div className="management-toolbar"><div><h3>System accounts <span>{users.length}</span></h3><p>Passwords are stored as scrypt hashes; they are never returned by the API.</p></div><label className="search-box"><Search size={15}/><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search username, name or role"/></label></div>
    <div className="table-scroll"><table className="data-table management-table"><thead><tr><th>ACCOUNT</th><th>ROLE</th><th>STATUS</th><th>LAST LOGIN</th><th>CREATED</th><th>ACTIONS</th></tr></thead><tbody>{visible.map((user) => <tr key={user.username}><td><div className="management-name"><span><UserRound size={15}/></span><div><b>{user.full_name || user.username}</b><small>{user.username}{currentUser === user.username ? ' · You' : ''}</small></div></div></td><td><span className={`role-badge role-${user.role}`}>{user.role}</span></td><td><span className={`management-status ${user.active ? 'active' : ''}`}>{user.active ? 'Active' : 'Disabled'}</span></td><td>{user.last_login_at ? new Date(user.last_login_at).toLocaleString() : 'Never'}</td><td>{user.created_at ? new Date(user.created_at).toLocaleDateString() : '—'}</td><td><div className="management-actions"><button className="icon-link" title="Edit account" aria-label={`Edit ${user.username}`} onClick={() => open(user)}><Pencil size={14}/></button><button className="icon-link danger-action" title="Delete account" aria-label={`Delete ${user.username}`} onClick={() => remove(user)}><Trash2 size={14}/></button></div></td></tr>)}</tbody></table>{!visible.length && <div className="management-empty">No accounts match this search.</div>}</div>
    {modal !== null && <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setModal(null); }}><section className="modal management-modal" role="dialog" aria-modal="true" aria-labelledby="account-modal-title"><div className="modal-heading"><div><span className="eyebrow">{modal.creating ? 'NEW ACCOUNT' : 'ACCOUNT SETTINGS'}</span><h2 id="account-modal-title">{modal.creating ? 'Create account' : 'Edit account'}</h2><p>Use a unique username and a strong password of at least 12 characters.</p></div><button className="icon-button" onClick={() => setModal(null)} aria-label="Close"><X size={16}/></button></div><form onSubmit={submit}><div className="form-grid">{modal.creating && <label>Username<input required minLength={3} maxLength={80} autoComplete="off" value={form.username} onChange={(event) => set('username', event.target.value)}/></label>}<label>Full name<input maxLength={120} value={form.full_name} onChange={(event) => set('full_name', event.target.value)} placeholder="Optional display name"/></label><label>Role<select value={form.role} onChange={(event) => set('role', event.target.value)}><option value="viewer">Viewer · read-only</option><option value="operator">Operator · device operations</option><option value="admin">Admin · full management</option></select></label>{!modal.creating && <label>Account status<select value={form.active ? 'active' : 'disabled'} onChange={(event) => set('active', event.target.value === 'active')}><option value="active">Active</option><option value="disabled">Disabled</option></select></label>}<label className="form-wide">{modal.creating ? 'Initial password' : 'Reset password (optional)'}<input required={modal.creating} minLength={12} maxLength={256} type="password" autoComplete="new-password" value={form.password} onChange={(event) => set('password', event.target.value)}/></label></div><div className="form-note"><KeyRound size={15}/><span>Role permissions are enforced by the API. Disabling a user revokes access on the next request. The last active administrator cannot be removed.</span></div>{error && <div className="form-error" role="alert">{error}</div>}<div className="modal-actions"><button type="button" className="button button-secondary" onClick={() => setModal(null)}>Cancel</button><button className="button button-primary" disabled={busy}>{busy ? 'Saving…' : modal.creating ? 'Create account' : 'Save changes'}</button></div></form></section></div>}
  </section>;
}
