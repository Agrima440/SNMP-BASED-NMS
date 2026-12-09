import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Activity, AlertTriangle, ArrowDown, ArrowUp, ArrowUpRight, Boxes, Building2, CheckCircle2,
  ChevronDown, ChevronLeft, ChevronRight, CircleHelp, Contrast, Cpu, Database, HardDrive,
  LayoutDashboard, Map as MapIcon, MapPin, Menu, Pencil, Plus, Radio, RefreshCw, Router, Search, Server,
  ShieldCheck, Signal, Store, Sun, Moon, WifiOff, X, LogOut, Users,
  Trash2,
} from 'lucide-react';
import DeviceForm from './features/provisioning/DeviceForm';
import InventoryCatalog from './components/InventoryCatalog';
import OSMMap from './components/OSMMap';
import DataTable from './components/DataTable';
import { fetchOrganizationBranches, fetchOrganizations } from './api/organizations';
import OrganizationManagement from './features/organizations/OrganizationManagement';
import AccountManagement from './features/accounts/AccountManagement';
import TrapEvents from './features/traps/TrapEvents';
import MibRegistry from './features/mibs/MibRegistry';
import './auth.css';
import './device-detail.css';

const API = import.meta.env.VITE_API_URL ?? (import.meta.env.PROD ? '' : 'http://localhost:5001');
async function apiFetch(url, options = {}) {
  const headers = new Headers(options.headers || {});
  const token = sessionStorage.getItem('snmp-nms-token');
  if (token) headers.set('Authorization', `Bearer ${token}`);
  const response = await fetch(url, { ...options, headers });
  if (response.status === 401) window.dispatchEvent(new Event('snmp-nms-auth-required'));
  return response;
}
const number = (value, digits = 1) => value == null || !Number.isFinite(Number(value)) ? '—' : Number(value).toLocaleString(undefined, { maximumFractionDigits: digits });
const when = (value) => value ? new Date(value).toLocaleString() : '—';
const display = (value) => value === null || value === undefined || value === '' ? 'Not reported' : value;
const formatBytes = (value) => {
  if (value == null || !Number.isFinite(Number(value))) return '—';
  const n = Number(value);
  if (n < 1024) return `${number(n, 0)} B`;
  if (n < 1024 ** 2) return `${number(n / 1024, 2)} KiB`;
  if (n < 1024 ** 3) return `${number(n / 1024 ** 2, 2)} MiB`;
  return `${number(n / 1024 ** 3, 2)} GiB`;
};
const formatRate = (bps) => {
  if (bps == null) return 'Waiting for second sample';
  if (bps >= 1_000_000_000) return `${number(bps / 1_000_000_000)} Gbps`;
  if (bps >= 1_000_000) return `${number(bps / 1_000_000)} Mbps`;
  if (bps >= 1_000) return `${number(bps / 1_000)} Kbps`;
  return `${number(bps, 0)} bps`;
};
const numeric = (value) => value == null || value === '' || !Number.isFinite(Number(value)) ? null : Number(value);
const OPER_STATUS = { 1: 'up', 2: 'down', 3: 'testing', 4: 'unknown', 5: 'dormant', 6: 'notPresent', 7: 'lowerLayerDown' };
function normalizeInterfaces(rows = []) {
  const byName = new Map();
  for (const original of rows) {
    const item = { ...original, ifIndex: original.ifIndex ?? original.index };
    const displayName = item.ifName || item.ifDescr;
    if (!displayName) continue;
    const admin = numeric(item.ifAdminStatus);
    item.ifAdminStatus = admin;
    item.ifOperStatus = numeric(item.ifOperStatus);
    item.status = item.status || OPER_STATUS[item.ifOperStatus] || 'unknown';
    item.ifName = displayName;
    item.interface_key = item.interface_key || item.ifName.toLowerCase();
    item.speed_bps = numeric(item.speed_bps) || (numeric(item.ifHighSpeed) ? numeric(item.ifHighSpeed) * 1_000_000 : numeric(item.ifSpeed)) || null;
    item.in_bps = numeric(item.in_bps); item.out_bps = numeric(item.out_bps);
    item.in_octets = numeric(item.in_octets) ?? numeric(item.ifHCInOctets) ?? numeric(item.ifInOctets);
    item.out_octets = numeric(item.out_octets) ?? numeric(item.ifHCOutOctets) ?? numeric(item.ifOutOctets);
    item.in_packets = numeric(item.in_packets) ?? ([item.ifHCInUcastPkts, item.ifHCInMulticastPkts, item.ifHCInBroadcastPkts, item.ifInUcastPkts, item.ifInNUcastPkts].map(numeric).filter((value) => value != null).reduce((sum, value) => sum + value, 0) || null);
    item.out_packets = numeric(item.out_packets) ?? ([item.ifHCOutUcastPkts, item.ifHCOutMulticastPkts, item.ifHCOutBroadcastPkts, item.ifOutUcastPkts, item.ifOutNUcastPkts].map(numeric).filter((value) => value != null).reduce((sum, value) => sum + value, 0) || null);
    item.ip_addresses = Array.isArray(item.ip_addresses) ? item.ip_addresses : (Array.isArray(item.ipv4_addresses) ? item.ipv4_addresses : []);
    const existing = byName.get(item.interface_key);
    const rank = (Number(item.status === 'up') * 2) + Number(admin === 1);
    const oldRank = existing ? (Number(existing.status === 'up') * 2) + Number(existing.ifAdminStatus === 1) : -1;
    if (!existing || rank > oldRank) {
      item.ip_addresses = [...new Set([...item.ip_addresses, ...(existing?.ip_addresses || [])])];
      byName.set(item.interface_key, item);
    } else {
      existing.ip_addresses = [...new Set([...existing.ip_addresses, ...item.ip_addresses])];
    }
  }
  return [...byName.values()].sort((a, b) => a.ifName.localeCompare(b.ifName));
}
const uptime = (device) => {
  const ticks = Number(device?.uptime_ticks);
  if (!Number.isFinite(ticks)) return device?.uptime || '—';
  const seconds = Math.floor(ticks / 100);
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  return `${days}d ${hours}h ${minutes}m`;
};
const staleMetric = (device, value, suffix = '') => {
  if (value == null) return <span className="muted">Not reported</span>;
  if (device.status === 'online' || !device.last_seen) return `${number(value)}${suffix}`;
  return <span className="stale-value" title={`Last successful poll: ${when(device.last_seen)}`}>{number(value)}{suffix} · stale</span>;
};

const NAV = [
  { id: 'overview', label: 'Dashboard', icon: LayoutDashboard, group: 'MONITORING' },
  { id: 'inventory', label: 'Device List', icon: Server, group: 'MONITORING' },
  { id: 'map', label: 'Network Map', icon: MapIcon, group: 'MONITORING' },
  { id: 'organizations', label: 'Organization List', icon: Building2, group: 'INVENTORY' },
  { id: 'branches', label: 'Branch List', icon: Store, group: 'INVENTORY' },
  { id: 'regions', label: 'Region List', icon: MapPin, group: 'INVENTORY' },
  { id: 'zones', label: 'Zone List', icon: MapPin, group: 'INVENTORY' },
  { id: 'models', label: 'Model List', icon: Server, group: 'INVENTORY' },
  { id: 'interfaces', label: 'Interfaces', icon: Router, group: 'ANALYSIS' },
  { id: 'performance', label: 'Device Performance', icon: Activity, group: 'ANALYSIS' },
  { id: 'traps', label: 'Trap Events', icon: Radio, group: 'ANALYSIS' },
  { id: 'onboard', label: 'Onboard Device', icon: Plus, group: 'PROVISIONING' },
  { id: 'org-management', label: 'Org–Branch Management', icon: Building2, group: 'MANAGEMENT', adminOnly: true },
  { id: 'accounts', label: 'Account Management', icon: Users, group: 'MANAGEMENT', adminOnly: true },
  { id: 'mibs', label: 'MIB Registry', icon: Database, group: 'MANAGEMENT', adminOnly: true },
];
const NAV_GROUPS = ['MONITORING', 'INVENTORY', 'ANALYSIS', 'PROVISIONING', 'MANAGEMENT'];
const THEME_OPTIONS = [
  { id: 'light', label: 'Light', icon: Sun },
  { id: 'grey', label: 'Grey', icon: Contrast },
  { id: 'dark', label: 'Dark', icon: Moon },
];

