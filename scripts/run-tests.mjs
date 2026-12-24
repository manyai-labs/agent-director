#!/usr/bin/env node
/**
 * Runs all self-contained Chief of Staff automated test suites sequentially.
 *
 * Usage:
 *   npm test
 *   node scripts/run-tests.mjs [--skip-ui]
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const rootDir = path.resolve(new URL('..', import.meta.url).pathname);
const skipUi = process.argv.includes('--skip-ui');

const serverEntry = path.join(rootDir, 'server/dist/index.js');
const webIndex = path.join(rootDir, 'web/dist/index.html');
if (!fs.existsSync(serverEntry) || (!skipUi && !fs.existsSync(webIndex))) {
  console.error('Build artifacts missing. Run `npm run build` before `npm test`.');
  process.exit(1);
}

const suites = [
  'tests/security.mjs',
  'tests/phase2-runtime.mjs',
  'tests/phase3-moonshots.mjs',
  'tests/settings-v2.mjs',
  'tests/regression-v2.mjs',
  'tests/phase4-100x.mjs',
  'tests/legal-workbench.mjs',
  ...(skipUi ? [] : ['tests/ui-e2e.mjs']),
];

const results = [];
let failed = 0;

for (const suite of suites) {
  console.log(`\n========================================`);
  console.log(`RUNNING: ${suite}`);
  console.log(`========================================`);
  const t0 = Date.now();
  const proc = spawnSync(process.execPath, [path.join(rootDir, suite)], {
    cwd: rootDir,
    stdio: 'inherit',
  });
  const ms = Date.now() - t0;
  const ok = proc.status === 0 && !proc.signal;
  results.push({ suite, ok, ms, status: proc.status ?? 1, signal: proc.signal });
  if (!ok) failed++;
}

console.log(`\n========================================`);
console.log(`TEST SUMMARY (${results.length - failed}/${results.length} suites passed)`);
console.log(`========================================`);
for (const r of results) {
  const tag = r.ok ? 'PASS' : 'FAIL';
  const detail = r.signal ? `signal ${r.signal}` : `exit ${r.status}`;
  console.log(`${tag} ${r.suite} (${(r.ms / 1000).toFixed(1)}s${r.ok ? '' : `, ${detail}`})`);
}

process.exit(failed > 0 ? 1 : 0);
