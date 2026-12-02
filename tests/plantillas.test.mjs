// Plantillas que se publican (templates/ado/*.md y templates/pr.md) contra el filtro de publicación:
// tal cual no se pueden publicar (les faltan los marcadores) y, llenas con valores de ejemplo y sin los
// comentarios para el agente, sí. Solo lee archivos: no corre ado.mjs ni pr.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { leerFrasesProhibidas, revisarPublicable } from '../plugins/hu/scripts/lib/publicable.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const HU = resolve(HERE, '../plugins/hu');
const TEMPLATES = join(HU, 'templates');
const CONFIG = join(HU, 'config/equipo.json');

// Las frases prohibidas del equipo (publicacion.frasesProhibidas), como las usan ado.mjs y pr.mjs.
const FRASES = leerFrasesProhibidas({ config: CONFIG });

const PLANTILLAS = [
  ...readdirSync(join(TEMPLATES, 'ado')).filter((f) => f.endsWith('.md')).sort().map((f) => `ado/${f}`),
  'pr.md',
];

// Mismo criterio que la regla marcador-sin-llenar: {{...}} que no es ${{ ... }} de GitHub Actions.
const MARCADOR = /(?<!\$)\{\{\s*([^{}\n]*?)\s*\}\}/g;
const COMENTARIO = /<!--[\s\S]*?-->/g;

const leer = (rel) => readFileSync(join(TEMPLATES, rel), 'utf8').replace(/^﻿/, '');
const marcadores = (texto) => [...new Set([...texto.matchAll(MARCADOR)].map((m) => m[1]))];
const comentarios = (texto) => (texto.match(COMENTARIO) ?? []).join('\n');
const sinComentarios = (texto) => texto.replace(COMENTARIO, '').replace(/\n{3,}/g, '\n\n').trim();

// Valor de ejemplo de un marcador, parecido a lo que escribe el agente: enlaces, números o texto llano.
function valorDeEjemplo(nombre) {
  const n = nombre.toLowerCase();
  if (n === 'id' || n === 'huid') return '1234';
  if (n === 'sp') return '3';
  if (n === 'commit') return 'a1b2c3d';
  if (n === 'coberturaminima') return '90';
  if (n === 'cobertura') return '92,4 % (mínimo 90 %)';
  if (n === 'finestimado') return 'martes 15 de diciembre de 2026';
  if (n.endsWith('url') || n === 'urlqa') return 'https://calidad.ejemplo.com/proyectos/pagos-api';
  if (n === 'prenlace') return '[PR 45](https://github.com/equipo/pagos-api/pull/45)';
  if (n === 'testcases') return '[Caso 5678](https://dev.azure.com/equipo/Pagos/_workitems/edit/5678), [Caso 5679](https://dev.azure.com/equipo/Pagos/_workitems/edit/5679)';
  if (n === 'filascriterios') return '| El cliente consulta su saldo disponible | Cumplido | [Caso 5678](https://dev.azure.com/equipo/Pagos/_workitems/edit/5678) |';
  if (n === 'criterios') return '- [x] El cliente consulta su saldo disponible.\n- [x] Un cliente sin cuenta recibe un mensaje claro.';
  if (n === 'endpoints') return '`GET /api/v2/saldos/{id}` (nuevo).';
  if (n === 'cambios') return '- `src/Pagos.Api/Controllers/SaldosController.cs`: nuevo endpoint de consulta de saldo.';
  return 'Consulta del saldo disponible para el cliente.';
}

function llenar(texto) {
  return `${sinComentarios(texto).replace(MARCADOR, (_, nombre) => valorDeEjemplo(nombre))}\n`;
}

const resumen = (problemas) => problemas.map((p) => `${p.regla} en la línea ${p.linea}: ${p.fragmento}`).join('; ');

test('hay plantillas de ADO y del PR para revisar', () => {
  assert.ok(PLANTILLAS.length > 1, 'no hay plantillas en templates/ado');
  assert.ok(existsSync(join(TEMPLATES, 'pr.md')), 'falta templates/pr.md');
  assert.ok(FRASES.length > 0, 'equipo.json sin publicacion.frasesProhibidas');
});

for (const rel of PLANTILLAS) {
  test(`${rel}: tal cual no se puede publicar, por marcadores sin llenar`, () => {
    const texto = leer(rel);
    assert.ok(marcadores(texto).length > 0, `${rel} no tiene marcadores {{...}}`);
    const r = revisarPublicable(texto, { frasesProhibidas: FRASES });
    assert.equal(r.ok, false, `${rel} pasó el filtro sin llenar`);
    assert.ok(r.problemas.some((p) => p.regla === 'marcador-sin-llenar'), `${rel}: no aparece marcador-sin-llenar (${resumen(r.problemas)})`);
    // Sin los comentarios para el agente, lo único que le falta al texto es llenar los marcadores.
    const cuerpo = revisarPublicable(sinComentarios(texto), { frasesProhibidas: FRASES });
    const otros = cuerpo.problemas.filter((p) => p.regla !== 'marcador-sin-llenar');
    assert.deepEqual(otros, [], `${rel}: el texto fijo de la plantilla no es publicable (${resumen(otros)})`);
  });

  test(`${rel}: llena y sin comentarios pasa el filtro de publicación`, () => {
    const lleno = llenar(leer(rel));
    assert.doesNotMatch(lleno, /\{\{|\}\}/, `${rel}: quedó un marcador después de llenar`);
    assert.doesNotMatch(lleno, /<!--|-->/, `${rel}: quedó un comentario abierto o sin cerrar`);
    const r = revisarPublicable(lleno, { frasesProhibidas: FRASES });
    assert.equal(r.ok, true, `${rel}: ${resumen(r.problemas)}\n---\n${lleno}`);
  });

  test(`${rel}: el comentario para el agente dice cómo se publica el markdown`, () => {
    const notas = comentarios(leer(rel));
    assert.ok(notas, `${rel} no tiene comentarios <!-- --> para el agente`);
    assert.match(notas, /HTML/, `${rel}: el comentario no dice si el markdown se convierte a HTML`);
    assert.match(notas, /reemplaza todos los marcadores/i, `${rel}: el comentario no pide reemplazar todos los marcadores`);
    if (rel.startsWith('ado/')) assert.match(notas, /markdown a HTML/i, `${rel}: ado.mjs convierte el markdown a HTML y la plantilla no lo dice`);
  });
}
