import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { preflightZip } from './zip.mjs';

export const SDK_ID_REGEX = /^[a-z0-9][a-z0-9-]{1,63}$/;
export const RESERVED_SDK_ID_PREFIXES = Object.freeze(['sys-', 'mod-']);
export const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const RESERVED_SDK_IDS = new Set(['constructor', 'prototype', 'tostring', 'valueof', 'hasownproperty']);
export const SEMVER_REGEX =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
export const SHA256_REGEX = /^[0-9a-f]{64}$/;

export function findPrototypePollutionKey(value, seen = new Set()) {
  if (!value || typeof value !== 'object') return null;
  if (seen.has(value)) return null;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) {
      const hit = findPrototypePollutionKey(item, seen);
      if (hit) return hit;
    }
    return null;
  }
  for (const key of Object.getOwnPropertyNames(value)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) return key;
    const hit = findPrototypePollutionKey(value[key], seen);
    if (hit) return hit;
  }
  return null;
}

export function sha256Hex(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

export function listSdkPayloadFiles(sdkDir) {
  if (fs.lstatSync(sdkDir).isSymbolicLink()) {
    throw new Error(`E_SYMLINK_FORBIDDEN: SDK root directory cannot be a symbolic link: ${sdkDir}`);
  }
  const results = [];
  function walk(currentDir, relPrefix) {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of entries) {
      if (ent.name === '.DS_Store') continue;
      const relPath = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      const fullPath = path.join(currentDir, ent.name);
      if (ent.isSymbolicLink()) {
        throw new Error(`E_SYMLINK_FORBIDDEN: Symbolic link not allowed inside SDK directory: ${relPath}`);
      }
      if (ent.isDirectory()) {
        walk(fullPath, relPath);
      } else if (ent.isFile()) {
        if (relPath === 'sdk.manifest.json') continue;
        results.push(relPath);
      }
    }
  }
  walk(sdkDir, '');
  results.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return results;
}

export function computeSdkContentSha256(sdkDir, files) {
  const sorted = [...files].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const hash = crypto.createHash('sha256');
  for (const rel of sorted) {
    const full = path.join(sdkDir, rel);
    const data = fs.readFileSync(full);
    const fileHash = sha256Hex(data);
    hash.update(`${rel}:${fileHash}:${data.length}\n`, 'utf8');
  }
  return hash.digest('hex');
}

export function computeSdkContentSha256FromMap(fileMap) {
  const paths = [...fileMap.keys()]
    .filter((p) => p !== 'sdk.manifest.json')
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const hash = crypto.createHash('sha256');
  for (const rel of paths) {
    const data = Buffer.isBuffer(fileMap.get(rel))
      ? fileMap.get(rel)
      : Buffer.from(fileMap.get(rel));
    const fileHash = sha256Hex(data);
    hash.update(`${rel}:${fileHash}:${data.length}\n`, 'utf8');
  }
  return hash.digest('hex');
}

/**
 * Validates an Extension SDK manifest (`sdk.manifest.json`) including Hard Rule (a):
 * - Required schema fields: id, name, version, kind="ext", entry, apiVersion, minCodockVersion,
 *   targets, requiresLang, compatibility, blocks, templates, files, sha256
 * - All block IDs MUST start with `<sdk-id>.*`
 * - Zero duplicate block IDs within the SDK
 */
