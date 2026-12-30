import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

const LIVE_CREATE_SDK_URL = 'https://adds.sdks.codock.753210.xyz/docs/CREATE_SDK.md';
const CATALOG_INDEX = fs.readFileSync(path.join(ROOT, 'index.html'), 'utf8');

test('catalog index.html: "3분 만에 SDK 만들기" 는 라이브 200 URL 을 가리킨다 (GitHub main blob 404 제거)', () => {
  assert.ok(
    CATALOG_INDEX.includes(`href="${LIVE_CREATE_SDK_URL}"`),
    'catalog must link the live adds.sdks docs/CREATE_SDK.md URL',
  );
  assert.equal(
    CATALOG_INDEX.includes('github.com/hiJiwho/Codock-ext-sdk/blob/main/docs/CREATE_SDK.md'),
    false,
    'GitHub main blob link 404s while main is still at the initial commit',
  );
  assert.ok(
    CATALOG_INDEX.includes('href="https://github.com/hiJiwho/Codock-ext-sdk"'),
    'repository home link stays',
  );
});

test('docs/CREATE_SDK.md: 라이브 URL (/docs/CREATE_SDK.md) 이 서빙하는 파일이 저장소에 실제로 존재한다', () => {
  const docPath = path.join(ROOT, 'docs', 'CREATE_SDK.md');
  assert.ok(fs.existsSync(docPath), 'docs/CREATE_SDK.md must exist');
  assert.ok(fs.readFileSync(docPath, 'utf8').length > 500, 'docs/CREATE_SDK.md must not be empty');
});
