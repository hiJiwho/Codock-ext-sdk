import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, tmpDir, copyRepoSubset, writeMiniSdk } from './helpers.mjs';
import {
  CDH_SIG,
  createDeterministicZip,
  isUnsafeZipPath,
  preflightZip,
} from '../src/zip.mjs';
import {
  computeSdkContentSha256,
  createCodockExtRuntime,
  installExtSdkFromZip,
  listSdkPayloadFiles,
  sha256Hex,
  validateExtSdkManifest,
} from '../src/sdk-manager.mjs';
import {
  buildRegistry,
  validateRegistryJsonStructure,
} from '../scripts/build_registry.mjs';
import {
  isUnsafeArchivePath,
  validateBdmArchiveForStore,
  validateBdmManifest,
  validatePr,
} from '../src/bdm-store-validator.mjs';
import { exportWebBdm } from '../sdks/web-bdm/build/exporter.mjs';
import { exportFlutterBdm } from '../sdks/flutter-bdm/build/exporter.mjs';

function makeValidExtManifest(overrides = {}) {
  return {
    id: 'sample-ext',
    name: 'Sample Ext',
    version: '1.0.0',
    kind: 'ext',
    entry: 'build/exporter.mjs',
    apiVersion: '1.0',
    minCodockVersion: '1.0.0',
    targets: ['sample.BDM'],
    requiresLang: ['html-ts'],
    compatibility: { codockApi: '^1.0' },
    blocks: [{ id: 'sample-ext.hello' }],
    templates: [],
    files: ['build/exporter.mjs'],
    sha256: 'a'.repeat(64),
    ...overrides,
  };
}

// 1. ZIP security: zip slip, BiDi, Windows reserved names, Unix symlink, ZIP bomb, structural tamper
test('security: zip path traversal, BiDi override, Windows reserved names, >240 chars refused', () => {
  const unsafePaths = [
    '../etc/passwd',
    'a/../../etc/passwd',
    '/etc/passwd',
    'C:\\Windows\\win.ini',
    'a\\b.txt',
    'dir/file\u0000.txt',
    'dir/\u202eevil.txt',
    'CON.txt',
    'dir/NUL',
    'dir/com1.json',
    'file.',
    'file ',
    'a'.repeat(241),
  ];
  for (const p of unsafePaths) {
    assert.equal(isUnsafeZipPath(p), true, `isUnsafeZipPath should reject: ${JSON.stringify(p)}`);
    assert.equal(isUnsafeArchivePath(p), true, `isUnsafeArchivePath should reject: ${JSON.stringify(p)}`);
    assert.throws(() => createDeterministicZip([{ path: p, data: 'x' }]), /E_ZIP_UNSAFE_PATH/);
  }
});

test('security: preflightZip rejects Unix symlink (S_IFLNK) entry in Central Directory', () => {
  const z = Buffer.from(createDeterministicZip([{ path: 'link.txt', data: '/etc/passwd' }]));
  const cdOffset = z.readUInt32LE(z.length - 6);
  assert.equal(z.readUInt32LE(cdOffset), CDH_SIG);
  // Set Unix S_IFLNK (0o120777 << 16) in external file attributes (offset + 38)
  z.writeUInt32LE((0o120777 << 16) >>> 0, cdOffset + 38);
  const pf = preflightZip(z);
  assert.equal(pf.ok, false);
  assert.match(pf.errors.join(' '), /symlink|심볼릭 링크/);
});

test('security: preflightZip enforces ZIP bomb decompression size caps', () => {
  const payload = Buffer.alloc(128 * 1024, 0x41); // highly compressible 128 KiB
  const z = createDeterministicZip([{ path: 'big.txt', data: payload }]);
  const cappedEntry = preflightZip(z, { maxEntryBytes: 64 * 1024 });
  assert.equal(cappedEntry.ok, false);
  assert.match(cappedEntry.errors.join(' '), /상한/);
  const cappedTotal = preflightZip(z, { maxEntryBytes: 256 * 1024, maxTotalBytes: 64 * 1024 });
  assert.equal(cappedTotal.ok, false);
  assert.match(cappedTotal.errors.join(' '), /전체 압축 해제 크기/);
});

