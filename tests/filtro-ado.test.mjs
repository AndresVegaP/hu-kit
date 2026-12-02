import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decidirAdo, nombreEscribe, revisarTerminalAdo, MARCA_ADO } from '../plugins/hu/scripts/hooks/filtro-ado.mjs';

// Formatos de llamada: Copilot CLI (toolName + toolArgs en texto) y VS Code (tool_name + tool_input).
const copilot = (toolName, args) => ({ toolName, toolArgs: typeof args === 'string' ? args : JSON.stringify(args) });
const vscode = (tool_name, tool_input) => ({ tool_name, tool_input });
const motivo = (payload) => decidirAdo(payload)?.permissionDecisionReason ?? '';

test('ado: las herramientas MCP de ADO que escriben se niegan; las que leen pasan', () => {
  const escriben = [
    'ado-wit_create_work_item', 'mcp_ado_wit_update_work_item', 'mcp_ado_wit_add_work_item_comment', 'ado-wit_update_work_items_batch',
    'ado-wit_add_child_work_items', 'ado-wit_link_work_item_to_pull_request', 'ado-wit_work_items_link', 'ado-wit_add_artifact_link',
    'mcp_azure-devops_wit_create_work_item', 'azuredevops-createWorkItem', 'azdo_update_work_item', 'mcp_ado_work_assign_iterations',
    'ado-repo_create_pull_request', 'ado-repo_reply_to_comment', 'ado-build_run_build', 'ado-pipelines_run_pipeline',
    'ado-testplan_create_test_case', 'ado-testplan_add_test_cases_to_suite', 'ado-wiki_create_or_update_page', 'wit_delete_work_item',
    'create_work_item', 'mcp_tracker_work-item_close', 'ado-repo_update_pull_request_reviewers', 'ado-wit_set_work_item_state',
  ];
  for (const n of escriben) {
    assert.ok(MARCA_ADO.test(n), `marca: ${n}`);
    assert.match(motivo(copilot(n, { id: 1 })), /^\[Kit HU\] Escritura directa en ADO: `.+` escribe en ADO\. En el kit, ADO se escribe solo con los comandos de ado\.mjs \(task-crear, actualizar, comentar, testcase-crear\), que validan el texto con el filtro de publicación y aceptan --dry-run\.$/, n);
  }
  const leen = [
    'ado-wit_get_work_item', 'mcp_ado_wit_get_work_items_batch_by_ids', 'ado-wit_my_work_items', 'ado-wit_list_work_item_comments',
    'ado-wit_get_query_results_by_id', 'ado-wit_query_by_wiql', 'ado-core_list_projects', 'ado-repo_list_pull_requests_by_repo',
    'ado-pipelines_get_run', 'ado-pipelines_list_runs', 'ado-search_workitem', 'ado-work_list_team_iterations', 'mcp_azure-devops_wit_get_work_item_type',
  ];
  for (const n of leen) assert.equal(decidirAdo(copilot(n, { id: 1 })), null, n);
  // Herramientas que no son de ADO: aunque escriban, este filtro no opina.
  for (const n of ['github-mcp-server-create_pull_request', 'create_file', 'mcp_github_update_issue', 'shadow_create', 'mcp_estado_update', 'run_in_terminal']) {
    assert.equal(decidirAdo(vscode(n, { title: 'x' })), null, n);
  }
});

test('ado: el primer verbo del nombre decide', () => {
  assert.equal(nombreEscribe('pipelines_get_run'), false);
  assert.equal(nombreEscribe('wit_add_work_item_comment'), true);
  assert.equal(nombreEscribe('updateWorkItem'), true);
  assert.equal(nombreEscribe('wit_list_work_item_comments'), false);
  assert.equal(nombreEscribe('wit_my_work_items'), false);
  assert.equal(nombreEscribe('dataset_settings'), false, 'set solo cuenta como palabra entera');
});

test('ado: una herramienta de ADO con un método HTTP de escritura en los argumentos se niega, salvo WIQL', () => {
  assert.match(motivo(vscode('mcp_ado_api_request', { method: 'PATCH', path: '/_apis/wit/workitems/1' })), /hace una llamada PATCH/);
  assert.equal(decidirAdo(vscode('mcp_ado_api_request', { method: 'POST', path: '/_apis/wit/wiql' })), null);
  assert.equal(decidirAdo(vscode('mcp_ado_api_request', { method: 'GET', path: '/_apis/wit/workitems/1' })), null);
});

