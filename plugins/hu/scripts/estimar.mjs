#!/usr/bin/env node
// Estimación de una HU para el kit HU: story points → días hábiles y fecha de término con el horario del
// equipo. Sin LLM y sin dependencias (Node >= 26). La usan /hu:preanalisis y /hu:activar.
//
//   node <plugin>/scripts/estimar.mjs <sp> [--desde YYYY-MM-DD] [--hora HH:MM] [--config <archivo>]
//        → {sp, dias, horas, inicio, finEstimado, diaFin, supuestos}
//
// Reglas (de config/equipo.json; si falta el archivo o una clave, los valores del kit):
// - 1 SP = estimacion.diasPorStoryPoint días hábiles (1 por defecto).
// - Un día hábil es un día con horario (horario.dias.<día> no es null). Cada día hábil vale un día entero,
//   sea cual sea su largo: el viernes corto (09:00–14:00) cuenta como un día, igual que un lunes de
//   09:00–18:30. Por eso `horas` (las horas reales del horario que ocupa la HU) cambia según el día en que se
//   empieza. Si se empieza a mitad de un día, ese día vale la fracción de su horario que queda.
// - horario.almuerzo en null no descuenta nada; con {inicio, fin} se descuenta ese tramo de cada día.
// - No descuenta feriados, vacaciones ni reuniones.
//
// Inicio: sin --desde ni --hora, ahora (fecha y hora de esta máquina). Con --desde y sin --hora, el inicio
// del horario de ese día. Si el momento no es hábil (fin de semana o fuera de horario), el primer momento
// hábil siguiente. Las fechas van en hora local, sin zona horaria: "YYYY-MM-DDTHH:MM".
//
// Salida: JSON en stdout. Exit 0 ok · 1 uso · 2 configuración (horario inválido).

import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { ErrorFlujo, leerConfigEquipo, salidaDe, EQUIPO_POR_DEFECTO } from './rama.mjs';

// Índice de Date.getDay() → clave de horario.dias (se aceptan también con tilde).
const DIAS = ['domingo', 'lunes', 'martes', 'miercoles', 'jueves', 'viernes', 'sabado'];
const CON_TILDE = { miercoles: 'miércoles', sabado: 'sábado' };
const NOMBRE = { domingo: 'domingo', lunes: 'lunes', martes: 'martes', miercoles: 'miércoles', jueves: 'jueves', viernes: 'viernes', sabado: 'sábado' };
const HORA = /^([01]?\d|2[0-3]):([0-5]\d)$/;
const FECHA = /^(\d{4})-(\d{2})-(\d{2})$/;
const MAX_SP = 1000;
const MAX_DIAS_CALENDARIO = 20_000;
const EPSILON = 1e-9;

const USO = 'Uso: estimar.mjs <sp> [--desde YYYY-MM-DD] [--hora HH:MM] [--config <archivo>]';

// ───────────────────────────── utilidades ─────────────────────────────

const dos = (n) => String(n).padStart(2, '0');
const minutosDe = (hhmm) => { const m = HORA.exec(hhmm); return m ? Number(m[1]) * 60 + Number(m[2]) : null; };
const hhmm = (min) => `${dos(Math.floor(min / 60))}:${dos(min % 60)}`;
const fechaIso = (d) => `${d.getFullYear()}-${dos(d.getMonth() + 1)}-${dos(d.getDate())}`;
const redondear = (n, dec = 2) => Math.round(n * 10 ** dec) / 10 ** dec;
// Números con coma decimal, como se escriben en español: 9,5 h.
const num = (n) => String(redondear(n)).replace('.', ',');
const horasTexto = (min) => `${num(min / 60)} h`;

// ───────────────────────────── horario ─────────────────────────────

// Tramos de trabajo de cada día de la semana ([inicio, fin] en minutos), sin el almuerzo.
export function horarioSemanal(horario = EQUIPO_POR_DEFECTO.horario) {
  const dias = horario?.dias ?? EQUIPO_POR_DEFECTO.horario.dias;
  if (!dias || typeof dias !== 'object') throw new ErrorFlujo('configuracion', 'horario.dias debe ser un objeto con un horario por día (lunes, martes…).');
  let almuerzo = null;
  if (horario?.almuerzo != null) {
    const a = horario.almuerzo;
    const ini = minutosDe(a?.inicio);
    const fin = minutosDe(a?.fin);
    if (ini === null || fin === null || fin <= ini) {
      throw new ErrorFlujo('configuracion', `horario.almuerzo debe ser null o {"inicio": "HH:MM", "fin": "HH:MM"} con fin después de inicio (llegó ${JSON.stringify(a)}).`);
    }
    almuerzo = [ini, fin];
  }
  const semana = DIAS.map((clave) => {
    const d = clave in dias ? dias[clave] : dias[CON_TILDE[clave]];
    if (d == null) return null;
    const ini = minutosDe(d?.inicio);
    const fin = minutosDe(d?.fin);
    if (ini === null || fin === null || fin <= ini) {
      throw new ErrorFlujo('configuracion', `horario.dias.${clave} debe ser null o {"inicio": "HH:MM", "fin": "HH:MM"} con fin después de inicio (llegó ${JSON.stringify(d)}).`);
    }
    let tramos = [[ini, fin]];
    if (almuerzo) tramos = [[ini, Math.min(fin, almuerzo[0])], [Math.max(ini, almuerzo[1]), fin]].filter(([a, b]) => b > a);
    const total = tramos.reduce((s, [a, b]) => s + (b - a), 0);
    return total > 0 ? { clave, inicio: ini, fin, tramos, total } : null;
  });
  if (!semana.some(Boolean)) throw new ErrorFlujo('configuracion', 'horario.dias no tiene ningún día hábil: al menos un día debe tener {"inicio", "fin"}.');
  return { semana, almuerzo };
}