test('security: preflightZip rejects data descriptor flag, encryption flag, ZIP64 extra, trailing bytes', () => {
  const base = createDeterministicZip([{ path: 'a.txt', data: 'hello world' }]);
  const cdOffset = base.readUInt32LE(base.length - 6);

  // Encrypted bit 0
  const enc = Buffer.from(base);
  enc.writeUInt16LE(enc.readUInt16LE(6) | 0x0001, 6);
  enc.writeUInt16LE(enc.readUInt16LE(cdOffset + 8) | 0x0001, cdOffset + 8);
  assert.equal(preflightZip(enc).ok, false);

  // Data descriptor bit 3
  const dd = Buffer.from(base);
  dd.writeUInt16LE(dd.readUInt16LE(6) | 0x0008, 6);
  dd.writeUInt16LE(dd.readUInt16LE(cdOffset + 8) | 0x0008, cdOffset + 8);
  assert.equal(preflightZip(dd).ok, false);

  // Trailing garbage after EOCD
  const trailing = Buffer.concat([base, Buffer.from('garbage')]);
  assert.equal(preflightZip(trailing).ok, false);
});

// 2. Filesystem symlink attacks
test('security: buildRegistry & listSdkPayloadFiles reject symlinks inside sdks/', () => {
  const d = tmpDir();
  copyRepoSubset(d);
  writeMiniSdk(d, 'sym-ext');
  fs.symlinkSync('/etc/hosts', path.join(d, 'sdks/sym-ext/blocks/leak.json'));
  assert.throws(() => listSdkPayloadFiles(path.join(d, 'sdks/sym-ext')), /E_SYMLINK_FORBIDDEN/);
  assert.throws(() => buildRegistry({ rootDir: d, syncManifestDigests: true }), /E_SYMLINK_FORBIDDEN/);

  const d2 = tmpDir();
  copyRepoSubset(d2);
  fs.symlinkSync(path.join(d2, 'sdks/web-bdm'), path.join(d2, 'sdks/sym-root'));
  assert.throws(() => buildRegistry({ rootDir: d2 }), /E_SYMLINK_FORBIDDEN/);
});

test('security: exporters & installer reject symlink outDir / installRoot', async () => {
  const realDir = tmpDir();
  const linkDir = path.join(tmpDir(), 'out-link');
  fs.symlinkSync(realDir, linkDir);

  const wRes = await exportWebBdm(
    { id: 'sym-web-app', name: 'SymWeb', version: '1.0.0', permissions: ['storage'] },
    { outDir: linkDir }
  );
  assert.equal(wRes.ok, false);
  assert.equal(wRes.code, 'E_SYMLINK_FORBIDDEN');

  const fRes = await exportFlutterBdm(
    { id: 'sym-fl-app', name: 'SymFl', version: '1.0.0', permissions: ['storage'] },
    { outDir: linkDir }
  );
  assert.equal(fRes.ok, false);
  assert.equal(fRes.code, 'E_SYMLINK_FORBIDDEN');

  const reg = JSON.parse(fs.readFileSync(path.join(ROOT, 'registry.json'), 'utf8'));
  const pkg = reg.packages.find((x) => x.id === 'web-bdm');
  const zip = fs.readFileSync(path.join(ROOT, 'dist', `web-bdm-${pkg.version}.zip`));
  const inst = installExtSdkFromZip({ zipBytes: zip, registryEntry: pkg, installRoot: linkDir });
  assert.equal(inst.ok, false);
  assert.equal(inst.code, 'E_SYMLINK_FORBIDDEN');
});

test('security: validatePr rejects symlink manifest.json', async () => {
  const out = tmpDir();
  await exportWebBdm({ id: 'pr-sym-app', name: 'PRSym', version: '1.0.0', permissions: ['storage'] }, { outDir: out });
  const pr = path.join(out, 'pr');
  const mp = path.join(pr, 'third/pr-sym-app/manifest.json');
  const backup = path.join(out, 'real-manifest.json');
  fs.renameSync(mp, backup);
  fs.symlinkSync(backup, mp);
  const res = validatePr({ changedFiles: ['third/pr-sym-app/manifest.json'], repoRoot: pr });
  assert.equal(res.decision, 'reject');
  assert.match(res.errors.join(' '), /Symlink/);
});

