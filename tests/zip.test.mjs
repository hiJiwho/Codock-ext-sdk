import test from 'node:test';
import assert from 'node:assert/strict';
import { createDeterministicZip, preflightZip } from '../src/zip.mjs';

const entries = [{ path: 'b.txt', data: 'bbb'.repeat(50) }, { path: 'a/a.txt', data: 'hello' }];

test('ZIP is deterministic and entry order independent', () => {
  const z1 = createDeterministicZip(entries);
  const z2 = createDeterministicZip([...entries].reverse());
  assert.ok(z1.equals(z2));
});
test('ZIP preflight: non-ZIP64, EOCD exact, LFH/CD match, timestamp', () => {
  const z = createDeterministicZip(entries);
  const r = preflightZip(z, { requireDeterministicTimestamp: true });
  assert.equal(r.ok, true, r.errors?.join());
  assert.equal(r.eocdOffset, z.length - 22);
  assert.equal(z.readUInt16LE(z.length - 2), 0);
  assert.equal(r.entryCount, 2);
});
test('ZIP preflight rejects EOCD comment', () => {
  const z = createDeterministicZip(entries);
  const bad = Buffer.concat([z, Buffer.from('hi')]);
  bad.writeUInt16LE(2, z.length - 2);
  assert.equal(preflightZip(bad).ok, false);
});
test('ZIP preflight rejects LFH/CD mismatch and corrupted CRC', () => {
  const z = createDeterministicZip(entries);
  const bad = Buffer.from(z);
  bad.writeUInt32LE(0xdeadbeef, 14); // first LFH crc
  assert.equal(preflightZip(bad).ok, false);
});
test('ZIP preflight rejects ZIP64 sentinel', () => {
  const z = Buffer.from(createDeterministicZip(entries));
  z.writeUInt16LE(0xffff, z.length - 14);
  assert.equal(preflightZip(z).ok, false);
});
test('unsafe and duplicate paths are refused', () => {
  assert.throws(() => createDeterministicZip([{ path: '../x', data: 'a' }]), /E_ZIP_UNSAFE_PATH/);
  assert.throws(() => createDeterministicZip([{ path: 'a', data: 'a' }, { path: 'a', data: 'b' }]), /E_ZIP_DUPLICATE_PATH/);
});
