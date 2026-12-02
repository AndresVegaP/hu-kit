// Guardia de push del kit HU. La usa el hook preToolUse (despachador.mjs) antes de cada herramienta del agente.
//
// Si el agente intenta `git push`, solo se permite cuando un gate FULL (/hu:gate full) terminó en verde y
// verificó exactamente el contenido que se empuja: la huella de contenido del commit (gate.mjs --fingerprint
// --rev) debe ser igual a la del reporte. Un gate fast no alcanza: no corre cobertura, e2e, semgrep ni
// gitleaks. Da lo mismo si el gate corrió antes o después del commit; lo que se cambie y se commitee después
// del gate bloquea el push. Lo que quede sin commitear no se empuja y no cuenta.
//
// Además, el gate más reciente sobre ese mismo contenido tiene que estar en verde: uno viejo en verde no tapa
// uno nuevo en rojo. Se miran el reporte de la carpeta de la HU, el del hook agentStop (gate-agent-stop.json)
// y el general de .ai/; la fecha es la del reporte (finishedAt, fecha, generatedAt o startedAt) o, si no la
// tiene, la del archivo. Con la misma fecha, decide el que no está en verde.
//
// Se reconoce `git push` también después de una asignación de PowerShell (`$out = git push … 2>&1`), dentro de
// `bash -c`, `cmd /c` o `pwsh -Command` (con o sin comillas) y en el input de write_powershell o write_bash.
//
// Además, en los repos del kit:
// - nunca a main, master, develop ni release/* (se trabaja en feature/<id>_... y se abre un PR);
// - nunca un push masivo (--all, --mirror, --tags...), un borrado de ramas remotas ni varias ramas a la vez;
// - nunca herramientas que escriben directo en GitHub (push_files, create_or_update_file, delete_file).
//
// Un repo es "del kit" si tiene perfil (.ai/repo-profile.json o el propuesto) o si la rama sigue la
// convención feature/<id>_... o dummy/<id>_... En cualquier otro repo la guardia no interviene.
//
// No es una barrera contra un agente que quiera esquivarla (un alias de git, un script propio): es la red
// del caso normal. El pipeline sigue siendo la barrera real, y el dev siempre puede hacer push a mano.
// Ante un error interno, la guardia bloquea el push (no lo deja pasar a ciegas).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const SCRIPTS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GATE = path.join(SCRIPTS, 'gate.mjs');
const REPO = path.join(SCRIPTS, 'repo.mjs');

export const RAMA_HU = /^(?:feature|dummy)\/(\d+)_/i;
export const RAMA_PROTEGIDA = /^(?:main|master|develop|release(?:\/.*)?)$/i;
// Para empujar hace falta un gate full: el fast no corre cobertura, e2e, semgrep ni gitleaks.
const MODO_PUSH = 'full';
const MCP_ESCRITURA = /(?:^|[_.\-/])(?:push_files|create_or_update_file|delete_file)$/i;
const CLAVES_COMANDO = ['command', 'cmd', 'commandLine', 'script'];
const SHELLS = /terminal|shell|bash|powershell|pwsh|cmd|exec|run/i;
// Envoltorios y palabras clave de bash que pueden ir antes del comando (`if git push; then …`).
const ENVOLTORIOS = new Set(['env', 'sudo', 'command', 'nohup', 'time', 'exec', 'noglob', 'if', 'then', 'else', 'elif', 'do', 'while', 'until', '!']);
const CAMBIO_DIR = new Set(['cd', 'chdir', 'pushd', 'push-location', 'set-location', 'sl']);
const SHELL_EXE = /^(?:bash|sh|zsh|dash|pwsh|powershell|cmd|iex|invoke-expression)(?:\.exe)?$/i;
// La opción tras la que un shell recibe el comando: cmd /c, bash -c, pwsh -Command.
const FLAG_SHELL = /^(?:\/c|\/k|-c|-command|-commandwithargs)$/i;
// Asignación de PowerShell antes del comando: `$out = git push`, `[string]$r = …`, `$out=git push`.
const VARIABLE_PS = /^(?:\[[^\]]*\])*\$[\w:]+$/;
const ASIGNACION = /^[+\-*/]?=$/;
const VARIABLE_PEGADA = /^(?:\[[^\]]*\])*\$[\w:]+[+\-*/]?=(.*)$/;
const MAX_PROFUNDIDAD = 3;
// Reporte del hook agentStop (build y tests): cuenta para saber cuál es el gate más reciente.
const REPORTE_AGENT_STOP = 'gate-agent-stop.json';
const CAMPOS_FECHA = ['finishedAt', 'fecha', 'generatedAt', 'startedAt'];
const MASIVOS = new Set(['--all', '--branches', '--mirror', '--tags', '--follow-tags', '--prune']);
const CON_VALOR = new Set(['-o', '--push-option', '--receive-pack', '--exec', '--repo']);
const GIT_CON_VALOR = new Set(['-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--super-prefix', '--exec-path']);
const REDIRECCION = /^(?:\d|\*)?>>?(?:&\d)?$|^<$/;
const REDIRECCION_PEGADA = /^(?:\d|\*)?>>?\S|^<\S/;
const MAX_ARCHIVOS = 10;
const TIMEOUT_MS = 20_000;

