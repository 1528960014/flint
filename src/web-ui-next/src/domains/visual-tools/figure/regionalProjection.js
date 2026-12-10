// Offline regional projection. Only immutable packaged layers can be requested.
const digests = {
  "borders": "ad93cf3f79d214e4f5107b57ba49243d6c1ae89df3e17e74cb28fe5c7e4fac56",
  "lakes": "dbbc6a3d0ccaf2748913e4a4287c0c56b853545998860f661c28572e187ceefe",
  "land": "20f1f80f968f065eff29d4ac071824b45b8784f3b61162f25c54dcae79c49658",
  "places": "d12aeead079279413b66a159de328ba94ea15734fd253d91dd62f017b9694698",
  "provinces": "632a9f7f955331b5b9a13d99a3dd1bcf4638b3c8b117bf6b45c9243fdb0b9c0c",
  "rivers": "64ef514d1161651ec005181d855647aed3852f9dfb7fb0bdea917d8e1c5c52e3",
  "seas": "700331b58dbcc489ab82e1bc772428099932400c78c0e297c30b04d9c99f0f0f"
};

const DEG2RAD = Math.PI / 180;
const RAD2DEG = 180 / Math.PI;
const MAX_MERCATOR_LAT = 85.0511287798066;

function clampLat(lat) {
  return Math.max(-MAX_MERCATOR_LAT, Math.min(MAX_MERCATOR_LAT, lat));
}

function wrapDeltaLon(lon, centerLon) {
  let d = ((lon - centerLon + 540) % 360) - 180;
  if (d === -180 && lon > centerLon) d = 180;
  return d;
}

function mercatorRawY(lat) {
  const phi = clampLat(lat) * DEG2RAD;
  return -Math.log(Math.tan(Math.PI / 4 + phi / 2));
}

function createMercatorProjection(centerLon, scale, tx, ty) {
  const fn = ([lon, lat]) => {
    const x = wrapDeltaLon(lon, centerLon) * DEG2RAD * scale + tx;
    const y = mercatorRawY(lat) * scale + ty;
    return [x, y];
  };
  fn.invert = ([x, y]) => {
    const lon = ((((x - tx) / scale) * RAD2DEG + centerLon + 540) % 360) - 180;
    const rawY = (y - ty) / scale;
    const lat = (2 * Math.atan(Math.exp(-rawY)) - Math.PI / 2) * RAD2DEG;
    return [lon, clampLat(lat)];
  };
  return fn;
}