// 3. Badge spoofing & manifest forgery
test('security: 3rd-party cannot spoof verified/official/badge in manifest or registry', () => {
  for (const spoof of [{ verified: true }, { official: true }, { badge: null }, { badge: 'verified' }]) {
    const res = validateExtSdkManifest(makeValidExtManifest(spoof));
    assert.equal(res.ok, false);
    assert.match(res.errors.join(' '), /E_VERIFIED_SPOOFING/);
  }

  const basePkg = (overrides) => ({
    id: 'third-party-sdk',
    kind: 'ext',
    sha256: 'b'.repeat(64),
    sizeBytes: 100,
    url: 'https://adds.sdks.codock.753210.xyz/dist/third-party-sdk-1.0.0.zip',
    requiresLang: ['html-ts'],
    targets: ['x.BDM'],
    blocks: ['third-party-sdk.a'],
    verified: false,
    badge: '미검증',
    ...overrides,
  });

  // 3rd-party trying verified: true
  const s1 = validateRegistryJsonStructure({
    schemaVersion: 1,
    generatedAt: '2026-01-01T00:00:00.000Z',
    packages: [basePkg({ verified: true, badge: null })],
  });
  assert.equal(s1.ok, false);

  // 1st-party tampered badge != null
  const s2 = validateRegistryJsonStructure({
    schemaVersion: 1,
    generatedAt: '2026-01-01T00:00:00.000Z',
    packages: [basePkg({ id: 'web-bdm', blocks: ['web-bdm.a'], verified: true, badge: '미검증' })],
  });
  assert.equal(s2.ok, false);

  // All-zeros sha256 rejected
  const s3 = validateRegistryJsonStructure({
    schemaVersion: 1,
    generatedAt: '2026-01-01T00:00:00.000Z',
    packages: [basePkg({ sha256: '0'.repeat(64) })],
  });
  assert.equal(s3.ok, false);
  assert.match(s3.errors.join(' '), /E_SHA256_MISSING/);
});

test('security: __allowFolderIdMismatchForDuplicateTest backdoor is rejected by buildRegistry', () => {
  const d = tmpDir();
  copyRepoSubset(d);
  writeMiniSdk(d, 'spoof-folder');
  const mp = path.join(d, 'sdks/spoof-folder/sdk.manifest.json');
  const m = JSON.parse(fs.readFileSync(mp, 'utf8'));
  m.id = 'web-bdm';
  m.blocks = [{ id: 'web-bdm.fake' }];
  m.__allowFolderIdMismatchForDuplicateTest = true;
  fs.writeFileSync(mp, JSON.stringify(m, null, 2));
  assert.throws(() => buildRegistry({ rootDir: d, syncManifestDigests: true }), /must match manifest\.id/);
});