const PIE = 'Si de todos modos hay que empujar, que lo haga el dev a mano.';
const denegar = (motivo) => ({ permissionDecision: 'deny', permissionDecisionReason: `[Kit HU] Push bloqueado: ${motivo} ${PIE}` });

// ───────────────────────────── lectura del comando ─────────────────────────────

function parsear(args) {
  if (typeof args !== 'string') return args;
  try { return JSON.parse(args); } catch { return args; }
}

// Textos de comando de la llamada: el campo `command` (o similar) de los argumentos. El contenido de un
// archivo que el agente escribe no cuenta: un README que dice "git push" no es un push.
// En las herramientas de terminal también cuenta `input`: lo que write_powershell y write_bash de la Copilot
// CLI escriben en una sesión abierta.
export function comandosDe(payload) {
  const nombre = String(payload?.toolName ?? payload?.tool_name ?? '');
  const args = parsear(payload?.toolArgs ?? payload?.tool_input);
  const esShell = SHELLS.test(nombre);
  if (typeof args === 'string') return esShell ? [args] : [];
  if (!args || typeof args !== 'object') return [];
  const claves = esShell ? [...CLAVES_COMANDO, 'input'] : CLAVES_COMANDO;
  return claves.map((k) => args[k]).filter((v) => typeof v === 'string' && v.trim());
}

// Segmentos (separados por ; | & y saltos de línea) y palabras de un comando de bash o PowerShell, con
// comillas simples y dobles. Es una aproximación: alcanza para reconocer `git ... push ...`.
export function segmentos(comando) {
  const segs = [];
  let palabras = [];
  let actual = '';
  let hay = false;
  let citada = false;
  let comilla = null;
  const cerrarPalabra = () => {
    if (hay) palabras.push({ texto: actual, citada });
    actual = ''; hay = false; citada = false;
  };
  const cerrarSegmento = () => {
    cerrarPalabra();
    if (palabras.length) segs.push(palabras);
    palabras = [];
  };
  for (let i = 0; i < comando.length; i++) {
    const c = comando[i];
    if (comilla) {
      if (c === comilla) { comilla = null; continue; }
      if (comilla === '"' && (c === '\\' || c === '`') && comando[i + 1] === '"') { actual += comando[++i]; continue; }
      actual += c;
      continue;
    }
    if (c === '"' || c === "'") { comilla = c; hay = true; citada = true; continue; }
    if (';|&\n\r(){}'.includes(c)) { cerrarSegmento(); continue; }
    if (/\s/.test(c)) { cerrarPalabra(); continue; }
    actual += c;
    hay = true;
  }
  cerrarSegmento();
  return segs;
}