export function validateExtSdkManifest(manifest, options = {}) {
  const errors = [];
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { ok: false, errors: ['sdk.manifest.json must be a JSON object.'] };
  }
  const protoKey = findPrototypePollutionKey(manifest);
  if (protoKey) {
    return { ok: false, errors: [`E_PROTO_POLLUTION: Forbidden key "${protoKey}" in sdk.manifest.json.`] };
  }
  if ('verified' in manifest || 'official' in manifest || 'badge' in manifest) {
    errors.push(
      'E_VERIFIED_SPOOFING: sdk.manifest.json must not self-declare "verified", "official", or "badge" (trust badges are assigned exclusively by the registry builder).'
    );
  }

  const requiredFields = [
    'id',
    'name',
    'version',
    'kind',
    'entry',
    'apiVersion',
    'minCodockVersion',
    'targets',
    'requiresLang',
    'compatibility',
    'blocks',
    'templates',
    'files',
    'sha256',
  ];
  for (const field of requiredFields) {
    if (!(field in manifest) || manifest[field] === undefined || manifest[field] === null) {
      errors.push(`Missing required field "${field}" in sdk.manifest.json.`);
    }
  }

  const sdkId = typeof manifest.id === 'string' ? manifest.id.trim() : '';
  if (!SDK_ID_REGEX.test(sdkId)) {
    errors.push(`Invalid SDK id "${manifest.id}": must be lowercase kebab-case (2-64 chars).`);
  } else if (
    RESERVED_SDK_ID_PREFIXES.some((prefix) => sdkId.startsWith(prefix)) ||
    RESERVED_SDK_IDS.has(sdkId)
  ) {
    errors.push(`E_RESERVED_SDK_ID: SDK id "${sdkId}" uses a reserved name or prefix.`);
  }
  if (options.expectedFolderId && sdkId !== options.expectedFolderId) {
    errors.push(`SDK folder name "${options.expectedFolderId}" must match manifest.id "${sdkId}".`);
  }
  if (typeof manifest.name !== 'string' || manifest.name.trim().length === 0) {
    errors.push('SDK "name" must be a non-empty string.');
  }
  if (typeof manifest.version !== 'string' || !SEMVER_REGEX.test(manifest.version)) {
    errors.push(`Invalid SDK version "${manifest.version}": must be valid SemVer.`);
  }
  if (manifest.kind !== 'ext') {
    errors.push(`Invalid SDK kind "${manifest.kind}": Codock-ext-sdk only accepts "kind": "ext".`);
  }
  if (typeof manifest.entry !== 'string' || !manifest.entry.trim() || manifest.entry.includes('..')) {
    errors.push(`Invalid SDK entry "${manifest.entry}".`);
  }
  if (typeof manifest.apiVersion !== 'string' || !manifest.apiVersion.trim()) {
    errors.push('SDK "apiVersion" must be a non-empty string.');
  }
  if (typeof manifest.minCodockVersion !== 'string' || !SEMVER_REGEX.test(manifest.minCodockVersion)) {
    errors.push('SDK "minCodockVersion" must be valid SemVer.');
  }
  if (!Array.isArray(manifest.targets) || manifest.targets.length === 0 || !manifest.targets.every((t) => typeof t === 'string' && t.trim())) {
    errors.push('SDK "targets" must be a non-empty array of strings.');
  }
  if (!Array.isArray(manifest.requiresLang) || manifest.requiresLang.length === 0 || !manifest.requiresLang.every((l) => typeof l === 'string' && SDK_ID_REGEX.test(l))) {
    errors.push('SDK "requiresLang" must be a non-empty array of valid Lang SDK IDs.');
  }
  if (!manifest.compatibility || typeof manifest.compatibility !== 'object' || Array.isArray(manifest.compatibility)) {
    errors.push('SDK "compatibility" must be an object.');
  }
  if (!Array.isArray(manifest.templates)) {
    errors.push('SDK "templates" must be an array.');
  }
  if (!Array.isArray(manifest.files) || manifest.files.length === 0 || !manifest.files.every((f) => typeof f === 'string' && !f.includes('..'))) {
    errors.push('SDK "files" must be a non-empty array of relative file paths.');
  }
  if (typeof manifest.sha256 !== 'string' || !SHA256_REGEX.test(manifest.sha256)) {
    errors.push('SDK "sha256" must be a 64-char lowercase hex SHA-256 digest.');
  }

  // Hard Rule (a): Block namespace `<sdk-id>.*`
  const blockIds = [];
  if (!Array.isArray(manifest.blocks)) {
    errors.push('SDK "blocks" must be an array.');
  } else {
    const seenLocal = new Set();
    const requiredPrefix = `${sdkId}.`;
    for (const rawBlock of manifest.blocks) {
      const blockId = typeof rawBlock === 'string' ? rawBlock : rawBlock?.id;
      if (typeof blockId !== 'string' || !blockId.trim()) {
        errors.push(`SDK "${sdkId}": every block entry must have a string id.`);
        continue;
      }
      if (!blockId.startsWith(requiredPrefix) || blockId.length <= requiredPrefix.length) {
        errors.push(
          `E_BLOCK_NAMESPACE: Block id "${blockId}" in SDK "${sdkId}" violates namespace rule (must start with "${requiredPrefix}").`
        );
      } else {
        const suffix = blockId.slice(requiredPrefix.length);
        if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(suffix)) {
          errors.push(
            `E_BLOCK_NAMESPACE: Block id "${blockId}" suffix "${suffix}" must be lowercase kebab-case.`
          );
        }
      }
      if (seenLocal.has(blockId)) {
        errors.push(`E_BLOCK_COLLISION: Duplicate block id "${blockId}" inside SDK "${sdkId}".`);
      }
      seenLocal.add(blockId);
      blockIds.push(blockId);
    }
  }

  // Optional disk verification if sdkDir provided
  if (options.sdkDir && errors.length === 0) {
    const sdkDir = options.sdkDir;
    const resolvedSdkDir = path.resolve(sdkDir);
    const entryFull = path.resolve(resolvedSdkDir, manifest.entry);
    if (!entryFull.startsWith(resolvedSdkDir + path.sep) || !fs.existsSync(entryFull)) {
      errors.push(`SDK "${sdkId}": entry file "${manifest.entry}" does not exist or escapes SDK root.`);
    }
    let actualFiles = [];
    try {
      actualFiles = listSdkPayloadFiles(sdkDir);
    } catch (err) {
      errors.push(err.message);
      return { ok: false, errors, blockIds };
    }
    const declaredFiles = [...manifest.files].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    if (JSON.stringify(actualFiles) !== JSON.stringify(declaredFiles)) {
      errors.push(
        `SDK "${sdkId}": manifest.files does not match actual files on disk.`
      );
    } else {
      const computedHash = computeSdkContentSha256(sdkDir, declaredFiles);
      if (computedHash !== manifest.sha256) {
        errors.push(
          `SDK "${sdkId}": manifest.sha256 mismatch (expected ${manifest.sha256}, actual ${computedHash}).`
        );
      }
    }

    // Verify JSON block definitions in blocks/*.json also obey namespace `<sdk-id>.*`
    const blocksDir = path.join(sdkDir, 'blocks');
    if (!fs.existsSync(blocksDir)) {
      errors.push(`SDK "${sdkId}": missing required "blocks/" directory.`);
    } else {
      const blockFiles = fs.readdirSync(blocksDir).filter((f) => f.endsWith('.json')).sort();
      const seenDiskBlocks = new Set();
      for (const bf of blockFiles) {
        const parsed = JSON.parse(fs.readFileSync(path.join(blocksDir, bf), 'utf8'));
        const items = Array.isArray(parsed) ? parsed : [parsed];
        for (const b of items) {
          if (typeof b?.id !== 'string' || !b.id.startsWith(`${sdkId}.`)) {
            errors.push(
              `E_BLOCK_NAMESPACE: Block file "blocks/${bf}" defines invalid block id "${b?.id}" (must start with "${sdkId}.").`
            );
          } else if (seenDiskBlocks.has(b.id)) {
            errors.push(
              `E_BLOCK_COLLISION: Duplicate block id "${b.id}" across blocks/*.json in SDK "${sdkId}".`
            );
          } else {
            seenDiskBlocks.add(b.id);
          }
          if (b?.id && !blockIds.includes(b.id)) {
            errors.push(
              `SDK "${sdkId}": block "${b.id}" in "blocks/${bf}" is not declared in sdk.manifest.json blocks[].`
            );
          }
        }
      }
      for (const rawBlock of manifest.blocks) {
        if (rawBlock && typeof rawBlock === 'object' && typeof rawBlock.file === 'string') {
          const bfFull = path.resolve(resolvedSdkDir, rawBlock.file);
          if (!bfFull.startsWith(resolvedSdkDir + path.sep) || !fs.existsSync(bfFull)) {
            errors.push(`SDK "${sdkId}": declared block file "${rawBlock.file}" does not exist.`);
          }
        }
      }
    }
    if (!fs.existsSync(path.join(sdkDir, 'templates'))) {
      errors.push(`SDK "${sdkId}": missing required "templates/" directory.`);
    }
    if (!fs.existsSync(path.join(sdkDir, 'build'))) {
      errors.push(`SDK "${sdkId}": missing required "build/" directory.`);
    }
  }

  return { ok: errors.length === 0, errors, blockIds };
}

