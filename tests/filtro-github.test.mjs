import { test } from 'node:test';
import assert from 'node:assert/strict';
import { decidirGithub, nombreEscribe, revisarTerminalGithub, MARCA_GITHUB, MUTACION } from '../plugins/hu/scripts/hooks/filtro-github.mjs';

// Formatos de llamada: Copilot CLI (toolName + toolArgs en texto) y VS Code (tool_name + tool_input).
const copilot = (toolName, args) => ({ toolName, toolArgs: typeof args === 'string' ? args : JSON.stringify(args) });
const vscode = (tool_name, tool_input) => ({ tool_name, tool_input });
const motivo = (payload) => decidirGithub(payload)?.permissionDecisionReason ?? '';
const PIE = /En el kit, GitHub se escribe solo con pr\.mjs \(crear, responder; \/hu:entregar y \/hu:pr\), que valida el texto con el filtro de publicación y acepta --dry-run\.$/;

test('github: las herramientas MCP de GitHub que escriben se niegan; las que leen pasan', () => {
  const escriben = [
    'github-mcp-server-create_pull_request', 'mcp_github_create_pull_request', 'mcp_io_github_git_create_pull_request',
    'mcp_github_add_issue_comment', 'github-mcp-server-add_comment_to_pending_review', 'mcp_github_merge_pull_request',
    'mcp_github_update_issue', 'mcp_github_update_pull_request', 'mcp_github_update_pull_request_branch',
    'github-mcp-server-pull_request_review_write', 'mcp_github_create_pending_pull_request_review',
    'mcp_github_submit_pending_pull_request_review', 'mcp_github_push_files', 'mcp_github_create_or_update_file',
    'mcp_github_delete_file', 'mcp_github_create_branch', 'mcp_github_create_issue', 'mcp_github_run_workflow',
    'mcp_github_rerun_failed_jobs', 'mcp_github_cancel_workflow_run', 'mcp_github_dismiss_notification',
    'github-mcp-server-request_copilot_review', 'mcp_github_assign_copilot_to_issue', 'github-pull-request_copilot-coding-agent',
    'githubCreatePullRequest', 'mcp_github_fork_repository',
  ];
  for (const n of escriben) {
    assert.ok(MARCA_GITHUB.test(n), `marca: ${n}`);
    const m = motivo(copilot(n, { owner: 'o', repo: 'r' }));
    assert.match(m, /^\[Kit HU\] Escritura directa en GitHub: `.+` escribe en GitHub\. /, n);
    assert.match(m, PIE, n);
  }
  const leen = [
    'github-mcp-server-get_pull_request', 'mcp_github_list_issues', 'mcp_github_search_code', 'github-mcp-server-pull_request_read',
    'mcp_github_get_file_contents', 'mcp_github_list_pull_requests', 'mcp_github_get_pull_request_status',
    'mcp_github_get_pull_request_reviews', 'mcp_github_list_workflow_runs', 'mcp_github_get_workflow_run',
    'mcp_github_download_workflow_run_artifact', 'github-pull-request_activePullRequest', 'github-pull-request_doSearch',
    'github-pull-request_issue_fetch', 'mcp_github_get_me', 'github_repo',
  ];
  for (const n of leen) assert.equal(decidirGithub(copilot(n, { owner: 'o', repo: 'r' })), null, n);
  // Herramientas que no son de GitHub: aunque escriban, este filtro no opina.
  for (const n of ['create_file', 'ado-wit_create_work_item', 'mcp_estado_update', 'replace_string_in_file', 'run_in_terminal']) {
    assert.equal(decidirGithub(vscode(n, { filePath: 'x.md', content: 'gh pr create' })), null, n);
  }
});

test('github: el primer verbo del nombre decide', () => {
  assert.equal(nombreEscribe('get_workflow_run'), false);
  assert.equal(nombreEscribe('run_workflow'), true);
  assert.equal(nombreEscribe('pull_request_read'), false);
  assert.equal(nombreEscribe('pull_request_review_write'), true);
  assert.equal(nombreEscribe('listPullRequests'), false);
  assert.equal(nombreEscribe('createPullRequest'), true);
  assert.equal(nombreEscribe('dataset_settings'), false, 'set solo cuenta como palabra entera');
  assert.equal(nombreEscribe('request_copilot_review'), true, 'delega en el agente de Copilot');
});

test('github: una herramienta de GitHub genérica con un método de escritura o una mutación se niega', () => {
  assert.match(motivo(vscode('mcp_github_api', { method: 'POST', path: '/repos/o/r/issues/1/comments' })), /`mcp_github_api` hace una llamada POST/);
  assert.match(motivo(vscode('mcp_github_api', { request: { http_method: 'delete', path: '/repos/o/r' } })), /hace una llamada DELETE/);
  assert.match(motivo(vscode('mcp_github_graphql', { query: 'mutation { resolveReviewThread(input: {threadId: "x"}) { thread { id } } }' })), /manda una mutación de GraphQL/);
  assert.match(motivo(vscode('mcp_github_graphql', { query: 'mutation Resolver($id: ID!) { resolveReviewThread(input: {threadId: $id}) { thread { id } } }' })), /mutación/);
  assert.equal(decidirGithub(vscode('mcp_github_api', { method: 'GET', path: '/repos/o/r/pulls/1' })), null);
  assert.equal(decidirGithub(vscode('mcp_github_graphql', { query: '{ viewer { login } }' })), null);
  assert.equal(MUTACION.test('mutation testing con Stryker'), false);
  assert.equal(MUTACION.test('mutation{addComment(input:{}){clientMutationId}}'), true);
});

