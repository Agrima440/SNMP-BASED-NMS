import { useEffect, useMemo, useRef, useState } from 'react';
import { LocateFixed, Minus, Plus, Search } from 'lucide-react';

const WIDTH = 1000;
const HEIGHT = 520;
const TILE = 256;
const cartoKey = import.meta.env.VITE_CARTO_BASEMAP_API_KEY?.trim();
const tileTemplate = import.meta.env.VITE_MAP_TILE_URL || (cartoKey
  ? `https://basemaps.cartocdn.com/rastertiles/voyager/{z}/{x}/{y}.png?key=${encodeURIComponent(cartoKey)}`
  : 'https://tile.openstreetmap.org/{z}/{x}/{y}.png');

function toWorld(latitude, longitude, zoom) {
  const scale = TILE * 2 ** zoom;
  const lat = Math.max(-85.0511, Math.min(85.0511, Number(latitude)));
  const sin = Math.sin((lat * Math.PI) / 180);
  return {
    x: ((Number(longitude) + 180) / 360) * scale,
    y: (0.5 - Math.log((1 + sin) / (1 - sin)) / (4 * Math.PI)) * scale,
  };
}

function fromWorld(x, y, zoom) {
  const scale = TILE * 2 ** zoom;
  const longitude = (x / scale) * 360 - 180;
  const n = Math.PI - (2 * Math.PI * y) / scale;
  const latitude = (180 / Math.PI) * Math.atan(Math.sinh(n));
  return { latitude, longitude };
}

