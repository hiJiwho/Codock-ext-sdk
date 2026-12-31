import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const ROOT = path.resolve(import.meta.dirname, '..');

test('v2/registry.json matches bodock-bdm-2.0.2.zip digest and size', () => {
  const reg = JSON.parse(fs.readFileSync(path.join(ROOT, 'v2/registry.json'), 'utf8'));
  assert.equal(reg.schemaVersion, 2);
  const pkg = reg.packages.find((p) => p.id === 'bodock-bdm');
  assert.ok(pkg, 'bodock-bdm package entry must exist');
  assert.equal(pkg.version, '2.0.2');
  assert.equal(pkg.url, 'https://adds.sdks.codock.753210.xyz/v2/dist/bodock-bdm-2.0.2.zip');

  const zipPath = path.join(ROOT, 'v2/dist/bodock-bdm-2.0.2.zip');
  const zipBuf = fs.readFileSync(zipPath);
  const actualSha = crypto.createHash('sha256').update(zipBuf).digest('hex');
  assert.equal(zipBuf.length, pkg.sizeBytes);
  assert.equal(actualSha, pkg.sha256);
});