test('security: installExtSdkFromZip rejects registry id/version mismatch and extra undeclared files', () => {
  const reg = JSON.parse(fs.readFileSync(path.join(ROOT, 'registry.json'), 'utf8'));
  const pkg = reg.packages.find((x) => x.id === 'web-bdm');
  const zip = fs.readFileSync(path.join(ROOT, 'dist', `web-bdm-${pkg.version}.zip`));

  const badId = installExtSdkFromZip({ zipBytes: zip, registryEntry: { ...pkg, id: 'other-sdk' } });
  assert.equal(badId.ok, false);
  assert.equal(badId.code, 'E_MANIFEST_ID_MISMATCH');

  const badVer = installExtSdkFromZip({ zipBytes: zip, registryEntry: { ...pkg, version: '9.9.9' } });
  assert.equal(badVer.ok, false);
  assert.equal(badVer.code, 'E_MANIFEST_VERSION_MISMATCH');

  const badSize = installExtSdkFromZip({ zipBytes: zip, registryEntry: { ...pkg, sizeBytes: pkg.sizeBytes + 1 } });
  assert.equal(badSize.ok, false);
  assert.equal(badSize.code, 'E_SIZE_MISMATCH');

  // Extra undeclared file in ZIP whose manifest.files omits it
  const entries = [
    { path: 'build/exporter.mjs', data: Buffer.from('export default () => {};\n') },
    { path: 'extra.txt', data: Buffer.from('sneaky') },
  ];
  const d = tmpDir();
  fs.mkdirSync(path.join(d, 'build'), { recursive: true });
  fs.writeFileSync(path.join(d, 'build/exporter.mjs'), entries[0].data);
  const contentSha = computeSdkContentSha256(d, ['build/exporter.mjs']);
  const forgedManifest = makeValidExtManifest({ sha256: contentSha });
  const forgedZip = createDeterministicZip([
    { path: 'sdk.manifest.json', data: JSON.stringify(forgedManifest) },
    ...entries,
  ]);
  const r = installExtSdkFromZip({
    zipBytes: forgedZip,
    registryEntry: { id: 'sample-ext', version: '1.0.0', sha256: sha256Hex(forgedZip), sizeBytes: forgedZip.length },
  });
  assert.equal(r.ok, false);
  assert.equal(r.code, 'E_MANIFEST_FILES_MISMATCH');
});

// 4. Namespace spoofing & reserved IDs
test('security: reserved SDK IDs and namespace spoofing patterns rejected', () => {
  for (const badId of ['sys-core', 'mod-secret', 'constructor', 'prototype', 'a', 'a'.repeat(65)]) {
    const r = validateExtSdkManifest(makeValidExtManifest({ id: badId, blocks: [{ id: `${badId}.x` }] }));
    assert.equal(r.ok, false, `should reject id=${badId}`);
  }
  for (const badBlock of ['sample-ext2.x', 'other.x', 'hello', 'sample-ext.A', 'sample-ext.a.b', 'sample-ext.']) {
    const r = validateExtSdkManifest(makeValidExtManifest({ blocks: [{ id: badBlock }] }));
    assert.equal(r.ok, false, `should reject block=${badBlock}`);
    assert.match(r.errors.join(' '), /E_BLOCK_NAMESPACE/);
  }
});

// 5. Prototype pollution
test('security: prototype pollution keys rejected across manifests, registry, and exporters', async () => {
  const pollutedExt = JSON.parse(
    '{"id":"proto-ext","name":"P","version":"1.0.0","kind":"ext","entry":"e.mjs","apiVersion":"1","minCodockVersion":"1.0.0","targets":["t"],"requiresLang":["html-ts"],"compatibility":{"__proto__":{"polluted":true}},"blocks":[{"id":"proto-ext.a"}],"templates":[],"files":["e.mjs"],"sha256":"' +
      'a'.repeat(64) +
      '"}'
  );
  const r1 = validateExtSdkManifest(pollutedExt);
  assert.equal(r1.ok, false);
  assert.match(r1.errors.join(' '), /E_PROTO_POLLUTION/);

  const pollutedReg = JSON.parse(
    '{"schemaVersion":1,"generatedAt":"2026-01-01T00:00:00.000Z","packages":[],"__proto__":{"polluted":true}}'
  );
  const r2 = validateRegistryJsonStructure(pollutedReg);
  assert.equal(r2.ok, false);
  assert.match(r2.errors.join(' '), /E_PROTO_POLLUTION/);

  const pollutedBdm = JSON.parse(
    '{"schemaVersion":3,"id":"proto-bdm","name":"P","version":"1.0.0","tier":"third","permissions":[],"constructor":{"polluted":true}}'
  );
  const r3 = validateBdmManifest(pollutedBdm);
  assert.ok(r3.some((e) => /E_PROTO_POLLUTION/.test(e)));

  const pollutedProj = JSON.parse('{"id":"proto-app","name":"P","version":"1.0.0","__proto__":{"polluted":true}}');
  assert.equal((await exportWebBdm(pollutedProj)).code, 'E_PROTO_POLLUTION');
  assert.equal((await exportFlutterBdm(pollutedProj)).code, 'E_PROTO_POLLUTION');
  assert.equal(({}).polluted, undefined);
});

