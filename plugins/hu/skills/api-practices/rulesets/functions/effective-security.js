// API-022: cada operación debe quedar protegida por su propio `security` o por el global.
// Una operación pública debe declararlo explícitamente con `x-public: true` (p. ej. /health).
const METHODS = ['get', 'put', 'post', 'delete', 'patch', 'options', 'head', 'trace'];

const isProtected = (security) =>
  Array.isArray(security) && security.length > 0 && security.every((req) => req && Object.keys(req).length > 0);

export default function effectiveSecurity(root) {
  const results = [];
  if (!root || typeof root !== 'object' || !root.paths) return results;
  for (const [path, item] of Object.entries(root.paths)) {
    for (const method of METHODS) {
      const op = item?.[method];
      if (!op || op['x-public'] === true) continue;
      const effective = op.security ?? root.security;
      if (!isProtected(effective)) {
        results.push({
          message: `${method.toUpperCase()} ${path} no tiene seguridad efectiva (ni propia ni global). Si es pública a propósito, marcar x-public: true.`,
          path: ['paths', path, method],
        });
      }
    }
  }
  return results;
}
