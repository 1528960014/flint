import { useEffect, useMemo, useRef, useState } from 'react';
import { useColorScheme } from '@/infrastructure/appearance/hooks/useHostAppearance';
import type { GenUIComponentProps } from '../../genUILibrary';
import { coordinate, pinEmoji, type LatLng } from './mapUtils';

const MAX_HEIGHT = 720;

type MapMarkerValue = { label: string; lat: number; lng: number; category?: string; icon?: string };
type Place = Omit<MapMarkerValue, 'icon'> & { key: string; order: number; icon: string | null };

function mapMarkers(value: unknown): MapMarkerValue[] {
  const items = Array.isArray(value)
    ? value.flat()
    : value && typeof value === 'object'
      ? (Array.isArray((value as Record<string, unknown>).features) ? (value as Record<string, unknown>).features as unknown[] : [value])
      : [];
  return items.flatMap(item => {
    if (item && typeof item === 'object' && (item as { partial?: unknown }).partial === true) return [];
    const raw = item && typeof item === 'object' && 'props' in item ? (item as { props?: unknown }).props : item;
    if (!raw || typeof raw !== 'object') return [];
    const marker = raw as Record<string, unknown>;
    const featureCenter = Array.isArray(marker.center) && marker.center.length >= 2
      ? coordinate({ lat: Number(marker.center[1]), lng: Number(marker.center[0]) })
      : null;
    const geometry = marker.geometry && typeof marker.geometry === 'object' ? marker.geometry as Record<string, unknown> : undefined;
    const geometryCenter = Array.isArray(geometry?.coordinates) && geometry.coordinates.length >= 2
      ? coordinate({ lat: Number(geometry.coordinates[1]), lng: Number(geometry.coordinates[0]) })
      : null;
    const properties = marker.properties && typeof marker.properties === 'object' ? marker.properties as Record<string, unknown> : undefined;
    const longitude = marker.lng ?? marker.lon ?? marker.longitude;
    const position = coordinate({ lat: marker.lat, lng: longitude }) ?? coordinate(marker) ?? featureCenter ?? geometryCenter;
    const label = typeof marker.label === 'string' ? marker.label : typeof marker.name === 'string' ? marker.name : typeof marker.display_name === 'string' ? marker.display_name : typeof properties?.label === 'string' ? properties.label : typeof properties?.name === 'string' ? properties.name : typeof properties?.display_name === 'string' ? properties.display_name : undefined;
    return label && position
      ? [{ label, lat: position[0], lng: position[1], category: typeof marker.category === 'string' ? marker.category : typeof properties?.category === 'string' ? properties.category : undefined, icon: typeof marker.icon === 'string' ? marker.icon : undefined }]
      : [];
  });
}

function placesOf(value: unknown): Place[] {
  const seen = new Map<string, number>();
  return mapMarkers(value).map((marker, order) => {
    const count = seen.get(marker.label) ?? 0;
    seen.set(marker.label, count + 1);
    return { ...marker, key: count ? `${marker.label} (${count + 1})` : marker.label, icon: pinEmoji(marker.icon), order };
  });
}

function InfoIcon() {
  return <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><path d="M10 3a7 7 0 1 0 0 14 7 7 0 0 0 0-14Z" /><path d="M10 9v5M10 6.3v.1" /></svg>;
}

function ExpandIcon() {
  return <svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path d="M12 4h4v4M8 16H4v-4M16 12v4h-4M4 8V4h4" /></svg>;
}

function ChevronIcon() {
  return <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path d="m4 6 4 4 4-4" /></svg>;
}