// Minutos hábiles de un día a partir del minuto `desde`.
const disponibles = (dia, desde) => dia.tramos.reduce((s, [a, b]) => s + Math.max(0, b - Math.max(a, desde)), 0);

// Minuto del día en que se completan `necesarios` minutos hábiles a partir de `desde`.
function minutoFinal(dia, desde, necesarios) {
  let resto = necesarios;
  let ultimo = desde;
  for (const [a, b] of dia.tramos) {
    const ini = Math.max(a, desde);
    if (b <= ini) continue;
    if (resto <= b - ini + EPSILON) return ini + resto;
    resto -= b - ini;
    ultimo = b;
  }
  return ultimo;
}

// Primer minuto hábil a partir de `desde` en ese día, o null si ya no queda.
function primerMinuto(dia, desde) {
  for (const [a, b] of dia.tramos) if (b > Math.max(a, desde)) return Math.max(a, desde);
  return null;
}

// ───────────────────────────── estimación ─────────────────────────────

// Estimación pura: `desde` es un Date con la fecha (hora 00:00 local) y `minuto` el minuto del día (null = el
// inicio del horario de ese día).
export function estimar(sp, { desde, minuto = null, config = EQUIPO_POR_DEFECTO, ahora = false } = {}) {
  const diasPorSp = config?.estimacion?.diasPorStoryPoint ?? EQUIPO_POR_DEFECTO.estimacion.diasPorStoryPoint;
  if (typeof diasPorSp !== 'number' || !Number.isFinite(diasPorSp) || diasPorSp <= 0) {
    throw new ErrorFlujo('configuracion', `estimacion.diasPorStoryPoint debe ser un número mayor que 0 (llegó ${JSON.stringify(diasPorSp)}).`);
  }
  const { semana, almuerzo } = horarioSemanal(config?.horario);
  const dias = redondear(sp * diasPorSp, 4);

  const cursor = new Date(desde.getFullYear(), desde.getMonth(), desde.getDate());
  let m = minuto ?? 0;
  let unidades = dias;
  let minutos = 0;
  let inicio = null;
  let fin = null;
  for (let i = 0; i < MAX_DIAS_CALENDARIO && !fin; i++) {
    const dia = semana[cursor.getDay()];
    const libres = dia ? disponibles(dia, m) : 0;
    if (dia && libres > 0) {
      inicio ??= { fecha: new Date(cursor), minuto: primerMinuto(dia, m) };
      const fraccion = libres / dia.total;
      if (unidades <= fraccion + EPSILON) {
        const necesarios = unidades * dia.total;
        minutos += necesarios;
        fin = { fecha: new Date(cursor), minuto: Math.round(minutoFinal(dia, m, necesarios)), dia };
      } else {
        unidades -= fraccion;
        minutos += libres;
      }
    }
    cursor.setDate(cursor.getDate() + 1);
    m = 0;
  }
  if (!fin) throw new ErrorFlujo('uso', `La estimación no termina en ${MAX_DIAS_CALENDARIO} días de calendario: revisa los story points.`);

  const supuestos = [`1 SP = ${num(diasPorSp)} ${diasPorSp === 1 ? 'día hábil' : 'días hábiles'} (estimacion.diasPorStoryPoint).`];
  const habiles = semana.filter(Boolean);
  const largos = new Set(habiles.map((d) => d.total));
  if (largos.size > 1) {
    const mayor = Math.max(...largos);
    const cortos = habiles.filter((d) => d.total < mayor).map((d) => `el ${NOMBRE[d.clave]} (${hhmm(d.inicio)}–${hhmm(d.fin)}, ${horasTexto(d.total)})`);
    const largo = habiles.find((d) => d.total === mayor);
    const lista = cortos.length > 1 ? `${cortos.slice(0, -1).join(', ')} y ${cortos.at(-1)}` : cortos[0];
    supuestos.push(`Cada día hábil cuenta entero, sea cual sea su largo: ${lista} ${cortos.length > 1 ? 'valen' : 'vale'} lo mismo que un ${NOMBRE[largo.clave]} (${horasTexto(largo.total)}). Falta que el equipo decida cuánto vale un día corto; las horas reales van en "horas".`);
  }
  supuestos.push(almuerzo ? `Se descuenta el almuerzo de ${hhmm(almuerzo[0])} a ${hhmm(almuerzo[1])}.` : 'No se descuenta el almuerzo (horario.almuerzo en null).');
  supuestos.push('No descuenta feriados, vacaciones ni reuniones.');
  const iniIso = `${fechaIso(inicio.fecha)}T${hhmm(inicio.minuto)}`;
  const pedido = minuto === null ? fechaIso(desde) : `${fechaIso(desde)}T${hhmm(minuto)}`;
  if (ahora) supuestos.push(`Empieza ahora (${pedido}, hora de esta máquina)${iniIso !== pedido ? `; el primer momento hábil es ${NOMBRE[DIAS[inicio.fecha.getDay()]]} ${iniIso}` : ''}.`);
  else if (minuto !== null ? iniIso !== pedido : fechaIso(inicio.fecha) !== fechaIso(desde)) {
    supuestos.push(`${pedido} no es hábil: empieza el ${NOMBRE[DIAS[inicio.fecha.getDay()]]} ${iniIso}, el primer momento hábil siguiente.`);
  }
  if (config?.origen === 'por-defecto') supuestos.push('Usa el horario por defecto del kit: no se encontró config/equipo.json.');

  return {
    sp,
    dias,
    horas: redondear(minutos / 60),
    inicio: iniIso,
    finEstimado: `${fechaIso(fin.fecha)}T${hhmm(fin.minuto)}`,
    diaFin: NOMBRE[DIAS[fin.fecha.getDay()]],
    supuestos,
  };
}