export default function OSMMap({ devices = [], onDeviceClick, onPick, height = 520 }) {
  const canvasRef = useRef(null);
  const [canvasWidth, setCanvasWidth] = useState(WIDTH);
  const locatedDevices = useMemo(() => devices.filter((device) => device.latitude !== null && device.latitude !== undefined && device.latitude !== '' && device.longitude !== null && device.longitude !== undefined && device.longitude !== '' && Number.isFinite(Number(device.latitude)) && Number.isFinite(Number(device.longitude))), [devices]);
  const initialCenter = locatedDevices[0]
    ? { latitude: Number(locatedDevices[0].latitude), longitude: Number(locatedDevices[0].longitude) }
    : { latitude: 28.6139, longitude: 77.209 };
  const [center, setCenter] = useState(initialCenter);
  const initializedFromDevices = useRef(Boolean(locatedDevices.length));
  const [zoom, setZoom] = useState(5);
  const [drag, setDrag] = useState(null);
  const [search, setSearch] = useState('');
  useEffect(() => {
    if (!canvasRef.current || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver(([entry]) => setCanvasWidth(Math.max(1, Math.round(entry.contentRect.width))));
    observer.observe(canvasRef.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!initializedFromDevices.current && locatedDevices.length) {
      const first = locatedDevices[0];
      setCenter({ latitude: Number(first.latitude), longitude: Number(first.longitude) });
      initializedFromDevices.current = true;
    }
  }, [locatedDevices]);
  const width = canvasWidth;
  const mapHeight = height;
  const centerPx = toWorld(center.latitude, center.longitude, zoom);
  const left = centerPx.x - width / 2;
  const top = centerPx.y - mapHeight / 2;
  const minTileX = Math.floor(left / TILE);
  const maxTileX = Math.floor((left + width) / TILE);
  const minTileY = Math.floor(top / TILE);
  const maxTileY = Math.floor((top + mapHeight) / TILE);
  const tileCount = 2 ** zoom;
  const tiles = [];
  for (let y = minTileY; y <= maxTileY; y += 1) {
    if (y < 0 || y >= tileCount) continue;
    for (let x = minTileX; x <= maxTileX; x += 1) {
      const wrappedX = ((x % tileCount) + tileCount) % tileCount;
      tiles.push({ x, y, src: tileTemplate.replace('{z}', zoom).replace('{x}', wrappedX).replace('{y}', y) });
    }
  }

  const visibleDevices = locatedDevices.filter((device) => `${device.sys_name || device.name || ''} ${device.host || ''} ${device.organization || ''} ${device.branch || ''}`.toLowerCase().includes(search.toLowerCase()));
  const projected = visibleDevices.map((device) => {
    const point = toWorld(device.latitude, device.longitude, zoom);
    return { device, x: point.x - left, y: point.y - top };
  }).filter((point) => point.x >= -20 && point.x <= width + 20 && point.y >= -20 && point.y <= mapHeight + 20);
  function fitDevices() {
    const points = visibleDevices.map((device) => ({
      latitude: Number(device.latitude), longitude: Number(device.longitude),
    }));
    if (!points.length) {
      setCenter({ latitude: 28.6139, longitude: 77.209 });
      setZoom(5);
      return;
    }
    let fitZoom = 2;
    let bounds;
    for (let candidate = 17; candidate >= 2; candidate -= 1) {
      const worldPoints = points.map((point) => toWorld(point.latitude, point.longitude, candidate));
      const xs = worldPoints.map((point) => point.x);
      const ys = worldPoints.map((point) => point.y);
      const candidateBounds = {
        minX: Math.min(...xs), maxX: Math.max(...xs),
        minY: Math.min(...ys), maxY: Math.max(...ys),
      };
      if (candidateBounds.maxX - candidateBounds.minX <= Math.max(1, width - 100)
        && candidateBounds.maxY - candidateBounds.minY <= Math.max(1, mapHeight - 100)) {
        fitZoom = candidate;
        bounds = candidateBounds;
        break;
      }
    }
    if (!bounds) {
      const worldPoints = points.map((point) => toWorld(point.latitude, point.longitude, fitZoom));
      bounds = {
        minX: Math.min(...worldPoints.map((point) => point.x)),
        maxX: Math.max(...worldPoints.map((point) => point.x)),
        minY: Math.min(...worldPoints.map((point) => point.y)),
        maxY: Math.max(...worldPoints.map((point) => point.y)),
      };
    }
    setCenter(fromWorld((bounds.minX + bounds.maxX) / 2, (bounds.minY + bounds.maxY) / 2, fitZoom));
    setZoom(fitZoom);
  }
  const clusters = new Map();
  projected.forEach((point) => {
    const key = `${Math.round(point.x / 36)}:${Math.round(point.y / 36)}`;
    const item = clusters.get(key) || { x: point.x, y: point.y, devices: [] };
    item.devices.push(point.device);
    clusters.set(key, item);
  });

  function onPointerDown(event) {
    if (onPick) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    setDrag({ pointerX: event.clientX, pointerY: event.clientY, center });
  }
  function onPointerMove(event) {
    if (!drag) return;
    const origin = toWorld(drag.center.latitude, drag.center.longitude, zoom);
    setCenter(fromWorld(origin.x - (event.clientX - drag.pointerX), origin.y - (event.clientY - drag.pointerY), zoom));
  }

  return <section className="osm-panel">
    <div className="osm-toolbar">
      <label className="search-box"><Search size={15}/><input value={search} onChange={(event) => setSearch(event.target.value)} placeholder="Search device, IP, organization"/></label>
      <div className="osm-controls">
        <button type="button" title="Zoom in" onClick={() => setZoom((value) => Math.min(17, value + 1))}><Plus size={15}/></button>
        <button type="button" title="Zoom out" onClick={() => setZoom((value) => Math.max(2, value - 1))}><Minus size={15}/></button>
        <button type="button" title="Fit all mapped devices" aria-label="Fit all mapped devices" onClick={fitDevices}><LocateFixed size={15}/></button>
      </div>
    </div>
    <div ref={canvasRef} className={`osm-canvas ${onPick ? 'osm-pick-mode' : ''}`} style={{ height: mapHeight }} onPointerDown={onPointerDown} onPointerMove={onPointerMove} onPointerUp={() => setDrag(null)} onPointerCancel={() => setDrag(null)} onClick={(event) => {
      if (!onPick) return;
      const rect = event.currentTarget.getBoundingClientRect();
      const px = left + ((event.clientX - rect.left) / rect.width) * width;
      const py = top + ((event.clientY - rect.top) / rect.height) * mapHeight;
      onPick(fromWorld(px, py, zoom));
    }}>
      {tiles.map((tile) => <img key={`${tile.x}:${tile.y}:${zoom}`} className="osm-tile" draggable="false" alt="" src={tile.src} style={{ left: tile.x * TILE - left, top: tile.y * TILE - top}}/>)}
      {Array.from(clusters.values()).map((cluster) => {
        const first = cluster.devices[0];
        const label = cluster.devices.length > 1 ? `${cluster.devices.length} devices` : `${first.sys_name || first.name} · ${first.organization || 'Unassigned organization'}`;
        return <button type="button" key={first.id} className={`osm-marker ${cluster.devices.length > 1 ? 'osm-marker-cluster' : ''} ${first.status === 'online' ? 'is-online' : 'is-offline'}`} style={{ left: cluster.x, top: cluster.y }} title={label} onPointerDown={(event) => event.stopPropagation()} onClick={(event) => { event.stopPropagation(); if (cluster.devices.length === 1) onDeviceClick?.(first.id); else setCenter({ latitude: Number(first.latitude), longitude: Number(first.longitude) }); }}>
          {cluster.devices.length > 1 ? cluster.devices.length : <span/>}
        </button>;
      })}
      {onPick && <div className="osm-pick-hint">Click the map to place the device pin</div>}
      <div className="osm-attribution"><a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noreferrer">© OpenStreetMap contributors</a>{cartoKey && <>, <a href="https://carto.com/attributions" target="_blank" rel="noreferrer">© CARTO</a></>}</div>
    </div>
    <div className="osm-caption">{onPick ? 'Select the installation location on the map.' : `${projected.length} mapped devices · ${locatedDevices.length} with coordinates`}</div>
  </section>;
}
