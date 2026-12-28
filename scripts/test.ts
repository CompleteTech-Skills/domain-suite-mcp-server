import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { providers } from '../src/registry.js';
import { capabilities } from '../src/providers/base.js';

// Tests run in isolated processes because socket and fetch mocks are process-wide.
// Record only provider and operation IDs. No domains, payloads or credentials.
const report = mkdtempSync(join(tmpdir(), 'domain-suite-tests-'));
try {
  const files = readdirSync('tests').filter(name => name.endsWith('.test.ts')).map(name => join('tests', name));
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'SystemRoot', 'TEMP', 'TMP', 'TMPDIR', 'LANG']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const run = spawnSync(process.execPath, [
    '--import', 'tsx', '--import', './tests/fixtures/offline.mjs', '--test', '--test-concurrency=4', ...files,
  ], {
    stdio: 'inherit', env: { ...env, DOMAIN_TEST_REPORT: report, DOMAIN_PURCHASE_MODE: 'disabled' },
  });
  const seen = new Set(readdirSync(report).flatMap(name => readFileSync(join(report, name), 'utf8').trim().split('\n')));
  const required = Array.from(providers.values()).flatMap(p => capabilities(p).map(op => p.id + '/' + op));
  const missing = required.filter(key => !seen.has(key));
  console.log('Public tool capabilities exercised: ' + (required.length - missing.length) + '/' + required.length);
  if (missing.length) console.error('Missing normalized fixture results:', missing.join(', '));
  if (run.status !== 0 || missing.length) process.exitCode = 1;
} finally {
  rmSync(report, { recursive: true, force: true });
}