/**
 * Validates global uniqueness of SDK IDs and Block IDs across a set of SDK manifests (Hard Rule a: zero block collisions).
 */
export function validateGlobalSdkNamespaces(manifests) {
  const errors = [];
  const seenSdkIds = new Set();
  const blockOwners = new Map();

  for (const manifest of manifests) {
    const check = validateExtSdkManifest(manifest);
    if (!check.ok) {
      errors.push(...check.errors);
    }
    const sdkId = manifest?.id;
    if (typeof sdkId === 'string') {
      if (seenSdkIds.has(sdkId)) {
        errors.push(`E_DUPLICATE_SDK_ID: Duplicate SDK id "${sdkId}".`);
      }
      seenSdkIds.add(sdkId);
    }
    for (const blockId of check.blockIds ?? []) {
      if (blockOwners.has(blockId)) {
        errors.push(
          `E_BLOCK_COLLISION: Global block id collision "${blockId}" between "${blockOwners.get(blockId)}" and "${sdkId}".`
        );
      } else {
        blockOwners.set(blockId, sdkId);
      }
    }
  }

  return {
    ok: errors.length === 0,
    errors,
    sdkCount: seenSdkIds.size,
    blockCount: blockOwners.size,
  };
}

/**
 * Hard Rule (b): Verifies and installs an Extension SDK from ZIP bytes against a registry entry.
 * Rejects immediately if registryEntry.sha256 is missing, byte SHA-256 mismatches, ZIP preflight fails,
 * or block namespace / content sha256 fails.
 */
