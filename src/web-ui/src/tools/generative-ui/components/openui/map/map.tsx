"use client";

import { defineComponent, reactive, useIsStreaming, useStateField } from "@openuidev/react-lang";
import { useId, useRef, useState } from "react";
import { z } from "zod/v4";
import { useColorScheme } from '@/infrastructure/appearance/hooks/useHostAppearance';
import { coordinate, pinEmoji, type LatLng } from "./map-utils";
import { useDialog } from "./use-dialog";

type Place = { key: string; label: string; lat: number; lng: number; category?: string; icon: string | null; order: number };

/** Markers as plain data. While streaming, only finished markers count, so a half-written -12 never moves a pin. */
function placesOf(markers: unknown, streaming: boolean): Place[] {
  const seen = new Map<string, number>();
  const out: Place[] = [];
  (Array.isArray(markers) ? markers.flat() : []).forEach((item, order) => {
    const el = item as { type?: string; partial?: boolean; props?: Record<string, unknown> } | null;
    if (el?.type !== "element" || !el.props || (streaming && el.partial)) return;
    const { label, lat, lng, category, icon } = el.props;
    if (typeof label !== "string" || !label.trim() || !coordinate({ lat, lng })) return;
    const count = seen.get(label) ?? 0;
    seen.set(label, count + 1);
    out.push({
      key: count ? `${label} (${count + 1})` : label,
      label,
      lat: lat as number,
      lng: lng as number,
      category: typeof category === "string" && category.trim() ? category.trim() : undefined,
      icon: pinEmoji(icon),
      order,
    });
  });
  return out;
}

export const MapMarker = defineComponent({
  name: "MapMarker",
  props: z.object({
    label: z.string(),
    lat: z.number(),
    lng: z.number(),
    category: z.string().optional(),
    icon: z.string().optional(),
  }),
  description: "A place on a Map; icon is one emoji, else the pin shows its number.",
  component: () => null,
});

export const MapView = defineComponent({
  name: "Map",
  props: z.object({
    markers: z.array(MapMarker.ref),
    route: z.boolean().optional(),
    selected: reactive(z.string().optional()),
    height: z.number().optional(),
  }),
  description: "Map fitted to recorded coordinates, with optional lines connecting markers in their saved order.",
  component: function MapComponent({ props, statementId }) {
    const streaming = useIsStreaming();
    const fallbackId = useId();
    const selection = useStateField(statementId ?? `map-${fallbackId}`, props.selected);
    const selected = typeof selection.value === "string" ? selection.value : null;
    const container = useRef<HTMLDivElement>(null);
    const [expanded, setExpanded] = useState(false);
    const [group, setGroup] = useState("all");
    const [infoOpen, setInfoOpen] = useState(false);
    const colorScheme = useColorScheme(container);
    const height = `min(${Math.min(720, Math.max(200, props.height ?? 400))}px, max(280px, 82vw))`;

    const places = placesOf(props.markers, streaming);
    const visible = places.filter((p) => group === "all" || p.category === group);
    const categories = Array.from(new Set(places.map((p) => p.category).filter((c): c is string => !!c)));
    useDialog(container, expanded, () => setExpanded(false));

    const bounds = visible.reduce(
      (acc, p) => ({
        minLat: Math.min(acc.minLat, p.lat),
        maxLat: Math.max(acc.maxLat, p.lat),
        minLng: Math.min(acc.minLng, p.lng),
        maxLng: Math.max(acc.maxLng, p.lng),
      }),
      { minLat: Infinity, maxLat: -Infinity, minLng: Infinity, maxLng: -Infinity },
    );
    const minLat = Number.isFinite(bounds.minLat) ? bounds.minLat : -90;
    const maxLat = Number.isFinite(bounds.maxLat) ? bounds.maxLat : 90;
    const minLng = Number.isFinite(bounds.minLng) ? bounds.minLng : -180;
    const maxLng = Number.isFinite(bounds.maxLng) ? bounds.maxLng : 180;
    const latSpan = Math.max(1, maxLat - minLat);
    const lngSpan = Math.max(1, maxLng - minLng);
    const project = (point: LatLng) => ({
      x: Math.max(7, Math.min(93, 7 + ((point[1] - minLng) / lngSpan) * 86)),
      y: Math.max(7, Math.min(63, 7 + ((maxLat - point[0]) / latSpan) * 56)),
    });
    const projectedPoints = visible.map((p) => ({ ...p, ...project([p.lat, p.lng]) }));
    const routePoints = projectedPoints.map((p) => `${p.x},${p.y}`).join(" ");

    const handleSelect = (label: string) => {
      selection.setValue(label);
      if (expanded) setExpanded(false);
    };

    return (
      <div className="iui-map-slot" style={{ minHeight: height }}>
        <div
          ref={container}
          className={`iui-map${expanded ? " is-expanded" : ""}`}
          data-color-scheme={colorScheme}
          style={expanded ? undefined : { height }}
          role={expanded ? "dialog" : "region"}
          aria-modal={expanded || undefined}
          aria-label="Map"
          tabIndex={expanded ? -1 : undefined}
        >
          <svg className="iui-map-surface" viewBox="0 0 100 70" role="img" aria-label="Map" style={{ width: "100%", height: "100%" }}>
            {props.route && projectedPoints.length > 1 ? (
              <polyline points={routePoints} fill="none" stroke="currentColor" strokeWidth="0.8" opacity="0.65" />
            ) : null}
            {projectedPoints.map((marker) => (
              <g
                key={marker.key}
                transform={`translate(${marker.x} ${marker.y})`}
                role="button"
                tabIndex={0}
                aria-label={marker.label}
                aria-pressed={selected === marker.label}
                onClick={() => handleSelect(marker.label)}
                onKeyDown={(event) => {
                  if (event.key === "Enter" || event.key === " ") {
                    event.preventDefault();
                    handleSelect(marker.label);
                  }
                }}
              >
                <circle r={selected === marker.label ? 3 : 2.2} fill="currentColor" />
                <text x="3.5" y="1" fontSize="3.2" fill="currentColor">
                  {marker.icon ?? marker.label}
                </text>
              </g>
            ))}
          </svg>
          <div className="iui-map-top-left">
            {categories.length > 1 && (
              <label className="iui-map-pill iui-map-filter">
                <select aria-label="Filter places" value={group} onChange={(event) => setGroup(event.target.value)}>
                  <option value="all">All places</option>
                  {categories.map((category) => <option key={category} value={category}>{category}</option>)}
                </select>
                <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg>
              </label>
            )}
            <button className="iui-map-info" type="button" aria-label="About this map" aria-expanded={infoOpen} onClick={() => setInfoOpen(!infoOpen)}><svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.5" aria-hidden="true"><circle cx="10" cy="10" r="7"/><path d="M10 9v5"/><circle cx="10" cy="6.3" r=".6" fill="currentColor" stroke="none"/></svg></button>
          </div>
          <button className="iui-map-pill iui-map-expand" type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>{expanded ? "Collapse" : "Expand"}<svg viewBox="0 0 20 20" fill="none" stroke="currentColor" strokeWidth="1.6" aria-hidden="true"><path d="M12 4h4v4M8 16H4v-4M16 12v4h-4M4 8V4h4"/></svg></button>
          {infoOpen && <div className="iui-map-note">Select a place to highlight it.</div>}
          {props.route && <div className="iui-map-overview">Route overview</div>}
        </div>
      </div>
    );
  },
});
