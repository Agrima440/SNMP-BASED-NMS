import { useEffect, useState } from 'react';
import { BellRing, RefreshCw, Radio, Server } from 'lucide-react';

export default function TrapEvents({ apiFetch, apiBase }) {
  const [events, setEvents] = useState([]);
  const [selected, setSelected] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  async function load() {
    setLoading(true); setError('');
    try {
      const response = await apiFetch(`${apiBase}/api/traps?limit=200`);
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Could not load trap events');
      setEvents(result); setSelected((current) => current ? result.find((event) => event.id === current.id) || null : null);
    } catch (cause) { setError(cause.message); }
    finally { setLoading(false); }
  }
  useEffect(() => { load(); const timer = setInterval(load, 15000); return () => clearInterval(timer); }, []);
  return <div className="trap-page">
    <section className="panel page-panel"><div className="panel-toolbar"><div><h2><BellRing size={19}/> Trap events <span className="count-pill">{events.length}</span></h2><p>Notifications received by the dedicated SNMP listener. Refreshes every 15 seconds.</p></div><button className="button button-secondary" onClick={load}><RefreshCw size={15}/> Refresh</button></div>
      {error && <div className="form-error" role="alert">{error}</div>}
      <div className="table-scroll"><table className="data-table"><thead><tr><th>RECEIVED</th><th>SOURCE</th><th>DEVICE</th><th>TRAP IDENTIFIER</th><th>SNMP</th><th>PARSE</th></tr></thead><tbody>
        {events.map((event) => <tr key={event.id} onClick={() => setSelected(event)} className="trap-row"><td>{event.received_at ? new Date(event.received_at).toLocaleString() : '—'}</td><td><code>{event.source_ip || 'unknown'}</code></td><td>{event.device_name || event.device_id || <span className="muted">Unknown device</span>}</td><td><code>{event.trap_name || event.trap_oid || 'Unresolved notification'}</code></td><td>{event.snmp_version || '—'}</td><td>{event.parsing_status || 'unknown'}</td></tr>)}
        {!events.length && !loading && <tr><td colSpan="6"><div className="empty-state"><Radio size={22}/><b>No traps received yet</b><span>Configure the device's SNMP Host Manager to send notifications to this laptop.</span></div></td></tr>}
      </tbody></table></div>
    </section>
    {selected && <section className="panel page-panel trap-details"><div className="panel-toolbar"><div><h2>{selected.trap_name || selected.trap_oid || 'Notification details'}</h2><p><Server size={14}/> {selected.device_name || selected.source_ip} · {selected.received_at ? new Date(selected.received_at).toLocaleString() : 'time unknown'}</p></div><button className="button button-secondary" onClick={() => setSelected(null)}>Close</button></div><dl className="trap-metadata"><dt>Source IP</dt><dd>{selected.source_ip || '—'}</dd><dt>SNMP version</dt><dd>{selected.snmp_version || '—'}</dd><dt>Trap OID</dt><dd><code>{selected.trap_oid || 'Not resolved'}</code></dd><dt>Enterprise OID</dt><dd><code>{selected.enterprise_oid || '—'}</code></dd><dt>Parsing status</dt><dd>{selected.parsing_status || 'unknown'}</dd></dl><h3>Variable bindings</h3><div className="table-scroll"><table className="data-table"><thead><tr><th>OID</th><th>TYPE</th><th>VALUE</th></tr></thead><tbody>{(selected.varbinds || []).map((item, index) => <tr key={`${item.oid}-${index}`}><td><code>{item.name || item.oid}</code></td><td>{item.type || '—'}</td><td className="trap-value">{item.value ?? '—'}</td></tr>)}</tbody></table></div></section>}
  </div>;
}
