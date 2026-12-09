import { useEffect, useState } from 'react';
import { ArrowLeft, MapPin, Plus, Save, ShieldCheck } from 'lucide-react';
import OSMMap from '../../components/OSMMap';

const fields = [
  ['region', 'Region'], ['zone', 'Zone'],
];

export default function DeviceForm({ form, setForm, onSubmit, onCancel, error, editing = false, devices = [], organizations = [], loadBranches }) {
  const [pickLocation, setPickLocation] = useState(false);
  const [mibFiles, setMibFiles] = useState([]);
  const [mibModules, setMibModules] = useState({});
  const [mibError, setMibError] = useState('');
  const [branches, setBranches] = useState([]);
  const [branchError, setBranchError] = useState('');
  const [branchesLoading, setBranchesLoading] = useState(false);
  const set = (key, value) => setForm((current) => ({ ...current, [key]: value }));
  const choices = (field) => [...new Set(devices.map((device) => device[field]).filter(Boolean))];
  const selectedBranch = branches.find((branch) => branch.id === form.branch_id);

  useEffect(() => {
    let current = true;
    if (!form.organization_id) { setBranches([]); setBranchError(''); return () => { current = false; }; }
    setBranchesLoading(true); setBranchError('');
    loadBranches(form.organization_id).then((result) => {
      if (current) setBranches(result);
    }).catch((loadError) => {
      if (current) { setBranches([]); setBranchError(loadError.message); }
    }).finally(() => { if (current) setBranchesLoading(false); });
    return () => { current = false; };
  }, [form.organization_id, loadBranches]);

  return <section className="panel onboarding-panel">
    <div className="onboarding-heading"><div><div className="eyebrow">DEVICE PROVISIONING</div><h2>{editing ? 'Edit device' : 'Onboard device'}</h2><p>Register the SNMP endpoint, assign its site hierarchy, and place it on the network map.</p></div><button className="button button-secondary" type="button" onClick={onCancel}><ArrowLeft size={15}/> Back</button></div>
    <form onSubmit={(event) => onSubmit(event, mibFiles)}>
      <div className="onboarding-layout">
        <div className="onboarding-fields">
          <h3>Device connection</h3>
          <div className="form-grid">
            <label>Hostname<input required value={form.name} onChange={(event) => set('name', event.target.value)} placeholder="switch-floor-1"/><small>Names may repeat. The NMS assigns every device a unique internal ID; an SNMP-reported hostname is shown when available.</small></label>
            <label>Management IP<input required value={form.host} onChange={(event) => set('host', event.target.value)} placeholder="172.16.0.80"/><small>The device IP used for SNMP polling. Each management IP can be registered once.</small></label>
            <label>Device type<select value={form.role} onChange={(event) => set('role', event.target.value)}><option value="switch">Switch</option><option value="router">Router / gateway</option><option value="access-point">Access point</option><option value="firewall">Firewall</option><option value="server">Server</option><option value="other">Other</option></select></label>
            <label>Vendor, if known<input value={form.vendor || ''} onChange={(event) => set('vendor', event.target.value)} placeholder="Detected after first poll"/></label>
            <label>Model, if known<input value={form.model || ''} onChange={(event) => set('model', event.target.value)} placeholder="Exact product model"/></label>
            <label>Firmware version, if known<input value={form.firmware || ''} onChange={(event) => set('firmware', event.target.value)} placeholder="e.g. 1.2.3"/></label>
            <label>SNMP port<input required type="number" min="1" max="65535" value={form.port ?? 161} onChange={(event) => set('port', event.target.value)}/></label>
            <label>Request timeout (seconds)<input required type="number" min="0.2" max="60" step="0.1" value={form.timeout ?? 2} onChange={(event) => set('timeout', event.target.value)}/></label>
            <label>Retry count<input required type="number" min="0" max="10" value={form.retries ?? 1} onChange={(event) => set('retries', event.target.value)}/></label>
            {form.version === '3' && <label>SNMPv3 context name<input value={form.context_name || ''} onChange={(event) => set('context_name', event.target.value)} placeholder="Optional"/></label>}
            <label>SNMP port<input required type="number" min="1" max="65535" value={form.port ?? 161} onChange={(event) => set('port', event.target.value)}/></label>
            <label>Request timeout (seconds)<input required type="number" min="0.2" max="60" step="0.1" value={form.timeout ?? 2} onChange={(event) => set('timeout', event.target.value)}/></label>
            <label>Retry count<input required type="number" min="0" max="10" value={form.retries ?? 1} onChange={(event) => set('retries', event.target.value)}/></label>
            {form.version === '3' && <label>SNMPv3 context name<input value={form.context_name || ''} onChange={(event) => set('context_name', event.target.value)} placeholder="Optional"/></label>}
            <label>Poll interval (seconds)<input required type="number" min="5" max="86400" step="1" value={form.poll_seconds ?? 60} onChange={(event) => set('poll_seconds', event.target.value)}/><small>How often this device is queried. Keep the interval appropriate for device size and network capacity.</small></label>
            {!editing && <><label>SNMP version<select value={form.version} onChange={(event) => set('version', event.target.value)}><option value="3">SNMPv3</option><option value="2c">SNMPv2c</option><option value="1">SNMPv1</option></select></label>{form.version === '3' ? <>
              <label>Security username<input required value={form.username} onChange={(event) => set('username', event.target.value)} autoComplete="off"/></label>
              <label>Security level<select value={form.security_level} onChange={(event) => set('security_level', event.target.value)}><option value="authPriv">authPriv (recommended)</option><option value="authNoPriv">authNoPriv</option><option value="noAuthNoPriv">noAuthNoPriv</option></select></label>
              {form.security_level !== 'noAuthNoPriv' && <><label>Authentication protocol<select value={form.auth_protocol} onChange={(event) => set('auth_protocol', event.target.value)}><option value="SHA">SHA-1</option><option value="SHA224">SHA-224</option><option value="SHA256">SHA-256</option><option value="SHA384">SHA-384</option><option value="SHA512">SHA-512</option></select></label><label>Authentication passphrase<input required minLength="8" type="password" autoComplete="new-password" value={form.auth_password} onChange={(event) => set('auth_password', event.target.value)}/></label></>}
              {form.security_level === 'authPriv' && <><label>Privacy protocol<select value={form.priv_protocol} onChange={(event) => set('priv_protocol', event.target.value)}><option value="AES">AES-128</option><option value="AES192">AES-192</option><option value="AES256">AES-256</option></select></label><label>Privacy passphrase<input required minLength="8" type="password" autoComplete="new-password" value={form.privacy_password} onChange={(event) => set('privacy_password', event.target.value)}/></label></>}
              <p className="form-wide"><small>SNMPv3 secrets are written to the protected local credential store. SHA/AES protocol support must also be enabled on the device.</small></p>
            </> : <label>Read-only community<input required type="password" autoComplete="new-password" value={form.community} onChange={(event) => set('community', event.target.value)} placeholder="Configured on the device"/><small>Stored locally in the protected credential file.</small></label>}</>}
          </div>
          {!editing && <><h3>Optional vendor MIB files</h3><div className="form-grid"><label className="form-wide">Select related MIB files<input type="file" multiple accept=".mib,.txt,text/plain,application/octet-stream" onChange={async (event) => { const files = [...event.target.files]; const total = files.reduce((sum, file) => sum + file.size, 0); const problem = files.length > 20 ? 'Select no more than 20 related modules at once.' : files.some((file) => file.size > 2 * 1024 * 1024) ? 'Each MIB file must be at most 2 MiB.' : total > 8 * 1024 * 1024 ? 'Selected MIB files total more than 8 MiB.' : files.some((file) => !/\.(mib|txt)$/i.test(file.name)) ? 'Select .mib or .txt ASN.1 files only.' : ''; setMibError(problem); setMibFiles(problem ? [] : files); if (!problem) { const detected = {}; await Promise.all(files.map(async (file) => { const content = await file.text(); detected[file.name] = content.match(/^\s*([A-Za-z][A-Za-z0-9-]*)\s+DEFINITIONS\s*::=/im)?.[1] || 'Module declaration not detected'; })); setMibModules(detected); } else setMibModules({}); }}/><small>ASN.1 text only, up to 2 MiB per file and 8 MiB total. Standard MIBs stay available independently; these are optional vendor modules.</small></label>
            {mibError && <p className="form-wide form-error" role="alert">{mibError}</p>}
            {mibFiles.length > 0 && <><label>Compatible sysObjectID prefix<input value={form.sys_object_id_prefix || ''} onChange={(event) => set('sys_object_id_prefix', event.target.value)} placeholder="1.3.6.1.4.1.37831.2.1"/><small>Leave blank to retain as unverified until device identity is known.</small></label><label>Tested firmware match (regex)<input value={form.firmware_regex || ''} onChange={(event) => set('firmware_regex', event.target.value)} placeholder="^1\\.2\\.3$"/></label></>}
            {mibFiles.length > 0 && <div className="form-wide mib-selection"><b>{mibFiles.length} file{mibFiles.length === 1 ? '' : 's'} selected</b>{mibFiles.map((file) => <span key={`${file.name}-${file.lastModified}`}>{file.name} · {(file.size / 1024).toFixed(1)} KiB · Module: {mibModules[file.name] || 'Reading…'}</span>)}<p>Without exact vendor, model, sysObjectID prefix and firmware rules, uploaded definitions remain unverified and are not used for polling.</p></div>}
          </div></>}
          <h3>Organization and site</h3>
          <div className="form-grid">
            <label>Organization<select required value={form.organization_id || ''} onChange={(event) => setForm((current) => ({ ...current, organization_id: event.target.value, branch_id: '', region: '', zone: '' }))}><option value="">Select organization</option>{organizations.map((organization) => <option key={organization.id} value={organization.id}>{organization.name}</option>)}</select><small>Choose the organization that owns this installation.</small></label>
            <label>Branch<select required disabled={!form.organization_id || branchesLoading || branches.length === 0} value={form.branch_id || ''} onChange={(event) => { const branch = branches.find((item) => item.id === event.target.value); setForm((current) => ({ ...current, branch_id: event.target.value, region: branch?.region || '', zone: branch?.zone || '' })); }}><option value="">{branchesLoading ? 'Loading branches…' : form.organization_id ? 'Select branch' : 'Select organization first'}</option>{branches.map((branch) => <option key={branch.id} value={branch.id}>{branch.name}</option>)}</select><small>Only branches belonging to the selected organization are shown.</small></label>
            {branchError && <p className="form-wide form-error" role="alert">{branchError}</p>}
            {form.organization_id && !branchesLoading && !branchError && branches.length === 0 && <p className="form-wide"><small>No branch exists for this organization yet. Ask an administrator to add one before onboarding.</small></p>}
            {fields.map(([key, label]) => <label key={key}>{label}<input list={`known-${key}`} value={form[key] || ''} disabled={Boolean(selectedBranch?.[key])} onChange={(event) => set(key, event.target.value)} placeholder={selectedBranch?.[key] || `Select or enter ${label.toLowerCase()}`}/><datalist id={`known-${key}`}>{choices(key).map((value) => <option key={value} value={value}/>)}</datalist><small>{selectedBranch?.[key] ? `Inherited from ${selectedBranch.name} branch.` : `Optional ${label.toLowerCase()} for this device.`}</small></label>)}
            <label className="form-wide">Street address / site description<input value={form.site_address || ''} onChange={(event) => set('site_address', event.target.value)} placeholder="Building, floor, rack or address"/></label>
            <label className="form-wide">Tags<input value={form.tags || ''} onChange={(event) => set('tags', event.target.value)} placeholder="core, floor-1, managed"/><small>Separate multiple tags with commas.</small></label>
          </div>
          <h3>Map location</h3>
          <div className="form-grid coordinate-grid">
            <label>Latitude<input type="number" step="any" min="-90" max="90" value={form.latitude ?? ''} onChange={(event) => set('latitude', event.target.value)} placeholder="28.613900"/></label>
            <label>Longitude<input type="number" step="any" min="-180" max="180" value={form.longitude ?? ''} onChange={(event) => set('longitude', event.target.value)} placeholder="77.209000"/></label>
          </div>
          <div className="location-actions"><button className="button button-secondary" type="button" onClick={() => setPickLocation((value) => !value)}><MapPin size={15}/>{pickLocation ? 'Close map picker' : 'Choose device location on map'}</button><span className="location-help">Use the installation site coordinates, not your current location.</span></div>
          {pickLocation && <OSMMap height={300} onPick={({ latitude, longitude }) => { setForm((current) => ({ ...current, latitude: latitude.toFixed(6), longitude: longitude.toFixed(6) })); setPickLocation(false); }} devices={devices}/>}
          <div className="form-note"><ShieldCheck size={15}/>{editing ? 'Changes update the managed device record; its monitoring history is retained.' : 'The NMS reads the device identity and performance through SNMP. Vendor identity is detected separately from your organization and site assignment.'}</div>
          {error && <div className="form-error" role="alert">{error}</div>}
          <div className="modal-actions"><button className="button button-secondary" type="button" onClick={onCancel}>Cancel</button><button className="button button-primary"><>{editing ? <Save size={15}/> : <Plus size={15}/>} {editing ? 'Save changes' : 'Onboard device'}</></button></div>
        </div>
      </div>
    </form>
  </section>;
}