const esGit = (palabra) => /^git(?:\.exe)?$/i.test(palabra.split(/[\\/]/).pop());

function expandirCasa(p) {
  return p === '~' || p.startsWith('~/') || p.startsWith('~\\') ? path.join(os.homedir(), p.slice(1)) : p;
}

// Índice del comando del segmento: salta envoltorios (env, sudo…), asignaciones de bash (X=1) y de
// PowerShell ($out = …, $out += …). Una asignación pegada (`$out=git`) deja el comando en `textos[k]`.
function indiceComando(textos) {
  let k = 0;
  while (k < textos.length) {
    const t = textos[k];
    if (ENVOLTORIOS.has(t.toLowerCase()) || /^\w+=/.test(t) || ASIGNACION.test(t)) { k++; continue; }
    if (VARIABLE_PS.test(t) && ASIGNACION.test(textos[k + 1] ?? '')) { k += 2; continue; }
    const pegada = t.match(VARIABLE_PEGADA);
    if (pegada) {
      if (!pegada[1]) { k++; continue; }
      textos[k] = pegada[1];
    }
    return k;
  }
  return k;
}

// Cada `git push` del comando: { args, dir } con la carpeta donde corre (por -C o un cd anterior).
export function detectarPushes(comando, cwd, profundidad = 0) {
  const pushes = [];
  let base = cwd;
  for (const seg of segmentos(comando)) {
    const textos = seg.map((w) => w.texto);
    const k = indiceComando(textos);
    if (k >= textos.length) continue;
    const primero = textos[k].toLowerCase();
    if (CAMBIO_DIR.has(primero)) {
      const destino = textos.slice(k + 1).find((t) => !t.startsWith('-'));
      if (destino && destino !== '-' && !destino.includes('$')) base = path.resolve(base, expandirCasa(destino));
      continue;
    }
    // `bash -c "git push"`, `powershell -Command "git push"`: se revisa el texto citado. Solo si el comando es
    // un shell: el mensaje de un commit que dice "git push" no es un push. Sin comillas (`cmd /c git push`),
    // se vuelve a analizar lo que sigue a /c, -c o -Command.
    if (SHELL_EXE.test(primero.split(/[\\/]/).pop())) {
      if (profundidad >= MAX_PROFUNDIDAD) continue;
      for (const w of seg.slice(k + 1)) {
        if (w.citada && /\bgit/i.test(w.texto) && /\bpush\b/.test(w.texto)) pushes.push(...detectarPushes(w.texto, base, profundidad + 1));
      }
      const resto = seg.slice(k + 1);
      const j = resto.findIndex((w) => !w.citada && FLAG_SHELL.test(w.texto));
      const tras = j >= 0 ? resto.slice(j + 1) : [];
      if (tras.some((w) => !w.citada)) {
        pushes.push(...detectarPushes(tras.map((w) => (w.citada ? `"${w.texto}"` : w.texto)).join(' '), base, profundidad + 1));
      }
      continue;
    }

    if (!esGit(textos[k])) continue;
    let dir = base;
    let i = k + 1;
    while (i < textos.length) {
      const t = textos[i];
      if (t === '-C') { dir = path.resolve(dir, expandirCasa(textos[i + 1] ?? '.')); i += 2; continue; }
      if (GIT_CON_VALOR.has(t)) { i += 2; continue; }
      if (t.startsWith('-')) { i++; continue; }
      break;
    }
    if (textos[i] !== 'push') continue;
    const args = [];
    for (let j = i + 1; j < textos.length; j++) {
      if (REDIRECCION.test(textos[j])) { j++; continue; }
      if (REDIRECCION_PEGADA.test(textos[j])) continue;
      args.push(textos[j]);
    }
    pushes.push({ args, dir });
  }
  return pushes;
}