const OID_ROWS = [
  { group: 'System identity', object: 'sysDescr / sysObjectID / sysName / sysUpTime', oid: '1.3.6.1.2.1.1.1.0 / .2.0 / .5.0 / .3.0', mib: 'SNMPv2-MIB', support: 'Verified on both', className: 'good', use: 'Description, reported identity and agent uptime.' },
  { group: 'Interface identity', object: 'ifName (fallback: ifDescr)', oid: '1.3.6.1.2.1.31.1.1.1.1', mib: 'IF-MIB / IF-XTable', support: 'Verified on both', className: 'good', use: 'Stable interface name; use device + name as the display key.' },
  { group: 'Interface state', object: 'ifAdminStatus / ifOperStatus', oid: '1.3.6.1.2.1.2.2.1.7 / .8', mib: 'IF-MIB', support: 'Verified on both', className: 'good', use: 'Configured and operational link state.' },
  { group: 'Interface counters', object: 'ifHCInOctets / ifHCOutOctets', oid: '1.3.6.1.2.1.31.1.1.1.6 / .10', mib: 'IF-MIB', support: 'Verified on both', className: 'good', use: '64-bit counters preferred for rates; 32-bit IF-MIB counters are fallback.' },
  { group: 'Interface health', object: 'ifInErrors / ifOutErrors / discards', oid: '1.3.6.1.2.1.2.2.1.13 / .14 / .19 / .20', mib: 'IF-MIB', support: 'Verified on both', className: 'good', use: 'Error and discard counters for interface health.' },
  { group: 'CPU', object: 'hrProcessorLoad (UCD idle fallback)', oid: '1.3.6.1.2.1.25.3.3.1.2 / 1.3.6.1.4.1.2021.11.11.0', mib: 'HOST-RESOURCES-MIB / UCD-SNMP-MIB', support: 'Standard first; fallback optional', className: 'good', use: 'Processor load is read per CPU and averaged for the device; UCD ssCpuIdle is used only when standard CPU data is absent.' },
  { group: 'Memory', object: 'memTotalReal / memAvailReal', oid: '1.3.6.1.4.1.2021.4.5.0 / .6.0', mib: 'UCD-SNMP-MIB', support: 'Verified on both', className: 'good', use: 'Values are KB; used = total − available. No-swap warning is not a device fault.' },
  { group: 'Memory · Systrome SE228C', object: 'Memory usage percentage (GUI-correlated)', oid: '1.3.6.1.4.1.47700.9.48.1.0', mib: 'Systrome private MIB (formal name pending)', support: 'Observed value matched device UI', className: 'warn', use: 'Used only for the SE228C model when standard memory tables are absent; confirm with the vendor MIB before broad deployment.' },
  { group: 'Load average', object: 'laLoadInt.1 / .2 / .3', oid: '1.3.6.1.4.1.2021.10.1.5.1–3', mib: 'UCD-SNMP-MIB', support: 'Verified on both', className: 'good', use: 'Integer values are scaled by 100; divide by 100 for display.' },
  { group: 'Switch private tree', object: 'Port / SFP / PoE candidates', oid: '1.3.6.1.4.1.0.1.x', mib: 'Unknown enterprise tree', support: 'Unverified', className: 'warn', use: 'Workbook interpretations are guesses. Do not show as confirmed metrics until a vendor MIB validates them.' },
  { group: 'LTE private tree', object: 'lte1 script output (value 75)', oid: '1.3.6.1.4.1.47700.1.100.1', mib: 'Private script extension', support: 'Meaning unknown', className: 'warn', use: 'May be signal quality, but meaning is unconfirmed. Broad enterprise walk timed out.' },
];

function MetricChart({ title, subtitle, data, field, color = '#3974dc', max = 100, unit = '%', icon: Icon = Activity }) {
  const [hoveredPoint, setHoveredPoint] = useState(null);
  const width = 760; const height = 230; const pad = { top: 18, right: 18, bottom: 30, left: 42 };
  const chartData = data.filter((item) => item[field] != null && Number.isFinite(Number(item[field])));
  const points = chartData.map((item, index) => ({
    x: pad.left + (chartData.length < 2 ? 0 : index / (chartData.length - 1)) * (width - pad.left - pad.right),
    y: pad.top + (1 - Math.max(0, Math.min(max, Number(item[field]) || 0)) / max) * (height - pad.top - pad.bottom),
    item,
  }));
  const path = points.map((point, index) => `${index ? 'L' : 'M'} ${point.x} ${point.y}`).join(' ');
  const last = points.at(-1)?.item;
  function handleChartPointer(event) {
    const svg = event.currentTarget.ownerSVGElement;
    if (!svg || !points.length) return;
    const rect = svg.getBoundingClientRect();
    const viewX = ((event.clientX - rect.left) / rect.width) * width;
    setHoveredPoint(points.reduce((nearest, point) => Math.abs(point.x - viewX) < Math.abs(nearest.x - viewX) ? point : nearest));
  }
  const tooltipLeft = hoveredPoint ? Math.max(9, Math.min(91, hoveredPoint.x * 100 / width)) : 0;
  const tooltipTop = hoveredPoint ? Math.max(12, Math.min(78, hoveredPoint.y * 100 / height)) : 0;
  return <section className="panel chart-panel">
    <div className="section-head"><div className="section-title"><span className="chart-icon" style={{ color }}><Icon size={17}/></span><div><h2>{title}</h2><p>{subtitle}</p></div></div><strong className="chart-current">{last?.[field] == null ? '—' : `${number(last[field])}${unit}`}</strong></div>
    {points.length < 2 ? <div className="chart-empty"><Activity size={19}/><b>Collecting trend data</b><span>At least two successful polls are needed to draw a trend.</span></div> : <div className="chart-wrap" onPointerLeave={() => setHoveredPoint(null)}><svg viewBox={`0 0 ${width} ${height}`} role="img" aria-label={`${title} time series`}>
      {[0, .25, .5, .75, 1].map((fraction) => { const y = pad.top + fraction * (height - pad.top - pad.bottom); return <g key={fraction}><line x1={pad.left} x2={width - pad.right} y1={y} y2={y} className="chart-grid"/><text x={pad.left - 9} y={y + 4} textAnchor="end" className="chart-axis">{number(max * (1 - fraction), 0)}{unit}</text></g>; })}
      <path d={`${path} L ${points.at(-1).x} ${height - pad.bottom} L ${points[0].x} ${height - pad.bottom} Z`} fill={`${color}18`} stroke="none"/><path d={path} fill="none" stroke={color} strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round"/><path d={path} fill="none" stroke="transparent" strokeWidth="18" pointerEvents="stroke" onPointerMove={handleChartPointer} onFocus={undefined} aria-label={`Inspect ${title} values`}/>
      {hoveredPoint && <g pointerEvents="none"><line x1={hoveredPoint.x} x2={hoveredPoint.x} y1={pad.top} y2={height - pad.bottom} stroke={color} strokeDasharray="3 4" opacity=".45"/><circle cx={hoveredPoint.x} cy={hoveredPoint.y} r="5" fill={color} stroke="white" strokeWidth="2"/></g>}
      {points.filter((_, index) => index === 0 || index === points.length - 1 || index % Math.max(1, Math.floor(points.length / 8)) === 0).map((point, index) => <circle key={`${point.x}-${index}`} cx={point.x} cy={point.y} r="3.5" fill={color}><title>{when(point.item.collected_at)} · {number(point.item[field])}{unit}</title></circle>)}
      <text x={pad.left} y={height - 7} className="chart-axis">{when(chartData[0]?.collected_at)}</text><text x={width - pad.right} y={height - 7} textAnchor="end" className="chart-axis">{when(chartData.at(-1)?.collected_at)}</text>
    </svg>{hoveredPoint && <div className="chart-hover-tooltip" style={{ left: `${tooltipLeft}%`, top: `${tooltipTop}%`, '--chart-accent': color }}><b>{number(hoveredPoint.item[field])}{unit}</b><span>{new Date(hoveredPoint.item.collected_at).toLocaleString()}</span></div>}</div>}
  </section>;
}

function StatusBadge({ status }) {
  const online = status === 'online';
  const delayed = status === 'delayed';
  return <span className={`badge ${online ? 'badge-good' : delayed ? 'badge-warn' : 'badge-danger'}`}><i/>{online ? 'Online' : delayed ? 'Delayed' : status === 'unreachable' ? 'Unreachable' : 'Waiting'}</span>;
}
function TrafficValue({ bytes, packets, rate }) {
  const packetLabel = packets == null ? 'Packets not reported' : `${number(packets, 0)} packets`;
  return <div className="traffic-value"><b>{formatBytes(bytes)}</b><small>{packetLabel} · {formatRate(rate)}</small></div>;
}