function haversineDistance([lon1, lat1], [lon2, lat2]) {
  const p1 = lat1 * DEG2RAD;
  const p2 = lat2 * DEG2RAD;
  const dp = (lat2 - lat1) * DEG2RAD;
  const dl = (lon2 - lon1) * DEG2RAD;
  const a = Math.sin(dp / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin(dl / 2) ** 2;
  return 2 * Math.atan2(Math.sqrt(a), Math.sqrt(Math.max(0, 1 - a)));
}

function computeMultiPointBounds(coordinates) {
  let minLat = Infinity;
  let maxLat = -Infinity;
  const lons = coordinates.map(([lon, lat]) => {
    if (lat < minLat) minLat = lat;
    if (lat > maxLat) maxLat = lat;
    return ((lon + 540) % 360) - 180;
  }).sort((a, b) => a - b);
  if (lons.length === 1) {
    return [[lons[0], minLat], [lons[0], maxLat]];
  }
  let maxGap = -1;
  let west = lons[0];
  let east = lons[lons.length - 1];
  for (let i = 0; i < lons.length; i += 1) {
    const current = lons[i];
    const next = i + 1 < lons.length ? lons[i + 1] : lons[0] + 360;
    const gap = next - current;
    if (gap > maxGap) {
      maxGap = gap;
      west = ((next + 540) % 360) - 180;
      east = ((current + 540) % 360) - 180;
    }
  }
  return [[west, minLat], [east, maxLat]];
}

function decodeTopoJson(topology, objectSpec) {
  const tf = topology.transform;
  const decodeArc = (arcIndex) => {
    const reversed = arcIndex < 0;
    const rawArc = topology.arcs[reversed ? ~arcIndex : arcIndex] || [];
    let x = 0;
    let y = 0;
    const pts = rawArc.map((pt) => {
      if (tf) {
        x += pt[0];
        y += pt[1];
        return [x * tf.scale[0] + tf.translate[0], y * tf.scale[1] + tf.translate[1]];
      }
      return [pt[0], pt[1]];
    });
    return reversed ? pts.reverse() : pts;
  };
  const stitchArcs = (indices) => {
    const out = [];
    for (const idx of indices) {
      const seg = decodeArc(idx);
      // Large coastline arcs exceed the JS argument stack.
      for (let i = out.length ? 1 : 0; i < seg.length; i++) out.push(seg[i]);
    }
    return out;
  };
  const convertGeometry = (geom) => {
    if (!geom) return null;
    switch (geom.type) {
      case 'GeometryCollection':
        return {
          type: 'FeatureCollection',
          features: (geom.geometries || []).map((g) => ({
            type: 'Feature',
            id: g.id,
            properties: g.properties || {},
            geometry: convertGeometry(g),
          })),
        };
      case 'Point': {
        const c = geom.coordinates;
        return {
          type: 'Point',
          coordinates: tf ? [c[0] * tf.scale[0] + tf.translate[0], c[1] * tf.scale[1] + tf.translate[1]] : c,
        };
      }
      case 'MultiPoint':
        return {
          type: 'MultiPoint',
          coordinates: (geom.coordinates || []).map((c) => (
            tf ? [c[0] * tf.scale[0] + tf.translate[0], c[1] * tf.scale[1] + tf.translate[1]] : c
          )),
        };
      case 'LineString':
        return { type: 'LineString', coordinates: stitchArcs(geom.arcs || []) };
      case 'MultiLineString':
        return { type: 'MultiLineString', coordinates: (geom.arcs || []).map(stitchArcs) };
      case 'Polygon':
        return { type: 'Polygon', coordinates: (geom.arcs || []).map(stitchArcs) };
      case 'MultiPolygon':
        return { type: 'MultiPolygon', coordinates: (geom.arcs || []).map((poly) => poly.map(stitchArcs)) };
      default:
        return null;
    }
  };
  const converted = convertGeometry(objectSpec);
  if (!converted) return { type: 'FeatureCollection', features: [] };
  if (converted.type === 'FeatureCollection') return converted;
  return {
    type: 'Feature',
    id: objectSpec.id,
    properties: objectSpec.properties || {},
    geometry: converted,
  };
}

function ringSignedArea(projectedRing) {
  let area = 0;
  for (let i = 0, n = projectedRing.length; i < n; i += 1) {
    const [x0, y0] = projectedRing[i];
    const [x1, y1] = projectedRing[(i + 1) % n];
    area += x0 * y1 - x1 * y0;
  }
  return area / 2;
}

function ringCentroid(projectedRing) {
  let area2 = 0;
  let cx = 0;
  let cy = 0;
  for (let i = 0, n = projectedRing.length; i < n; i += 1) {
    const [x0, y0] = projectedRing[i];
    const [x1, y1] = projectedRing[(i + 1) % n];
    const cross = x0 * y1 - x1 * y0;
    area2 += cross;
    cx += (x0 + x1) * cross;
    cy += (y0 + y1) * cross;
  }
  if (Math.abs(area2) < 1e-6) {
    const [x, y] = projectedRing[0] || [NaN, NaN];
    return [x, y];
  }
  return [cx / (3 * area2), cy / (3 * area2)];
}

function pointInRing([px, py], ring) {
  let inside = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    const intersect = (yi > py) !== (yj > py) && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

function intersectsViewport(pts, width, height) {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  for (const [x, y] of pts) {
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  }
  return maxX >= 0 && minX <= width && maxY >= 0 && minY <= height;
}

// Clip in screen coordinates before serializing. A continental coastline can
// have >100k points even when only a small region is visible.
function clipRing(points, width, height) {
  for (const [axis, edge, sign] of [[0,-2,1],[0,width+2,-1],[1,-2,1],[1,height+2,-1]]) {
    const input = points;
    if (!input.length) break;
    points = [];
    let a = input[input.length-1], insideA = sign*(a[axis]-edge) >= 0;
    for (const b of input) {
      const insideB = sign*(b[axis]-edge) >= 0;
      if (insideA !== insideB) {
        const t = (edge-a[axis])/(b[axis]-a[axis]);
        points.push([a[0]+t*(b[0]-a[0]), a[1]+t*(b[1]-a[1])]);
      }
      if (insideB) points.push(b);
      a=b; insideA=insideB;
    }
  }
  return points;
}

function linePath(points, width, height) {
  const parts = [];
  const xy = (x,y) => x.toFixed(1)+','+y.toFixed(1);
  let last;
  for (let i=1; i<points.length; i++) {
    const [x,y]=points[i-1], dx=points[i][0]-x, dy=points[i][1]-y;
    let lo=0, hi=1;
    for (const [p,q] of [[-dx,x+2],[dx,width+2-x],[-dy,y+2],[dy,height+2-y]]) {
      if (p<0) lo=Math.max(lo,q/p);
      else if (p>0) hi=Math.min(hi,q/p);
      else if (q<0) {lo=1;hi=0;break;}
    }
    if (lo>hi) {last=undefined;continue;}
    const start=xy(x+lo*dx,y+lo*dy), end=xy(x+hi*dx,y+hi*dy);
    if (start!==last) parts.push('M',start);
    if (start!==end) parts.push('L',end);
    last=end;
  }
  return parts.join('');
}

function renderProjectedPath(geom, projection, width, height) {
  if (!geom) return { d: '', area: 0, centroid: [NaN, NaN], containsPoint: () => false };
  const fmt = (n) => n.toFixed(1);
  const projectCoords = (coords) => {
    const out = [];
    for (let i = 0; i < coords.length; i += 1) {
      if (i > 0 && Math.abs(coords[i][0] - coords[i - 1][0]) > 180) continue;
      out.push(projection(coords[i]));
    }
    return out;
  };
  if (geom.type === 'LineString') {
    const pts = projectCoords(geom.coordinates || []);
    if (pts.length < 2 || !intersectsViewport(pts, width, height)) {
      return { d: '', area: 0, centroid: [NaN, NaN], containsPoint: () => false };
    }
    const d = linePath(pts, width, height);
    return { d, area: 0, centroid: pts[Math.floor(pts.length / 2)], containsPoint: () => false };
  }
  if (geom.type === 'MultiLineString') {
    const parts = [];
    for (const line of geom.coordinates || []) {
      const pts = projectCoords(line);
      if (pts.length >= 2 && intersectsViewport(pts, width, height)) {
        parts.push(linePath(pts, width, height));
      }
    }
    return { d: parts.join(''), area: 0, centroid: [NaN, NaN], containsPoint: () => false };
  }
  const polygons = geom.type === 'Polygon'
    ? [geom.coordinates]
    : geom.type === 'MultiPolygon'
      ? geom.coordinates
      : [];
  const parts = [];
  let totalArea = 0;
  let largestArea = 0;
  let bestCentroid = [NaN, NaN];
  const projectedPolygons = [];
  for (const rings of polygons) {
    if (!rings || !rings.length) continue;
    const projRings = rings.map(coords => clipRing(projectCoords(coords), width, height)).filter(r => r.length >= 3);
    if (!projRings.length || !intersectsViewport(projRings[0], width, height)) continue;
    const outerArea = Math.abs(ringSignedArea(projRings[0]));
    if (outerArea < 0.25) continue;
    projectedPolygons.push(projRings);
    totalArea += outerArea;
    if (outerArea > largestArea) {
      largestArea = outerArea;
      bestCentroid = ringCentroid(projRings[0]);
    }
    for (const r of projRings) {
      parts.push('M' + r.map(([x, y]) => fmt(x) + ',' + fmt(y)).join('L') + 'Z');
    }
  }
  return {
    d: parts.join(''),
    area: totalArea,
    centroid: bestCentroid,
    containsPoint: (screenPt) => projectedPolygons.some((rings) => (
      pointInRing(screenPt, rings[0]) && !rings.slice(1).some((hole) => pointInRing(screenPt, hole))
    )),
  };
}

self.onmessage = async ({ data: { spec, urls, language, labels: strings } }) => {
  const esc = (s) =>
    String(s).replace(
      /[&<>"']/g,
      (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
    );
  const load = async (key) => {
    if (!Object.hasOwn(digests, key) || !urls[key]) throw Error('Missing offline map layer: '+key);
    const r = await fetch(urls[key], {credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer'});
    if (!r.ok) throw Error('Offline regional map layer unavailable: ' + key);
    const bytes = await r.arrayBuffer();
    const digest = await crypto.subtle.digest('SHA-256', bytes);
    if (Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('') !== digests[key])
      throw Error('Atlas layer integrity check failed: '+key);
    return JSON.parse(new TextDecoder().decode(bytes));
  };
  try {
    const { title, bounds } = spec;
    if (!Array.isArray(spec.places) || !spec.places.length || spec.places.length > 64) throw Error('Provide 1–64 places.');
    const places = spec.places.map((p) => (typeof p === 'string' ? { name: p } : p));
    if (places.some((p) => !p || typeof p.name !== 'string' || !p.name.trim())) throw Error('A map marker needs a name.');
    const street = spec.detail === 'street';
    if (spec.detail !== undefined && !street && spec.detail !== 'regional')
      throw Error('Unknown map detail. Use street or regional.');
    const needsCoordinates = places.some((place) => !place.coordinates);
    const gazetteer = needsCoordinates ? await load('places') : [];
    if (street) throw Error('Street detail requires a saved basemap.');
    const points = places.map((place) => {
      let xy = place.coordinates;
      if (!xy) {
        const match = (s) => s.toLowerCase() === (place.city || place.name).toLowerCase();
        let rows = gazetteer.filter(
          ([country, region, names]) =>
            names.some(match) &&
            (!place.country || country === place.country) &&
            (!place.region || region === place.region),
        );
        if (rows.length > 1) {
          const exact = rows.filter((r) => r[2].includes(place.name));
          if (exact.length === 1) rows = exact;
        }
        if (rows.length !== 1)
          throw Error(
            'Place lookup for "' +
              place.name +
              '" matched ' +
              rows.length +
              ' records. Specify country or region for cities. For sights and streets use detail:"street", city and the public stop names.',
          );
        xy = rows[0][3];
      }
      if (
        !Array.isArray(xy) ||
        xy.length !== 2 ||
        !xy.every(Number.isFinite) ||
        Math.abs(xy[0]) > 180 ||
        Math.abs(xy[1]) > 85
      )
        throw Error('Invalid longitude/latitude for ' + place.name);
      return { name: place.name, xy, osmId: street ? place.osmId : undefined, osmName: place.osmName, osmTag: place.osmTag };
    });
    const width = 720;
    const height = 480;
    const coordinates = points.map((p) => p.xy);
    let region = computeMultiPointBounds(coordinates);
    if (bounds !== undefined) {
      if (
        !Array.isArray(bounds) ||
        bounds.length !== 4 ||
        !bounds.every(Number.isFinite) ||
        Math.abs(bounds[0]) > 180 ||
        Math.abs(bounds[2]) > 180 ||
        bounds[1] < -85 ||
        bounds[3] > 85 ||
        bounds[3] <= bounds[1] ||
        bounds[0] === bounds[2]
      )
        throw Error('Invalid regional map bounds.');
      region = [bounds.slice(0, 2), bounds.slice(2)];
    }
    const [[west, south], [east, north]] = region;
    const dx = (east - west + 360) % 360;
    const midLon = ((west + dx / 2 + 540) % 360) - 180;
    const y0 = mercatorRawY(north);
    const y1 = mercatorRawY(south);
    const scale = Math.min(
      (width * (bounds ? 1 : street ? 0.77 : 0.46)) / Math.max(street ? 0.00012 : 0.013, dx * DEG2RAD),
      (height * (bounds ? 1 : street ? 0.72 : 0.41)) / Math.max(street ? 0.00008 : 0.009, y1 - y0),
    );
    const projection = createMercatorProjection(
      midLon,
      scale,
      width / 2,
      height / 2 - ((y0 + y1) * scale) / 2,
    );
    const languageKey = /^zh-(?:TW|HK|Hant)/i.test(language)
      ? 'name_zht'
      : /^zh/i.test(language)
        ? 'name_zh'
        : 'name';
    const terrainLabels = [];
    async function layer(key) {
      const data = await load(key);
      const collection = data.type === 'Topology' ? decodeTopoJson(data, data.objects.features) : data;
      const features = collection.features || [{ type: 'Feature', geometry: collection, properties: {} }];
      const paths = [];
      for (const f of features) {
        if (!f.geometry) continue;
        const labelOnly = key === 'provinces' || key === 'seas';
        const rendered = renderProjectedPath(f.geometry, projection, width, height);
        if (!rendered.d) continue;
        if (!labelOnly) paths.push(rendered.d);
        if (!labelOnly && key !== 'lakes') continue;
        const name = f.properties?.[languageKey] || f.properties?.name;
        if (!name || rendered.area < (key === 'lakes' ? 320 : 3500) || !rendered.centroid.every(Number.isFinite)) continue;
        if (!rendered.containsPoint(rendered.centroid)) continue;
        terrainLabels.push({ name, pos: rendered.centroid, area: rendered.area, kind: key });
      }
      return paths.join('');
    }
    const [land, lakes, rivers, borders] = await Promise.all(
      ['land', 'lakes', 'rivers', 'borders', 'provinces', 'seas'].map(layer),
    );
    if (!street && !land) throw Error('No land intersects this regional map. Check the extent or use ocean geometry.');
    const labels = [];
    const markers = points
      .map(({ name, xy, osmId, osmName, osmTag }, index) => {
        const [x, y] = projection(xy);
        if (x < 0 || x > width || y < 0 || y > height) throw Error('The requested bounds exclude ' + name);
        const w = Math.min(width / 2, Array.from(name).length * 11 + 8);
        const offsets = [
          [11, -9],
          [11, 20],
          [-w - 11, -9],
          [-w - 11, 20],
          [11, -27],
          [-w - 11, 37],
        ];
        const candidates = offsets.map(([ox, oy]) => ({
          x: Math.max(4, Math.min(width - w - 4, x + ox)),
          y: Math.max(20, Math.min(height - 6, y + oy)),
          w,
        }));
        const label =
          candidates.find(
            (p) => !labels.some((q) => Math.abs(p.y - q.y) < 20 && p.x < q.x + q.w && q.x < p.x + w),
          ) || candidates[0];
        labels.push(label);
        return (
          '<g data-visual-marker="" data-map-stop="' + index + '" data-longitude="' + xy[0] +
          '" data-latitude="' + xy[1] + '"' + (osmId ? ' data-osm-id="' + esc(osmId) + '"' : '') + '><title>' +
          esc(name) + '</title>' + (osmId && osmName ? '<desc>' + esc(osmName) + ' · ' + esc(osmTag) + '</desc>' : '') + '<circle cx="' +
          x.toFixed(1) +
          '" cy="' +
          y.toFixed(1) +
          '" r="5" stroke-width="2"/><text x="' +
          label.x.toFixed(1) +
          '" y="' +
          label.y.toFixed(1) +
          '" stroke-width="3" stroke-linejoin="round" paint-order="stroke" font-size="16" font-weight="600">' +
          esc(name) +
          '</text></g>'
        );
      })
      .join('');
    const textWidth = (name) => Array.from(name).reduce((w, c) => w + (c.codePointAt(0) > 127 ? 13 : 7), 0);
    const context = [];
    for (const f of terrainLabels.sort((a, b) => b.area - a.area || a.name.localeCompare(b.name))) {
      const w = textWidth(f.name);
      const [cx, cy] = f.pos;
      const label = { x: cx - w / 2, y: cy, w };
      if (
        context.length >= 13 ||
        label.x < 8 ||
        label.x + w > width - 8 ||
        cy < 24 ||
        cy > height - 34 ||
        (label.x + w > width - 60 && cy < 65) ||
        labels.some((q) => Math.abs(cy - q.y) < 21 && label.x < q.x + q.w + 6 && q.x < label.x + w + 6)
      )
        continue;
      labels.push(label);
      context.push(
        '<text data-map-context="' +
          f.kind +
          '" x="' +
          cx.toFixed(1) +
          '" y="' +
          cy.toFixed(1) +
          '" text-anchor="middle" font-size="12">' +
          esc(f.name) +
          '</text>',
      );
    }
    const kmPerPixel =
      haversineDistance(
        projection.invert([width / 2, height / 2]),
        projection.invert([width / 2 + 1, height / 2]),
      ) * 6371;
    const power = 10 ** Math.floor(Math.log10(kmPerPixel * 90));
    const distance = ([5, 2, 1].find((x) => x * power <= kmPerPixel * 90) || 1) * power;
    const bar = distance / kmPerPixel;
    const scaleLabel = distance >= 1 ? distance + ' ' + strings.km : Math.round(distance * 1000) + ' ' + strings.m;
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" data-visual-map="" data-visual-atlas-map="" role="img" aria-label="' +
      esc(title || points.map((p) => p.name).join(', ')) +
      '" viewBox="0 0 ' +
      width +
      ' ' +
      height +
      '"><rect width="100%" height="100%"/>' +
      '<path data-visual-region="" data-map-layer="land" d="' +
      land +
      '" stroke-width=".9"/>' +
      '<path data-map-layer="borders" d="' +
      borders +
      '" fill="none" opacity=".46" stroke-dasharray="2.5 3"/>' +
      '<path data-map-layer="lakes" d="' +
      lakes +
      '"/>' +
      '<path data-map-layer="rivers" d="' +
      rivers +
      '" fill="none" stroke-width=".85" opacity=".45"/>' +
      context.join('') +
      markers +
      '<g data-map-north="" text-anchor="middle" font-size="12"><text x="' +
      (width - 33) +
      '" y="34">' +
      esc(strings.north) +
      '</text><path d="M' +
      (width - 33) +
      ' 51v-12m-4 4 4-4 4 4" fill="none" stroke="currentColor"/></g>' +
      '<g transform="translate(24 ' +
      (height - 18) +
      ')" data-map-scale="" font-size="12"><path d="M0 -4v4h' +
      bar.toFixed(1) +
      'v-4" fill="none" stroke="currentColor"/><text y="-8">' +
      esc(scaleLabel) +
      '</text></g></svg>';
    self.postMessage({ svg });
  } catch (e) {
    self.postMessage({ issue: String(e.message || e) });
  }
};
