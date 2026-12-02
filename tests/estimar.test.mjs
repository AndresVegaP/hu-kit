import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { estimar, horarioSemanal } from '../plugins/hu/scripts/estimar.mjs';
import { EQUIPO_POR_DEFECTO, ErrorFlujo } from '../plugins/hu/scripts/rama.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ESTIMAR = resolve(HERE, '../plugins/hu/scripts/estimar.mjs');

// 2026-11-30 es lunes; 2026-12-03 jueves; 2026-12-04 viernes; 2026-12-05 sábado.
const LUNES = new Date(2026, 10, 30);
const JUEVES = new Date(2026, 11, 3);
const VIERNES = new Date(2026, 11, 4);
const SABADO = new Date(2026, 11, 5);
const min = (hhmm) => { const [h, m] = hhmm.split(':').map(Number); return h * 60 + m; };

const configTemporal = (contenido) => {
  const abs = join(mkdtempSync(join(tmpdir(), 'estimar-cfg-')), 'equipo.json');
  writeFileSync(abs, typeof contenido === 'string' ? contenido : JSON.stringify(contenido));
  return abs;
};
// El horario acordado, para no depender del equipo.json del plugin.
const CONFIG = configTemporal({ estimacion: EQUIPO_POR_DEFECTO.estimacion, horario: EQUIPO_POR_DEFECTO.horario });

function cli(args, config = CONFIG) {
  const r = spawnSync(process.execPath, [ESTIMAR, ...args], { encoding: 'utf8', env: { ...process.env, HU_EQUIPO_CONFIG: config } });
  return { status: r.status, json: JSON.parse(r.stdout) };
}

const conAlmuerzo = { ...EQUIPO_POR_DEFECTO, horario: { ...EQUIPO_POR_DEFECTO.horario, almuerzo: { inicio: '13:00', fin: '14:00' } } };

test('1 SP = 1 día hábil: el viernes corto cuenta como un día entero', () => {
  let r = estimar(1, { desde: LUNES });
  assert.deepEqual([r.dias, r.horas, r.inicio, r.finEstimado, r.diaFin], [1, 9.5, '2026-11-30T09:00', '2026-11-30T18:30', 'lunes']);
  r = estimar(5, { desde: LUNES });
  assert.deepEqual([r.dias, r.horas, r.finEstimado, r.diaFin], [5, 43, '2026-12-04T14:00', 'viernes']);
  r = estimar(1, { desde: VIERNES });
  assert.deepEqual([r.horas, r.finEstimado], [5, '2026-12-04T14:00']);
  r = estimar(2, { desde: VIERNES });
  assert.deepEqual([r.horas, r.finEstimado, r.diaFin], [14.5, '2026-12-07T18:30', 'lunes']);
  r = estimar(0.5, { desde: LUNES });
  assert.deepEqual([r.dias, r.horas, r.finEstimado], [0.5, 4.75, '2026-11-30T13:45']);
});

test('a mitad de un día: ese día vale la fracción de su horario que queda', () => {
  let r = estimar(1, { desde: LUNES, minuto: min('14:00') });
  assert.deepEqual([r.inicio, r.horas, r.finEstimado], ['2026-11-30T14:00', 9.5, '2026-12-01T14:00']);
  // Jueves 14:00: queda 4,5/9,5 del jueves y el resto sale del viernes (5 h): 2 h 38 min.
  r = estimar(1, { desde: JUEVES, minuto: min('14:00') });
  assert.deepEqual([r.horas, r.finEstimado, r.diaFin], [7.13, '2026-12-04T11:38', 'viernes']);
});

test('un momento que no es hábil empieza en el siguiente momento hábil', () => {
  let r = estimar(1, { desde: SABADO });
  assert.deepEqual([r.inicio, r.finEstimado], ['2026-12-07T09:00', '2026-12-07T18:30']);
  assert.match(r.supuestos.join(' '), /2026-12-05 no es hábil: empieza el lunes 2026-12-07T09:00/);
  r = estimar(1, { desde: LUNES, minuto: min('20:00') });
  assert.equal(r.inicio, '2026-12-01T09:00');
  assert.match(r.supuestos.join(' '), /2026-11-30T20:00 no es hábil/);
  r = estimar(1, { desde: LUNES, minuto: min('07:00') });
  assert.deepEqual([r.inicio, r.finEstimado], ['2026-11-30T09:00', '2026-11-30T18:30']);
  r = estimar(1, { desde: LUNES, minuto: min('18:30') });
  assert.equal(r.inicio, '2026-12-01T09:00', 'a las 18:30 ya no queda horario el lunes');
});

