// API-000 (interno, severidad hint): qué rutas usan cada component, siguiendo los $ref de forma transitiva.
// Spectral reporta una sola vez, en el component, las violaciones de un schema referenciado por varias
// rutas. lint-openapi.mjs usa este mapa para decidir si ese component es v2 (estricto) o v1 (baseline).
// Se ejecuta con `resolved: false` para ver los $ref sin resolver.
const LOCAL_REF = /^#\/components\/([^/]+)\/([^/]+)$/;
const decode = (s) => decodeURIComponent(s).replace(/~1/g, '/').replace(/~0/g, '~');

function collectRefs(node, out) {
  if (Array.isArray(node)) { for (const n of node) collectRefs(n, out); return out; }
  if (!node || typeof node !== 'object') return out;
  for (const [k, v] of Object.entries(node)) {
    if (k === '$ref' && typeof v === 'string') {
      const m = v.match(LOCAL_REF);
      if (m) out.add(`${m[1]}/${decode(m[2])}`);
    } else collectRefs(v, out);
  }
  return out;
}

export default function componentUsage(root) {
  if (!root || typeof root !== 'object' || !root.components) return [];
  const deps = new Map();
  for (const [type, group] of Object.entries(root.components)) {
    if (!group || typeof group !== 'object') continue;
    for (const [name, def] of Object.entries(group)) deps.set(`${type}/${name}`, collectRefs(def, new Set()));
  }
  const usage = new Map([...deps.keys()].map((k) => [k, new Set()]));
  for (const [route, item] of Object.entries(root.paths ?? {})) {
    const pending = [...collectRefs(item, new Set())];
    const seen = new Set();
    while (pending.length) {
      const c = pending.pop();
      if (seen.has(c)) continue;
      seen.add(c);
      usage.get(c)?.add(route);
      for (const d of deps.get(c) ?? []) pending.push(d);
    }
  }
  return [...usage.entries()].map(([key, routes]) => {
    const [type, ...name] = key.split('/');
    return { message: `USAGE ${JSON.stringify([...routes].sort())}`, path: ['components', type, name.join('/')] };
  });
}
