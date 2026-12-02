// API-023: respuestas de error mínimas que toda operación debe documentar.
//   500                 siempre (o `default`)
//   401 y 403           si la operación está protegida
//   404                 si la ruta tiene parámetros ({id})
//   400                 si recibe body o parámetros de query/ruta
const isProtected = (security) =>
  Array.isArray(security) && security.length > 0 && security.every((req) => req && Object.keys(req).length > 0);

export default function errorResponses(op, _opts, context) {
  if (!op || typeof op !== 'object') return [];
  const [, path, method] = context.path;
  const root = context.document?.data ?? {};
  const pathItem = root.paths?.[path] ?? {};
  const responses = op.responses ?? {};
  const has = (code) => Object.prototype.hasOwnProperty.call(responses, code);
  const params = [...(pathItem.parameters ?? []), ...(op.parameters ?? [])];
  const takesInput = Boolean(op.requestBody) || params.some((p) => p && (p.in === 'query' || p.in === 'path' || p.$ref));

  const required = [];
  if (!has('500') && !has('default')) required.push('500');
  if (op['x-public'] !== true && isProtected(op.security ?? root.security)) {
    if (!has('401')) required.push('401');
    if (!has('403')) required.push('403');
  }
  if (/\{[^}]+\}/.test(String(path)) && !has('404')) required.push('404');
  if (takesInput && !has('400')) required.push('400');

  return required.length
    ? [{ message: `${String(method).toUpperCase()} ${path}: faltan respuestas ${required.join(', ')}`, path: [...context.path, 'responses'] }]
    : [];
}