test('ado: az boards, repos, pipelines y devops que escriben se niegan; las lecturas pasan', () => {
  const niegan = [
    ['az boards work-item create --title "Task" --type Task', /`az boards work-item create` escribe en ADO/],
    ['az boards work-item update --id 12 --state Active', /`az boards work-item update`/],
    ['az boards work-item delete --id 12 --yes', /delete/],
    ['az boards work-item relation add --id 12 --relation-type parent --target-id 10', /`az boards work-item relation add`/],
    ['az boards work-item relation remove --id 12 --relation-type parent --target-id 10', /relation remove/],
    ['az repos pr create --source-branch feature/12_X --target-branch develop', /`az repos pr create`/],
    ['az repos pr set-vote --id 3 --vote approve', /set-vote/],
    ['az pipelines run --name ci', /`az pipelines run`/],
    ['az devops wiki page create --path x --content y', /wiki page create/],
    ['AZ BOARDS WORK-ITEM CREATE --title x', /work-item create/],
    ['npm test; az.cmd boards work-item update --id 1 --state Closed', /work-item update/],
    ['bash -c "az boards work-item create --title x"', /work-item create/],
    ['cmd /c az boards work-item update --id 1', /work-item update/],
    ['$r = az boards work-item create --title x | ConvertFrom-Json', /work-item create/],
    ['az devops invoke --area wit --resource workitems --route-parameters id=1 --http-method PATCH --in-file p.json', /`az devops invoke --http-method PATCH`/],
    ['az devops invoke --area wit --resource workitems --http-method=delete', /DELETE/],
    ['az devops invoke --area wit --resource comments --http-method $metodo', /método en una variable/],
  ];
  for (const [c, esperado] of niegan) assert.match(revisarTerminalAdo(c) ?? '(pasó)', esperado, c);

  const pasan = [
    'az boards work-item show --id 12',
    'az boards query --wiql "SELECT [System.Id] FROM WorkItems WHERE [System.State] = \'Closed\'"',
    'az boards work-item relation show --id 12',
    'az boards iteration project list',
    'az repos pr list --status active',
    'az pipelines runs list --top 5',
    'az devops configure --defaults organization=https://dev.azure.com/org project=p',
    'az devops invoke --area wit --resource workitems --route-parameters id=1',
    'az devops invoke --area wit --resource wiql --http-method POST --in-file consulta.json',
    'az account show',
    'git push origin feature/12_X',
    'echo az boards work-item create',
  ];
  for (const c of pasan) assert.equal(revisarTerminalAdo(c), null, c);
});