// Opciones y refspecs de `git push`.
export function analizarArgs(args) {
  const r = { dryRun: false, masivo: null, borrado: false, posicionales: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') { r.posicionales.push(...args.slice(i + 1)); break; }
    if (a === '--dry-run') { r.dryRun = true; continue; }
    if (a === '--delete') { r.borrado = true; continue; }
    if (MASIVOS.has(a.split('=')[0])) { r.masivo = a; continue; }
    if (CON_VALOR.has(a)) { i++; continue; }
    if (a.startsWith('-')) {
      // Opciones cortas agrupadas (-uf): -n es --dry-run y -d es --delete.
      if (/^-[A-Za-z]+$/.test(a)) {
        if (a.includes('n')) r.dryRun = true;
        if (a.includes('d')) r.borrado = true;
      }
      continue;
    }
    r.posicionales.push(a);
  }
  r.remoto = r.posicionales[0] ?? null;
  r.refspecs = r.posicionales.slice(1);
  return r;
}

// ───────────────────────────── git y archivos ─────────────────────────────

function git(dir, args) {
  const r = spawnSync('git', ['-C', dir, '-c', 'core.quotepath=false', '--no-optional-locks', ...args], {
    encoding: 'utf8', windowsHide: true, timeout: TIMEOUT_MS,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0', LC_ALL: 'C' },
  });
  return { ok: !r.error && r.status === 0, out: String(r.stdout ?? '').trim(), err: r.error?.message ?? String(r.stderr ?? '').trim() };
}

function nodeJson(script, args, cwd) {
  const r = spawnSync(process.execPath, [script, ...args], { cwd, encoding: 'utf8', windowsHide: true, timeout: TIMEOUT_MS });
  try { return JSON.parse(r.stdout); } catch { return { error: r.error?.message ?? (String(r.stderr ?? '').trim() || `sin JSON (exit ${r.status})`) }; }
}

// Sin la marca de orden de bytes (BOM) que deja el Bloc de notas o PowerShell 5.1.
const sinBom = (t) => (t.charCodeAt(0) === 0xfeff ? t.slice(1) : t);

function leerJson(abs) {
  try { return JSON.parse(sinBom(fs.readFileSync(abs, 'utf8'))); } catch { return null; }
}