function MapFallback({ places, selected, route, routePoints: routePath, onSelect }: { places: Place[]; selected: string; route: boolean; routePoints: LatLng[]; onSelect: (place: Place) => void }) {
  const bounds = places.reduce((result, marker) => ({ minLat: Math.min(result.minLat, marker.lat), maxLat: Math.max(result.maxLat, marker.lat), minLng: Math.min(result.minLng, marker.lng), maxLng: Math.max(result.maxLng, marker.lng) }), { minLat: Infinity, maxLat: -Infinity, minLng: Infinity, maxLng: -Infinity });
  const minLat = Number.isFinite(bounds.minLat) ? bounds.minLat : -90;
  const maxLat = Number.isFinite(bounds.maxLat) ? bounds.maxLat : 90;
  const minLng = Number.isFinite(bounds.minLng) ? bounds.minLng : -180;
  const maxLng = Number.isFinite(bounds.maxLng) ? bounds.maxLng : 180;
  const latSpan = Math.max(1, maxLat - minLat);
  const lngSpan = Math.max(1, maxLng - minLng);
  const project = (point: LatLng) => ({ x: Math.max(7, Math.min(93, 7 + (point[1] - minLng) / lngSpan * 86)), y: Math.max(7, Math.min(63, 7 + (maxLat - point[0]) / latSpan * 56)) });
  const points = places.map(marker => ({ ...marker, ...project([marker.lat, marker.lng]) }));
  const path = (routePath.length > 1 ? routePath : places.map(marker => [marker.lat, marker.lng] as LatLng)).map(project).map(point => `${point.x},${point.y}`).join(' ');
  return <svg className="gen-ui-oi-map-fallback" viewBox="0 0 100 70" role="img" aria-label="Map"><path className="gen-ui-oi-map-land" d="M2 18 18 6 36 12 54 4 74 15 96 8 98 35 82 45 90 62 67 66 48 56 29 68 14 51 3 45Z" />{route && path && places.length > 1 ? <polyline className="gen-ui-oi-map-route" points={path} /> : null}{points.map(marker => <g key={marker.key} transform={`translate(${marker.x} ${marker.y})`} role="button" tabIndex={0} aria-label={marker.label} aria-pressed={selected === marker.label} onClick={() => onSelect(marker)} onKeyDown={event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onSelect(marker); } }}><circle className={selected === marker.label ? 'is-selected' : ''} r={selected === marker.label ? 3 : 2.2} /><text x="3" y="1" className="gen-ui-oi-map-fallback-label">{marker.icon || marker.label}</text></g>)}</svg>;
}

export default function MapView({ view, emit }: Pick<GenUIComponentProps, 'view' | 'emit' | 'isStreaming'>) {
  const places = useMemo(() => placesOf(view.props.markers), [view.props.markers]);
  const selected = typeof view.props.selected === 'string' ? view.props.selected : '';
  const [expanded, setExpanded] = useState(false);
  const [group, setGroup] = useState('all');
  const [infoOpen, setInfoOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);
  const colorScheme = useColorScheme(containerRef);
  const maxHeight = Math.min(MAX_HEIGHT, Math.max(200, typeof view.props.height === 'number' ? view.props.height : 400));
  const height = `min(${maxHeight}px, max(280px, 82vw))`;
  const categories = Array.from(new Set(places.map(place => place.category).filter((value): value is string => Boolean(value))));
  const visible = places.filter(place => group === 'all' || place.category === group);

  useEffect(() => {
    if (!expanded) return undefined;
    const previousOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    containerRef.current?.focus();
    const closeOnEscape = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setExpanded(false);
    };
    window.addEventListener('keydown', closeOnEscape);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener('keydown', closeOnEscape);
    };
  }, [expanded]);

  function select(place: Place) {
    emit('change', place.label);
    if (expanded) setExpanded(false);
  }

  const routePath = visible.map(place => [place.lat, place.lng] as LatLng);
  return <figure className={`gen-ui-oi-map${expanded ? ' is-expanded' : ''}`} data-openbitfun-component="gen-ui-components" data-openbitfun-part="map" data-color-scheme={colorScheme} style={{ height }}>
    <div ref={containerRef} className="gen-ui-oi-map-container" role={expanded ? 'dialog' : 'region'} aria-modal={expanded || undefined} aria-label={String(view.props.label || 'Map')} tabIndex={expanded ? -1 : undefined}>
      <MapFallback places={visible} selected={selected} route={view.props.route === true} routePoints={routePath} onSelect={select} />
      <div className="gen-ui-oi-map-controls">
        {categories.length > 1 && <label className="gen-ui-oi-map-pill"><select aria-label="Filter places" value={group} onChange={event => setGroup(event.target.value)}><option value="all">All places</option>{categories.map(category => <option key={category} value={category}>{category}</option>)}</select><ChevronIcon /></label>}
        <button type="button" className="gen-ui-oi-map-info" aria-label="About this map" aria-expanded={infoOpen} onClick={() => setInfoOpen(value => !value)}><InfoIcon /></button>
      </div>
      <button type="button" className="gen-ui-oi-map-pill gen-ui-oi-map-expand" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>{expanded ? 'Collapse' : 'Expand'}<ExpandIcon /></button>
      {infoOpen ? <div className="gen-ui-oi-map-note" role="note">Select a place on the coordinate map to highlight it.</div> : null}
      {places.length === 0 && view.props.query ? <span className="gen-ui-oi-map-note">{String(view.props.query)}</span> : null}
    </div>
    {view.props.label ? <figcaption>{String(view.props.label)}</figcaption> : null}
  </figure>;
}
