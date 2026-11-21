// SPDX-License-Identifier: Apache-2.0
/** 正式 HTTP：红灯刷新回执失败后，旧绿灯不得验收；故障解除新绿灯落库后可验收。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { spawn, spawnSync } from 'node:child_process';
import { getConfig } from '../src/config.js';
import { openStore } from '../src/db.js';

const NODE = process.execPath; const REPO = process.cwd();
const EVIDENCE_DIR = path.resolve(process.env.STALE_GREEN_EVIDENCE_DIR || 'demo/evidence/accept-stale-green');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-stalegreen-'));
const worktree = path.join(root, 'wt'); fs.mkdirSync(worktree, { recursive: true });
const git = (args, cwd = worktree) => { const r = spawnSync('git', args, { cwd, encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return r.stdout.trim(); };
git(['init', '-q', '-b', 'main']); git(['config', 'user.name', 'fixture']); git(['config', 'user.email', 'fixture@example.invalid']);
fs.writeFileSync(path.join(worktree, 'a.txt'), 'base\n'); git(['add', '-A']); git(['commit', '-qm', 'base']);
const planHead = git(['rev-parse', 'HEAD']);
let ciMode = 'success'; let delayNext = false; let delayResolve = null; let releaseDelay = null;
const armDelay = (mode) => { ciMode = mode; delayNext = true; return new Promise((r) => { delayResolve = r; }); };
const mock = http.createServer(async (req, res) => {
  for await (const _ of req) { /* drain */ }
  const u = new URL(req.url, 'http://x'); const send = (c, o) => { res.writeHead(c, { 'content-type': 'application/json' }); res.end(JSON.stringify(o)); };
  if (u.pathname === '/repos/fixture/repo/pulls/31' && req.method === 'GET') return send(200, { number: 31, html_url: 'https://example.invalid/pr/31', state: 'open', draft: true, base: { ref: 'main', repo: { full_name: 'fixture/repo' } }, head: { ref: 'wb/plan', sha: planHead, repo: { full_name: 'fixture/repo' } } });
  if (u.pathname === '/repos/fixture/repo/actions/runs') {
    const sha = u.searchParams.get('head_sha') || planHead;
    if (delayNext) { delayNext = false; delayResolve(); await new Promise((r) => { releaseDelay = r; }); }
    const conclusion = ciMode === 'failure' ? 'failure' : 'success';
    return send(200, { workflow_runs: [{ id: 1, name: 'build', status: 'completed', conclusion, head_sha: sha, html_url: 'https://example.invalid/ci/1' }] });
  }
  if (u.pathname === '/repos/fixture/repo') return send(200, { default_branch: 'main' });
  return send(404, { message: 'not found' });
});
await new Promise((r) => mock.listen(0, '127.0.0.1', r));
function freePort() { return new Promise((resolve, reject) => { const s = net.createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)); }); s.on('error', reject); }); }
async function waitHealth(port, ms = 60_000) { const end = Date.now() + ms; while (Date.now() < end) { try { const r = await fetch(`http://127.0.0.1:${port}/api/health`); if (r.ok) return true; } catch { /* retry */ } await new Promise((r) => setTimeout(r, 300)); } return false; }
async function api(port, method, p) { const res = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers: { 'x-workbench-token': 'stale-token', 'content-type': 'application/json' } }); let data = null; try { data = await res.json(); } catch { /* ignore */ } return { status: res.status, data }; }
const env = { ...process.env, HOME: root, WORKBENCH_ROOT: root, WORKBENCH_DATA_DIR: path.join(root, 'data'), WORKBENCH_PROJECTS_DIR: path.join(root, 'projects'), WORKBENCH_API_TOKEN: 'stale-token', WORKBENCH_HOST: '127.0.0.1', GITHUB_TOKEN: 'fixture-token', GITHUB_API_BASE: `http://127.0.0.1:${mock.address().port}`, GITHUB_PUSH: 'false', GITHUB_CREATE_PR: 'false', MAX_TOTAL_TOKENS: '10000000', MAX_COST_CNY: '100' };
for (const f of ['bin', 'src', 'web', 'package.json']) fs.symlinkSync(path.join(REPO, f), path.join(root, f));
fs.mkdirSync(path.join(root, 'data'), { recursive: true });
const config = getConfig({ paths: { root, dataDir: path.join(root, 'data'), dbPath: path.join(root, 'data/workbench.db'), projectsDir: path.join(root, 'projects'), worktreesDir: path.join(root, 'worktrees'), artifactsDir: path.join(root, 'artifacts'), logsDir: path.join(root, 'logs'), agentsDir: path.join(root, 'agents'), dshHome: path.join(root, 'agents/dsh'), claudeHome: path.join(root, 'agents/claude') }, github: { token: 'fixture-token', apiBase: `http://127.0.0.1:${mock.address().port}`, push: false, createPr: false, autoCreateRepo: false } });
const makeStore = () => openStore(config.paths.dbPath);
const s0 = makeStore();
const project = s0.createProject({ id: 'proj_stale', name: 'stale', localPath: worktree, defaultBranch: 'main', testCommand: 'true', agentKind: 'custom', auditProvider: 'openai', remotePushAuthorized: true, ciRequired: true, config: { publish: true, required_checks: ['build'] } });
const plan = s0.createPlan({ id: 'plan_stale', projectId: project.id, runId: 'seed', goal: 'stale', title: 'stale' });
const greenEvidence = (seq = 0) => ({ status: 'passed', conclusion: 'success', sha: planHead, requiredSha: planHead, mismatched: [], missingChecks: [], refreshSeq: seq, runs: [{ id: 1, name: 'build', status: 'completed', conclusion: 'success', headSha: planHead }] });
function makeRun(id) {
  const st = makeStore();
  st.createRun({ id, projectId: project.id, planId: plan.id, goal: 'stale', status: 'awaiting_acceptance', verificationStatus: 'CI_PASSED' });
  st.updateRun(id, { verified_sha: planHead, result_json: { planHead, ciEvidence: greenEvidence(0) } });
  st.createAction({ id: 'pr_' + id, runId: id, type: 'github-pr', status: 'done', payload: { owner: 'fixture', repo: 'repo', head: 'wb/plan', base: 'main', sha: planHead }, result: { pr: { number: 31, url: 'https://example.invalid/pr/31', draft: true, head: 'wb/plan', base: 'main', sha: planHead }, sha: planHead } });
  st.createAction({ id: 'ci_' + id, runId: id, type: 'github-ci', status: 'done', payload: { owner: 'fixture', repo: 'repo', sha: planHead }, result: greenEvidence(0) });
  st.close();
}s0.close();
const port = await freePort();
const sup = spawn(NODE, [path.join(REPO, 'supervisor/workbench-supervisor.mjs'), '--root', root, '--port', String(port), '--max-restarts', '2'], { cwd: root, env: { ...env, WORKBENCH_PORT: String(port) }, stdio: ['ignore', fs.openSync(path.join(root, 'sup.log'), 'a'), fs.openSync(path.join(root, 'sup.log'), 'a')] });
const results = {};
const runOf = (id) => { const s = makeStore(); try { return s.getRun(id); } finally { s.close(); } };
const actionsOf = (id) => { const s = makeStore(); try { return s.listActions(id); } finally { s.close(); } };
const eventsOf = (id) => { const s = makeStore(); try { return s.listEvents({ runId: id }); } finally { s.close(); } };
try {
  assert.ok(await waitHealth(port), fs.readFileSync(path.join(root, 'sup.log'), 'utf8'));
  makeRun('run_stale_base'); makeRun('run_stale_missing'); makeRun('run_stale_write');
  // 基线：合法未刷新绿灯可直接验收 200。
  const base = await api(port, 'POST', '/api/runs/run_stale_base/accept');
  assert.equal(base.status, 200, JSON.stringify(base));
  assert.equal(runOf('run_stale_base').status, 'accepted'); results.baselineGreen = { acceptStatus: base.status, status: 'accepted' };
  // A) 先合法绿灯 → 红灯刷新时 CI action 缺失，回执整体回滚。
  ciMode = 'success'; const greenA = await api(port, 'POST', '/api/runs/run_stale_missing/ci-refresh');
  assert.equal(greenA.status, 200, JSON.stringify(greenA));
  assert.equal(Number(runOf('run_stale_missing').ci_refresh_seq), 1);
  const waitA = armDelay('failure');
  const refreshA = api(port, 'POST', '/api/runs/run_stale_missing/ci-refresh');
  await waitA;
  const del = makeStore(); del.db.prepare('DELETE FROM actions WHERE id=?').run('ci_run_stale_missing'); del.close();
  releaseDelay(); const refreshARes = await refreshA;
  const runA = runOf('run_stale_missing');
  assert.equal(Number(runA.ci_refresh_seq), 2);
  assert.equal(runA.verification_status, 'CI_PASSED', 'failed receipt must roll back red write');
  assert.equal(Number(runA.result_json?.ciEvidence?.refreshSeq || 0), 1);
  const acceptA = await api(port, 'POST', '/api/runs/run_stale_missing/accept');
  assert.equal(acceptA.status, 400, JSON.stringify(acceptA));
  assert.equal(acceptA.data?.error?.code, 'CI_REFRESH_STALE');
  assert.equal(runA.result_json?.acceptedSha, undefined); assert.equal(runA.result_json?.acceptedAt, undefined);
  assert.equal(eventsOf('run_stale_missing').filter((e) => e.type === 'run_accepted').length, 0);
  results.missingReceipt = { refreshStatus: refreshARes.status, refreshApplied: refreshARes.data?.data?.applied ?? null, refreshReason: refreshARes.data?.data?.reason ?? null, runSeq: runA.ci_refresh_seq, evidenceSeq: runA.result_json?.ciEvidence?.refreshSeq, acceptStatus: acceptA.status, acceptCode: acceptA.data?.error?.code, acceptedShaAbsent: true, acceptedAtAbsent: true, acceptedEvents: 0 };
  // 故障解除：恢复 action，新绿灯落库，Run/action 序号一致，正常验收。
  const restore = makeStore(); restore.createAction({ id: 'ci_run_stale_missing', runId: 'run_stale_missing', type: 'github-ci', status: 'done', payload: { owner: 'fixture', repo: 'repo', sha: planHead }, result: greenEvidence(1) }); restore.close();
  ciMode = 'success'; delayNext = false; const recoverA = await api(port, 'POST', '/api/runs/run_stale_missing/ci-refresh');
  assert.equal(recoverA.status, 200, JSON.stringify(recoverA));
  const runRecoverA = runOf('run_stale_missing'); const actionRecoverA = actionsOf('run_stale_missing').filter((a) => a.type === 'github-ci').at(-1);
  assert.equal(Number(runRecoverA.result_json?.ciEvidence?.refreshSeq), Number(runRecoverA.ci_refresh_seq));
  assert.equal(Number(actionRecoverA?.result_json?.refreshSeq), Number(runRecoverA.ci_refresh_seq));
  const acceptRecoverA = await api(port, 'POST', '/api/runs/run_stale_missing/accept');
  assert.equal(acceptRecoverA.status, 200, JSON.stringify(acceptRecoverA));
  results.missingRecovery = { runSeq: runRecoverA.ci_refresh_seq, evidenceSeq: runRecoverA.result_json?.ciEvidence?.refreshSeq, actionSeq: actionRecoverA?.result_json?.refreshSeq, acceptStatus: acceptRecoverA.status, acceptedSha: runOf('run_stale_missing').result_json?.acceptedSha };
  // B) 先合法绿灯 → 红灯刷新时 CI action 写入临时失败（触发器），事务回滚。
  ciMode = 'success'; const greenB = await api(port, 'POST', '/api/runs/run_stale_write/ci-refresh');
  assert.equal(greenB.status, 200, JSON.stringify(greenB));
  const trig = makeStore(); trig.db.exec("CREATE TRIGGER fail_ci_action BEFORE UPDATE ON actions WHEN NEW.id='ci_run_stale_write' BEGIN SELECT RAISE(ABORT,'simulated write failure'); END;"); trig.close();
  ciMode = 'failure'; delayNext = false;
  const refreshB = await api(port, 'POST', '/api/runs/run_stale_write/ci-refresh');
  assert.notEqual(refreshB.status, 200, JSON.stringify(refreshB));
  const runB = runOf('run_stale_write');
  assert.equal(Number(runB.ci_refresh_seq), 2);
  assert.equal(runB.verification_status, 'CI_PASSED');
  assert.equal(Number(runB.result_json?.ciEvidence?.refreshSeq || 0), 1);
  const acceptB = await api(port, 'POST', '/api/runs/run_stale_write/accept');
  assert.equal(acceptB.status, 400, JSON.stringify(acceptB));
  assert.equal(acceptB.data?.error?.code, 'CI_REFRESH_STALE');
  assert.equal(runB.result_json?.acceptedSha, undefined); assert.equal(runB.result_json?.acceptedAt, undefined);
  assert.equal(eventsOf('run_stale_write').filter((e) => e.type === 'run_accepted').length, 0);
  results.temporaryWriteFailure = { refreshStatus: refreshB.status, runSeq: runB.ci_refresh_seq, evidenceSeq: runB.result_json?.ciEvidence?.refreshSeq, acceptStatus: acceptB.status, acceptCode: acceptB.data?.error?.code, acceptedShaAbsent: true, acceptedAtAbsent: true, acceptedEvents: 0 };
  const drop = makeStore(); drop.db.exec('DROP TRIGGER fail_ci_action'); drop.close();
  ciMode = 'success'; const recoverB = await api(port, 'POST', '/api/runs/run_stale_write/ci-refresh');
  assert.equal(recoverB.status, 200, JSON.stringify(recoverB));
  const runRecoverB = runOf('run_stale_write'); const actionRecoverB = actionsOf('run_stale_write').filter((a) => a.type === 'github-ci').at(-1);
  assert.equal(Number(runRecoverB.result_json?.ciEvidence?.refreshSeq), Number(runRecoverB.ci_refresh_seq));
  assert.equal(Number(actionRecoverB?.result_json?.refreshSeq), Number(runRecoverB.ci_refresh_seq));
  const acceptRecoverB = await api(port, 'POST', '/api/runs/run_stale_write/accept');
  assert.equal(acceptRecoverB.status, 200, JSON.stringify(acceptRecoverB));
  results.writeRecovery = { runSeq: runRecoverB.ci_refresh_seq, evidenceSeq: runRecoverB.result_json?.ciEvidence?.refreshSeq, actionSeq: actionRecoverB?.result_json?.refreshSeq, acceptStatus: acceptRecoverB.status, acceptedSha: runOf('run_stale_write').result_json?.acceptedSha };
  const evidence = { kind: 'accept-stale-green', candidateSha: spawnSync('git', ['rev-parse', 'HEAD'], { cwd: REPO, encoding: 'utf8' }).stdout.trim(), planHead, results, at: new Date().toISOString() };
  fs.mkdirSync(EVIDENCE_DIR, { recursive: true }); fs.writeFileSync(path.join(EVIDENCE_DIR, 'run.json'), JSON.stringify(evidence, null, 2));
  console.log(JSON.stringify({ ok: true, evidence: path.relative(REPO, path.join(EVIDENCE_DIR, 'run.json')), results }));
} finally { try { sup.kill('SIGKILL'); } catch { /* ignore */ } try { const s = JSON.parse(fs.readFileSync(path.join(root, 'data/supervisor/state.json'), 'utf8')); if (s.childPid) process.kill(s.childPid, 'SIGKILL'); } catch { /* ignore */ } mock.close(); }