test('github: gh pr, issue y compañía que escriben se niegan; las lecturas pasan', () => {
  const niegan = [
    ['gh pr create --base develop --title "x" --body-file pr.md', /`gh pr create` escribe en GitHub/],
    ['gh pr edit 12 --body "x"', /`gh pr edit`/],
    ['gh pr comment 12 --body "x"', /`gh pr comment`/],
    ['gh pr review 12 --approve', /`gh pr review`/],
    ['gh pr merge 12 --squash --delete-branch', /`gh pr merge` escribe en GitHub \(el merge de un PR lo hace siempre un humano\)/],
    ['gh pr close 12', /`gh pr close`/],
    ['gh pr ready 12', /`gh pr ready`/],
    ['gh pr reopen 12', /`gh pr reopen`/],
    ['gh pr update-branch 12', /update-branch/],
    ['gh issue create --title x --body y', /`gh issue create`/],
    ['gh issue comment 3 -b x', /`gh issue comment`/],
    ['gh issue edit 3 --add-label bug', /`gh issue edit`/],
    ['gh issue close 3', /`gh issue close`/],
    ['gh -R org/repo pr create --fill', /`gh pr create`/],
    ['gh --repo org/repo issue comment 3 -b x', /`gh issue comment`/],
    ['GH.EXE PR MERGE 1', /`gh pr merge`/],
    ['"C:\\Program Files\\GitHub CLI\\gh.exe" pr create --fill', /`gh pr create`/],
    ['git status; gh pr create --fill', /`gh pr create`/],
    ['npm test && gh pr comment 1 -b listo', /`gh pr comment`/],
    ['bash -c "gh pr merge 1 --admin"', /`gh pr merge`/],
    ['powershell -NoProfile -Command "gh pr create --fill"', /`gh pr create`/],
    ['cmd /c gh issue close 3', /`gh issue close`/],
    ['$url = gh pr create --fill', /`gh pr create`/],
    ['gh release create v1.0.0', /`gh release create`/],
    ['gh secret set TOKEN', /`gh secret set`/],
    ['gh workflow run ci.yml', /`gh workflow run`/],
    ['gh run rerun 123', /`gh run rerun`/],
    ['gh repo deploy-key add clave.pub', /`gh repo deploy-key add`/],
    ['gh label create urgente', /`gh label create`/],
    ['gh alias set fusionar "pr merge"', /`gh alias set` crea un atajo/],
    ['gh misc-ext create algo', /parece una escritura/],
    ['gh pr create `\n  --base develop `\n  --fill', /`gh pr create`/],
  ];
  for (const [c, esperado] of niegan) assert.match(revisarTerminalGithub(c) ?? '(pasó)', esperado, c);

  const pasan = [
    'gh pr view 12', 'gh pr list --state open', 'gh pr status', 'gh pr diff 12', 'gh pr checks 12', 'gh pr checkout 12',
    'gh issue view 3', 'gh issue list', 'gh auth status', 'gh run view 123 --log-failed', 'gh run list', 'gh workflow list',
    'gh repo view', 'gh search prs "AB#123"', 'gh copilot explain "git rebase"', 'gh release list', 'gh --version',
    'git commit -m "feat(api): [123] - gh pr create desde el kit"',
    'echo gh pr merge 1',
    'node "C:/plugins/hu/scripts/pr.mjs" crear --hu 12 --titulo "gh pr merge no" --archivo pr.md --dry-run',
    'node pr.mjs responder --hilo PRRT_kwDO --archivo respuesta.md --resolver',
    'node pr.mjs hilos --pr 12',
    'git push origin feature/12_Login',
    'git clone https://github.com/org/repo.git',
  ];
  for (const c of pasan) assert.equal(revisarTerminalGithub(c), null, c);
});