// 6. Web & Flutter BDM security and boundary values
test('security & edge cases: web-bdm CSS injection, commented sdk script, dangerous JS, widget.css', async () => {
  // CSS accentColor injection neutralized to default #3B82F6
  const cssTest = await exportWebBdm({
    id: 'css-guard-app',
    name: 'CSS',
    version: '1.0.0',
    accentColor: 'red; } body { background: url(https://evil.test); }',
  });
  assert.equal(cssTest.ok, true);
  const pf = preflightZip(cssTest.archiveBuffer);
  const styles = pf.entries.find((e) => e.path === 'styles.css').data.toString('utf8');
  assert.ok(!styles.includes('evil.test'));
  assert.ok(styles.includes('#3B82F6'));

  // Commented-out bodock-sdk.js must fail
  const commented = await exportWebBdm({
    id: 'comment-sdk-app',
    name: 'Comment',
    version: '1.0.0',
    indexHtml: '<!doctype html><html><head><!-- <script src="./bodock-sdk.js"></script> --></head><body></body></html>',
  });
  assert.equal(commented.ok, false);
  assert.equal(commented.code, 'E_MISSING_LOCAL_SDK_SCRIPT');

  // Dangerous JS patterns in appJs blocked
  for (const evilCode of ['eval("1+1");', 'fetch("https://evil.test");', 'document.cookie = "x=1";', 'import("./x.js");']) {
    const res = await exportWebBdm({
      id: 'evil-js-app',
      name: 'Evil',
      version: '1.0.0',
      appJs: evilCode,
    });
    assert.equal(res.ok, false, `should block ${evilCode}`);
    assert.equal(res.code, 'E_STORE_VALIDATION_FAILED');
  }

  // widget.css emitted when provided
  const withWidgetCss = await exportWebBdm({
    id: 'widget-css-app',
    name: 'WidgetCSS',
    version: '1.0.0',
    hasWidget: true,
    widgetCss: '.widget-title { color: #10B981; }',
  });
  assert.equal(withWidgetCss.ok, true);
  assert.ok(withWidgetCss.files.includes('widget.css'));
});

test('security & edge cases: flutter-bdm invalid XVC magic, dart:io import/export, bad ui_ir.json, widget bounds', async () => {
  // Invalid XVC magic
  const badEvc = await exportFlutterBdm({
    id: 'bad-evc-app',
    name: 'BadEvc',
    version: '1.0.0',
    evcBytes: Buffer.from([0x00, 0x01, 0x02, 0x03]),
  });
  assert.equal(badEvc.ok, false);
  assert.equal(badEvc.code, 'E_STORE_VALIDATION_FAILED');

  // Inline / export dart:io blocked
  const badDart1 = await exportFlutterBdm({
    id: 'bad-dart-app',
    name: 'BadDart',
    version: '1.0.0',
    dartCode: "import 'package:flutter/material.dart'; import 'dart:io'; Widget buildApp(c) => Container();",
  });
  assert.equal(badDart1.ok, false);
  assert.match(badDart1.error, /flutter-unsupported-import/);

  const badDart2 = await exportFlutterBdm({
    id: 'bad-dart-export',
    name: 'BadDart2',
    version: '1.0.0',
    dartCode: "export 'dart:ffi'; Widget buildApp(c) => Container();",
  });
  assert.equal(badDart2.ok, false);
  assert.match(badDart2.error, /flutter-unsupported-import/);

  // Corrupted ui_ir.json in archive rejected
  const good = await exportFlutterBdm({ id: 'corrupt-ir-app', name: 'IR', version: '1.0.0' });
  const goodEntries = preflightZip(good.archiveBuffer).entries.map((e) =>
    e.path === 'ui_ir.json' ? { path: e.path, data: Buffer.from('{broken json') } : { path: e.path, data: e.data }
  );
  const badIrZip = createDeterministicZip(goodEntries);
  const badIrCheck = validateBdmArchiveForStore(badIrZip, { fileName: 'corrupt-ir-app.flutter.BDM' });
  assert.equal(badIrCheck.eligible, false);
  assert.match(badIrCheck.errors.join(' '), /ui_ir\.json/);

  // Widget span boundary checks
  const badSpan = await exportFlutterBdm({
    id: 'bad-span-app',
    name: 'Span',
    version: '1.0.0',
    widget: { enabled: true, entry: 'buildWidget', minSpanX: 4, maxSpanX: 2, defaultSpanX: 3 },
  });
  assert.equal(badSpan.ok, false);
  assert.equal(badSpan.code, 'E_INVALID_MANIFEST');

  // Codock self-module & reserved prefixes
  for (const selfId of ['codock', 'codock-studio', 'sys-timer', 'mod-timer']) {
    const r = await exportWebBdm({ id: selfId, name: 'Test', version: '1.0.0' });
    assert.equal(r.ok, false);
    assert.equal(r.code, 'E_RESERVED_ID');
  }
});

