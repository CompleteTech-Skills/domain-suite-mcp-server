import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { alternatives, entries, generated, groups, readJson } from '../scripts/catalog.js';
import { capabilities } from '../src/providers/base.js';
import { bulkProviders, providers } from '../src/registry.js';
import { Budget, Limits } from '../src/http.js';

test('catalog decisions have evidence, a unique stable ID and a reproducible disposition', () => {
  const fields = ('id operator aliases upstream links checked operation transport capabilities tlds idn evidence ' +
    'auth env fees quotas batchSize restrictions sandbox paths tests verification decision reason unblock').split(' ');
  const ids = new Set<string>();
  for (const {file, entries} of groups) {
    assert.ok(existsSync('docs/sources/' + file), file);
    readJson('docs/sources/' + file);
    for (const row of entries) {
      for (const field of fields) {
        const value = Reflect.get(row, field);
        assert.ok(value != null && value !== '', row.id + '/' + field);
      }
      assert.match(row.id, /^[a-z0-9][a-z0-9-]*$/);
      assert.ok(!ids.has(row.id), row.id);
      ids.add(row.id);
      assert.match(row.checked, /^\d{4}-\d{2}-\d{2}$/);
      assert.ok(['implemented', 'blocked', 'duplicate', 'excluded'].includes(row.decision), row.id);
      assert.ok(row.links.length && row.links.every(link => /^https?:\/\//.test(link)), row.id);
      assert.ok(row.env.every(key => /^[A-Z][A-Z0-9_]*$/.test(key)), row.id);
      assert.ok(row.reason.length > 5, row.id);
      if (row.decision === 'blocked') assert.ok(row.unblock.length > 10, row.id);
      if (row.decision !== 'implemented') assert.equal(row.verification, 'documentation', row.id);
    }
  }
  const receipt = readJson('docs/sources/directories.json');
  const digest = createHash('sha256').update(readFileSync(receipt.queue)).digest('hex');
  assert.equal(digest, receipt.queueSha256);
  for (const line of readFileSync(receipt.queue, 'utf8').trim().split('\n')) {
    for (const id of JSON.parse(line).catalogHints ?? []) assert.ok(ids.has(id), id);
  }
});

test('every implemented catalog contract matches an installed adapter and fixtures in both directions', () => {
  const remaining = new Set(providers.keys());
  for (const row of entries.filter(c => c.decision === 'implemented')) {
    const p = providers.get(row.id);
    assert.ok(p && remaining.delete(row.id), row.id);
    assert.equal(row.verification, 'fixture', row.id);
    assert.equal(row.upstream, p.upstream, row.id);
    assert.equal(row.batchSize, p.batchSize, row.id);
    assert.deepEqual([...row.capabilities].sort(), capabilities(p).sort(), row.id);
    const keys = [...p.credentials, ...p.optional ?? []];
    assert.deepEqual([...row.env].sort(), keys.sort(), row.id);
    for (const key of [...p.bulkCredentials ?? [], ...p.suggestCredentials ?? []]) assert.ok(keys.includes(key), row.id);
    assert.ok(row.paths.length && row.tests.length, row.id);
    for (const path of [...row.paths, ...row.tests]) assert.ok(existsSync(path), path);
    assert.equal(!!p.register, ['cloudflare', 'porkbun'].includes(p.id), p.id);
  }
  assert.deepEqual([...remaining], []);
  const folded = [...Object.keys(alternatives), ...Object.values(alternatives).flat()];
  assert.equal(folded.length, new Set(folded).size);
  for (const id of folded) assert.ok(providers.has(id), id);
});

test('CLI manifest, request budgets and generated setup match the registry', async () => {
  const profiles = bulkProviders();
  assert.deepEqual(readJson('docs/bulk-providers.json'), JSON.parse(JSON.stringify(profiles)), 'npm run sync:bulk');
  for (const row of profiles) {
    const p = providers.get(row.id)!;
    assert.ok(p.check && p.bulk !== false, row.id);
    const budget = new Budget(new Limits(), false);
    assert.equal(await budget.run(p, async () => true, row.batchSize), true);
  }
  for (const [file, body] of generated()) {
    // Keep failure output bounded and free of environment contents.
    assert.ok(readFileSync(file, 'utf8') === body, 'Run npm run sync:catalog to refresh ' + file);
  }
});
