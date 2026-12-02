import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decidirSql, revisarSql, revisarTerminal, limpiarSql, sentenciasSql, textosSql } from '../plugins/hu/scripts/hooks/sql-solo-lectura.mjs';

// Formatos de llamada: Copilot CLI (toolName + toolArgs en texto) y VS Code (tool_name + tool_input).
const copilot = (toolName, args) => ({ toolName, toolArgs: typeof args === 'string' ? args : JSON.stringify(args) });
const vscode = (tool_name, tool_input) => ({ tool_name, tool_input });
const niega = (payload) => decidirSql(payload)?.permissionDecision === 'deny';
const motivo = (payload) => decidirSql(payload)?.permissionDecisionReason ?? '';

const LECTURAS = [
  'SELECT * FROM dual',
  'select 1 from dual;',
  'SeLeCt NoMbRe FrOm EmPlEaDoS WhErE iD = 1',
  "SELECT * FROM t WHERE estado = 'DELETE'",
  "SELECT 'INSERT INTO x VALUES (1); DROP TABLE t' AS texto FROM dual",
  "SELECT q'[it's DELETE FROM t]' FROM dual",
  "SELECT nq'{UPDATE t SET a = 1}' FROM dual",
  'SELECT "DELETE", "UPDATE" FROM t',
  'SELECT 1 FROM dual -- DELETE FROM t',
  '/* DROP TABLE t */ SELECT 1 FROM dual',
  'SELECT /*+ INDEX(t i) */ * FROM t',
  'WITH a AS (SELECT 1 x FROM dual) SELECT * FROM a',
  'with recursivo (n) as (select 1 from dual union all select n + 1 from recursivo where n < 5)\nselect * from recursivo',
  '(SELECT 1 FROM dual) UNION (SELECT 2 FROM dual)',
  'SELECT id\nFROM tareas\nSTART WITH padre IS NULL\nCONNECT BY PRIOR id = padre',
  'SELECT a\nFROM t\nWHERE a != 1\nORDER BY a\nDESC',
  'select created, last_ddl_time, object_type from user_objects order by created desc',
  'select * from v$lock',
  'select * from gv$session where status = :estado',
  'SELECT * FROM empleados@enlace_remoto',
  "SELECT DBMS_METADATA.GET_DDL('TABLE', 'EMPLEADOS') FROM dual",
  'SELECT comments FROM user_tab_comments',
  'DESC empleados',
  'describe hr.empleados;',
  'INFO empleados',
  'INFO+ empleados',
  'SHOW USER',
  'show errors',
  'SET SQLFORMAT csv\nSELECT * FROM t;',
  'SET SQLFORMAT json; SELECT 1 FROM dual; exit',
  'set pagesize 100\nset linesize 200\nset feedback off\nselect * from t\n/',
  "SET NULL '(nulo)'",
  'SELECT 1 FROM dual;\n/\n',
  'EXIT',
  '',
  '   \n  ',
];