function DeviceTable({ devices, onOpen, onEdit, onDelete, compact = false }) {
  const columns = [
    { key: 'hostname', label: 'HOSTNAME', exportValue: (d) => d.sys_name || d.name || d.id, render: (d) => <div className="device-name"><span className="device-avatar"><Server size={16}/></span><span><b>{d.sys_name || d.name || d.id}</b><small>{d.name || d.sys_descr || 'SNMP managed device'}</small></span></div> },
    { key: 'management_ip', label: 'MANAGEMENT IP', exportValue: (d) => d.host, render: (d) => <span className="mono">{d.host}</span> },
    { key: 'vendor', label: 'VENDOR', exportValue: (d) => d.vendor_name || 'Unknown', render: (d) => <>{d.vendor_name || 'Unknown'}{d.enterprise_number != null && <small className="sub-cell">PEN {d.enterprise_number}</small>}</> },
    { key: 'type_model', label: 'TYPE / MODEL', exportValue: (d) => `${d.role || 'device'} · ${d.model && d.model !== 'Unknown' ? d.model : d.sys_descr || 'Model not identified'}`, render: (d) => <><span className="type-pill">{d.role || 'device'}</span><small className="sub-cell">{d.model && d.model !== 'Unknown' ? d.model : (d.sys_descr || 'Model not identified')}</small></> },
    { key: 'organization', label: 'ORGANIZATION', exportValue: (d) => d.organization || 'Unassigned', render: (d) => d.organization || <span className="muted">Unassigned</span> },
    { key: 'site', label: 'BRANCH / REGION / ZONE', exportValue: (d) => [d.branch, d.region, d.zone].filter(Boolean).join(' / ') || 'Unassigned', render: (d) => [d.branch, d.region, d.zone].filter(Boolean).join(' / ') || <span className="muted">Unassigned</span> },
    { key: 'cpu', label: 'CPU', exportValue: (d) => d.cpu_percent == null ? 'Not reported' : `${number(d.cpu_percent)}%`, render: (d) => staleMetric(d, d.cpu_percent, '%') },
    { key: 'memory', label: 'MEMORY', exportValue: (d) => d.memory_percent == null ? 'Not reported' : `${number(d.memory_percent)}%`, render: (d) => staleMetric(d, d.memory_percent, '%') },
    { key: 'status', label: 'STATUS', exportValue: (d) => d.status, render: (d) => <StatusBadge status={d.status}/> },
    { key: 'uptime', label: 'UPTIME / LAST POLL', exportValue: (d) => compact ? when(d.last_attempt || d.last_seen) : uptime(d), render: (d) => compact ? when(d.last_attempt || d.last_seen) : uptime(d) },
    { key: 'actions', label: 'ACTIONS', exportValue: () => '', render: (d) => <div className="device-actions"><button type="button" className="icon-link" aria-label="View device" title="View" onClick={(event) => { event.stopPropagation(); onOpen(d.id); }}><ArrowUpRight size={15}/></button><button type="button" className="icon-link" aria-label="Edit device" title="Edit" onClick={(event) => { event.stopPropagation(); onEdit(d); }}><Pencil size={14}/></button><button type="button" className="icon-link danger-action" aria-label="Delete device" title="Delete" onClick={(event) => { event.stopPropagation(); onDelete(d); }}><Trash2 size={14}/></button></div> },
  ];
  return <DataTable title="Devices" columns={columns} rows={devices} rowKey={(d) => d.id} className="device-data" onRowClick={(d) => onOpen(d.id)} emptyState={<div className="empty-state"><span className="empty-symbol"><Server size={21}/></span><b>No devices in this view</b><span>Onboard an SNMP device to start monitoring it.</span></div>}/>;
}