export function installExtSdkFromZip({ zipBytes, registryEntry, installRoot, existingManifests = [] }) {
  if (!registryEntry || typeof registryEntry.sha256 !== 'string' || !SHA256_REGEX.test(registryEntry.sha256)) {
    return {
      ok: false,
      installed: false,
      blocked: true,
      code: 'E_SHA256_MISSING',
      error: '레지스트리 엔트리에 유효한 sha256 해시가 없어 SDK 설치를 거부합니다.',
    };
  }

  const buf = Buffer.isBuffer(zipBytes) ? zipBytes : Buffer.from(zipBytes ?? []);
  const actualZipSha256 = sha256Hex(buf);
  if (actualZipSha256 !== registryEntry.sha256) {
    return {
      ok: false,
      installed: false,
      blocked: true,
      code: 'E_SHA256_MISMATCH',
      expectedSha256: registryEntry.sha256,
      actualSha256: actualZipSha256,
      error: `SDK ZIP SHA-256 불일치로 설치를 거부합니다 (expected ${registryEntry.sha256}, actual ${actualZipSha256}).`,
    };
  }

  if (
    typeof registryEntry.sizeBytes === 'number' &&
    registryEntry.sizeBytes !== buf.length
  ) {
    return {
      ok: false,
      installed: false,
      blocked: true,
      code: 'E_SIZE_MISMATCH',
      error: `SDK ZIP 크기 불일치 (expected ${registryEntry.sizeBytes}B, actual ${buf.length}B).`,
    };
  }

  const zipCheck = preflightZip(buf, { requireDeterministicTimestamp: true });
  if (!zipCheck.ok) {
    return {
      ok: false,
      installed: false,
      blocked: true,
      code: 'E_ZIP_INVALID',
      error: `SDK ZIP preflight 실패: ${zipCheck.errors.join(' / ')}`,
    };
  }

  const fileMap = new Map();
  for (const entry of zipCheck.entries) {
    fileMap.set(entry.path, entry.data);
  }

  if (!fileMap.has('sdk.manifest.json')) {
    return {
      ok: false,
      installed: false,
      blocked: true,
      code: 'E_MANIFEST_MISSING',
      error: 'SDK ZIP 내부에 sdk.manifest.json이 없습니다.',
    };
  }

  let manifest;
  try {
    manifest = JSON.parse(fileMap.get('sdk.manifest.json').toString('utf8'));
  } catch (err) {
    return {
      ok: false,
      installed: false,
      blocked: true,
      code: 'E_MANIFEST_INVALID_JSON',
      error: `sdk.manifest.json JSON 오류: ${err.message}`,
    };
  }

  if (registryEntry.id && manifest.id !== registryEntry.id) {
    return {
      ok: false,
      installed: false,
      blocked: true,
      code: 'E_MANIFEST_ID_MISMATCH',
      error: `레지스트리 id("${registryEntry.id}")와 ZIP 내부 manifest.id("${manifest.id}")가 일치하지 않습니다.`,
    };
  }
  if (registryEntry.version && manifest.version !== registryEntry.version) {
    return {
      ok: false,
      installed: false,
      blocked: true,
      code: 'E_MANIFEST_VERSION_MISMATCH',
      error: `레지스트리 version("${registryEntry.version}")와 ZIP 내부 manifest.version("${manifest.version}")가 일치하지 않습니다.`,
    };
  }

  const nsCheck = validateGlobalSdkNamespaces([...existingManifests, manifest]);
  if (!nsCheck.ok) {
    return {
      ok: false,
      installed: false,
      blocked: true,
      code: 'E_NAMESPACE_VIOLATION',
      error: nsCheck.errors.join(' / '),
    };
  }

  const actualPayloadFiles = [...fileMap.keys()]
    .filter((k) => k !== 'sdk.manifest.json')
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const declaredFiles = [...manifest.files].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (JSON.stringify(actualPayloadFiles) !== JSON.stringify(declaredFiles)) {
    return {
      ok: false,
      installed: false,
      blocked: true,
      code: 'E_MANIFEST_FILES_MISMATCH',
      error: 'ZIP 내부 파일 목록과 sdk.manifest.json의 files[] 목록이 일치하지 않습니다.',
    };
  }

  const computedContentHash = computeSdkContentSha256FromMap(fileMap);
  if (computedContentHash !== manifest.sha256) {
    return {
      ok: false,
      installed: false,
      blocked: true,
      code: 'E_CONTENT_SHA256_MISMATCH',
      error: `SDK 내부 파일 해시(manifest.sha256) 불일치 (expected ${manifest.sha256}, actual ${computedContentHash}).`,
    };
  }

  let targetDir = null;
  if (installRoot) {
    if (fs.existsSync(installRoot) && fs.lstatSync(installRoot).isSymbolicLink()) {
      return {
        ok: false,
        installed: false,
        blocked: true,
        code: 'E_SYMLINK_FORBIDDEN',
        error: `심볼릭 링크 설치 루트는 허용되지 않습니다: ${installRoot}`,
      };
    }
    const resolvedRoot = path.resolve(installRoot);
    targetDir = path.resolve(resolvedRoot, manifest.id);
    if (!targetDir.startsWith(resolvedRoot + path.sep)) {
      return {
        ok: false,
        installed: false,
        blocked: true,
        code: 'E_ZIP_UNSAFE_PATH',
        error: `안전하지 않은 설치 경로입니다: ${targetDir}`,
      };
    }
    if (fs.existsSync(targetDir) && fs.lstatSync(targetDir).isSymbolicLink()) {
      return {
        ok: false,
        installed: false,
        blocked: true,
        code: 'E_SYMLINK_FORBIDDEN',
        error: `심볼릭 링크 대상 디렉터리는 허용되지 않습니다: ${targetDir}`,
      };
    }
    fs.rmSync(targetDir, { recursive: true, force: true });
    for (const [relPath, fileData] of fileMap.entries()) {
      const dest = path.resolve(targetDir, relPath);
      if (!dest.startsWith(targetDir + path.sep)) {
        return {
          ok: false,
          installed: false,
          blocked: true,
          code: 'E_ZIP_UNSAFE_PATH',
          error: `ZIP 항목이 설치 디렉터리를 벗어납니다: ${relPath}`,
        };
      }
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, fileData);
    }
  }

  return {
    ok: true,
    installed: true,
    blocked: false,
    sdkId: manifest.id,
    version: manifest.version,
    zipSha256: actualZipSha256,
    installDir: targetDir,
    manifest,
  };
}

