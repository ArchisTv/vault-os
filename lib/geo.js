'use strict';
// Turns GeoJSON borders into small SVG paths: project, fit to a width,
// simplify in screen pixels, round. Done once on the server and cached.

const A1 = 1.340264;
const A2 = -0.081106;
const A3 = 0.000893;
const A4 = 0.003796;
const M = Math.sqrt(3) / 2;
const RAD = Math.PI / 180;

// Equal Earth projection (Šavrič, Patterson, Jenny 2018): equal-area, pleasant shapes.
function equalEarth([lon, lat]) {
  const l = lon * RAD;
  const t = Math.asin(M * Math.sin(lat * RAD));
  const t2 = t * t;
  const t6 = t2 * t2 * t2;
  const x = (l * Math.cos(t)) / (M * (A1 + 3 * A2 * t2 + t6 * (7 * A3 + 9 * A4 * t2)));
  const y = t * (A1 + A2 * t2 + t6 * (A3 + A4 * t2));
  return [x, -y];
}

// For one small country: longitude shrunk by the cosine of its middle latitude.
const localProjection = (midLat) => ([lon, lat]) => [lon * Math.cos(midLat * RAD), -lat];

function polygonsOf(geometry) {
  if (!geometry) return [];
  if (geometry.type === 'Polygon') return [geometry.coordinates];
  if (geometry.type === 'MultiPolygon') return geometry.coordinates;
  return [];
}

function ringArea(r) {
  let a = 0;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) a += (r[j][0] + r[i][0]) * (r[j][1] - r[i][1]);
  return a / 2;
}

function ringCentroid(r) {
  let x = 0;
  let y = 0;
  let a = 0;
  for (let i = 0, j = r.length - 1; i < r.length; j = i++) {
    const f = r[j][0] * r[i][1] - r[i][0] * r[j][1];
    x += (r[j][0] + r[i][0]) * f;
    y += (r[j][1] + r[i][1]) * f;
    a += f;
  }
  if (!a) return r[0];
  return [x / (3 * a), y / (3 * a)];
}

// Douglas–Peucker, iterative so large rings can't overflow the stack.
function simplify(pts, tol) {
  if (pts.length <= 4) return pts;
  const keep = new Uint8Array(pts.length);
  keep[0] = 1;
  keep[pts.length - 1] = 1;
  const t2 = tol * tol;
  const stack = [[0, pts.length - 1]];
  while (stack.length) {
    const [a, b] = stack.pop();
    const [ax, ay] = pts[a];
    const [bx, by] = pts[b];
    const dx = bx - ax;
    const dy = by - ay;
    const len2 = dx * dx + dy * dy;
    let max = 0;
    let idx = -1;
    for (let i = a + 1; i < b; i++) {
      const [px, py] = pts[i];
      let t = len2 ? ((px - ax) * dx + (py - ay) * dy) / len2 : 0;
      t = Math.max(0, Math.min(1, t));
      const ex = px - (ax + t * dx);
      const ey = py - (ay + t * dy);
      const d2 = ex * ex + ey * ey;
      if (d2 > max) { max = d2; idx = i; }
    }
    if (max > t2 && idx > 0) {
      keep[idx] = 1;
      stack.push([a, idx], [idx, b]);
    }
  }
  return pts.filter((_, i) => keep[i]);
}

const r1 = (n) => Math.round(n * 10) / 10;

function ringPath(r) {
  let d = `M${r1(r[0][0])},${r1(r[0][1])}`;
  for (let i = 1; i < r.length; i++) d += `L${r1(r[i][0])},${r1(r[i][1])}`;
  return `${d}Z`;
}

// features: [{ id, geometry, ...extra }] → { width, height, items: [{ id, path, box, lab, tiny, ...extra }] }
function toSvg(features, { project, width = 1000, tol = 0.4, minArea = 0.6, pad = 4 }) {
  const projected = features.map((f) => ({
    ...f,
    polys: polygonsOf(f.geometry).map((poly) => poly.map((ring) => ring.map(project))),
  }));
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const f of projected) {
    for (const poly of f.polys) {
      for (const [x, y] of poly[0]) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        if (y > y1) y1 = y;
      }
    }
  }
  const k = (width - pad * 2) / (x1 - x0);
  const height = Math.ceil((y1 - y0) * k + pad * 2);
  const fit = ([x, y]) => [(x - x0) * k + pad, (y - y0) * k + pad];

  const items = projected.map(({ geometry, polys, ...rest }) => {
    let best = null;
    let bestArea = 0;
    let parts = [];
    const box = [Infinity, Infinity, -Infinity, -Infinity];
    for (const poly of polys) {
      const rings = poly.map((ring) => simplify(ring.map(fit), tol)).filter((ring) => ring.length >= 4);
      if (!rings.length) continue;
      const area = Math.abs(ringArea(rings[0]));
      if (area > bestArea) { bestArea = area; best = rings[0]; }
      parts.push({ rings, area });
      for (const [x, y] of rings[0]) {
        box[0] = Math.min(box[0], x); box[1] = Math.min(box[1], y);
        box[2] = Math.max(box[2], x); box[3] = Math.max(box[3], y);
      }
    }
    // Drop specks, but never the main shape: small countries must stay on the map.
    parts = parts.filter((p) => p.area >= minArea || p.rings[0] === best);
    const path = parts.map((p) => p.rings.map(ringPath).join('')).join('');
    const lab = best ? ringCentroid(best).map(r1) : null;
    const tiny = box[2] - box[0] < 3 && box[3] - box[1] < 3;
    return { ...rest, path, box: box.map(r1), lab, tiny };
  }).filter((it) => it.path);

  return { width, height, items };
}

module.exports = { equalEarth, localProjection, toSvg, polygonsOf };
