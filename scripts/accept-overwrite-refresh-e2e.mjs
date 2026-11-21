// SPDX-License-Identifier: Apache-2.0
/** 两 Workbench 进程：A 验收暂停在最终写入前，B 刷新新绿灯；验收不得把 evidence 改回旧序号。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { getConfig } from '../src/config.js';
import { openStore } from '../src/db.js';
import { pathToFileURL } from 'node:url';

const NODE = process.execPath; const REPO = process.cwd();
const EVIDENCE_DIR = path.resolve(process.env.ACCEPT_OVERWRITE_EVIDENCE_DIR || 'demo/evidence/accept-overwrite-refresh');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-acceptover-'));
const worktree = path.join(root, 'wt'); fs.mkdirSync(worktree, { recursive: true });
const git = (args, cwd = worktree) => { const r = spawnSync('git', args, { cwd, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
git(['init', '-q', '-b', 'main']); git(['config', 'user.name', 'fixture']); git(['config', 'user.email', 'fixture@example.invalid']);
fs.writeFileSync(path.join(worktree, 'a.txt'), 'base\n'); git(['add', '-A']); git(['commit', '-qm', 'base']);
const planHead = git(['rev-parse', 'HEAD']);
let ciMode = 'success';
const mock = http.createServer(async (req, res) => {
  for await (const _ of req) { /* drain */ }
  const u = new URL(req.url, 'http://x'); const send = (c, o) => { res.writeHead(c, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (u.pathname === '/repos/fixture/repo/pulls/31' && req.method === 'GET') return send(200, { number: 31, html_url: 'https://example.invalid/pr/31', state: 'open', draft: true, base: { ref: 'main', repo: { full_name: 'fixture/repo' } }, head: { ref: 'wb/plan', sha: planHead, repo: { full_name: 'fixture/repo' } } });
  if (u.pathname === '/repos/fixture/repo/actions/runs') {
    const sha = u.searchParams.get('head_sha') || planHead; const conclusion = ciMode === 'failure' ? 'failure' : 'success';
    return send(200, { workflow_runs: [{ id: 1, name: 'build', status: 'completed', conclusion, head_sha: sha, html_url: 'https://example.invalid/ci/1' }] });
  }
  if (u.pathname === '/repos/fixture/repo') return send(200, { default_branch: 'main' });
  return send(404, { message: 'not found' });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
function freePort() { return new Promise((resolve, reject) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); s.on('error', reject); }); }
async function waitHealth(port, ms = 60_000) { const end = Date.now() + ms; while (Date.now() < end) { try { const r = await fetch(`http://127.0.0.1:${port}/api/health`); if (r.ok) return true; } catch { /* retry */ } await new Promise((r) => setTimeout(r, 300)); } return false; }
async function api(port, method, p) { const res = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { 'x-workbench-token': 'overwrite-token', 'content-type': 'application/json' } }); let data = null; try { data = await res.json(); } catch { /* ignore */ } return { status: res.status, data }; }
const env = { ...process.env, HOME: root, WORKBENCH_ROOT: root, WORKBENCH_DATA_DIR: path.join(root, 'data'), WORKBENCH_PROJECTS_DIR: path.join(root, 'projects'), WORKBENCH_API_TOKEN: 'overwrite-token', WORKBENCH_HOST: '127.0.0.1', GITHUB_TOKEN: 'fixture-token', GITHUB_API_BASE: `http://127.0.0.1:${mock.address().port}`, GITHUB_PUSH: 'false', GITHUB_CREATE_PR: 'false', MAX_TOTAL_TOKENS: '10000000', MAX_COST_CNY: '100' };
for (const f of ['bin', 'src', 'web', 'package.json']) fs.symlinkSync(path.join(REPO, f), path.join(root, f));
fs.mkdirSync(path.join(root, 'data'), { recursive: true });
const config = getConfig({ paths: { root, dataDir: path.join(root, 'data'), dbPath: path.join(root, 'data/workbench.db'), projectsDir: path.join(root, 'projects'), worktreesDir: path.join(root, 'worktrees'), artifactsDir: path.join(root, 'artifacts'), logsDir: path.join(root, 'logs'), agentsDir: path.join(root, 'agents'), dshHome: path.join(root, 'agents/dsh'), claudeHome: path.join(root, 'agents/claude') }, github: { token: 'fixture-token', apiBase: `http://127.0.0.1:${mock.address().port}`, push: false, createPr: false, autoCreateRepo: false } });
const makeStore = () => openStore(config.paths.dbPath);
const s0 = makeStore();
const project = s0.createProject({ id: 'proj_overwrite', name: 'overwrite', localPath: worktree, defaultBranch: 'main', testCommand: 'true', agentKind: 'custom', auditProvider: 'openai', remotePushAuthorized: true, ciRequired: true, config: { publish: true, required_checks: ['build'] } });
const plan = s0.createPlan({ id: 'plan_overwrite', projectId: project.id, runId: 'seed', goal: 'overwrite', title: 'overwrite' });
s0.close();
const green = (seq) => ({ status: 'passed', conclusion: 'success', sha: planHead, requiredSha: planHead, mismatched: [], missingChecks: [], refreshSeq: seq, runs: [{ id: 1, name: 'build', status: 'completed', conclusion: 'success', headSha: planHead }] });
function seedRun(id, seq = 1) {
  const s = makeStore();
  s.createRun({ id, projectId: project.id, planId: plan.id, goal: 'overwrite', status: 'awaiting_acceptance', verificationStatus: 'CI_PASSED' });
  s.updateRun(id, { verified_sha: planHead, result_json: { planHead, ciEvidence: green(seq) } });
  s.db.prepare('UPDATE runs SET ci_refresh_seq=? WHERE id=?').run(seq, id);
  s.createAction({ id: 'pr_' + id, runId: id, type: 'github-pr', status: 'done', payload: { owner: 'fixture', repo: 'repo', head: 'wb/plan', base: 'main', sha: planHead }, result: { pr: { number: 31, url: 'https://example.invalid/pr/31', draft: true, head: 'wb/plan', base: 'main', sha: planHead }, sha: planHead } });
  s.createAction({ id: 'ci_' + id, runId: id, type: 'github-ci', status: 'done', payload: { owner: 'fixture', repo: 'repo', sha: planHead }, result: green(seq) });
  s.close();
}
const hookFile = path.join(root, 'accept-hook.fired');
const hookPath = path.join(root, 'hook.mjs');
const hookModule = pathToFileURL(path.join(REPO, 'src/db.js')).href;
fs.writeFileSync(hookPath, `import fs from 'node:fs';\nimport { Store } from ${JSON.stringify(hookModule)};\nconst orig=Store.prototype.acceptRunIfCurrent;\nStore.prototype.acceptRunIfCurrent=function(...args){ const f=process.env.ACCEPT_HOOK_FILE; if(f){ fs.writeFileSync(f,'paused'); Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,5000); } return orig.apply(this,args); };\n`);
const ports = [await freePort(), await freePort()];
const procs = [];
const startServer = async (port, i, extraEnv = {}) => { const p = spawn(NODE, [path.join(REPO, 'bin/workbench.js'), 'serve'], { cwd: root, env: { ...env, ...extraEnv, WORKBENCH_PORT: String(port) }, stdio: ['ignore', fs.openSync(path.join(root, `serve${i}.log`), 'a'), fs.openSync(path.join(root, `serve${i}.log`), 'a')] }); procs.push(p); assert.ok(await waitHealth(port), fs.readFileSync(path.join(root, `serve${i}.log`), 'utf8')); };
const runOf = (id) => { const s = makeStore(); try { return s.getRun(id); } finally { s.close(); } };
const actionsOf = (id) => { const s = makeStore(); try { return s.listActions(id); } finally { s.close(); } };
const eventsOf = (id) => { const s = makeStore(); try { return s.listEvents({ runId: id }); } finally { s.close(); } };
const results = {};
try {
  await startServer(ports[0], 0, { NODE_OPTIONS: `--import ${pathToFileURL(hookPath).href}`, ACCEPT_HOOK_FILE: hookFile });
  await startServer(ports[1], 1);
  seedRun('run_overwrite');
  const acceptPromise = api(ports[0], 'POST', '/api/runs/run_overwrite/accept');
  const until = Date.now() + 20_000; while (!fs.existsSync(hookFile) && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
  assert.ok(fs.existsSync(hookFile), 'accept hook must fire before final write');
  ciMode = 'success'; const refresh = await api(ports[1], 'POST', '/api/runs/run_overwrite/ci-refresh');
  assert.equal(refresh.status, 200, JSON.stringify(refresh));
  const afterRefresh = runOf('run_overwrite');
  assert.equal(Number(afterRefresh.ci_refresh_seq), 2);
  assert.equal(Number(afterRefresh.result_json?.ciEvidence?.refreshSeq), 2);
  const accept = await acceptPromise;
  assert.equal(accept.status, 200, JSON.stringify(accept));
  const finalRun = runOf('run_overwrite');
  assert.equal(finalRun.status, 'accepted');
  assert.equal(Number(finalRun.result_json?.ciEvidence?.refreshSeq), 2, 'acceptance must preserve newer CI evidence');
  assert.equal(Number(finalRun.ci_refresh_seq), 2);
  const ciAction = actionsOf('run_overwrite').filter((a) => a.type === 'github-ci').at(-1);
  assert.equal(Number(ciAction?.result_json?.refreshSeq), 2);
  assert.equal(eventsOf('run_overwrite').filter((e) => e.type === 'run_accepted').length, 1);
  results.newGreenAccept = { acceptStatus: accept.status, runStatus: finalRun.status, runSeq: finalRun.ci_refresh_seq, evidenceSeq: finalRun.result_json?.ciEvidence?.refreshSeq, actionSeq: ciAction?.result_json?.refreshSeq, successEvents: 1, acceptedSha: finalRun.result_json?.acceptedSha };
  // 新红灯：A 暂停验收，B 写入红灯；验收拒绝且无凭证/事件。
  seedRun('run_overwrite_red', 1);
  fs.rmSync(hookFile, { force: true });
  const redAcceptPromise = api(ports[0], 'POST', '/api/runs/run_overwrite_red/accept');
  const until2 = Date.now() + 20_000; while (!fs.existsSync(hookFile) && Date.now() < until2) await new Promise((r) => setTimeout(r, 50));
  assert.ok(fs.existsSync(hookFile));
  ciMode = 'failure'; const redRefresh = await api(ports[1], 'POST', '/api/runs/run_overwrite_red/ci-refresh');
  assert.equal(redRefresh.status, 200, JSON.stringify(redRefresh));
  const redAccept = await redAcceptPromise;
  assert.equal(redAccept.status, 400, JSON.stringify(redAccept));
  const redRun = runOf('run_overwrite_red');
  assert.equal(redRun.status, 'awaiting_acceptance');
  assert.equal(redRun.verification_status, 'CI_FAILED');
  assert.equal(redRun.result_json?.acceptedSha, undefined); assert.equal(redRun.result_json?.acceptedAt, undefined);
  assert.equal(eventsOf('run_overwrite_red').filter((e) => e.type === 'run_accepted').length, 0);
  results.newRedReject = { refreshStatus: redRefresh.status, acceptStatus: redAccept.status, acceptCode: redAccept.data?.error?.code || null, finalStatus: redRun.status, verification: redRun.verification_status, acceptedShaAbsent: true, acceptedAtAbsent: true, successEvents: 0 };
  const evidence = { kind: 'accept-overwrite-refresh', candidateSha: spawnSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, encoding: 'utf8' }).stdout.trim(), planHead, results, at: new Date().toISOString() };
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true }); fs.writeFileSync(path.join(EVIDENCE_DIR, 'run.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ ok: true, evidence: path.relative(REPO, path.join(EVIDENCE_DIR, 'run.json')), results }));
} finally { for (const p of procs) { try { p.kill('SIGKILL'); } catch { /* ignore */ } } mock.close(); }