const existe = (abs) => { try { fs.accessSync(abs); return true; } catch { return false; } };
const esDir = (abs) => { try { return fs.statSync(abs).isDirectory(); } catch { return false; } };
const aRef = (s) => s.replace(/^refs\/heads\//, '');

const real = (p) => { try { return fs.realpathSync.native(path.resolve(p)); } catch { return path.resolve(p); } };

// Raíz del workspace del kit: la carpeta con .ai/repo-profile*.json más cercana, sin salir del repo git.
function raizKit(desde, top) {
  const tope = real(top);
  let dir = real(desde);
  for (;;) {
    for (const nombre of ['repo-profile.json', 'repo-profile.proposed.json']) {
      if (existe(path.join(dir, '.ai', nombre))) return { raiz: dir, perfil: path.join(dir, '.ai', nombre), confirmable: nombre === 'repo-profile.json' };
    }
    const arriba = path.dirname(dir);
    if (dir.toLowerCase() === tope.toLowerCase() || arriba === dir) return { raiz: tope, perfil: null, confirmable: false };
    dir = arriba;
  }
}

// ───────────────────────────── decisión ─────────────────────────────

// Qué se empuja: { commit, rama (local, si la hay), destino (rama remota) } o { error }.
function queSeEmpuja(dir, refspec) {
  if (refspec === undefined) {
    const rama = git(dir, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    const commit = git(dir, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
    if (!commit.ok) return { error: 'el repo no tiene commits.' };
    // @{push}: adónde iría un `git push` sin argumentos (respeta push.default y el upstream).
    const push = git(dir, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{push}']);
    const destino = push.ok && push.out.includes('/') ? push.out.slice(push.out.indexOf('/') + 1) : (rama.ok ? rama.out : null);
    return { commit: commit.out, rama: rama.ok ? rama.out : null, destino };
  }
  const spec = refspec.replace(/^\+/, '');
  const dos = spec.indexOf(':');
  const origen = dos >= 0 ? spec.slice(0, dos) : spec;
  let destino = dos >= 0 ? spec.slice(dos + 1) : null;
  const commit = git(dir, ['rev-parse', '--verify', '--quiet', `${origen}^{commit}`]);
  if (!commit.ok) return { error: `no pude resolver "${origen}" a un commit local.` };
  let rama = null;
  if (origen === 'HEAD' || origen === '@') {
    const r = git(dir, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
    rama = r.ok ? r.out : null;
  } else if (git(dir, ['show-ref', '--verify', '--quiet', `refs/heads/${aRef(origen)}`]).ok) {
    rama = aRef(origen);
  }
  destino ??= rama ?? aRef(origen);
  return { commit: commit.out, rama, destino: aRef(destino) };
}

function resumenFallas(reporte) {
  const malos = (reporte.steps ?? []).filter((s) => s.status === 'fail' || s.status === 'error');
  if (!malos.length) return reporte.error ? ` (${reporte.error})` : '';
  return ` (${malos.slice(0, 5).map((s) => `${s.id}${s.project ? ` de ${s.project}` : ''}: ${s.status}`).join('; ')})`;
}

function diferencias(raiz, arbolA, arbolB) {
  const d = git(raiz, ['diff-tree', '-r', '--name-status', '--no-renames', arbolA, arbolB]);
  if (!d.ok || !d.out) return '';
  const lineas = d.out.split('\n').map((l) => l.replace('\t', ' '));
  const extra = lineas.length > MAX_ARCHIVOS ? ` y ${lineas.length - MAX_ARCHIVOS} más` : '';
  return ` Diferencias entre lo verificado y lo que se empuja: ${lineas.slice(0, MAX_ARCHIVOS).join(', ')}${extra}.`;
}

const comandoGate = (hu) => `/hu:gate full${hu ? ` --hu ${hu}` : ''}`;

// Fecha del reporte (ms): la que trae el reporte o, si no la tiene, la del archivo.
function fechaDe(reporte, abs) {
  for (const k of CAMPOS_FECHA) {
    const v = reporte?.[k];
    const t = typeof v === 'number' ? v : typeof v === 'string' ? Date.parse(v) : NaN;
    if (Number.isFinite(t)) return t;
  }
  try { return fs.statSync(abs).mtimeMs; } catch { return 0; }
}

// Revisa un reporte del gate contra la huella del commit. null = sirve; si no, el motivo. `gate` es el
// comando que se sugiere: /hu:gate full --hu <id>.
function revisarReporte(reporte, rel, arbol, perfil, raiz, gate) {
  if (!reporte) return `el reporte ${rel} no es JSON válido; corre ${gate}.`;
  if (reporte.status !== 'pass') return `el último gate (${rel}) terminó en ${reporte.status}${resumenFallas(reporte)}. Repara y corre ${gate}.`;
  if (reporte.mode !== MODO_PUSH) {
    const modo = reporte.mode ? `corrió en modo ${reporte.mode}` : 'no dice en qué modo corrió';
    return `el gate (${rel}) ${modo}; para empujar hace falta el gate full en verde sobre el commit (cobertura, e2e, semgrep y gitleaks): corre ${gate}.`;
  }
  if (reporte.partial) return `el último gate (${rel}) fue parcial (--only); córrelo completo: corre ${gate}.`;
  const todos = (perfil?.projects ?? []).map((p) => p.name);
  const faltan = todos.filter((n) => !(reporte.projects ?? []).includes(n));
  if (faltan.length) return `el último gate (${rel}) no verificó ${faltan.join(', ')} (se corrió con --project); córrelo sobre todo el workspace: corre ${gate}.`;
  // Sin tests en verde no hay push, aunque el reporte diga pass (un gate anterior a la 0.3.1 dejaba el
  // paso test en skipped cuando el perfil no tenía commands.test).
  // Se cuenta por nombre: si dos proyectos se llaman igual, cada uno necesita su propio test en pass.
  const proyectos = reporte.projects ?? [];
  const sinTests = [];
  for (const n of new Set(proyectos)) {
    const tests = (reporte.steps ?? []).filter((s) => s.id === 'test' && s.project === n);
    const malo = tests.find((s) => s.status !== 'pass');
    if (malo) sinTests.push([n, malo]);
    else if (tests.length < proyectos.filter((x) => x === n).length) sinTests.push([n, null]);
  }
  if (sinTests.length) {
    const detalle = sinTests.map(([n, s]) => `${n}: ${s ? `${s.status}${s.reason ? `, ${s.reason}` : ''}` : 'sin paso test'}`).join('; ');
    return `el último gate (${rel}) no corrió en verde los tests de todos los proyectos (${detalle}). Sin tests no hay push: agrega commands.test al perfil con /hu:repo-preparar y corre ${gate}.`;
  }
  if (!reporte.tree) return `el reporte ${rel} no tiene la huella de contenido${reporte.treeError ? ` (${reporte.treeError})` : ' (es de un gate anterior a la versión 0.3 del plugin)'}; corre ${gate}.`;
  if (reporte.tree !== arbol) {
    return `el gate (${rel}) verificó un contenido distinto del commit que se empuja.${diferencias(raiz, reporte.tree, arbol)} Commitea exactamente lo que verificó el gate, o corre ${gate} sobre el último commit, y empuja de nuevo.`;
  }
  return null;
}

// Decide un `git push` ya detectado. Devuelve {} (no opina) o una denegación.
function decidirUnPush(push, cwd) {
  const a = analizarArgs(push.args);
  if (a.dryRun) return {};
  const dir = esDir(push.dir) ? push.dir : cwd;
  const top = git(dir, ['rev-parse', '--show-toplevel']);
  if (!top.ok) return {}; // fuera de un repo git: el push fallará solo.
  const { raiz, perfil: perfilAbs, confirmable } = raizKit(dir, top.out);

  const objetivo = queSeEmpuja(dir, a.refspecs[0]);
  const ramaActual = git(dir, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  const rama = objetivo.rama ?? (ramaActual.ok ? ramaActual.out : null);
  const hu = rama?.match(RAMA_HU)?.[1] ?? null;
  if (!perfilAbs && !hu) return {}; // repo fuera del kit

  if (a.masivo) return denegar(`\`git push ${a.masivo}\` empuja varias ramas o tags de una vez; el agente empuja solo su rama de la HU.`);
  if (a.borrado || a.refspecs.some((s) => s.replace(/^\+/, '').startsWith(':'))) return denegar('borrar ramas remotas no lo hace el agente.');
  if (a.refspecs.some((s) => s.includes('*'))) return denegar('un refspec con comodín empuja varias ramas de una vez.');
  if (a.refspecs.length > 1) return denegar('empuja una sola rama por vez (la de la HU).');
  if (objetivo.error) return denegar(objetivo.error);
  for (const r of [objetivo.destino, objetivo.rama].filter(Boolean)) {
    if (RAMA_PROTEGIDA.test(r)) return denegar(`el agente no empuja a ${r}. Trabaja en feature/<id>_<Nombre> (o dummy/<id>_<Nombre>) y abre un PR hacia develop.`);
  }

  if (!perfilAbs || !confirmable) {
    return denegar(`el repo no tiene un perfil confirmado por un humano (.ai/repo-profile.json). Corre /hu:repo-preparar, que el dev lo confirme, y después ${comandoGate(hu)}.`);
  }
  const perfil = leerJson(perfilAbs);
  if (perfil?.confirmed !== true) return denegar('el perfil .ai/repo-profile.json no está confirmado (confirmed=false). Lo confirma el dev con /hu:repo-preparar.');

  // Reportes candidatos: el de la carpeta de la HU (si la rama tiene id) y el general de .ai/. El del hook
  // agentStop (build y tests) no sirve para empujar, pero cuenta para saber cuál es el gate más reciente.
  const gate = comandoGate(hu);
  const candidatos = [];
  const delHook = [];
  if (hu) {
    const r = nodeJson(REPO, ['hu-dir', hu, '--root', raiz, '--profile', perfilAbs], raiz);
    if (r?.status === 'existing' && r.aiDir) {
      candidatos.push(path.resolve(raiz, r.aiDir, 'gate-report.json'));
      delHook.push(path.resolve(raiz, r.aiDir, REPORTE_AGENT_STOP));
    }
  }
  candidatos.push(path.join(raiz, '.ai', 'gate-report.json'));
  const existentes = candidatos.filter(existe);
  if (!existentes.length) return denegar(`no hay reporte del gate en este repo: corre ${gate} antes del push.`);

  const huella = nodeJson(GATE, ['--fingerprint', '--rev', objetivo.commit, '--root', raiz, '--profile', perfilAbs], raiz);
  if (!huella?.tree) return denegar(`no pude calcular la huella del commit que se empuja: ${huella?.error ?? 'gate.mjs no respondió'}.`);

  const reportes = [...existentes, ...delHook.filter(existe)].map((abs) => {
    const reporte = leerJson(abs);
    return { abs, rel: path.relative(raiz, abs).split(path.sep).join('/'), reporte, fecha: fechaDe(reporte, abs), hook: delHook.includes(abs) };
  });
  // Del más nuevo al más viejo; con la misma fecha, primero el que no está en verde.
  reportes.sort((a, b) => b.fecha - a.fecha || Number(a.reporte?.status === 'pass') - Number(b.reporte?.status === 'pass'));
  const sobreArbol = reportes.filter((r) => r.reporte?.tree && r.reporte.tree === huella.tree);
  const ultimo = sobreArbol[0];
  if (ultimo && ultimo.reporte.status !== 'pass') {
    return denegar(`el gate más reciente sobre este contenido (${ultimo.rel}) terminó en ${ultimo.reporte.status}${resumenFallas(ultimo.reporte)}; uno anterior en verde no lo tapa. Repara y corre ${gate}.`);
  }
  let motivo = null;
  for (const r of [...sobreArbol, ...reportes.filter((x) => !sobreArbol.includes(x))]) {
    if (r.hook) continue;
    const m = revisarReporte(r.reporte, r.rel, huella.tree, perfil, raiz, gate);
    if (!m) return {};
    motivo ??= m;
  }
  return denegar(motivo ?? `no hay un reporte del gate full sobre este commit: corre ${gate}.`);
}

// Herramientas de un servidor MCP de GitHub que escriben directo en el remoto, sin pasar por git push.
function decidirMcp(nombre, cwd) {
  if (!MCP_ESCRITURA.test(nombre)) return null;
  const top = git(cwd, ['rev-parse', '--show-toplevel']);
  if (!top.ok) return null;
  const { perfil } = raizKit(cwd, top.out);
  const rama = git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD']);
  if (!perfil && !(rama.ok && RAMA_HU.test(rama.out))) return null;
  return denegar(`\`${nombre}\` escribe directo en GitHub sin pasar por el gate. En el kit, los cambios llegan con git push desde la rama de la HU, después de /hu:gate full.`);
}

// Punto de entrada para el hook preToolUse. {} = no opina; si no, la denegación.
export function decidirPush(payload, cwd) {
  try {
    const nombre = String(payload?.toolName ?? payload?.tool_name ?? '');
    const mcp = decidirMcp(nombre, cwd);
    if (mcp) return mcp;
    for (const comando of comandosDe(payload)) {
      for (const push of detectarPushes(comando, cwd)) {
        const d = decidirUnPush(push, cwd);
        if (d.permissionDecision) return d;
      }
    }
    return {};
  } catch (e) {
    return denegar(`la guardia de push falló (${e?.message ?? e}) y, por seguridad, no deja pasar el push.`);
  }
}
