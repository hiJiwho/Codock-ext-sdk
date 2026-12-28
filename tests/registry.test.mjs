import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { ROOT, tmpDir, copyRepoSubset, writeMiniSdk } from './helpers.mjs';
import { buildRegistry, validateRegistryJsonStructure } from '../scripts/build_registry.mjs';
import { createDeterministicZip, preflightZip } from '../src/zip.mjs';
import { validateExtSdkManifest, validateGlobalSdkNamespaces } from '../src/sdk-manager.mjs';

test('repo manifests: kind/requiresLang/targets', () => {
  const w = JSON.parse(fs.readFileSync(path.join(ROOT, 'sdks/web-bdm/sdk.manifest.json'), 'utf8'));
  const f = JSON.parse(fs.readFileSync(path.join(ROOT, 'sdks/flutter-bdm/sdk.manifest.json'), 'utf8'));
  assert.deepEqual([w.kind, w.requiresLang, w.targets], ['ext', ['html-ts'], ['web.BDM']]);
  assert.deepEqual([f.kind, f.requiresLang, f.targets], ['ext', ['flutter'], ['flutter.BDM']]);
  assert.equal(validateExtSdkManifest(w, { sdkDir: path.join(ROOT, 'sdks/web-bdm') }).ok, true);
  assert.equal(validateExtSdkManifest(f, { sdkDir: path.join(ROOT, 'sdks/flutter-bdm') }).ok, true);
});

test('committed registry.json: sha256/sizeBytes match dist zips, official verified', () => {
  const reg = JSON.parse(fs.readFileSync(path.join(ROOT, 'registry.json'), 'utf8'));
  assert.equal(reg.schemaVersion, 1);
  assert.equal(reg.counts.total, reg.packages.length);
  for (const p of reg.packages) {
    const zip = fs.readFileSync(path.join(ROOT, 'dist', `${p.id}-${p.version}.zip`));
    assert.equal(zip.length, p.sizeBytes);
    assert.equal(p.sha256, (await_hash(zip)));
    assert.equal(preflightZip(zip, { requireDeterministicTimestamp: true }).ok, true);
    assert.equal(p.verified, true);
    assert.ok(p.blocks.every((b) => b.startsWith(`${p.id}.`)));
  }
});
import crypto from 'node:crypto';
function await_hash(b) { return crypto.createHash('sha256').update(b).digest('hex'); }

test('build is deterministic and --check passes (CLI on repo)', () => {
  const r = spawnSync(process.execPath, ['scripts/build_registry.mjs', '--check'], { cwd: ROOT, encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr + r.stdout);
});

test('3rd-party SDK gets verified:false + badge 미검증', () => {
  const d = tmpDir(); copyRepoSubset(d); writeMiniSdk(d, 'my-ext');
  const reg = buildRegistry({ rootDir: d, syncManifestDigests: true, generatedAt: '2026-01-01T00:00:00.000Z' });
  const p = reg.packages.find((x) => x.id === 'my-ext');
  assert.equal(p.verified, false); assert.equal(p.badge, '미검증');
  assert.equal(reg.counts.unverified, 1); assert.equal(reg.counts.verified, 2);
  assert.ok(reg.packages.filter((x) => x.verified).every((x) => ['web-bdm', 'flutter-bdm'].includes(x.id)));
  assert.equal(buildRegistry({ rootDir: d, checkOnly: true }).counts.total, 3);
});

test('--check fails on tampered sha256, tampered zip, missing sha256', () => {
  const d = tmpDir(); copyRepoSubset(d); buildRegistry({ rootDir: d });
  const rp = path.join(d, 'registry.json');
  const orig = fs.readFileSync(rp, 'utf8');
  const reg = JSON.parse(orig);
  reg.packages[0].sha256 = 'f'.repeat(64);
  fs.writeFileSync(rp, JSON.stringify(reg));
  assert.throws(() => buildRegistry({ rootDir: d, checkOnly: true }), /E_CHECK_PACKAGES_DRIFT/);
  const reg2 = JSON.parse(orig); delete reg2.packages[0].sha256;
  fs.writeFileSync(rp, JSON.stringify(reg2));
  assert.throws(() => buildRegistry({ rootDir: d, checkOnly: true }), /E_SHA256_MISSING/);
  fs.writeFileSync(rp, orig);
  fs.appendFileSync(path.join(d, 'dist/web-bdm-1.0.0.zip'), 'x');
  assert.throws(() => buildRegistry({ rootDir: d, checkOnly: true }), /E_CHECK_ZIP/);
});

test('namespace violation fails build', () => {
  const d = tmpDir(); copyRepoSubset(d); writeMiniSdk(d, 'bad-ext', ['other.hello']);
  assert.throws(() => buildRegistry({ rootDir: d, syncManifestDigests: true }), /E_BLOCK_NAMESPACE/);
});

test('missing sha256 in manifest fails build', () => {
  const d = tmpDir(); copyRepoSubset(d);
  const mp = path.join(d, 'sdks/web-bdm/sdk.manifest.json');
  const m = JSON.parse(fs.readFileSync(mp, 'utf8')); delete m.sha256;
  fs.writeFileSync(mp, JSON.stringify(m));
  assert.throws(() => buildRegistry({ rootDir: d }), /E_SHA256_MISSING/);
});

test('block id collisions and duplicate sdk ids detected globally', () => {
  const mk = (id, blocks) => ({ id, name: id, version: '1.0.0', kind: 'ext', entry: 'e.mjs', apiVersion: '1', minCodockVersion: '1.0.0', targets: ['t'], requiresLang: ['html-ts'], compatibility: {}, templates: [], files: ['a'], sha256: 'a'.repeat(64), blocks });
  const dup = validateGlobalSdkNamespaces([mk('aa', ['aa.x']), mk('aa', ['aa.y'])]);
  assert.equal(dup.ok, false); assert.match(dup.errors.join(), /E_DUPLICATE_SDK_ID/);
  const local = validateGlobalSdkNamespaces([mk('aa', ['aa.x', 'aa.x'])]);
  assert.match(local.errors.join(), /E_BLOCK_COLLISION/);
  const pkg = (id) => ({ id, kind: 'ext', sha256: 'a'.repeat(64), sizeBytes: 1, url: 'https://x', requiresLang: ['l'], targets: ['t'], blocks: ['aa.bb.cc'], verified: false, badge: '미검증' });
  const s = validateRegistryJsonStructure({ schemaVersion: 1, generatedAt: new Date().toISOString(), packages: [pkg('aa'), pkg('aa.bb')] });
  assert.match(s.errors.join(), /E_BLOCK_COLLISION/);
  const s2 = validateRegistryJsonStructure({ schemaVersion: 1, generatedAt: new Date().toISOString(), packages: [pkg('aa'), pkg('aa')] });
  assert.match(s2.errors.join(), /E_DUPLICATE_ID/);
});
