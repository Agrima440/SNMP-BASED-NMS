import { useEffect, useMemo, useState } from 'react';
import { Building2, Pencil, Plus, RefreshCw, Search, Store, Trash2, X } from 'lucide-react';
import './management.css';

async function request(apiFetch, url, options = {}) {
  const response = await apiFetch(url, options);
  const body = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(body.error || `Request failed (${response.status}).`);
  return body;
}

export default function OrganizationManagement({ apiFetch, apiBase, onChanged }) {
  const [tab, setTab] = useState('organizations');
  const [data, setData] = useState({ organizations: [], branches: [] });
  const [query, setQuery] = useState('');
  const [modal, setModal] = useState(null);
  const [name, setName] = useState('');
  const [region, setRegion] = useState('');
  const [zone, setZone] = useState('');
  const [organizationId, setOrganizationId] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  async function load() {
    const result = await request(apiFetch, `${apiBase}/api/organizations/management`);
    setData(result);
  }
  useEffect(() => { load().catch((issue) => setError(issue.message)); }, []);

  const filteredOrganizations = useMemo(() => data.organizations.filter((item) => `${item.name} ${item.status}`.toLowerCase().includes(query.toLowerCase())), [data.organizations, query]);
  const filteredBranches = useMemo(() => data.branches.filter((item) => `${item.name} ${item.organization_name} ${item.region} ${item.zone} ${item.status}`.toLowerCase().includes(query.toLowerCase())), [data.branches, query]);

  function open(action, entity, record = null) {
    setModal({ action, entity, record }); setName(record?.name || ''); setOrganizationId(record?.organization_id || '');
    setRegion(record?.region || ''); setZone(record?.zone || ''); setError('');
  }
  async function submit(event) {
    event.preventDefault(); setBusy(true); setError('');
    const { action, entity, record } = modal;
    const isBranch = entity === 'branch';
    const url = isBranch
      ? action === 'create' ? `${apiBase}/api/organizations/${encodeURIComponent(organizationId)}/branches` : `${apiBase}/api/organizations/branches/${encodeURIComponent(record.id)}`
      : action === 'create' ? `${apiBase}/api/organizations` : `${apiBase}/api/organizations/${encodeURIComponent(record.id)}`;
    try {
      const payload = isBranch ? { name, region, zone } : { name };
      await request(apiFetch, url, { method: action === 'create' ? 'POST' : 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      setModal(null); setNotice(`${isBranch ? 'Branch' : 'Organization'} ${action === 'create' ? 'added' : 'updated'}.`);
      await load(); onChanged?.();
    } catch (issue) { setError(issue.message); }
    finally { setBusy(false); }
  }
  async function remove(entity, record) {
    if (!window.confirm(`Delete ${entity} “${record.name}”? This cannot be undone.`)) return;
    setError('');
    const url = entity === 'branch' ? `${apiBase}/api/organizations/branches/${encodeURIComponent(record.id)}` : `${apiBase}/api/organizations/${encodeURIComponent(record.id)}`;
    try { await request(apiFetch, url, { method: 'DELETE' }); setNotice(`${entity === 'branch' ? 'Branch' : 'Organization'} deleted.`); await load(); onChanged?.(); }
    catch (issue) { setError(issue.message); }
  }

  return <section className="panel page-panel management-page">
    <div className="management-hero"><div className="management-hero-icon"><Building2 size={20}/></div><div><span className="eyebrow">INVENTORY ADMINISTRATION</span><h2>Organization &amp; branch management</h2><p>Manage the organization hierarchy used to assign devices during onboarding.</p></div><button className="button button-primary" onClick={() => open('create', tab === 'branches' ? 'branch' : 'organization')}><Plus size={15}/> Add {tab === 'branches' ? 'branch' : 'organization'}</button></div>
    <div className="management-summary"><div><b>{data.organizations.length}</b><span>Organizations</span></div><div><b>{data.branches.length}</b><span>Branches</span></div><div><b>{data.organizations.reduce((sum, item) => sum + item.device_count, 0)}</b><span>Managed devices</span></div><div><b>{data.organizations.reduce((sum, item) => sum + item.online_count, 0)}</b><span>Online devices</span></div></div>
    {notice && <div className="management-notice">{notice}<button onClick={() => setNotice('')} aria-label="Dismiss"><X size={14}/></button></div>}
    {error && !modal && <div className="form-error management-error" role="alert">{error}<button onClick={() => setError('')} aria-label="Dismiss"><X size={14}/></button></div>}
    <div className="management-toolbar"><div className="management-tabs"><button className={tab === 'organizations' ? 'selected' : ''} onClick={() => { setTab('organizations'); setQuery(''); }}>Organizations <span>{data.organizations.length}</span></button><button className={tab === 'branches' ? 'selected' : ''} onClick={() => { setTab('branches'); setQuery(''); }}>Branches <span>{data.branches.length}</span></button></div><label className="search-box"><Search size={15}/><input value={query} onChange={(event) => setQuery(event.target.value)} placeholder={`Search ${tab}`}/></label><button className="icon-button" onClick={() => load().catch((issue) => setError(issue.message))} title="Refresh"><RefreshCw size={15}/></button></div>
    {tab === 'organizations' ? <div className="table-scroll"><table className="data-table management-table"><thead><tr><th>ORGANIZATION</th><th>BRANCHES</th><th>DEVICES</th><th>ONLINE</th><th>STATUS</th><th>CREATED</th><th>ACTIONS</th></tr></thead><tbody>{filteredOrganizations.map((item) => <tr key={item.id}><td><div className="management-name"><span><Building2 size={15}/></span><b>{item.name}</b></div></td><td>{item.branch_count}</td><td>{item.device_count}</td><td><span className="management-online">{item.online_count} online</span></td><td><span className={`management-status ${item.status === 'active' ? 'active' : ''}`}>{item.status || 'unknown'}</span></td><td>{item.created_at ? new Date(item.created_at).toLocaleDateString() : '—'}</td><td><div className="management-actions"><button className="icon-link" title="Open this organization's branches" aria-label={`Open branches for ${item.name}`} onClick={() => { setTab('branches'); setQuery(item.name); }}><Store size={14}/></button><button className="icon-link" title="Add branch" aria-label={`Add branch to ${item.name}`} onClick={() => { setTab('branches'); open('create', 'branch', { organization_id: item.id }); }}><Plus size={14}/></button><button className="icon-link" title="Edit organization" aria-label={`Edit ${item.name}`} onClick={() => open('edit', 'organization', item)}><Pencil size={14}/></button><button className="icon-link danger-action" title="Delete organization" aria-label={`Delete ${item.name}`} onClick={() => remove('organization', item)}><Trash2 size={14}/></button></div></td></tr>)}</tbody></table>{!filteredOrganizations.length && <div className="management-empty">No organizations found. Add an organization to start assigning device sites.</div>}</div>
      : <div className="table-scroll"><table className="data-table management-table"><thead><tr><th>BRANCH</th><th>ORGANIZATION</th><th>REGION</th><th>ZONE</th><th>DEVICES</th><th>ONLINE</th><th>STATUS</th><th>CREATED</th><th>ACTIONS</th></tr></thead><tbody>{filteredBranches.map((item) => <tr key={item.id}><td><div className="management-name"><span className="branch"><Store size={15}/></span><b>{item.name}</b></div></td><td>{item.organization_name}</td><td>{item.region || '—'}</td><td>{item.zone || '—'}</td><td>{item.device_count}</td><td><span className="management-online">{item.online_count} online</span></td><td><span className={`management-status ${item.status === 'active' ? 'active' : ''}`}>{item.status || 'unknown'}</span></td><td>{item.created_at ? new Date(item.created_at).toLocaleDateString() : '—'}</td><td><div className="management-actions"><button className="icon-link" title="Edit branch" aria-label={`Edit ${item.name}`} onClick={() => open('edit', 'branch', item)}><Pencil size={14}/></button><button className="icon-link danger-action" title="Delete branch" aria-label={`Delete ${item.name}`} onClick={() => remove('branch', item)}><Trash2 size={14}/></button></div></td></tr>)}</tbody></table>{!filteredBranches.length && <div className="management-empty">No branches found. Add a branch under an organization.</div>}</div>}
    {modal && <div className="modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) setModal(null); }}><section className="modal management-modal" role="dialog" aria-modal="true" aria-labelledby="management-modal-title"><div className="modal-heading"><div><span className="eyebrow">{modal.action === 'create' ? 'NEW RECORD' : 'UPDATE RECORD'}</span><h2 id="management-modal-title">{modal.action === 'create' ? 'Add' : 'Edit'} {modal.entity}</h2><p>{modal.entity === 'branch' ? 'Add branch location details used by device onboarding and inventory.' : 'Organization names are shared with the device inventory.'}</p></div><button className="icon-button" onClick={() => setModal(null)} aria-label="Close"><X size={16}/></button></div><form onSubmit={submit}><div className="form-grid"><label className="form-wide">{modal.entity === 'branch' ? 'Branch name' : 'Organization name'}<input autoFocus required maxLength={120} value={name} onChange={(event) => setName(event.target.value)} placeholder={modal.entity === 'branch' ? 'Gurgaon branch' : 'Example Networks'}/></label>{modal.entity === 'branch' && <><label className="form-wide">Organization<select required value={organizationId} onChange={(event) => setOrganizationId(event.target.value)}><option value="">Select organization</option>{data.organizations.filter((item) => item.status === 'active').map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label><label>Region<input maxLength={120} value={region} onChange={(event) => setRegion(event.target.value)} placeholder="North region"/></label><label>Zone<input maxLength={120} value={zone} onChange={(event) => setZone(event.target.value)} placeholder="Delhi NCR"/></label></>}</div>{error && <div className="form-error" role="alert">{error}</div>}<div className="modal-actions"><button type="button" className="button button-secondary" onClick={() => setModal(null)}>Cancel</button><button className="button button-primary" disabled={busy || (modal.entity === 'branch' && !organizationId)}>{busy ? 'Saving…' : modal.action === 'create' ? 'Add' : 'Save changes'}</button></div></form></section></div>}
  </section>;
}
