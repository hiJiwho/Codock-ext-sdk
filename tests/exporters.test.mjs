import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT, tmpDir } from './helpers.mjs';
import { exportWebBdm } from '../sdks/web-bdm/build/exporter.mjs';
import { exportFlutterBdm } from '../sdks/flutter-bdm/build/exporter.mjs';
import { preflightZip } from '../src/zip.mjs';
import { sha256Hex, BODOCK_SDK_SHA256, BODOCK_SDK_SIZE_BYTES, validatePr, validateBdmArchiveForStore } from '../src/bdm-store-validator.mjs';

const webProj = { id: 'class-notice-board', name: '공지판', version: '1.0.0', permissions: ['storage', 'theme', 'toast'] };
const widgetProj = { ...webProj, id: 'focus-timer-plus', hasWidget: true };
const fProj = { id: 'classroom-timer-evc', name: '타이머', version: '1.0.0', permissions: ['storage'] };

test('vendored bodock-sdk.js is exact v2.0.0 (26722 B, sha256)', () => {
  for (const sdk of ['web-bdm']) {
    const b = fs.readFileSync(path.join(ROOT, 'sdks', sdk, 'build/vendor/bodock-sdk.js'));
    assert.equal(b.length, 26722);
    assert.equal(sha256Hex(b), '766a04e5501b203e121a775325f3bb5e7f7cfce8d15e1026f98f1817e6e8ecf7');
  }
  assert.equal(BODOCK_SDK_SIZE_BYTES, 26722);
  assert.equal(BODOCK_SDK_SHA256.length, 64);
});

test('web-bdm e2e: folder AND archive, id==folder==filename, sdk in both', async () => {
  const out = tmpDir();
  const r = await exportWebBdm(webProj, { outDir: out });
  assert.equal(r.ok, true, JSON.stringify(r.errors ?? r.error));
  const folder = path.join(out, 'pr/third/class-notice-board');
  const arc = path.join(out, 'pr/third/class-notice-board.web.BDM');
  assert.ok(fs.existsSync(path.join(folder, 'manifest.json')));
  assert.ok(fs.existsSync(path.join(folder, 'index.html')));
  assert.ok(!fs.existsSync(path.join(folder, 'widget.html')));
  const m = JSON.parse(fs.readFileSync(path.join(folder, 'manifest.json'), 'utf8'));
  assert.equal(m.id, 'class-notice-board');
  assert.equal(m.schemaVersion, 3); assert.equal(m.tier, 'third'); assert.equal(m.format, 'web.BDM');
  assert.equal(m.kind, 'web'); assert.equal(m.entry, 'index.html');
  assert.ok(!('sha256' in m) && !('url' in m));
  assert.match(fs.readFileSync(path.join(folder, 'index.html'), 'utf8'), /<script src="\.\/bodock-sdk\.js"><\/script>/);
  assert.equal(sha256Hex(fs.readFileSync(path.join(folder, 'bodock-sdk.js'))), BODOCK_SDK_SHA256);
  const pf = preflightZip(fs.readFileSync(arc), { requireDeterministicTimestamp: true });
  assert.equal(pf.ok, true);
  const sdkEntry = pf.entries.find((e) => e.path === 'bodock-sdk.js');
  assert.equal(sdkEntry.data.length, 26722);
  assert.equal(sha256Hex(sdkEntry.data), BODOCK_SDK_SHA256);
  assert.equal(r.decision, 'auto-merge');
});

test('web-bdm widget: widget.html in folder and archive', async () => {
  const out = tmpDir();
  const r = await exportWebBdm(widgetProj, { outDir: out });
  assert.equal(r.ok, true, JSON.stringify(r.errors ?? r.error));
  assert.ok(fs.existsSync(path.join(out, 'pr/third/focus-timer-plus/widget.html')));
  const pf = preflightZip(fs.readFileSync(path.join(out, 'pr/third/focus-timer-plus.web.BDM')));
  assert.ok(pf.entries.some((e) => e.path === 'widget.html'));
  assert.equal(r.manifest.hasWidget, true);
  assert.equal(r.manifest.widget.entry, 'widget.html');
});

test('web-bdm rejects id/folder/filename mismatch, bare os, forbidden perms', async () => {
  assert.equal((await exportWebBdm({ ...webProj, folderName: 'other' })).code, 'E_ID_MISMATCH');
  assert.equal((await exportWebBdm({ ...webProj, archiveName: 'other' })).code, 'E_ID_MISMATCH');
  for (const p of ['os', 'fs', 'net', 'os.clipboard', 'sys-auth']) {
    const r = await exportWebBdm({ ...webProj, permissions: [p] });
    assert.equal(r.ok, false, p);
    assert.equal(r.code, 'E_FORBIDDEN_PERMISSION');
  }
});