/**
 * Hard Rule (c): Fail-Closed Codock Extension Runtime for Export / Deploy.
 * Blocks export/deploy with `{ blocked: true, code: "E_SDK_MISSING" }` whenever:
 * 1. Matching Extension SDK for `target` is not installed
 * 2. Any `requiresLang` (`html-ts` / `flutter`) SDK is not installed
 * 3. Extension SDK or required Lang SDK fails SHA-256 verification
 */
export function createCodockExtRuntime({
  installedLangSdks = [],
  installedExtSdks = [],
} = {}) {
  const langMap = new Map();
  for (const item of installedLangSdks) {
    if (typeof item === 'string') {
      langMap.set(item, { id: item, verifiedHash: true });
    } else if (item && typeof item.id === 'string') {
      langMap.set(item.id, item);
    }
  }

  // Validate global namespaces among installed ext SDKs upfront
  const extList = [...installedExtSdks];

  async function runFailClosedAction(actionName, { target, project, outDir, options = {} }) {
    if (!target || typeof target !== 'string') {
      return {
        ok: false,
        blocked: true,
        code: 'E_SDK_MISSING',
        reason: 'TARGET_REQUIRED',
        error: `${actionName} 차단: 내보내기 타깃(target)이 지정되지 않았습니다.`,
      };
    }

    const matchedExt = extList.find(
      (sdk) =>
        sdk &&
        sdk.manifest &&
        Array.isArray(sdk.manifest.targets) &&
        sdk.manifest.targets.includes(target)
    );

    if (!matchedExt) {
      return {
        ok: false,
        blocked: true,
        code: 'E_SDK_MISSING',
        reason: 'EXT_SDK_NOT_INSTALLED',
        target,
        error: `${actionName} 차단(fail-closed): 타깃 "${target}"에 대응하는 Extension SDK가 설치되어 있지 않습니다.`,
      };
    }

    // Verify ext SDK SHA-256 integrity (ZIP bytes sha256 if provided + on-disk content sha256)
    if (matchedExt.expectedZipSha256 || matchedExt.zipBytes) {
      if (
        !matchedExt.expectedZipSha256 ||
        !SHA256_REGEX.test(matchedExt.expectedZipSha256) ||
        !matchedExt.zipBytes
      ) {
        return {
          ok: false,
          blocked: true,
          code: 'E_SDK_MISSING',
          reason: 'EXT_SDK_SHA256_MISSING',
          sdkId: matchedExt.manifest.id,
          error: `${actionName} 차단(fail-closed): Extension SDK "${matchedExt.manifest.id}"의 SHA-256 검증 데이터가 누락되었습니다.`,
        };
      }
      const actualZipHash = sha256Hex(matchedExt.zipBytes);
      if (actualZipHash !== matchedExt.expectedZipSha256) {
        return {
          ok: false,
          blocked: true,
          code: 'E_SDK_MISSING',
          reason: 'EXT_SDK_SHA256_MISMATCH',
          sdkId: matchedExt.manifest.id,
          expectedSha256: matchedExt.expectedZipSha256,
          actualSha256: actualZipHash,
          error: `${actionName} 차단(fail-closed): Extension SDK "${matchedExt.manifest.id}"의 SHA-256 해시가 일치하지 않습니다.`,
        };
      }
    }

    if (!matchedExt.sdkDir || !fs.existsSync(matchedExt.sdkDir)) {
      return {
        ok: false,
        blocked: true,
        code: 'E_SDK_MISSING',
        reason: 'EXT_SDK_DIR_MISSING',
        sdkId: matchedExt.manifest.id,
        error: `${actionName} 차단(fail-closed): Extension SDK "${matchedExt.manifest.id}" 디렉터리를 찾을 수 없습니다.`,
      };
    }

    const diskValidation = validateExtSdkManifest(matchedExt.manifest, {
      sdkDir: matchedExt.sdkDir,
    });
    if (!diskValidation.ok) {
      return {
        ok: false,
        blocked: true,
        code: 'E_SDK_MISSING',
        reason: 'EXT_SDK_INTEGRITY_FAILED',
        sdkId: matchedExt.manifest.id,
        error: `${actionName} 차단(fail-closed): Extension SDK 무결성 검증 실패 — ${diskValidation.errors.join(' / ')}`,
      };
    }

    // Check requiresLang (e.g. ["html-ts"] or ["flutter"])
    const requiredLangs = Array.isArray(matchedExt.manifest.requiresLang)
      ? matchedExt.manifest.requiresLang
      : [];
    const missingLangs = [];
    for (const langId of requiredLangs) {
      const langEntry = langMap.get(langId);
      if (!langEntry) {
        missingLangs.push(langId);
        continue;
      }
      if (langEntry.expectedSha256 !== undefined || langEntry.zipBytes !== undefined) {
        const actual = langEntry.zipBytes
          ? sha256Hex(langEntry.zipBytes)
          : langEntry.actualSha256;
        if (!langEntry.expectedSha256 || actual !== langEntry.expectedSha256) {
          return {
            ok: false,
            blocked: true,
            code: 'E_SDK_MISSING',
            reason: 'LANG_SDK_SHA256_MISMATCH',
            langId,
            error: `${actionName} 차단(fail-closed): 필수 언어 SDK "${langId}"의 SHA-256 해시가 일치하지 않습니다.`,
          };
        }
      }
    }

    if (missingLangs.length > 0) {
      return {
        ok: false,
        blocked: true,
        code: 'E_SDK_MISSING',
        reason: 'REQUIRES_LANG_MISSING',
        sdkId: matchedExt.manifest.id,
        missingLang: missingLangs,
        error: `${actionName} 차단(fail-closed): "${matchedExt.manifest.id}" 실행에 필요한 언어 SDK [${missingLangs.join(', ')}]가 설치되어 있지 않습니다.`,
      };
    }

    const entryPath = path.join(matchedExt.sdkDir, matchedExt.manifest.entry);
    const mod = await import(pathToFileURL(entryPath).href);
    const exportFn = mod.exportProject || mod.default;
    if (typeof exportFn !== 'function') {
      return {
        ok: false,
        blocked: true,
        code: 'E_SDK_MISSING',
        reason: 'EXT_SDK_ENTRY_INVALID',
        sdkId: matchedExt.manifest.id,
        error: `${actionName} 차단(fail-closed): "${matchedExt.manifest.id}" entry 모듈에 exportProject 함수가 없습니다.`,
      };
    }

    const exportRes = await exportFn(project, { ...options, outDir });
    return {
      ...exportRes,
      blocked: false,
      action: actionName,
      sdkId: matchedExt.manifest.id,
      target,
    };
  }

  return {
    exportProject(params) {
      return runFailClosedAction('export', params);
    },
    deployProject(params) {
      return runFailClosedAction('deploy', params);
    },
  };
}
