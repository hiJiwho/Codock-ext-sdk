import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export function tmpDir(prefix = 'ext-sdk-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}
export function copyRepoSubset(dest) {
  fs.cpSync(path.join(ROOT, 'sdks'), path.join(dest, 'sdks'), { recursive: true });
}
export function writeMiniSdk(rootDir, id, blockIds = [`${id}.hello`]) {
  const d = path.join(rootDir, 'sdks', id);
  fs.mkdirSync(path.join(d, 'blocks'), { recursive: true });
  fs.mkdirSync(path.join(d, 'templates'), { recursive: true });
  fs.mkdirSync(path.join(d, 'build'), { recursive: true });
  blockIds.forEach((b, i) => fs.writeFileSync(path.join(d, 'blocks', `b${i}.json`), JSON.stringify({ id: b })));
  fs.writeFileSync(path.join(d, 'templates', 't.json'), '{}');
  fs.writeFileSync(path.join(d, 'build', 'exporter.mjs'), 'export default async () => ({ ok: true });\n');
  fs.writeFileSync(path.join(d, 'sdk.manifest.json'), JSON.stringify({
    id, name: id, version: '0.1.0', kind: 'ext', entry: 'build/exporter.mjs', apiVersion: '1.0',
    minCodockVersion: '1.0.0', targets: [`${id}.X`], requiresLang: ['html-ts'], compatibility: {},
    blocks: blockIds.map((b) => ({ id: b })), templates: [], files: ['x'], sha256: 'a'.repeat(64),
  }, null, 2));
  return d;
}