test('github: gh api escribe con -X, --method, -f, -F, --input o una mutación de GraphQL', () => {
  const niegan = [
    ['gh api -X POST repos/o/r/issues/1/comments -f body=x', /`gh api --method POST` escribe en GitHub/],
    ['gh api --method PATCH repos/o/r/pulls/1 -f title=x', /--method PATCH/],
    ['gh api --method=DELETE repos/o/r/git/refs/heads/x', /--method DELETE/],
    ['gh api -XPUT repos/o/r/pulls/1/merge', /--method PUT/],
    ['gh api -X $metodo repos/o/r/pulls/1', /método en una variable/],
    ['gh api repos/o/r/issues/1/comments -f body=listo', /con -f, -F o --input manda un POST/],
    ['gh api repos/o/r/pulls/1/reviews --input revision.json', /manda un POST/],
    ['gh api repos/o/r/pulls/1/comments -Fbody=@texto.md', /manda un POST/],
    ['gh api graphql -f query="mutation { resolveReviewThread(input: {threadId: \\"x\\"}) { thread { id } } }"', /`gh api graphql` con una mutación/],
    ["gh api graphql -f query='mutation($id: ID!) { addPullRequestReviewThreadReply(input: {pullRequestReviewThreadId: $id, body: \"ok\"}) { comment { id } } }' -f id=PRRT_x", /con una mutación/],
    ['gh api graphql -F query=@consulta.graphql', /con la consulta en un archivo no se puede revisar/],
    ['gh api graphql --input consulta.json', /consulta en un archivo/],
  ];
  for (const [c, esperado] of niegan) assert.match(revisarTerminalGithub(c) ?? '(pasó)', esperado, c);

  const pasan = [
    'gh api repos/o/r/pulls/1',
    'gh api repos/o/r/pulls/1/comments --jq ".[].body"',
    'gh api -X GET search/issues -f q="AB#123 in:body"',
    'gh api --method GET repos/o/r/commits/abc/check-runs',
    'gh api graphql -f query="{ repository(owner: \\"o\\", name: \\"r\\") { pullRequest(number: 1) { reviewThreads(first: 50) { nodes { id isResolved } } } } }"',
    "gh api graphql -f query='query($n: Int!) { viewer { login } }' -F n=1",
  ];
  for (const c of pasan) assert.equal(revisarTerminalGithub(c), null, c);
});

test('github: curl, Invoke-RestMethod y código contra la API de GitHub con un método de escritura se niegan', () => {
  const niegan = [
    ['curl -X POST https://api.github.com/repos/o/r/issues/1/comments -d "{}"', /una llamada POST a la API de GitHub/],
    ['curl -s -d \'{"body":"x"}\' https://api.github.com/repos/o/r/issues/1/comments', /POST \(envía datos\)/],
    ['curl --request PATCH https://api.github.com/repos/o/r/pulls/1', /PATCH/],
    ['Invoke-RestMethod -Uri https://api.github.com/repos/o/r/pulls -Method Post -Body $b', /una llamada POST/],
    ['irm https://api.github.com/repos/o/r/pulls/1/merge -Method:PUT', /PUT/],
    [`node -e "fetch('https://api.github.com/repos/o/r/issues/1/comments', { method: 'POST' })"`, /POST/],
    ['python -c "import requests; requests.delete(\'https://api.github.com/repos/o/r/git/refs/heads/x\')"', /DELETE/],
    ['curl -X POST -d \'{"query":"mutation { addComment(input: {subjectId: \\"x\\", body: \\"y\\"}) { clientMutationId } }"}\' https://api.github.com/graphql', /una mutación de GraphQL contra la API de GitHub/],
    ['curl -X POST -d @consulta.json https://api.github.com/graphql', /cuerpo en un archivo o una variable/],
    ['Invoke-RestMethod https://api.github.com/graphql -Method Post -Body $cuerpo', /cuerpo en un archivo o una variable/],
  ];
  for (const [c, esperado] of niegan) assert.match(revisarTerminalGithub(c) ?? '(pasó)', esperado, c);

  const pasan = [
    'curl -s https://api.github.com/repos/o/r/pulls/1',
    'Invoke-RestMethod -Uri https://api.github.com/repos/o/r/pulls -Method Get',
    'curl -G -d "q=AB%23123" https://api.github.com/search/issues',
    'curl -X POST -d \'{"query":"{ viewer { login } }"}\' https://api.github.com/graphql',
    'curl -X POST https://example.com/api -d "{}"',
    'curl -s https://github.com/org/repo/releases',
  ];
  for (const c of pasan) assert.equal(revisarTerminalGithub(c), null, c);
});

test('github: la terminal se lee en los formatos de Copilot y de VS Code, nunca el contenido de un archivo', () => {
  assert.match(motivo(copilot('powershell', { command: 'gh pr create --fill' })), /^\[Kit HU\] Escritura directa en GitHub: `gh pr create` escribe en GitHub\. /);
  assert.match(motivo(vscode('run_in_terminal', { command: 'gh pr merge 1', explanation: 'x', isBackground: false })), /gh pr merge/);
  assert.match(motivo(copilot('bash', 'gh issue comment 1 -b x')), /gh issue comment/);
  assert.match(motivo(copilot('write_bash', { sessionId: '1', input: 'gh pr comment 1 -b x\n' })), /gh pr comment/);
  assert.match(motivo(copilot('bash', { command: 'gh pr merge 1' })), PIE);
  assert.equal(decidirGithub(copilot('powershell', { command: 'gh pr view 1 --json title' })), null);
  assert.equal(decidirGithub(copilot('create', { path: 'LEEME.md', file_text: 'gh pr create --fill' })), null);
  assert.equal(decidirGithub(vscode('create_file', { filePath: 'x.ps1', content: 'gh api -X POST repos/o/r/issues/1/comments' })), null);
  assert.equal(decidirGithub({}), null);
  assert.equal(decidirGithub(copilot('bash', 'no es JSON {')), null);
});