// ───────────────────────────── main ─────────────────────────────

function leerSp(texto) {
  const t = String(texto ?? '').trim().replace(',', '.');
  const n = /^\d+(?:\.\d+)?$/.test(t) ? Number(t) : Number.NaN;
  if (!Number.isFinite(n) || n <= 0 || n > MAX_SP) throw new ErrorFlujo('uso', `Los story points deben ser un número mayor que 0 y hasta ${MAX_SP} (llegó ${JSON.stringify(texto ?? null)}). ${USO}`);
  return n;
}

function leerFecha(texto) {
  const m = FECHA.exec(String(texto));
  const d = m ? new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : null;
  if (!d || fechaIso(d) !== texto) throw new ErrorFlujo('uso', `--desde debe ser una fecha YYYY-MM-DD válida (llegó ${JSON.stringify(texto)}).`);
  return d;
}

function parsear(argv) {
  const posicionales = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (!a.startsWith('--')) { posicionales.push(a); continue; }
    const clave = a.slice(2);
    if (!['desde', 'hora', 'config'].includes(clave)) throw new ErrorFlujo('uso', `Argumento desconocido: ${a}. ${USO}`);
    const valor = argv[i + 1];
    if (valor === undefined || valor.startsWith('--')) throw new ErrorFlujo('uso', `Falta el valor de ${a}. ${USO}`);
    flags[clave] = valor;
    i++;
  }
  return { posicionales, flags };
}

function emitir(obj, codigo = 0) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
  process.exitCode = codigo;
  return obj;
}

export function main(argv, reloj = new Date()) {
  try {
    const { posicionales, flags } = parsear(argv);
    if (posicionales.length !== 1) throw new ErrorFlujo('uso', USO);
    const sp = leerSp(posicionales[0]);
    let minuto = null;
    if (flags.hora !== undefined) {
      minuto = minutosDe(flags.hora);
      if (minuto === null) throw new ErrorFlujo('uso', `--hora debe ser HH:MM (llegó ${JSON.stringify(flags.hora)}).`);
    }
    const ahora = flags.desde === undefined && flags.hora === undefined;
    const desde = flags.desde !== undefined ? leerFecha(flags.desde) : new Date(reloj.getFullYear(), reloj.getMonth(), reloj.getDate());
    if (ahora) minuto = reloj.getHours() * 60 + reloj.getMinutes();
    const config = leerConfigEquipo(flags);
    return emitir(estimar(sp, { desde, minuto, config, ahora }));
  } catch (e) {
    if (e instanceof ErrorFlujo) return emitir({ error: e.message, causa: e.causa, ...e.extra }, salidaDe(e.causa));
    return emitir({ error: `Error inesperado de estimar.mjs: ${e?.message ?? e}`, causa: 'interno' }, 2);
  }
}

function esPrincipal() {
  try {
    const a = realpathSync(process.argv[1] ?? '');
    const b = realpathSync(fileURLToPath(import.meta.url));
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

if (esPrincipal()) main(process.argv.slice(2));
