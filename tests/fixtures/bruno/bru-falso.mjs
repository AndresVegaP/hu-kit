// bru falso para los tests de bruno.mjs: registra cada llamada y deja un reporte enlatado. Nunca sale a la red.
// Lo lanza un bru.cmd (Windows) o un bru de sh (posix) que el test pone primero en el PATH.
//
// BRU_FALSO_LOG: archivo JSONL donde se agrega, por llamada, {args, cwd}.
// BRU_FALSO_REPORTE: fixture (relativo a esta carpeta) que se copia en la ruta de --reporter-json (o de
//   --output, en el modo "viejo").
// BRU_FALSO_CODIGO: código de salida (por defecto 0; bru sale con 1 si alguna petición falla).
// BRU_FALSO_MODO: "viejo" (un bru que no conoce --reporter-json y usa --output <archivo> --format json) o
//   "sin-reporte" (no deja reporte y falla, como cuando bru no encuentra la colección).

import { appendFileSync, copyFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const AQUI = dirname(fileURLToPath(import.meta.url));
const args = process.argv.slice(2);
const valor = (nombre) => {
  const i = args.indexOf(nombre);
  return i >= 0 ? args[i + 1] ?? null : null;
};

if (process.env.BRU_FALSO_LOG) appendFileSync(process.env.BRU_FALSO_LOG, `${JSON.stringify({ args, cwd: process.cwd() })}\n`);

if (args[0] === '--version') {
  process.stdout.write('2.3.0\n');
  process.exit(0);
}

const modo = process.env.BRU_FALSO_MODO ?? '';
if (modo === 'sin-reporte') {
  process.stderr.write('You can run only at the root of a collection\n');
  process.exit(4);
}

let destino = valor('--reporter-json');
if (modo === 'viejo') {
  if (destino) {
    process.stderr.write("error: unknown option '--reporter-json'\n");
    process.exit(1);
  }
  destino = valor('--output');
}

process.stdout.write('Running Folder Recursively\n\nClientes/Crear cliente (201 Created) - 87 ms\n');
if (destino && process.env.BRU_FALSO_REPORTE) copyFileSync(join(AQUI, process.env.BRU_FALSO_REPORTE), destino);
process.exit(Number(process.env.BRU_FALSO_CODIGO ?? 0));