const ESCRITURAS = [
  ['INSERT INTO t VALUES (1)', /`INSERT` modifica datos/],
  ['insert into t values (1)', /`INSERT` modifica datos/],
  ['UpDaTe t SeT a = 1', /`UPDATE` modifica datos/],
  ['DELETE FROM t', /`DELETE` modifica datos/],
  ['MERGE INTO t USING s ON (t.id = s.id) WHEN MATCHED THEN UPDATE SET t.a = s.a', /`MERGE` modifica datos/],
  ['CREATE TABLE t (a NUMBER)', /`CREATE` cambia el esquema/],
  ['ALTER TABLE t ADD b NUMBER', /`ALTER`/],
  ['DROP TABLE t', /`DROP`/],
  ['TRUNCATE TABLE t', /`TRUNCATE`/],
  ['RENAME t TO u', /`RENAME`/],
  ['GRANT SELECT ON t TO u', /`GRANT` cambia permisos/],
  ['REVOKE SELECT ON t FROM u', /`REVOKE`/],
  ["COMMENT ON TABLE t IS 'x'", /`COMMENT`/],
  ['BEGIN DELETE FROM t; END;', /`BEGIN` abre un bloque PL\/SQL/],
  ['begin\n  null;\nend;\n/', /`BEGIN`/],
  ['DECLARE x NUMBER; BEGIN NULL; END;', /`DECLARE`/],
  ['CALL limpiar()', /`CALL` ejecuta un procedimiento/],
  ['EXEC limpiar', /`EXEC`/],
  ['execute dbms_stats.gather_table_stats(user, \'T\')', /`EXECUTE`/],
  ['COMMIT', /`COMMIT`/],
  ['FLASHBACK TABLE t TO BEFORE DROP', /`FLASHBACK`/],
  ['PURGE RECYCLEBIN', /`PURGE`/],
  ['ANALYZE TABLE t COMPUTE STATISTICS', /`ANALYZE`/],
  ['AUDIT SELECT ON t', /`AUDIT`/],
  ['LOCK TABLE t IN EXCLUSIVE MODE', /`LOCK` bloquea tablas/],
  ['SELECT * FROM t FOR UPDATE', /FOR UPDATE` bloquea filas/],
  ['select * from t where id = 1 for update nowait', /FOR UPDATE/],
  ['SELECT a INTO b FROM t', /SELECT … INTO/],
  ['WITH a AS (DELETE FROM t RETURNING *) SELECT * FROM a', /trae `DELETE`/],
  ['WITH a AS (SELECT 1 FROM dual) INSERT INTO t SELECT * FROM a', /trae `INSERT`/],
  ['WITH FUNCTION f RETURN NUMBER IS BEGIN RETURN 1; END; SELECT f FROM dual', /WITH FUNCTION/],
  ['WITH x AS (VALUES (1)) TABLE x', /sin `SELECT`/],
  ['SELECT 1 FROM dual; DELETE FROM t', /`DELETE`/],
  ['SELECT 1 FROM dual /* ; */; DROP TABLE t', /`DROP`/],
  ['SELECT 1 FROM dual\n/\nDELETE FROM t\n/', /`DELETE`/],
  ['SELECT 1 FROM dual\nDELETE FROM t', /trae `DELETE`/],
  ['SELECT 1 FROM dual\n\nHOST del archivo', /`HOST` ejecuta comandos del sistema/],
  ['/* comentario */ DELETE /* SELECT */ FROM t', /`DELETE`/],
  ['-- SELECT\nDELETE FROM t', /`DELETE`/],
  ["SELECT 'x' FROM dual; UPDATE t SET a = 'SELECT'", /`UPDATE`/],
  ['@script.sql', /`@script\.sql` ejecuta un script de contenido desconocido/],
  ['@@otro.sql', /`@@otro\.sql`/],
  ['START script.sql', /`START` ejecuta un script/],
  ['HOST rm -rf /', /`HOST`/],
  ['!dir', /`!`/],
  ['LIQUIBASE update -changelog-file x.xml', /Liquibase/],
  ['lb status', /Liquibase/],
  ['LOAD empleados datos.csv', /`LOAD` carga datos/],
  ['DATAPUMP export -schemas hr', /Data Pump/],
  ['dp import -dumpfile x.dmp', /Data Pump/],
  ['SET TRANSACTION READ WRITE', /`SET TRANSACTION`/],
  ['SET ROLE ALL', /`SET ROLE`/],
  ['SET CONSTRAINTS ALL DEFERRED', /`SET CONSTRAINTS`/],
  ['SET AUTOCOMMIT ON', /`SET AUTOCOMMIT` no es una opción de formato/],
  ['SET PAGESIZE 10\nDELETE FROM t', /`DELETE`/],
  ['SET PAGESIZE 10; DELETE FROM t', /`DELETE`/],
  ['EXIT COMMIT', /`EXIT COMMIT`/],
  ['EXPLAIN PLAN FOR SELECT 1 FROM dual', /`EXPLAIN` no es una consulta reconocida/],
  ['CONNECT hr/clave@db', /`CONNECT` no es una consulta reconocida/],
  ['SCRIPT x.js', /`SCRIPT`/],
  ['VALUES (1)', /`VALUES`/],
  ["SELECT 'sin cerrar FROM dual", /sin cerrar/],
  ['SELECT 1 /* sin cerrar', /sin cerrar/],
];

test('sql: las consultas de solo lectura pasan, con mayúsculas mezcladas, literales y comentarios', () => {
  for (const sql of LECTURAS) assert.equal(revisarSql(sql), null, JSON.stringify(sql));
});

test('sql: DML, DDL, PL/SQL, scripts y comandos del sistema se niegan, aunque se escondan', () => {
  for (const [sql, esperado] of ESCRITURAS) assert.match(revisarSql(sql) ?? '(pasó)', esperado, JSON.stringify(sql));
});

test('sql: limpieza y separación de sentencias', () => {
  assert.equal(limpiarSql("SELECT 'a;b' -- x\nFROM t /* y */"), "SELECT '' \nFROM t  ");
  assert.equal(limpiarSql("SELECT 'it''s' FROM dual"), "SELECT '' FROM dual");
  assert.equal(limpiarSql('SELECT "Mi;Col" FROM t'), 'SELECT "x" FROM t');
  assert.equal(limpiarSql("SELECT 'abierto"), null);
  assert.deepEqual(sentenciasSql('SET SQLFORMAT csv\nSELECT a\nFROM t;\nDESC t\n/').map((s) => [s.tipo, s.texto]), [
    ['linea', 'SET SQLFORMAT csv'], ['sql', 'SELECT a\nFROM t'], ['linea', 'DESC t'],
  ]);
  assert.deepEqual(sentenciasSql('SELECT 1 FROM dual\n/\nSELECT 2 FROM dual').map((s) => s.texto), ['SELECT 1 FROM dual', 'SELECT 2 FROM dual']);
});

test('sql: herramientas del MCP de SQLcl en los formatos de VS Code y de la Copilot CLI', () => {
  assert.equal(decidirSql(copilot('sqlcl-run-sql', { sql: 'SELECT * FROM empleados', model: 'gpt-x' })), null);
  assert.equal(decidirSql(vscode('mcp_sqlcl_run-sql', { sql: 'select count(*) from empleados', mcp_client: 'vscode' })), null);
  assert.equal(decidirSql(vscode('mcp_sqlcl_run-sqlcl', { sqlcl: 'DESC empleados' })), null);
  assert.equal(decidirSql(copilot('sqlcl-run-sqlcl', { sqlcl: 'SET SQLFORMAT json' })), null);
  assert.match(motivo(copilot('sqlcl-run-sql', { sql: 'DELETE FROM empleados', model: 'gpt-x' })),
    /^\[Kit HU\] SQL de solo lectura: `DELETE` modifica datos\. El kit solo permite consultas \(SELECT, DESCRIBE\)\. Cualquier cambio en la BD lo hace un humano\.$/);
  assert.ok(niega(vscode('mcp_sqlcl_run-sqlcl', { sqlcl: '@limpiar.sql' })));
  assert.ok(niega(vscode('mcp_sqlcl_run-sqlcl', { sqlcl: 'LB update -changelog-file c.xml' })));
  assert.ok(niega(copilot('sqlcl-run-sql', 'DROP TABLE t')), 'toolArgs en texto que no es JSON: se revisa entero');
  assert.ok(niega(vscode('mcp_db_execute_sql', { query: 'select 1 from dual; truncate table t' })));
  assert.ok(niega(vscode('mcp_db_execute_sql', { statements: ['SELECT 1 FROM dual', 'UPDATE t SET a = 1'] })));
  assert.ok(niega(vscode('mcp_x_run_sql', { stmt: 'drop table t' })), 'una clave desconocida se revisa por palabras');
  assert.equal(decidirSql(vscode('mcp_mssql_list_tables', { schema: 'dbo' })), null);
  // Conexión: no ejecuta SQL del agente.
  for (const n of ['sqlcl-connect', 'sqlcl-disconnect', 'sqlcl-list-connections', 'mcp_sqlcl_list-connections', 'mcp_sqlcl_connect', 'sqlcl-schema-information']) {
    assert.equal(decidirSql(copilot(n, { connection_name: 'DELETE_PROD', model: 'x' })), null, n);
  }
  // "sql" a secas es la base local de la sesión de la Copilot CLI (todos del agente), no la BD del equipo.
  assert.equal(decidirSql(copilot('sql', { description: 'marca el todo', query: "UPDATE todos SET status = 'done' WHERE id = 'x'" })), null);
  assert.ok(niega(copilot('sqlcl-sql', { sql: 'DELETE FROM t' })), 'con prefijo de servidor sí es un MCP');
  // Las demás herramientas no son SQL.
  assert.equal(decidirSql(vscode('read_file', { filePath: 'db/borrar.sql' })), null);
  assert.equal(decidirSql(vscode('create_file', { filePath: 'db/x.sql', content: 'DELETE FROM t;' })), null);
});

test('sql: qué textos se toman de una herramienta SQL', () => {
  assert.deepEqual(textosSql({ sql: 'SELECT 1', model: 'm' }), { textos: ['SELECT 1'], sql: true });
  assert.deepEqual(textosSql(JSON.stringify({ sqlcl: 'DESC t', mcp_client: 'c' })), { textos: ['DESC t'], sql: true });
  assert.deepEqual(textosSql({ Query: 'SELECT 1' }), { textos: ['SELECT 1'], sql: true });
  assert.deepEqual(textosSql({ schema: 'dbo', model: 'm' }), { textos: ['dbo'], sql: false });
  assert.deepEqual(textosSql('SELECT 1'), { textos: ['SELECT 1'], sql: true });
});

test('sql: en la terminal, sql, sqlplus y sqlcl solo pasan con SQL visible y de solo lectura', () => {
  const pasan = [
    'echo "SELECT 1 FROM dual;" | sql -S hr/clave@db',
    "echo 'SELECT * FROM v$session;' | sqlplus -S hr@db",
    'printf "SELECT 1 FROM dual;\\nexit\\n" | sqlplus -S hr@db',
    '"SELECT 1 FROM dual;", "exit" | sql -S hr@db',
    `bash -c "echo 'DESC empleados' | sql -S hr@db"`,
    'echo "SELECT 1 FROM dual;" |\n  sql -S hr@db 2>&1 | Out-Null',
    'sql -V',
    'sqlplus -version',
    'ls sql',
    'cd sql; dotnet build',
    'cat db/scripts/borrar.sql',
    'git commit -m "fix: sql de la consulta"',
    'mysql -e "DELETE FROM t"',
  ];
  for (const c of pasan) assert.equal(revisarTerminal(c), null, c);

  const niegan = [
    ['sql -S hr/clave@db @limpiar.sql', /`sql @limpiar\.sql` ejecuta un script de contenido desconocido \(@\)/],
    [String.raw`sqlplus -S hr@db @"C:\scripts\x.sql"`, /`sqlplus @C:\\scripts\\x\.sql`/],
    ['echo exit | sql -S hr@db @x.sql', /ejecuta un script/],
    ['sqlplus -S hr/clave@db <<EOF\nSELECT 1 FROM dual;\nEOF', /heredoc/],
    ["sqlplus -S hr@db <<'FIN'\nDELETE FROM t;\nFIN", /heredoc/],
    ['@"\nDELETE FROM t;\n"@ | sql -S hr@db', /heredoc/],
    ['sql -S hr@db <<< "SELECT 1 FROM dual;"', /heredoc/],
    ['sqlplus -S hr@db < borrar.sql', /lee el SQL de un archivo/],
    ['echo "DELETE FROM t;" | sql -S hr@db', /`DELETE` modifica datos \(en el SQL que recibe `sql` por la tubería\)/],
    ['printf "SELECT 1 FROM dual;\\nDROP TABLE t;\\n" | sqlplus -S hr@db', /`DROP`/],
    ['Write-Output "BEGIN limpiar; END;" | sql -S hr@db', /`BEGIN`/],
    ['Get-Content borrar.sql | sql -S hr@db', /no se puede determinar el SQL que recibe `sql` por la tubería/],
    ['echo $CONSULTA | sql -S hr@db', /no se puede determinar/],
    ['echo "SELECT * FROM $TABLA;" | sql -S hr@db', /no se puede determinar/],
    ['sql -S hr@db', /no se puede determinar el SQL que ejecutaría `sql`/],
    ['sql /nolog', /no se puede determinar/],
    [String.raw`& "C:\oracle\sqlcl\bin\sql.exe" -S hr@db @x`, /`sql @x`/],
    ['cmd /c sqlplus -S hr@db @x', /`sqlplus @x`/],
    ['pwsh -NoProfile -Command "sql -S hr@db @x.sql"', /`sql @x\.sql`/],
    ['$salida = sql -S hr@db', /no se puede determinar/],
    ['Start-Process sqlplus -ArgumentList "-S hr@db @x"', /no se puede determinar/],
    ['npm test; SQLPLUS -S hr@db @x', /`sqlplus @x`/],
  ];
  for (const [c, esperado] of niegan) assert.match(revisarTerminal(c) ?? '(pasó)', esperado, c);
});

test('sql: la terminal se lee en los formatos de Copilot y de VS Code, también al escribir en una sesión abierta', () => {
  assert.ok(niega(copilot('powershell', { command: 'sql -S hr@db @x.sql', description: 'corre el script' })));
  assert.ok(niega(vscode('run_in_terminal', { command: 'echo "DELETE FROM t;" | sqlplus -S hr@db', explanation: 'x', isBackground: false })));
  assert.ok(niega(copilot('write_powershell', { sessionId: '1', input: 'sql -S hr@db' })));
  assert.ok(niega(copilot('bash', 'sqlplus -S hr@db @x')), 'toolArgs en texto en una herramienta de terminal');
  assert.equal(decidirSql(copilot('powershell', { command: 'echo "SELECT 1 FROM dual;" | sql -S hr@db' })), null);
  assert.equal(decidirSql(copilot('powershell', { command: 'dotnet test' })), null);
  assert.equal(decidirSql(copilot('create', { path: 'LEEME.md', file_text: 'sqlplus -S hr@db @x.sql' })), null, 'el contenido de un archivo no es un comando');
});
