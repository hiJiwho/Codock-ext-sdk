import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, tmpDir } from './helpers.mjs';
import { createCodockExtRuntime, installExtSdkFromZip } from '../src/sdk-manager.mjs';
import { sha256Hex } from '../src/sdk-manager.mjs';

const loadExt = (id) => {
  const sdkDir = path.join(ROOT, 'sdks', id);
  return { sdkDir, manifest: JSON.parse(fs.readFileSync(path.join(sdkDir, 'sdk.manifest.json'), 'utf8')) };
};
const proj = { id: 'fc-test-app', name: 'FC', version: '1.0.0', permissions: ['storage'] };

test('no ext SDK installed -> blocked E_SDK_MISSING (export and deploy)', async () => {
  const rt = createCodockExtRuntime({ installedLangSdks: ['html-ts', 'flutter'], installedExtSdks: [] });
  for (const fn of ['exportProject', 'deployProject']) {
    const r = await rt[fn]({ target: 'web.BDM', project: proj, outDir: tmpDir() });
    assert.equal(r.blocked, true); assert.equal(r.code, 'E_SDK_MISSING'); assert.equal(r.ok, false);
  }
});

test('requiresLang missing (html-ts / flutter) -> blocked, nothing written', async () => {
  const out = tmpDir();
  const web = createCodockExtRuntime({ installedLangSdks: ['flutter'], installedExtSdks: [loadExt('web-bdm')] });
  const r1 = await web.exportProject({ target: 'web.BDM', project: proj, outDir: out });
  assert.equal(r1.code, 'E_SDK_MISSING'); assert.deepEqual(r1.missingLang, ['html-ts']);
  const fl = createCodockExtRuntime({ installedLangSdks: ['html-ts'], installedExtSdks: [loadExt('flutter-bdm')] });
  const r2 = await fl.exportProject({ target: 'flutter.BDM', project: proj, outDir: out });
  assert.equal(r2.code, 'E_SDK_MISSING'); assert.deepEqual(r2.missingLang, ['flutter']);
  assert.deepEqual(fs.readdirSync(out), []);
});

test('sha256 mismatch -> blocked', async () => {
  const ext = { ...loadExt('web-bdm'), zipBytes: Buffer.from('tampered'), expectedZipSha256: 'a'.repeat(64) };
  const rt = createCodockExtRuntime({ installedLangSdks: ['html-ts'], installedExtSdks: [ext] });
  const r = await rt.exportProject({ target: 'web.BDM', project: proj, outDir: tmpDir() });
  assert.equal(r.blocked, true); assert.equal(r.code, 'E_SDK_MISSING'); assert.equal(r.reason, 'EXT_SDK_SHA256_MISMATCH');
});

test('on-disk SDK tampering -> blocked', async () => {
  const d = tmpDir(); fs.cpSync(path.join(ROOT, 'sdks/web-bdm'), path.join(d, 'web-bdm'), { recursive: true });
  fs.appendFileSync(path.join(d, 'web-bdm/build/exporter.mjs'), '\n// tampered\n');
  const ext = { sdkDir: path.join(d, 'web-bdm'), manifest: loadExt('web-bdm').manifest };
  const rt = createCodockExtRuntime({ installedLangSdks: ['html-ts'], installedExtSdks: [ext] });
  const r = await rt.exportProject({ target: 'web.BDM', project: proj, outDir: tmpDir() });
  assert.equal(r.code, 'E_SDK_MISSING'); assert.equal(r.reason, 'EXT_SDK_INTEGRITY_FAILED');
});

test('everything installed -> export succeeds through runtime', async () => {
  const rt = createCodockExtRuntime({ installedLangSdks: ['html-ts', 'flutter'], installedExtSdks: [loadExt('web-bdm'), loadExt('flutter-bdm')] });
  const out = tmpDir();
  const a = await rt.exportProject({ target: 'web.BDM', project: proj, outDir: out });
  assert.equal(a.ok, true, JSON.stringify(a.errors ?? a.error)); assert.equal(a.blocked, false);
  const b = await rt.exportProject({ target: 'flutter.BDM', project: { ...proj, id: 'fc-flutter-app' }, outDir: out });
  assert.equal(b.ok, true, JSON.stringify(b.errors ?? b.error));
  assert.ok(fs.existsSync(path.join(out, 'pr/third/fc-test-app.web.BDM')));
  assert.ok(fs.existsSync(path.join(out, 'pr/second/fc-flutter-app.flutter.BDM')));
});

test('installer refuses missing / mismatched sha256, accepts valid zip', () => {
  const reg = JSON.parse(fs.readFileSync(path.join(ROOT, 'registry.json'), 'utf8'));
  const p = reg.packages.find((x) => x.id === 'web-bdm');
  const zip = fs.readFileSync(path.join(ROOT, 'dist', `web-bdm-${p.version}.zip`));
  assert.equal(installExtSdkFromZip({ zipBytes: zip, registryEntry: { ...p, sha256: undefined } }).code, 'E_SHA256_MISSING');
  const flipped = Buffer.from(zip); flipped[100] ^= 1;
  const r = installExtSdkFromZip({ zipBytes: flipped, registryEntry: p });
  assert.equal(r.installed, false); assert.equal(r.code, 'E_SHA256_MISMATCH');
  const root = tmpDir();
  const ok = installExtSdkFromZip({ zipBytes: zip, registryEntry: p, installRoot: root });
  assert.equal(ok.ok, true, ok.error);
  assert.equal(sha256Hex(fs.readFileSync(path.join(root, 'web-bdm/build/vendor/bodock-sdk.js'))), '766a04e5501b203e121a775325f3bb5e7f7cfce8d15e1026f98f1817e6e8ecf7');
});