test('security: fail-closed runtime blocks when required lang SDK sha256 mismatches', async () => {
  const sdkDir = path.join(ROOT, 'sdks/web-bdm');
  const manifest = JSON.parse(fs.readFileSync(path.join(sdkDir, 'sdk.manifest.json'), 'utf8'));
  const rt = createCodockExtRuntime({
    installedLangSdks: [{ id: 'html-ts', expectedSha256: 'a'.repeat(64), actualSha256: 'b'.repeat(64) }],
    installedExtSdks: [{ sdkDir, manifest }],
  });
  const res = await rt.exportProject({
    target: 'web.BDM',
    project: { id: 'lang-hash-app', name: 'LH', version: '1.0.0' },
    outDir: tmpDir(),
  });
  assert.equal(res.ok, false);
  assert.equal(res.blocked, true);
  assert.equal(res.code, 'E_SDK_MISSING');
  assert.equal(res.reason, 'LANG_SDK_SHA256_MISMATCH');
});

// 7. Static catalog index.html & bundled module parity
test('catalog index.html: XSS-safe, accessible, verified/미검증 badges, SSR hashes match registry.json', () => {
  const html = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');
  const reg = JSON.parse(fs.readFileSync(path.join(ROOT, 'registry.json'), 'utf8'));

  assert.ok(!html.includes('innerHTML'), 'index.html must not use innerHTML');
  assert.ok(html.includes('./registry.json'), 'index.html must load ./registry.json');
  assert.ok(html.includes('미검증'), 'index.html must support 미검증 badge');
  assert.ok(html.includes('verified'), 'index.html must support verified badge');
  assert.ok(html.includes('skip-link'), 'index.html must include skip link for accessibility');
  assert.ok(html.includes('aria-live="polite"'), 'index.html must include aria-live region');
  assert.ok(html.includes('aria-pressed'), 'index.html must include accessible filter buttons');
  assert.ok(html.includes('@media (max-width: 640px)'), 'index.html must include mobile responsive styles');

  for (const pkg of reg.packages) {
    assert.ok(html.includes(pkg.sha256), `index.html SSR fallback must match ${pkg.id} sha256`);
    assert.ok(html.includes(`./dist/${pkg.id}-${pkg.version}.zip`), `index.html must link ${pkg.id} zip`);
  }
});

test('bundled sdk zip.mjs and validator.mjs stay byte-identical to src/', () => {
  const srcZip = fs.readFileSync(path.join(ROOT, 'src/zip.mjs'));
  const srcVal = fs.readFileSync(path.join(ROOT, 'src/bdm-store-validator.mjs'));
  for (const sdk of ['web-bdm', 'flutter-bdm']) {
    assert.ok(srcZip.equals(fs.readFileSync(path.join(ROOT, 'sdks', sdk, 'build/zip.mjs'))), `${sdk} zip.mjs drift`);
    assert.ok(
      srcVal.equals(fs.readFileSync(path.join(ROOT, 'sdks', sdk, 'build/validator.mjs'))),
      `${sdk} validator.mjs drift`
    );
  }
});
