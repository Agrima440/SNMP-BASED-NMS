import { Building2, ChevronRight, MapPin, Server, Store } from 'lucide-react';
import DataTable from './DataTable';

const CONFIG = {
  organizations: { title: 'Organization List', field: 'organization', icon: Building2, parent: null, empty: 'No organizations assigned to onboarded devices.' },
  branches: { title: 'Branch List', field: 'branch', icon: Store, parent: 'organization', empty: 'No branches assigned to onboarded devices.' },
  regions: { title: 'Region List', field: 'region', icon: MapPin, parent: null, empty: 'No regions assigned to onboarded devices.' },
  zones: { title: 'Zone List', field: 'zone', icon: MapPin, parent: 'region', empty: 'No zones assigned to onboarded devices.' },
  models: { title: 'Model List', field: 'model', icon: Server, parent: null, empty: 'No model has been reported by an onboarded device yet.' },
};

export default function InventoryCatalog({ type, devices, onViewGroup }) {
  const config = CONFIG[type] || CONFIG.organizations;
  const { title, field, icon: Icon, parent } = config;
  const groups = new Map();
  for (const device of devices) {
    const label = field === 'model' ? (device.model && device.model !== 'Unknown' ? device.model : device.sys_descr) : device[field];
    if (!label) continue;
    const key = `${parent ? `${device[parent] || 'Unassigned'}::` : ''}${label}`;
    const current = groups.get(key) || { label, parentName: parent ? (device[parent] || 'Unassigned') : '', devices: [] };
    current.devices.push(device);
    groups.set(key, current);
  }
  const rows = [...groups.values()].sort((a, b) => `${a.parentName} ${a.label}`.localeCompare(`${b.parentName} ${b.label}`));
  const columns = [
    { key: 'parent', label: parent ? parent.toUpperCase() : 'NAME', exportValue: (row) => parent ? row.parentName : row.label, render: (row) => parent ? row.parentName : <div className="catalog-name"><span className="catalog-icon"><Icon size={15}/></span><b>{row.label}</b></div> },
    ...(parent ? [{ key: 'name', label: title.replace(' List', '').toUpperCase(), exportValue: (row) => row.label, render: (row) => <div className="catalog-name"><span className="catalog-icon"><Icon size={15}/></span><b>{row.label}</b></div> }] : []),
    { key: 'devices', label: 'DEVICES', exportValue: (row) => row.devices.length, render: (row) => <b>{row.devices.length}</b> },
    { key: 'online', label: 'ONLINE', exportValue: (row) => row.devices.filter((device) => device.status === 'online').length, render: (row) => row.devices.filter((device) => device.status === 'online').length },
    { key: 'locations', label: 'MAP LOCATIONS', exportValue: (row) => row.devices.filter((device) => device.latitude != null && device.longitude != null).length, render: (row) => row.devices.filter((device) => device.latitude != null && device.longitude != null).length },
    { key: 'actions', label: 'ACTION', exportValue: () => 'View devices', render: (row) => <button className="table-link" onClick={() => onViewGroup(field, row.label, parent ? { field: parent, value: row.parentName } : null)}><ChevronRight size={13}/> View devices</button> },
  ];

  return <section className="panel page-panel">
    <div className="panel-toolbar"><div><h2>{title} <span className="count-pill">{rows.length}</span></h2><p>Device groups from the organization and site details assigned during onboarding.</p></div></div>
    <DataTable columns={columns} rows={rows} rowKey={(row) => `${row.parentName}:${row.label}`} title={title} className="catalog-table" emptyState={<div className="empty-state"><span className="empty-symbol"><Icon size={20}/></span><b>No records yet</b><span>{config.empty}</span></div>}/>
  </section>;
}

export { CONFIG as INVENTORY_CATALOG_CONFIG };