test('ado: Invoke-RestMethod, curl y compañía contra la API de ADO con un método de escritura se niegan, salvo WIQL', () => {
  const niegan = [
    'Invoke-RestMethod -Uri "https://dev.azure.com/org/proj/_apis/wit/workitems/12?api-version=7.1" -Method Patch -Body $b -ContentType "application/json-patch+json"',
    'irm https://dev.azure.com/org/proj/_apis/wit/workitems/$Task?api-version=7.1 -Method:POST',
    'Invoke-WebRequest -Uri https://org.visualstudio.com/proj/_apis/wit/workitems/12 -Method DELETE',
    'curl -X PATCH -H "Content-Type: application/json-patch+json" -d \'[{"op":"add"}]\' "https://dev.azure.com/org/proj/_apis/wit/workitems/12?api-version=7.1"',
    'curl -XPOST https://dev.azure.com/org/proj/_apis/wit/workitems/$Task',
    'curl --request PUT https://dev.azure.com/org/_apis/x',
    'curl --data @cuerpo.json https://dev.azure.com/org/proj/_apis/wit/workitems/$Task',
    'curl -d "{}" https://dev.azure.com/org/proj/_apis/wit/workitems/12/comments',
    'curl.exe --json "{}" https://dev.azure.com/org/proj/_apis/wit/workItems/12/comments?api-version=7.1-preview',
    'wget --post-data "{}" https://dev.azure.com/org/proj/_apis/wit/workitems/12',
    'az rest --method patch --url https://dev.azure.com/org/proj/_apis/wit/workitems/12',
    `node -e "fetch('https://dev.azure.com/org/proj/_apis/wit/workitems/1', { method: 'PATCH' })"`,
    'python -c "import requests; requests.post(\'https://dev.azure.com/org/proj/_apis/wit/workitems/1\')"',
    '$u = "https://dev.azure.com/org/proj/_apis/wit/workitems/1"; Invoke-RestMethod -Uri $u -Method $m',
    'Invoke-RestMethod `\n  -Uri https://dev.azure.com/org/proj/_apis/wit/workitems/1 `\n  -Method Patch',
  ];
  for (const c of niegan) assert.match(revisarTerminalAdo(c) ?? '(pasó)', /llamada .+ a la API de ADO/, c);

  const pasan = [
    'Invoke-RestMethod -Uri "https://dev.azure.com/org/proj/_apis/wit/workitems/12?api-version=7.1" -Headers $h',
    'Invoke-RestMethod -Uri "https://dev.azure.com/org/proj/_apis/wit/workitems/12" -Method Get',
    'Invoke-RestMethod -Uri "https://dev.azure.com/org/proj/_apis/wit/wiql?api-version=7.1" -Method Post -Body $q -ContentType application/json',
    'curl -s -X POST -d @consulta.json "https://dev.azure.com/org/proj/team/_apis/wit/wiql?api-version=7.1"',
    'curl -s https://dev.azure.com/org/proj/_apis/wit/workitems/12',
    'curl -G -d "ids=1,2" https://dev.azure.com/org/proj/_apis/wit/workitems',
    'git branch -d viejo; curl https://dev.azure.com/org/_apis/projects',
    'git clone https://dev.azure.com/org/proj/_git/repo',
    'curl -X POST https://example.com/api',
  ];
  for (const c of pasan) assert.equal(revisarTerminalAdo(c), null, c);
});

test('ado: la terminal se lee en los formatos de Copilot y de VS Code, nunca el contenido de un archivo', () => {
  assert.match(motivo(copilot('powershell', { command: 'az boards work-item create --title x' })), /^\[Kit HU\] Escritura directa en ADO: `az boards work-item create` escribe en ADO\./);
  assert.match(motivo(vscode('run_in_terminal', { command: 'az boards work-item update --id 1', explanation: 'x', isBackground: false })), /work-item update/);
  assert.match(motivo(copilot('bash', 'az repos pr create --title x')), /repos pr create/);
  assert.match(motivo(copilot('write_bash', { sessionId: '1', input: 'az boards work-item create --title x\n' })), /work-item create/);
  assert.equal(decidirAdo(copilot('powershell', { command: 'az boards work-item show --id 1' })), null);
  assert.equal(decidirAdo(copilot('create', { path: 'LEEME.md', file_text: 'az boards work-item create --title x' })), null);
  assert.equal(decidirAdo(vscode('create_file', { filePath: 'x.ps1', content: 'Invoke-RestMethod https://dev.azure.com/o/p/_apis/wit/workitems/1 -Method Patch' })), null);
});

test('ado: los comandos del kit (ado.mjs) pasan: son el único camino para escribir en ADO', () => {
  const kit = [
    'node "C:/Users/dev/.vscode/agent-plugins/hu/scripts/ado.mjs" task-crear 123 --tipo analisis --titulo "Análisis de la HU" --archivo task.md --asignar-a-mi --activar',
    'node ~/.copilot/plugins/hu/scripts/ado.mjs actualizar 123 --estado activa --sp 3',
    'node ado.mjs comentar 123 --archivo comentario.md --dry-run',
    'node ado.mjs testcase-crear 123 --titulo "az boards work-item create no se usa" --pasos pasos.json',
    'node ado.mjs hu 123',
  ];
  for (const c of kit) {
    assert.equal(revisarTerminalAdo(c), null, c);
    assert.equal(decidirAdo(copilot('powershell', { command: c })), null, c);
  }
  // Pero un az que escribe en el mismo comando sigue negado.
  assert.match(motivo(copilot('bash', { command: 'node ado.mjs hu 1 && az boards work-item update --id 1 --state Active' })), /work-item update/);
});