function App() {
  const [authRequired, setAuthRequired] = useState(false);
  const [authMode, setAuthMode] = useState(false);
  const [authRole, setAuthRole] = useState(sessionStorage.getItem('snmp-nms-role') || '');
  const [authError, setAuthError] = useState('');
  useEffect(() => {
    const showLogin = () => { sessionStorage.removeItem('snmp-nms-token'); sessionStorage.removeItem('snmp-nms-role'); sessionStorage.removeItem('snmp-nms-user'); setAuthRole(''); setAuthMode(true); setAuthRequired(true); };
    window.addEventListener('snmp-nms-auth-required', showLogin);
    fetch(`${API}/api/auth/mode`).then((response) => response.json()).then((mode) => {
      setAuthMode(Boolean(mode.authentication));
      if (mode.authentication && !sessionStorage.getItem('snmp-nms-token')) setAuthRequired(true);
      if (!mode.authentication) setAuthRole('admin');
      if (mode.authentication && sessionStorage.getItem('snmp-nms-token') && !sessionStorage.getItem('snmp-nms-role')) {
        apiFetch(`${API}/api/auth/me`).then((response) => response.json()).then((user) => {
          if (user.role) { sessionStorage.setItem('snmp-nms-role', user.role); sessionStorage.setItem('snmp-nms-user', user.username); setAuthRole(user.role); }
        }).catch(() => {});
      }
    }).catch(() => {});
    return () => window.removeEventListener('snmp-nms-auth-required', showLogin);
  }, []);
  async function login(event) {
    event.preventDefault(); setAuthError('');
    const form = new FormData(event.currentTarget);
    try {
      const response = await fetch(`${API}/api/auth/login`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ username: form.get('username'), password: form.get('password') }) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Login failed.');
      sessionStorage.setItem('snmp-nms-token', result.token); sessionStorage.setItem('snmp-nms-role', result.role); sessionStorage.setItem('snmp-nms-user', String(form.get('username')).trim().toLowerCase()); setAuthRole(result.role); setAuthMode(true); setAuthRequired(false); refresh(); loadOrganizations();
    } catch (error) { setAuthError(error.message); }
  }
  function logout() { sessionStorage.removeItem('snmp-nms-token'); sessionStorage.removeItem('snmp-nms-role'); sessionStorage.removeItem('snmp-nms-user'); setAuthRole(''); setAuthRequired(true); }
  const [devices, setDevices] = useState([]);
  const [organizations, setOrganizations] = useState([]);
  const [samples, setSamples] = useState([]);
  const [fleetSamples, setFleetSamples] = useState([]);
  const [page, setPage] = useState('overview');
  const [activeId, setActiveId] = useState('');
  const [search, setSearch] = useState('');
  const [interfaceTarget, setInterfaceTarget] = useState('all');
  const [performanceInterface, setPerformanceInterface] = useState('');
  const [oidSearch, setOidSearch] = useState('');
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [formError, setFormError] = useState('');
  const [notice, setNotice] = useState('');
  const [editingId, setEditingId] = useState('');
  const [inventoryScope, setInventoryScope] = useState(null);
  const [theme, setTheme] = useState(() => localStorage.getItem('snmp-nms-theme') || 'light');
  const [appearanceOpen, setAppearanceOpen] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState({});
  const [lastRefreshed, setLastRefreshed] = useState(null);
  const emptyForm = { name: '', host: '', version: '2c', port: 161, timeout: 2, retries: 1, context_name: '', community: '', username: '', security_level: 'authPriv', auth_protocol: 'SHA', auth_password: '', priv_protocol: 'AES', privacy_password: '', role: 'switch', vendor: '', model: '', firmware: '', organization_id: '', branch_id: '', region: '', zone: '', latitude: '', longitude: '', site_address: '', tags: '', poll_seconds: 60 };
  const [form, setForm] = useState(emptyForm);

  const refresh = useCallback(async () => {
    try {
      const deviceResponse = await apiFetch(`${API}/api/devices`);
      const deviceData = await deviceResponse.json().catch(() => ({}));
      if (!deviceResponse.ok) throw new Error(deviceData.error || `API returned ${deviceResponse.status}`);
      setDevices(deviceData); setError('');
      setLastRefreshed(Date.now());
      setActiveId((current) => deviceData.some((item) => item.id === current) ? current : (deviceData[0]?.id || ''));
    } catch (err) { setError(err.message); }
    finally { setLoading(false); }
  }, []);
  const loadOrganizations = useCallback(async () => {
    try {
      setOrganizations(await fetchOrganizations(apiFetch, API));
    } catch (err) { setError(err.message); }
  }, []);
  const loadBranches = useCallback(async (organizationId) => {
    return fetchOrganizationBranches(apiFetch, API, organizationId);
  }, []);
  useEffect(() => { refresh(); const timer = setInterval(refresh, 15000); return () => clearInterval(timer); }, [refresh]);
  useEffect(() => { loadOrganizations(); }, [loadOrganizations]);
  useEffect(() => { localStorage.setItem('snmp-nms-theme', theme); }, [theme]);
  useEffect(() => {
    let current = true;
    const loadFleetSamples = async () => {
      try {
        const response = await apiFetch(`${API}/api/metrics?limit=500`);
        const result = await response.json().catch(() => []);
        if (current && response.ok) setFleetSamples(result);
      } catch { if (current) setFleetSamples([]); }
    };
    loadFleetSamples(); const timer = setInterval(loadFleetSamples, 30000);
    return () => { current = false; clearInterval(timer); };
  }, []);
  useEffect(() => {
    if (!activeId) { setSamples([]); return undefined; }
    let current = true;
    const loadSamples = async () => {
      try {
        const response = await apiFetch(`${API}/api/metrics?deviceId=${encodeURIComponent(activeId)}&limit=240`);
        const result = await response.json().catch(() => []);
        if (current && response.ok) setSamples(result);
      } catch { if (current) setSamples([]); }
    };
    loadSamples(); const timer = setInterval(loadSamples, 15000);
    return () => { current = false; clearInterval(timer); };
  }, [activeId]);

  const activeDevice = devices.find((item) => item.id === activeId) || devices[0];
  const performanceInterfaces = activeDevice?.interfaces || [];
  const selectedPerformanceInterface = performanceInterfaces.find((item) => item.interface_key === performanceInterface) || performanceInterfaces[0];
  const organizationsCount = new Set(devices.map((item) => item.organization?.trim()).filter(Boolean)).size;
  const branchesCount = new Set(devices.filter((item) => item.branch?.trim()).map((item) => `${item.organization || 'Unassigned'}\u0000${item.branch.trim()}`)).size;
  const regionsCount = new Set(devices.map((item) => item.region?.trim()).filter(Boolean)).size;
  const zonesCount = new Set(devices.filter((item) => item.zone?.trim()).map((item) => `${item.region || 'Unassigned'}\u0000${item.zone.trim()}`)).size;
  const upDevices = devices.filter((item) => item.status === 'online').length;
  const downDevices = Math.max(0, devices.length - upDevices);
  const interfaces = useMemo(() => devices.flatMap((device) => normalizeInterfaces(device.interfaces).map((item) => ({ ...item, device_id: device.id, device_name: device.sys_name || device.name, host: device.host }))), [devices]);
  const visibleDevices = useMemo(() => devices.filter((device) => {
    const scopeValue = inventoryScope?.field === 'model' ? (device.model && device.model !== 'Unknown' ? device.model : device.sys_descr || '') : device[inventoryScope?.field];
    const matchesScopedValue = inventoryScope?.field === 'status' && inventoryScope.value === 'down'
      ? device.status !== 'online'
      : inventoryScope?.field === 'status' && inventoryScope.value === 'waiting'
        ? device.status === 'waiting' || !device.last_seen
        : !inventoryScope || String(scopeValue || '').toLowerCase() === inventoryScope.value.toLowerCase();
    const matchesScope = !inventoryScope || (matchesScopedValue && (!inventoryScope.parent || String(device[inventoryScope.parent.field] || 'Unassigned').toLowerCase() === inventoryScope.parent.value.toLowerCase()));
    return matchesScope && `${device.name} ${device.host} ${device.sys_name || ''} ${device.sys_descr || ''} ${device.vendor_name || ''} ${device.organization || ''} ${device.branch || ''} ${device.region || ''} ${device.zone || ''} ${(device.tags || []).join(' ')}`.toLowerCase().includes(search.toLowerCase());
  }), [devices, inventoryScope, search]);
  const visibleInterfaces = useMemo(() => interfaces.filter((item) => (interfaceTarget === 'all' || item.device_id === interfaceTarget) && `${item.ifName} ${item.ifDescr} ${item.device_name} ${item.host} ${item.status}`.toLowerCase().includes(search.toLowerCase())), [interfaces, interfaceTarget, search]);
  const deviceSamples = samples.filter((sample) => !activeDevice || sample.device_id === activeDevice.id);
  const fleetTrendSamples = useMemo(() => {
    const byWindow = new Map();
    for (const sample of fleetSamples) {
      const collectedAt = Date.parse(sample.collected_at);
      if (!Number.isFinite(collectedAt)) continue;
      const windowStart = Math.floor(collectedAt / 300000) * 300000;
      const deviceId = sample.device_id || sample.host || 'unknown';
      const window = byWindow.get(windowStart) || new Map();
      const current = window.get(deviceId);
      if (!current || collectedAt > Date.parse(current.collected_at)) window.set(deviceId, sample);
      byWindow.set(windowStart, window);
    }
    return [...byWindow.entries()].sort(([a], [b]) => a - b).map(([time, window]) => {
      const values = [...window.values()];
      const average = (field) => {
        const available = values.map((item) => numeric(item[field])).filter((value) => value != null);
        return available.length ? available.reduce((sum, value) => sum + value, 0) / available.length : null;
      };
      return { collected_at: new Date(time).toISOString(), cpu_percent: average('cpu_percent'), memory_percent: average('memory_percent'), load_1m: average('load_1m') };
    });
  }, [fleetSamples]);
  const interfaceSamples = deviceSamples.map((sample) => {
    const metric = (sample.interfaces || []).find((item) => item.interface_key === selectedPerformanceInterface?.interface_key);
    return { ...sample, interface_rx_bps: metric?.in_bps, interface_tx_bps: metric?.out_bps };
  });
  const upInterfaces = interfaces.filter((item) => item.status === 'up').length;
  const downInterfaces = Math.max(0, interfaces.length - upInterfaces);

  async function saveDevice(event, mibFiles = []) {
    event.preventDefault(); setNotice(''); setFormError('');
    const payload = { ...form, port: Number(form.port), timeout: Number(form.timeout), retries: Number(form.retries), latitude: form.latitude === '' ? null : Number(form.latitude), longitude: form.longitude === '' ? null : Number(form.longitude), poll_seconds: Number(form.poll_seconds), tags: form.tags.split(',').map((tag) => tag.trim()).filter(Boolean) };
    try {
      if (!editingId && payload.version !== '3' && !payload.community.trim()) throw new Error('Enter the device read-only community string.');
      if (!editingId && payload.version === '3' && !payload.username.trim()) throw new Error('Enter the SNMPv3 security username.');
      const response = await apiFetch(`${API}/api/devices${editingId ? `/${encodeURIComponent(editingId)}` : ''}`, { method: editingId ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload) });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || 'Could not save device');
      let uploadMessage = '';
      if (!editingId && mibFiles.length) {
        const failed = [];
        const mibSources = await Promise.all(mibFiles.map(async (file) => ({ file, text: await file.text() })));
        const moduleNames = new Map(mibSources.map((entry) => [entry.text.match(/^\s*([A-Za-z][A-Za-z0-9-]*)\s+DEFINITIONS\s*::=/im)?.[1], entry]).filter(([name]) => name));
        const ordered = []; const visited = new Set();
        const visitMib = (entry) => {
          const module = entry.text.match(/^\s*([A-Za-z][A-Za-z0-9-]*)\s+DEFINITIONS\s*::=/im)?.[1];
          if (!module || visited.has(module)) return;
          visited.add(module);
          const imports = entry.text.replace(/--[^\r\n]*/g, '').match(/\bIMPORTS\b([\s\S]*?);/i)?.[1] || '';
          for (const [, dependency] of imports.matchAll(/\bFROM\s+([A-Za-z][A-Za-z0-9-]*)/g)) if (moduleNames.has(dependency)) visitMib(moduleNames.get(dependency));
          ordered.push(entry);
        };
        for (const entry of mibSources) visitMib(entry);
        for (const { file, text } of ordered) {
          const query = new URLSearchParams();
          if (form.vendor?.trim()) query.set('vendor', form.vendor.trim());
          if (form.model?.trim()) query.set('model', form.model.trim());
          if (form.vendor?.trim() && form.model?.trim() && form.sys_object_id_prefix?.trim() && form.firmware_regex?.trim()) {
            query.set('sys_object_id_prefix', form.sys_object_id_prefix.trim()); query.set('firmware_regex', form.firmware_regex.trim());
            query.set('firmware', form.firmware?.trim() || '');
          }
          query.set('device_id', result.id || result.device_id || '');
          try {
            setNotice(`Validating MIB ${file.name}…`);
            const uploaded = await apiFetch(`${API}/api/mibs/${encodeURIComponent(file.name)}?${query}`, { method: 'PUT', headers: { 'Content-Type': 'text/plain' }, body: text });
            if (!uploaded.ok) { const detail = await uploaded.json().catch(() => ({})); throw new Error(detail.error || `HTTP ${uploaded.status}`); }
          } catch (uploadError) { failed.push(`${file.name}: ${uploadError.message}`); }
        }
        uploadMessage = failed.length ? ` Device saved; MIB upload needs attention: ${failed.join('; ')}` : ` ${mibFiles.length} MIB file(s) validated and registered. Compatibility stays pending/unverified until reviewed.`;
      }
      setNotice((editingId ? 'Device details updated.' : 'Device onboarded. NMS monitoring will begin automatically.') + uploadMessage); setForm(emptyForm); setEditingId(''); await refresh(); await loadOrganizations(); setPage('inventory');
    } catch (err) { setFormError(err.message); }
  }

  function editDevice(device) {
    setEditingId(device.id);
    setForm({ name: device.name || device.sys_name || '', host: device.host || '', version: device.snmp_version || '2c', port: device.port || 161, timeout: device.timeout ?? 2, retries: device.retries ?? 1, context_name: device.context_name || '', community: '', role: device.role || 'switch', vendor: device.vendor_name || '', model: device.model || '', firmware: device.firmware || '', organization_id: device.organization_id || '', branch_id: device.branch_id || '', region: device.region || '', zone: device.zone || '', latitude: device.latitude ?? '', longitude: device.longitude ?? '', site_address: device.site_address || '', tags: (device.tags || []).join(', '), poll_seconds: device.poll_seconds || 60 });
    setFormError(''); setPage('onboard');
  }

  async function deleteDevice(device) {
    if (!window.confirm(`Delete ${device.sys_name || device.name || device.id} and its saved monitoring history?`)) return;
    try {
      const response = await apiFetch(`${API}/api/devices/${encodeURIComponent(device.id)}`, { method: 'DELETE' });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error || 'Could not delete device');
      setNotice('Device and its saved monitoring history were deleted.');
      if (activeId === device.id) { setActiveId(''); setPage('inventory'); }
      await refresh();
    } catch (err) { setError(err.message); }
  }

  const openDevice = (id) => { setActiveId(id); setPage('device'); };
  const showPage = (id) => { setPage(id); setSearch(''); if (id !== 'onboard') { setEditingId(''); setForm(emptyForm); setFormError(''); } };
  const openOnboard = () => { setEditingId(''); setForm(emptyForm); setFormError(''); setPage('onboard'); };
  const viewGroup = (field, value, parent = null) => { setInventoryScope({ field, value, parent }); setPage('inventory'); setSearch(''); };
  const toggleNavGroup = (group) => setCollapsedGroups((current) => ({ ...current, [group]: !current[group] }));
  const elapsedUpdate = lastRefreshed ? `${Math.max(0, Math.floor((Date.now() - lastRefreshed) / 1000))}s ago` : 'Waiting for data';
  const navigationGroups = NAV_GROUPS.map((group) => ({ group, items: NAV.filter((item) => item.group === group && (!item.adminOnly || authRole === 'admin')) })).filter(({ items }) => items.length);

  if (authRequired) return <div className="auth-screen auth-screen-premium"><div className="auth-aside"><img src="/systrome-networks.png" alt="Systrome Networks"/><div className="auth-aside-copy"><span>NETWORK OPERATIONS</span><h2>One clear view<br/>of your network.</h2><p>Monitor device health, interface traffic and site status from a single operations workspace.</p><div className="auth-aside-points"><span><CheckCircle2 size={15}/> Live SNMP inventory</span><span><CheckCircle2 size={15}/> Vendor aware metrics</span><span><CheckCircle2 size={15}/> Organization based access</span></div></div><small className="auth-aside-foot">SYSTROME NETWORKS · SNMP NMS</small></div><form className="auth-card auth-card-premium" onSubmit={login}><span className="auth-welcome">SECURE WORKSPACE</span><h1>Welcome back</h1><p>Sign in with your NMS account to continue.</p><label>Username<input required name="username" autoComplete="username" placeholder="your.username"/></label><label>Password<input required name="password" type="password" autoComplete="current-password" placeholder="Enter your password"/></label>{authError && <div className="form-error" role="alert">{authError}</div>}<button className="button button-primary" type="submit">Sign in to NMS <ArrowUpRight size={15}/></button><div className="auth-security-note"><ShieldCheck size={15}/> Protected by role based access control</div></form></div>;
  return <div className={`app-shell theme-${theme} ${sidebarCollapsed ? 'sidebar-collapsed' : ''}`}>
    <aside className="sidebar">
      {navigationGroups.map(({ group, items }) => <div className="nav-group" key={group}><button type="button" className="nav-heading nav-heading-button" onClick={() => toggleNavGroup(group)} aria-expanded={!collapsedGroups[group]}><span>{group}</span><ChevronDown size={12} className={collapsedGroups[group] ? 'nav-chevron is-collapsed' : 'nav-chevron'}/></button>{!collapsedGroups[group] && items.map(({ id, label, icon: Icon }) => <button key={id} className={`nav-item ${page === id || (id === 'inventory' && page === 'device') ? 'active' : ''}`} onClick={() => id === 'onboard' ? openOnboard() : showPage(id)}><Icon size={17}/><span>{label}</span>{id === 'inventory' && <em>{devices.length}</em>}</button>)}</div>)}
      <div className="sidebar-footer"><span className="signal-dot is-good"/><div><b>Network monitoring</b><small>Device health and performance</small></div></div>
    </aside>
    <main className="main-area">
      <header className="topbar"><div className="topbar-brand"><img src="/systrome-networks.png" alt="Systrome Networks"/><button type="button" className="sidebar-toggle" onClick={() => setSidebarCollapsed((value) => !value)} title={sidebarCollapsed ? 'Show navigation' : 'Hide navigation'} aria-label={sidebarCollapsed ? 'Show navigation' : 'Hide navigation'}><Menu size={18}/></button></div><div className="topbar-center-title">SNMP Controller</div><div className="top-actions"><span className="updated-badge">Updated: {elapsedUpdate}</span><div className="appearance-wrap"><button className="button button-secondary theme-toggle" onClick={() => setAppearanceOpen((value) => !value)} aria-expanded={appearanceOpen} title="Appearance"><>{theme === 'light' ? <Sun size={15}/> : theme === 'grey' ? <Contrast size={15}/> : <Moon size={15}/>} {THEME_OPTIONS.find((item) => item.id === theme)?.label || 'Light'}</></button>{appearanceOpen && <div className="appearance-menu" role="menu" aria-label="Choose appearance">{THEME_OPTIONS.map(({ id, label, icon: Icon }) => <button key={id} role="menuitemradio" aria-checked={theme === id} className={theme === id ? 'selected' : ''} onClick={() => { setTheme(id); setAppearanceOpen(false); }}><Icon size={15}/><span>{label}</span>{theme === id && <CheckCircle2 size={14}/>}</button>)}</div>}</div><button className="button button-secondary refresh-icon-button" onClick={refresh} title="Refresh data" aria-label="Refresh data"><RefreshCw size={16}/></button>{authMode && <button className="button button-secondary refresh-icon-button" onClick={logout} title="Sign out" aria-label="Sign out"><LogOut size={15}/></button>}</div></header>
      <div className="page-content">
        {error && <div className="alert-banner"><WifiOff size={17}/><span>{error.includes('OpenSearch is unavailable') ? 'Inventory storage is unavailable. Check OpenSearch and the NMS API.' : `Unable to load live NMS data: ${error}`}</span></div>}
        {notice && <div className="success-banner"><CheckCircle2 size={17}/><span>{notice}</span><button onClick={() => setNotice('')}><X size={15}/></button></div>}
        

        {page === 'overview' && <>
          <section className="kpi-grid dashboard-kpis hierarchy-kpis">
            <KPI icon={Router} label="ORGANIZATIONS" value={organizationsCount} note="Organizations in inventory" tone="violet" onClick={() => showPage('organizations')}/>
            <KPI icon={HardDrive} label="BRANCHES" value={branchesCount} note="Branches in inventory" tone="amber" onClick={() => showPage('branches')}/>
            <KPI icon={MapPin} label="ZONES" value={zonesCount} note="Zones in inventory" tone="green" onClick={() => showPage('zones')}/>
            <KPI icon={MapIcon} label="REGIONS" value={regionsCount} note="Regions in inventory" tone="blue" onClick={() => showPage('regions')}/>
            <DeviceStatusSummary up={upDevices} down={downDevices} onStatusClick={(status) => viewGroup('status', status)}/>
          </section>

          <div className="dashboard-map-grid">
            <section className="dashboard-map panel"><div className="panel-toolbar"><div><h2>Device locations <span className="count-pill">{devices.filter((device) => device.latitude != null && device.longitude != null).length}</span></h2><p>Mapped installation sites · pins are colored by current device status</p></div><div className="map-status-chips"><span className="map-chip chip-up">Up {upDevices}</span><span className="map-chip chip-down">Down {downDevices}</span><button className="text-button" onClick={() => showPage('map')}>Expand map <ArrowUpRight size={14}/></button></div></div><OSMMap devices={devices} onDeviceClick={openDevice} height={330}/></section>
            <div className="dashboard-map-aside"><DeviceStatusChart devices={devices} onStatusClick={(status) => viewGroup('status', status)}/><OutageDurationPanel devices={devices}/></div>
          </div>

          <section className="fleet-performance-section"><div className="dashboard-section-heading"><div><h2>Fleet performance</h2><p>Average across devices reporting each metric; values are not inferred for devices that omit it.</p></div><button className="text-button" onClick={() => showPage('performance')}>Device performance <ArrowUpRight size={14}/></button></div><div className="fleet-performance-grid"><MetricChart title="CPU utilization" subtitle="Average processor busy time · percent" data={fleetTrendSamples} field="cpu_percent" color="#416fce"/><MetricChart title="Memory utilization" subtitle="Average used memory · percent" data={fleetTrendSamples} field="memory_percent" color="#14a77a"/><MetricChart title="System load · 1 minute" subtitle="Average runnable system work · not a percent" data={fleetTrendSamples} field="load_1m" color="#c88721" unit="" max={Math.max(1, ...fleetTrendSamples.map((item) => Number(item.load_1m) || 0))}/></div></section>

          <HierarchyStatusPanel devices={devices} onViewGroup={viewGroup} onViewInventory={showPage}/>
          <section className="panel fleet-health-panel"><div className="dashboard-section-heading"><div><h2>Interface health</h2><p>Current IF-MIB link state across all managed devices</p></div><button className="text-button" onClick={() => showPage('interfaces')}>View interfaces <ArrowUpRight size={14}/></button></div><div className="interface-health-grid"><HealthRow label="Operational up" value={upInterfaces} total={interfaces.length} color="green"/><HealthRow label="Down or other" value={downInterfaces} total={interfaces.length} color="red"/></div></section>
        </>}

        {page === 'inventory' && <section className="panel page-panel"><div className="panel-toolbar"><div><h2>Managed devices <span className="count-pill">{visibleDevices.length}</span></h2><p>Vendor identity is discovered separately from your organization and site assignments.</p>{inventoryScope && <button className="table-link scope-clear" onClick={() => setInventoryScope(null)}>Filtered by {inventoryScope.value} · Clear filter</button>}</div><label className="search-box"><Search size={16}/><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search name, IP, vendor or site"/></label></div><DeviceTable devices={visibleDevices} onOpen={openDevice} onEdit={editDevice} onDelete={deleteDevice}/></section>}

        {page === 'org-management' && <OrganizationManagement apiFetch={apiFetch} apiBase={API} onChanged={loadOrganizations}/>}
        {page === 'accounts' && authRole === 'admin' && <AccountManagement apiFetch={apiFetch} apiBase={API} currentUser={sessionStorage.getItem('snmp-nms-user') || ''}/>}
        {['organizations', 'branches', 'regions', 'zones', 'models'].includes(page) && <InventoryCatalog type={page} devices={devices} onViewGroup={viewGroup}/>}

        {page === 'map' && <div className="map-layout"><OSMMap devices={devices} onDeviceClick={openDevice}/><section className="panel map-sites-panel"><div className="panel-toolbar"><div><h2>Mapped sites</h2><p>{devices.filter((device) => device.latitude != null && device.longitude != null).length} of {devices.length} devices have coordinates</p></div></div><div className="map-sites-list">{devices.filter((device) => device.latitude != null && device.longitude != null).map((device) => <button key={device.id} onClick={() => openDevice(device.id)}><span className={`map-site-dot ${device.status === 'online' ? 'is-online' : 'is-offline'}`}/><span><b>{device.sys_name || device.name}</b><small>{device.organization || 'Unassigned'} · {device.branch || 'Unassigned'}</small><small>{Number(device.latitude).toFixed(5)}, {Number(device.longitude).toFixed(5)}</small></span><StatusBadge status={device.status}/></button>)}{!devices.some((device) => device.latitude != null && device.longitude != null) && <div className="empty-state"><span className="empty-symbol"><MapPin size={20}/></span><b>No device locations yet</b><span>Enter the device installation coordinates during onboarding to show its site here.</span></div>}</div></section></div>}

        {page === 'onboard' && <DeviceForm form={form} setForm={setForm} devices={devices} organizations={organizations} loadBranches={loadBranches} error={formError} editing={Boolean(editingId)} onSubmit={saveDevice} onCancel={() => { setEditingId(''); setForm(emptyForm); setPage('inventory'); }}/>}

        {page === 'interfaces' && <><section className="kpi-grid compact-kpis"><KPI icon={Router} label="INTERFACES FOUND" value={interfaces.length} note="Unique interfaces across managed devices" tone="blue"/><KPI icon={ArrowUp} label="OPERATIONAL UP" value={upInterfaces} note="Interfaces reporting as up" tone="green"/><KPI icon={ArrowDown} label="DOWN / OTHER" value={downInterfaces} note="Includes interfaces not reporting up" tone="amber"/><KPI icon={Signal} label="SPEED REPORTED" value={interfaces.filter((item) => item.speed_bps).length} note="Speed provided by device" tone="violet"/></section><section className="panel page-panel"><div className="panel-toolbar"><div><h2>Interface inventory <span className="count-pill">{visibleInterfaces.length}</span></h2><p>Interface addresses and current link traffic across managed devices.</p></div><div className="toolbar-filters"><label className="search-box"><Search size={16}/><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search interface or device"/></label><select value={interfaceTarget} onChange={(event) => setInterfaceTarget(event.target.value)}><option value="all">All devices</option>{devices.map((device) => <option value={device.id} key={device.id}>{device.sys_name || device.name}</option>)}</select></div></div><InterfacesTable interfaces={visibleInterfaces} onOpen={openDevice}/></section></>}

        {page === 'traps' && <TrapEvents apiFetch={apiFetch} apiBase={API}/> }
        {page === 'mibs' && authRole === 'admin' && <MibRegistry apiFetch={apiFetch} apiBase={API}/>}
        {page === 'performance' && <><div className="performance-controls"><label><span>DEVICE</span><select value={activeDevice?.id || ''} onChange={(event) => { setActiveId(event.target.value); setPerformanceInterface(''); }}>{devices.map((device) => <option value={device.id} key={device.id}>{device.sys_name || device.name} · {device.host}</option>)}</select></label><label><span>INTERFACE RATE</span><select value={selectedPerformanceInterface?.interface_key || ''} onChange={(event) => setPerformanceInterface(event.target.value)}>{performanceInterfaces.map((item) => <option value={item.interface_key} key={item.interface_key}>{item.ifName || item.ifDescr}</option>)}</select></label><div className="time-range"><span className="range-active">Recent samples</span><span>Poll interval: 60 sec</span></div></div><div className="performance-grid"><MetricChart title="CPU utilization" subtitle="Recent device readings" data={deviceSamples} field="cpu_percent" color="#416fce"/><MetricChart title="Memory used" subtitle="Physical memory" data={deviceSamples} field="memory_percent" color="#14a77a"/><MetricChart title="Load average · 1 minute" subtitle="Recent device reading" data={deviceSamples} field="load_1m" color="#c88721" unit="" max={Math.max(1, ...deviceSamples.map((sample) => Number(sample.load_1m) || 0))}/><MetricChart title={`Receive rate · ${selectedPerformanceInterface?.ifName || 'interface'}`} subtitle="Traffic rate" data={interfaceSamples} field="interface_rx_bps" color="#7d5bc6" unit=" bps" max={Math.max(1, ...interfaceSamples.map((sample) => Number(sample.interface_rx_bps) || 0))}/><MetricChart title={`Transmit rate · ${selectedPerformanceInterface?.ifName || 'interface'}`} subtitle="Traffic rate" data={interfaceSamples} field="interface_tx_bps" color="#d26a61" unit=" bps" max={Math.max(1, ...interfaceSamples.map((sample) => Number(sample.interface_tx_bps) || 0))}/></div><div className="panel note-panel"><ShieldCheck size={17}/><span>Traffic rates are shown for each interface. Select one interface to inspect its trend.</span></div></>}

        {page === 'oids' && <section className="panel page-panel"><div className="panel-toolbar"><div><h2>OID coverage library</h2><p>Cross-vendor baseline and extension candidates derived from the workbook evidence.</p></div><label className="search-box"><Search size={16}/><input value={oidSearch} onChange={(event) => setOidSearch(event.target.value)} placeholder="Search OID, MIB or metric"/></label></div><div className="oid-summary"><div><b>2</b><span>lab agents captured</span></div><div><b>3</b><span>verified MIB groups</span></div><div><b>2</b><span>unverified private branches</span></div><p>Snapshots in the workbook are reference evidence. Live values always come from the collector.</p></div><div className="table-scroll"><table className="data-table oid-table"><thead><tr><th>GROUP</th><th>OBJECT</th><th>OID</th><th>MIB</th><th>LAB EVIDENCE</th><th>COLLECTOR USE</th></tr></thead><tbody>{OID_ROWS.filter((row) => `${row.group} ${row.object} ${row.oid} ${row.mib} ${row.use}`.toLowerCase().includes(oidSearch.toLowerCase())).map((row) => <tr key={row.group}><td><b>{row.group}</b></td><td>{row.object}</td><td><code>{row.oid}</code></td><td>{row.mib}</td><td><span className={`coverage ${row.className}`}>{row.support}</span></td><td className="oid-use">{row.use}</td></tr>)}</tbody></table></div><div className="oid-warning"><AlertTriangle size={17}/><span><b>Do not walk the entire enterprise tree.</b> The workbook records a timeout on the LTE agent. Keep polling to documented subtrees and only add private OIDs after their meaning and performance are confirmed.</span></div></section>}

        {page === 'data' && <DataModelPage configuredCount={devices.length} devices={devices} interfaces={interfaces} samples={samples} />}

        {page === 'device' && activeDevice && <DevicePage device={activeDevice} samples={deviceSamples} apiFetch={apiFetch} apiBase={API} onBack={() => showPage('inventory')} onEdit={() => editDevice(activeDevice)} onDelete={() => deleteDevice(activeDevice)}/>}
        {page === 'device' && !activeDevice && <div className="empty-state large-empty"><span className="empty-symbol"><Server size={21}/></span><b>No device selected</b><span>Onboard a device and wait for its first successful SNMP poll.</span><button className="button button-primary" onClick={openOnboard}><Plus size={15}/> Onboard device</button></div>}
        {loading && !devices.length && page !== 'oids' && page !== 'data' && <div className="loading-note"><RefreshCw size={15}/> Connecting to the NMS API…</div>}
        <footer className="app-footer"><span>© 2026 Systrome Networks. All rights reserved.</span><span>SNMP Controller</span></footer>
      </div>
    </main>

  </div>;
}

function KPI({ icon: Icon, label, value, note, tone, textValue = false, onClick }) {
  const content = <><span className={`kpi-icon ${tone}`}><Icon size={18}/></span><div><small>{label}</small><b className={textValue ? 'text-kpi' : ''}>{value}</b><em>{note}</em></div></>;
  return onClick ? <button type="button" className="kpi-card kpi-clickable" onClick={onClick}>{content}</button> : <div className="kpi-card">{content}</div>;
}
function DeviceStatusSummary({ up, down, onStatusClick }) {
  return <section className="device-status-summary panel"><div className="device-status-summary-title"><span className="kpi-icon blue"><Server size={18}/></span><div><b>DEVICE STATUS</b><small>Current SNMP availability</small></div></div><div className="device-status-summary-counts"><button onClick={() => onStatusClick('online')}><i className="legend-up"/><span>Up</span><b>{up}</b></button><button onClick={() => onStatusClick('down')}><i className="legend-down"/><span>Down</span><b>{down}</b></button></div></section>;
}
function LoadValue({ label, value }) { return <div><small>{label}</small><b>{value == null ? '—' : number(value, 2)}</b><em>load average</em></div>; }
function HealthRow({ label, value, total, color }) { const pct = total ? Math.min(100, value * 100 / total) : 0; return <div className="health-row"><div><span>{label}</span><b>{value}<small> / {total}</small></b></div><div className="progress-track"><i className={color} style={{ width: `${pct}%` }}/></div></div>; }

function DeviceStatusChart({ devices, onStatusClick }) {
  const up = devices.filter((device) => device.status === 'online').length;
  const down = Math.max(0, devices.length - up);
  const circumference = 2 * Math.PI * 42;
  const upLength = devices.length ? (up / devices.length) * circumference : 0;
  return <section className="panel device-status-panel">
    <div className="section-head"><div><h2>Device status</h2><p>Current device availability</p></div><span className="status-live"><i/>LIVE</span></div>
    <div className="status-chart-body"><svg viewBox="0 0 120 120" role="img" aria-label={`${up} up, ${down} down devices`}><circle cx="60" cy="60" r="42" fill="none" stroke="#e06c68" strokeWidth="13"><title>Down: {down} devices. No current SNMP response.</title></circle><circle cx="60" cy="60" r="42" fill="none" stroke="#2bb17e" strokeWidth="13" strokeDasharray={`${upLength} ${circumference}`} transform="rotate(-90 60 60)" tabIndex="0"><title>Up: {up} devices responding to SNMP.</title></circle><text x="60" y="57" textAnchor="middle" className="status-chart-total">{devices.length}</text><text x="60" y="73" textAnchor="middle" className="status-chart-label">DEVICES</text></svg>
      <div className="status-chart-legend"><button onClick={() => onStatusClick?.('online')}><i className="legend-up"/><span>Up</span><b>{up}</b></button><button onClick={() => onStatusClick?.('down')}><i className="legend-down"/><span>Down</span><b>{down}</b></button></div>
    </div>
  </section>;
}

function OutageDurationPanel({ devices }) {
  const now = Date.now();
  const down = devices.filter((device) => device.status !== 'online' && device.status !== 'waiting' && (device.down_since || device.last_seen));
  const buckets = [
    { label: '< 10 min', limit: 10 * 60 * 1000 },
    { label: '10–30 min', limit: 30 * 60 * 1000 },
    { label: '30 min–2 hr', limit: 2 * 60 * 60 * 1000 },
    { label: '2–8 hr', limit: 8 * 60 * 60 * 1000 },
    { label: '8–24 hr', limit: 24 * 60 * 60 * 1000 },
    { label: '1–3 days', limit: 3 * 24 * 60 * 60 * 1000 },
    { label: '> 3 days', limit: Infinity },
  ];
  const counts = buckets.map((bucket, index) => down.filter((device) => {
    const age = now - Date.parse(device.down_since || device.last_seen);
    const lowerLimit = index ? buckets[index - 1].limit : 0;
    return age >= lowerLimit && age < bucket.limit;
  }).length);
  const max = Math.max(1, ...counts);
  return <section className="panel outage-panel"><div className="section-head"><div><h2>Down duration</h2><p>Since the first missed SNMP poll · {down.length} devices down</p></div></div><div className="outage-bars">{buckets.map((bucket, index) => <div className="outage-row" key={bucket.label} title={`${bucket.label}: ${counts[index]} device${counts[index] === 1 ? '' : 's'}`}><span>{bucket.label}</span><div className="outage-track"><i style={{ width: `${counts[index] * 100 / max}%` }}/></div><b>{counts[index]}</b></div>)}</div></section>;
}

function HierarchyStatusPanel({ devices, onViewGroup, onViewInventory }) {
  const dimensions = [
    { key: 'organization', label: 'Organization' }, { key: 'branch', label: 'Branch' },
    { key: 'zone', label: 'Zone' }, { key: 'region', label: 'Region' },
  ];
  return <section className="panel hierarchy-status-panel"><div className="dashboard-section-heading"><div><h2>Hierarchy-wise device status</h2><p>Click a group to view its devices in inventory</p></div><button className="text-button" onClick={() => onViewInventory('organizations')}>Organization list <ArrowUpRight size={14}/></button></div><div className="hierarchy-status-grid">{dimensions.map(({ key, label }) => {
    const groups = new Map();
    devices.filter((device) => device[key]).forEach((device) => {
      const current = groups.get(device[key]) || { name: device[key], up: 0, down: 0, total: 0 };
      current.total += 1;
      if (device.status === 'online') current.up += 1; else current.down += 1;
      groups.set(device[key], current);
    });
    const rows = [...groups.values()].sort((a, b) => b.down - a.down || b.total - a.total).slice(0, 5);
    return <div className="hierarchy-mini-panel" key={key}><h3>{label}-wise status</h3>{rows.length ? rows.map((row) => <button className="hierarchy-row" key={row.name} onClick={() => onViewGroup(key, row.name)} title={`View ${row.name} devices`}><span className="hierarchy-label">{row.name}</span><span className="hierarchy-bar"><i className="up-segment" style={{ width: `${row.total ? row.up * 100 / row.total : 0}%` }}/><i className="down-segment" style={{ width: `${row.total ? row.down * 100 / row.total : 0}%` }}/></span><b>{row.up}<small> up</small> · {row.down}<small> down</small></b></button>) : <p className="hierarchy-empty">Site details are assigned during onboarding.</p>}</div>;
  })}</div></section>;
}

function InterfacesTable({ interfaces, onOpen }) {
  const columns = [
    { key: 'interface', label: 'INTERFACE', exportValue: (i) => i.ifName || i.ifDescr, render: (i) => <b>{i.ifName || i.ifDescr}</b> },
    { key: 'device', label: 'DEVICE', exportValue: (i) => i.device_name, render: (i) => <button className="table-link" onClick={() => onOpen(i.device_id)}>{i.device_name}</button> },
    { key: 'ips', label: 'INTERFACE IP', exportValue: (i) => i.ip_addresses?.join(', ') || '—', render: (i) => <span className="mono">{i.ip_addresses?.length ? i.ip_addresses.join(', ') : '—'}</span> },
    { key: 'state', label: 'LINK STATE', exportValue: (i) => i.status, render: (i) => <><span className={`status-dot ${i.status === 'up' ? 'up' : 'down'}`}/>{i.status === 'up' ? 'Up' : i.status === 'down' ? 'Down' : 'Unknown'}<small className="sub-cell">{i.ifAdminStatus === 1 ? 'Enabled' : i.ifAdminStatus === 2 ? 'Disabled' : ''}</small></> },
    { key: 'speed', label: 'SPEED', exportValue: (i) => i.speed_bps ? formatRate(i.speed_bps) : 'Not reported', render: (i) => i.speed_bps ? formatRate(i.speed_bps) : <span className="muted">Not reported</span> },
    { key: 'received', label: 'RECEIVED', exportValue: (i) => `${formatBytes(i.in_octets)} · ${formatRate(i.in_bps)}`, render: (i) => <TrafficValue bytes={i.in_octets} packets={i.in_packets} rate={i.in_bps}/> },
    { key: 'sent', label: 'SENT', exportValue: (i) => `${formatBytes(i.out_octets)} · ${formatRate(i.out_bps)}`, render: (i) => <TrafficValue bytes={i.out_octets} packets={i.out_packets} rate={i.out_bps}/> },
  ];
  return <DataTable title="Interfaces" columns={columns} rows={interfaces} rowKey={(i) => `${i.device_id}-${i.interface_key}`} className="interface-data" emptyState={<div className="empty-state"><span className="empty-symbol"><Router size={21}/></span><b>No interface rows returned</b><span>Wait for a successful SNMP poll or verify IF-MIB access on the agent.</span></div>}/>;
}

function DevicePage({ device, samples, apiFetch, apiBase, onBack, onEdit, onDelete }) {
  const [rawSnapshot, setRawSnapshot] = useState(null);
  useEffect(() => {
    let current = true;
    apiFetch(`${apiBase}/api/devices/${encodeURIComponent(device.id)}/observations`).then((response) => response.ok ? response.json() : null).then((data) => { if (current) setRawSnapshot(data); }).catch(() => { if (current) setRawSnapshot(null); });
    return () => { current = false; };
  }, [device.id, apiBase, apiFetch]);
  const interfaceRows = normalizeInterfaces(device.interfaces);
  const vendorMetrics = Array.isArray(device.vendor_metrics) ? device.vendor_metrics : [];
  return <>
    <div className="device-overview panel"><div className="device-overview-main"><span className="device-avatar big"><Server size={21}/></span><div><div className="device-title-line"><h2>{device.sys_name || device.name}</h2><StatusBadge status={device.status}/></div><p>{device.sys_descr || 'No SNMP description returned'}</p><div className="device-tags"><span className="type-pill">{device.role || 'network device'}</span><span>{device.vendor_name || 'Unknown vendor'}</span><span>{device.organization || 'Organization unassigned'} · {device.branch || 'Branch unassigned'}</span>{(device.tags || []).map((tag) => <span className="tag" key={tag}>{tag}</span>)}</div></div></div><div className="device-overview-actions"><button className="button button-secondary" onClick={onBack}><ChevronLeft size={15}/> Device List</button><button className="button button-secondary" onClick={onEdit}><Pencil size={14}/> Edit</button><button className="button button-secondary danger-action" onClick={onDelete}><Trash2 size={14}/> Delete</button></div></div>
    {device.status !== 'online' && device.last_seen && <div className="stale-banner"><AlertTriangle size={16}/> The device has not responded to its latest poll. Values below are from the last successful poll at {when(device.last_seen)}.</div>}
    <div className="kpi-grid detail-kpis"><KPI icon={Cpu} label="CPU UTILIZATION" value={staleMetric(device, device.cpu_percent, '%')} note="Latest reported reading" tone="blue" textValue/><KPI icon={HardDrive} label="MEMORY USED" value={staleMetric(device, device.memory_percent, '%')} note={`${formatBytes(device.memory_used_bytes)} of ${formatBytes(device.memory_total_bytes)}`} tone="green" textValue/><KPI icon={Router} label="INTERFACES UP" value={interfaceRows.filter((item) => item.status === 'up').length} note={`${interfaceRows.length} interfaces reported`} tone="violet"/><KPI icon={Activity} label="UPTIME" value={uptime(device)} note={`Last poll ${when(device.last_attempt)}`} tone="amber" textValue/></div>
    <div className="detail-grid-layout"><section className="panel page-panel"><div className="panel-toolbar"><div><h2>Device information</h2><p>Identity, health provenance and site details from the device and NMS inventory</p></div></div><div className="identity-grid"><Identity label="Host name" value={device.sys_name}/><Identity label="Description" value={device.sys_descr}/><Identity label="Device type" value={device.role}/><Identity label="Vendor / PEN" value={`${device.vendor_name || 'Unknown'}${device.enterprise_number != null ? ` · ${device.enterprise_number}` : ''}`}/><Identity label="Product identifier" value={device.sys_object_id}/><Identity label="Model / firmware" value={[device.model, device.firmware].filter((value) => value && value !== 'Unknown').join(' · ')}/><Identity label="Serial number" value={device.serial_number}/><Identity label="SNMP version" value={device.snmp_version}/><Identity label="CPU source" value={device.cpu_source}/><Identity label="Memory source" value={device.memory_source}/><Identity label="Contact" value={device.sys_contact}/><Identity label="Device-reported location" value={device.sys_location}/><Identity label="Organization" value={device.organization}/><Identity label="Branch" value={device.branch}/><Identity label="Region / zone" value={[device.region, device.zone].filter(Boolean).join(' / ')}/><Identity label="Site address" value={device.site_address}/><Identity label="Map coordinates" value={device.latitude != null && device.longitude != null ? `${device.latitude}, ${device.longitude}` : null}/><Identity label="Configured poll interval" value={device.poll_seconds ? `${device.poll_seconds} seconds` : null}/><Identity label="Last successful poll" value={when(device.last_seen)}/><Identity label="Last polling attempt" value={when(device.last_attempt)}/><Identity label="Consecutive poll failures" value={device.consecutive_failures}/><Identity label="Down since" value={device.down_since ? when(device.down_since) : null}/></div>{device.last_error && <div className="device-last-error"><AlertTriangle size={15}/><span><b>Last poll error</b>{device.last_error}</span></div>}</section>
      <div className="chart-stack"><MetricChart title="CPU history" subtitle="Recent samples" data={samples} field="cpu_percent" color="#416fce"/><MetricChart title="Memory history" subtitle="Recent samples" data={samples} field="memory_percent" color="#14a77a"/></div></div>
    {vendorMetrics.length > 0 && <section className="panel page-panel vendor-metrics-panel"><div className="panel-toolbar"><div><h2>Additional device metrics</h2><p>Values exposed by the detected model profile{device.vendor_profile_name ? ` · ${device.vendor_profile_name}` : ''}</p></div><span className="count-pill">{vendorMetrics.length}</span></div><div className="vendor-metric-grid">{vendorMetrics.map((metric) => <div className="vendor-metric-card" key={metric.metric_key}><span>{metric.label || metric.metric_key}</span><b>{metric.value == null ? (metric.text_value || 'Not reported') : `${number(metric.value)}${metric.unit ? ` ${metric.unit}` : ''}`}</b></div>)}</div></section>}
    <section className="panel page-panel"><div className="panel-toolbar"><div><h2>Raw SNMP observations <span className="count-pill">{rawSnapshot?.observations?.length || 0}</span></h2><p>Latest successful poll · OID and MIB provenance where known. Values are decoded by the SNMP library.</p></div><span className="muted">{when(rawSnapshot?.collected_at)}</span></div>{rawSnapshot?.observations?.length ? <div className="table-scroll"><table className="data-table"><thead><tr><th>OBJECT</th><th>OID</th><th>VALUE</th><th>DATA SOURCE</th></tr></thead><tbody>{rawSnapshot.observations.slice(0, 500).map((item, index) => <tr key={`${item.oid}-${index}`}><td>{item.name || 'SNMP object'}</td><td><code>{item.oid || '—'}</code></td><td className="trap-value">{item.value ?? '—'}</td><td>{item.source_mib || 'Standard / profile data'}{item.profile_id ? ` · ${item.profile_id}` : ''}</td></tr>)}</tbody></table>{rawSnapshot.observations.length > 500 && <p className="table-note">Showing 500 of {rawSnapshot.observations.length} observations; the complete snapshot remains in OpenSearch.</p>}</div> : <div className="sensor-empty">Raw OID snapshots will appear after the next successful collector poll.</div>}</section>
    <section className="panel page-panel"><div className="panel-toolbar"><div><h2>Interfaces <span className="count-pill">{interfaceRows.length}</span></h2><p>Interface IP address, link state, speed, and receive/transmit traffic.</p></div></div><InterfacesTable interfaces={interfaceRows.map((item) => ({ ...item, device_id: device.id, device_name: device.sys_name || device.name, host: device.host }))} onOpen={() => {}}/></section>
    <section className="panel page-panel"><div className="panel-toolbar"><div><h2>Environmental sensors <span className="count-pill">{device.sensors?.length || 0}</span></h2><p>Temperature and other sensor readings reported by this device.</p></div></div>{device.sensors?.length ? <div className="sensor-list">{device.sensors.map((sensor) => <div key={sensor.index}><b>{sensor.name}</b><span>{sensor.type_name === 'celsius' && sensor.value_normalized != null ? `${number(sensor.value_normalized)} °C` : `${sensor.value_normalized ?? sensor.value_raw ?? '—'} ${sensor.units || ''}`}</span><small>{sensor.type_name} · {sensor.status || 'Status not reported'}</small></div>)}</div> : <div className="sensor-empty">Environmental sensor readings are not available from this device.</div>}</section>
  </>;
}
function Identity({ label, value }) { return <div className="identity-item"><small>{label}</small><b>{display(value)}</b></div>; }

function DataModelPage({ configuredCount, devices, interfaces, samples }) {
  return <>
    <section className="data-model-intro"><div><span className="data-icon"><Database size={20}/></span><div><h2>OpenSearch storage layout</h2><p>Latest-state documents support inventory screens; timestamped samples support charts and historical comparisons.</p></div></div><span className="schema-version">Schema v1</span></section>
    <div className="schema-grid"><SchemaCard icon={Server} index="nms-device-inventory" title="Device inventory" cadence="One current document per configured target" count={configuredCount} fields={['device_id · server-generated stable UUID', 'host · configured management IP', 'sys_name / sys_descr / sys_object_id', 'status · last_seen · last_attempt', 'cpu_percent / memory_percent + source', 'organization · branch · tags', 'interfaces[] · addresses and latest state']}/><SchemaCard icon={Activity} index="nms-poll-metrics" title="Poll time series" cadence="One document per successful poll · up to 240 recent samples loaded per selected device" count={samples.length} fields={['device_id · host · collected_at', 'uptime_ticks · CPU / memory / load', 'resource-source provenance', 'interfaces[] · addresses, counters + derived rates', 'errors/discards and speed where supported']}/></div>
    <section className="panel page-panel"><div className="panel-toolbar"><div><h2>Data handling decisions</h2><p>Design choices drawn from the device validation work</p></div></div><div className="decision-list"><Decision title="Identity uses configured target ID and IP" text="sysName is not unique, and sysObjectID alone may identify an agent or platform. Keep the configured endpoint separate from reported identity."/><Decision title="Interface key is device + interface name" text="The LTE agent changes ifIndex for repeated 3g-LTE1 PPP rows. The collector joins columns by current ifIndex, then deduplicates repeated rows by ifName while retaining the configured interface state."/><Decision title="Prefer high-capacity counters" text="Use IF-XTable Counter64 values when present. Derive bps from consecutive samples and elapsed time; suppress intervals after counter resets."/><Decision title="Vendor OIDs require metric-by-metric validation" text="Verified model profiles are matched by reported identity. Optional OID failures are isolated, and unverified candidate metrics are skipped."/></div></section>
    <div className="schema-footnote"><CircleHelp size={16}/><span>Spreadsheet values are snapshots at different capture times. They describe tested capability and expected calculations; they are not seeded as live NMS data.</span></div>
    <div className="sr-only" aria-hidden="true">{devices.length} devices, {interfaces.length} interfaces</div>
  </>;
}
function SchemaCard({ icon: Icon, index, title, cadence, count, fields }) { return <section className="panel schema-card"><div className="schema-card-head"><span className="schema-icon"><Icon size={17}/></span><div><h2>{title}</h2><p>{cadence}</p></div><span className="count-pill">{count}</span></div><code className="index-name">{index}</code><ul>{fields.map((field) => <li key={field}>{field}</li>)}</ul></section>; }
function Decision({ title, text }) { return <div className="decision-item"><span className="decision-check"><CheckCircle2 size={16}/></span><div><b>{title}</b><p>{text}</p></div></div>; }

export default App;