test('supuestos: el día corto, el almuerzo, los feriados y diasPorStoryPoint', () => {
  let r = estimar(1, { desde: LUNES });
  const texto = r.supuestos.join(' ');
  assert.match(texto, /1 SP = 1 día hábil/);
  assert.match(texto, /el viernes \(09:00–14:00, 5 h\) vale lo mismo que un lunes \(9,5 h\)/);
  assert.match(texto, /No se descuenta el almuerzo/);
  assert.match(texto, /No descuenta feriados/);

  r = estimar(1, { desde: LUNES, config: conAlmuerzo });
  assert.deepEqual([r.horas, r.finEstimado], [8.5, '2026-11-30T18:30']);
  assert.match(r.supuestos.join(' '), /Se descuenta el almuerzo de 13:00 a 14:00/);
  r = estimar(0.5, { desde: LUNES, config: conAlmuerzo });
  assert.deepEqual([r.horas, r.finEstimado], [4.25, '2026-11-30T14:15'], 'el almuerzo no cuenta');
  r = estimar(1, { desde: LUNES, minuto: min('13:20'), config: conAlmuerzo });
  assert.equal(r.inicio, '2026-11-30T14:00', 'empezar en el almuerzo es empezar después');

  r = estimar(1, { desde: LUNES, config: { ...EQUIPO_POR_DEFECTO, estimacion: { diasPorStoryPoint: 2 } } });
  assert.deepEqual([r.dias, r.finEstimado], [2, '2026-12-01T18:30']);
  assert.match(r.supuestos[0], /1 SP = 2 días hábiles/);

  const parejo = { ...EQUIPO_POR_DEFECTO, horario: { dias: { lunes: { inicio: '08:00', fin: '17:00' }, martes: { inicio: '08:00', fin: '17:00' } }, almuerzo: null } };
  r = estimar(3, { desde: LUNES, config: parejo });
  assert.deepEqual([r.finEstimado, r.horas], ['2026-12-07T17:00', 27], 'solo lunes y martes son hábiles');
  assert.doesNotMatch(r.supuestos.join(' '), /vale lo mismo/);
});

test('horario inválido: error de configuración', () => {
  const malo = (horario) => () => horarioSemanal(horario);
  const esConfig = (e) => e instanceof ErrorFlujo && e.causa === 'configuracion';
  assert.throws(malo({ dias: { lunes: null, martes: null } }), (e) => esConfig(e) && /ningún día hábil/.test(e.message));
  assert.throws(malo({ dias: { lunes: { inicio: '18:00', fin: '09:00' } } }), (e) => esConfig(e) && /horario\.dias\.lunes/.test(e.message));
  assert.throws(malo({ dias: { lunes: { inicio: '9', fin: '18:00' } } }), esConfig);
  assert.throws(malo({ dias: EQUIPO_POR_DEFECTO.horario.dias, almuerzo: { inicio: '14:00' } }), (e) => esConfig(e) && /horario\.almuerzo/.test(e.message));
  // Los días con tilde también valen.
  assert.ok(horarioSemanal({ dias: { 'miércoles': { inicio: '09:00', fin: '10:00' } } }).semana[3]);
});

test('CLI: JSON con exit 0; uso con exit 1; configuración con exit 2', () => {
  let r = cli(['5', '--desde', '2026-11-30']);
  assert.equal(r.status, 0);
  assert.deepEqual(Object.keys(r.json), ['sp', 'dias', 'horas', 'inicio', 'finEstimado', 'diaFin', 'supuestos']);
  assert.deepEqual([r.json.sp, r.json.finEstimado], [5, '2026-12-04T14:00']);
  r = cli(['0,5', '--desde', '2026-11-30', '--hora', '09:00']);
  assert.deepEqual([r.status, r.json.sp, r.json.finEstimado], [0, 0.5, '2026-11-30T13:45']);

  // Sin --desde ni --hora empieza ahora.
  r = cli(['2']);
  assert.equal(r.status, 0);
  assert.match(r.json.inicio, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/);
  assert.match(r.json.supuestos.join(' '), /Empieza ahora/);

  for (const args of [[], ['0'], ['-1'], ['abc'], ['2001'], ['2', '--desde', '2026-02-30'], ['2', '--desde', '30/11/2026'], ['2', '--hora', '25:00'], ['2', '--otra', 'x'], ['2', '--desde'], ['1', '2']]) {
    r = cli(args);
    assert.equal(r.status, 1, args.join(' '));
    assert.equal(r.json.causa, 'uso');
  }

  r = cli(['1', '--desde', '2026-11-30'], configTemporal({ horario: { dias: { lunes: null, martes: null, miercoles: null, jueves: null, viernes: null } } }));
  assert.deepEqual([r.status, r.json.causa], [2, 'configuracion']);
  r = cli(['1'], join(tmpdir(), 'no-existe-estimar', 'equipo.json'));
  assert.deepEqual([r.status, r.json.causa], [2, 'configuracion']);
  // Un equipo.json sin horario ni estimacion usa los valores del kit.
  r = cli(['1', '--desde', '2026-12-04'], configTemporal({ ado: { organization: 'org' } }));
  assert.deepEqual([r.status, r.json.finEstimado], [0, '2026-12-04T14:00']);
});
