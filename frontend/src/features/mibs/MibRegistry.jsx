import { useEffect, useState } from 'react';
import { Database, RefreshCw, ShieldCheck } from 'lucide-react';

export default function MibRegistry({ apiFetch, apiBase }) {
  const [records, setRecords] = useState([]);
  const [active, setActive] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  async function load() {
    setLoading(true); setError('');
    try {
      const response = await apiFetch(`${apiBase}/api/mibs`);
      const body = await response.json();
      if (!response.ok) throw new Error(body.error || 'Could not load MIB registry');
      setRecords(body); setActive((current) => current ? body.find((item) => item.registry_id === current.registry_id) || null : null);
    } catch (cause) { setError(cause.message); }
    finally { setLoading(false); }
  }
  useEffect(() => { load(); }, []);
  return <div className="mib-registry-page"><section className="panel page-panel"><div className="panel-toolbar"><div><h2><Database size={18}/> MIB registry <span className="count-pill">{records.length}</span></h2><p>Parsed modules are stored in OpenSearch. Uploaded definitions remain pending or unverified until device compatibility is tested and approved.</p></div><button className="button button-secondary" onClick={load}><RefreshCw size={15}/> Refresh</button></div>
    {error && <div className="form-error" role="alert">{error}</div>}
    <div className="table-scroll"><table className="data-table"><thead><tr><th>MODULE</th><th>VENDOR / MODEL</th><th>REVISION</th><th>OBJECTS</th><th>VALIDATION</th><th>COMPATIBILITY</th><th>UPLOADED</th></tr></thead><tbody>
      {records.map((mib) => <tr key={mib.registry_id} className="trap-row" onClick={() => setActive(mib)}><td><b>{mib.module_name}</b><small className="sub-cell"><code>{mib.source_sha256?.slice(0, 16) || 'checksum unavailable'}</code></small></td><td>{mib.vendor || <span className="muted">Not assigned</span>} / {mib.model || '—'}</td><td>{mib.revisions?.[0]?.revision || mib.module_last_updated || '—'}</td><td>{mib.object_count ?? '—'}</td><td>{mib.parser_status || 'unknown'}</td><td><span className={`coverage ${mib.compatibility_status === 'active' ? 'good' : 'warn'}`}>{mib.compatibility_status || mib.lifecycle_state || 'unknown'}</span></td><td>{mib.uploaded_at ? new Date(mib.uploaded_at).toLocaleString() : '—'}</td></tr>)}
      {!records.length && !loading && <tr><td colSpan="7"><div className="empty-state"><Database size={22}/><b>No uploaded MIB modules</b><span>Select optional vendor MIBs from Add Device, or upload through the MIB API.</span></div></td></tr>}
    </tbody></table></div>
    </section>
    {active && <section className="panel page-panel"><div className="panel-toolbar"><div><h2>{active.module_name} · Object definitions</h2><p>{active.oid_definitions?.length ?? active.object_count} parsed OID definitions · {active.resolved_dependencies?.length || 0} dependencies · <ShieldCheck size={14}/> source retained in OpenSearch</p></div><button className="button button-secondary" onClick={() => setActive(null)}>Close</button></div><div className="table-scroll"><table className="data-table"><thead><tr><th>OBJECT</th><th>NUMERIC OID</th><th>SYNTAX</th><th>ACCESS</th><th>STATUS</th></tr></thead><tbody>{(active.oid_definitions || active.objects || []).map((object) => <tr key={object.name}><td>{object.name}</td><td><code>{object.oid || object.oid_assignment}</code></td><td>{object.data_type || object.syntax || '—'}</td><td>{object.access || '—'}</td><td>{object.status || '—'}</td></tr>)}</tbody></table></div><p className="table-note">Numeric definitions help resolve names, but actual availability still requires a matching device query. This module is not automatically applied to polling.</p></section>}
  </div>;
}