test('flutter-bdm e2e: folder AND archive with XVC magic and compat', async () => {
  const out = tmpDir();
  const r = await exportFlutterBdm(fProj, { outDir: out });
  assert.equal(r.ok, true, JSON.stringify(r.errors ?? r.error));
  const folder = path.join(out, 'pr/second/classroom-timer-evc');
  const m = JSON.parse(fs.readFileSync(path.join(folder, 'manifest.json'), 'utf8'));
  assert.equal(m.tier, 'second'); assert.equal(m.format, 'flutter.BDM'); assert.equal(m.kind, 'flutter');
  assert.equal(m.entry, 'module.evc');
  assert.deepEqual(m.compat, { runtime: 'flutter_eval', evcFormat: 'dart_eval-0.7', bridgeProtocol: 'bodock-ipc-v2', dualRuntime: true });
  assert.deepEqual([...fs.readFileSync(path.join(folder, 'module.evc')).subarray(0, 4)], [0x58, 0x56, 0x43, 0]);
  for (const f of ['lib/main.dart', 'ui_ir.json']) assert.ok(fs.existsSync(path.join(folder, f)));
  assert.ok(!fs.existsSync(path.join(folder, 'widget_ir.json')));
  const pf = preflightZip(fs.readFileSync(path.join(out, 'pr/second/classroom-timer-evc.flutter.BDM')));
  assert.equal(pf.ok, true);
  assert.equal(r.decision, 'review');
});

test('flutter-bdm widget + os.clipboard allowed, bare os rejected', async () => {
  const out = tmpDir();
  const r = await exportFlutterBdm({ ...fProj, id: 'share-widget', hasWidget: true, permissions: ['os.clipboard'] }, { outDir: out });
  assert.equal(r.ok, true, JSON.stringify(r.errors ?? r.error));
  assert.equal(r.manifest.widget.entry, 'buildWidget');
  assert.ok(fs.existsSync(path.join(out, 'pr/second/share-widget/widget_ir.json')));
  assert.equal((await exportFlutterBdm({ ...fProj, permissions: ['os'] })).code, 'E_FORBIDDEN_PERMISSION');
  assert.equal((await exportFlutterBdm({ ...fProj, permissions: ['sys.kernel'] })).code, 'E_FORBIDDEN_PERMISSION');
});

test('validate-pr decisions: auto-merge / review / reject', async () => {
  const out = tmpDir();
  await exportWebBdm(webProj, { outDir: out });
  const files = ['third/class-notice-board/manifest.json', 'third/class-notice-board.web.BDM'];
  const pr = path.join(out, 'pr');
  assert.equal(validatePr({ changedFiles: files, repoRoot: pr }).decision, 'auto-merge');

  const mp = path.join(pr, 'third/class-notice-board/manifest.json');
  const base = JSON.parse(fs.readFileSync(mp, 'utf8'));
  const write = (patch) => fs.writeFileSync(mp, JSON.stringify({ ...base, ...patch }));
  write({ permissions: ['storage', 'school'] });
  assert.equal(validatePr({ changedFiles: files, repoRoot: pr }).decision, 'review');
  write({ permissions: ['fs'] });
  assert.equal(validatePr({ changedFiles: files, repoRoot: pr }).decision, 'review');
  write({ permissions: ['os'] });
  assert.equal(validatePr({ changedFiles: files, repoRoot: pr }).decision, 'review');
  write({ required: true });
  assert.equal(validatePr({ changedFiles: files, repoRoot: pr }).decision, 'reject');
  write({ id: 'wrong-id' });
  assert.equal(validatePr({ changedFiles: files, repoRoot: pr }).decision, 'reject');
  write({ tier: 'second' });
  assert.equal(validatePr({ changedFiles: files, repoRoot: pr }).decision, 'reject');
  write({ version: 'abc' });
  assert.equal(validatePr({ changedFiles: files, repoRoot: pr }).decision, 'reject');
  assert.equal(validatePr({ changedFiles: ['third/x/../../etc/passwd'], repoRoot: pr }).decision, 'reject');
  assert.equal(validatePr({ changedFiles: ['README.md'], repoRoot: pr }).decision, 'reject');
});

test('validate-pr rejects missing widget.html', async () => {
  const out = tmpDir();
  await exportWebBdm(widgetProj, { outDir: out });
  const pr = path.join(out, 'pr');
  fs.rmSync(path.join(pr, 'third/focus-timer-plus/widget.html'));
  assert.equal(validatePr({ changedFiles: ['third/focus-timer-plus/manifest.json'], repoRoot: pr }).decision, 'reject');
});

test('validator allows ./bodock-sdk.js, still fails external scripts', async () => {
  const r = await exportWebBdm(webProj);
  const ok = validateBdmArchiveForStore(r.archiveBuffer, { fileName: r.archiveFileName });
  assert.equal(ok.eligible, true, ok.errors.join());
  assert.ok(!ok.securityFindings.some((f) => f.rule === 'external-script'));
  const evil = await exportWebBdm({ ...webProj, indexHtml: '<html><script src="./bodock-sdk.js"></script><script src="https://evil.example/x.js"></script></html>' });
  assert.equal(evil.ok, false);
  assert.match(evil.error, /external-script/);
  const proto = await exportWebBdm({ ...webProj, indexHtml: '<html><script src="//evil.example/x.js"></script></html>' });
  assert.equal(proto.ok, false);
});
