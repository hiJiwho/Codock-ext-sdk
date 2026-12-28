#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDeterministicZip, preflightZip } from '../src/zip.mjs';
import {
  SHA256_REGEX,
  computeSdkContentSha256,
  findPrototypePollutionKey,
  listSdkPayloadFiles,
  sha256Hex,
  validateExtSdkManifest,
  validateGlobalSdkNamespaces,
} from '../src/sdk-manager.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_ROOT_DIR = path.resolve(__dirname, '..');

export const REGISTRY_DOMAIN = 'adds.sdks.codock.753210.xyz';
export const REGISTRY_BASE_URL = `https://${REGISTRY_DOMAIN}`;
export const OFFICIAL_FIRST_PARTY_IDS = new Set(['web-bdm', 'flutter-bdm']);

export function validateRegistryJsonStructure(registry) {
  const errors = [];
  if (!registry || typeof registry !== 'object' || Array.isArray(registry)) {
    return { ok: false, errors: ['registry.json must be a JSON object.'] };
  }
  const regProto = findPrototypePollutionKey(registry);
  if (regProto) {
    return { ok: false, errors: [`E_PROTO_POLLUTION: Forbidden key "${regProto}" in registry.json.`] };
  }
  if (registry.schemaVersion !== 1) {
    errors.push(`Unsupported registry schemaVersion: ${registry.schemaVersion}`);
  }
  if (typeof registry.generatedAt !== 'string' || !Number.isFinite(Date.parse(registry.generatedAt))) {
    errors.push('registry.generatedAt must be a valid ISO-8601 timestamp.');
  }
  if (!Array.isArray(registry.packages)) {
    errors.push('registry.packages must be an array.');
    return { ok: false, errors };
  }

  const seenIds = new Set();
  const seenBlocks = new Map();

  for (const pkg of registry.packages) {
    if (!pkg || typeof pkg !== 'object') {
      errors.push('Each entry in registry.packages must be an object.');
      continue;
    }
    const id = pkg.id;
    if (typeof id !== 'string' || !id.trim()) {
      errors.push('Package entry missing id.');
      continue;
    }
    if (seenIds.has(id)) {
      errors.push(`E_DUPLICATE_ID: Duplicate package id "${id}" in registry.json.`);
    }
    seenIds.add(id);

    if (pkg.kind !== 'ext') {
      errors.push(`Package "${id}": kind must be "ext" (got "${pkg.kind}").`);
    }
    if (typeof pkg.sha256 !== 'string' || !SHA256_REGEX.test(pkg.sha256) || /^0{64}$/.test(pkg.sha256)) {
      errors.push(`E_SHA256_MISSING: Package "${id}" is missing a valid 64-hex sha256.`);
    }
    if (typeof pkg.sizeBytes !== 'number' || !Number.isInteger(pkg.sizeBytes) || pkg.sizeBytes <= 0) {
      errors.push(`Package "${id}" must have a positive integer sizeBytes.`);
    }
    if (typeof pkg.url !== 'string' || !pkg.url.startsWith('https://')) {
      errors.push(`Package "${id}" must have an https download url.`);
    }
    if (!Array.isArray(pkg.requiresLang) || pkg.requiresLang.length === 0) {
      errors.push(`Package "${id}" must declare non-empty requiresLang[].`);
    }
    if (!Array.isArray(pkg.targets) || pkg.targets.length === 0) {
      errors.push(`Package "${id}" must declare non-empty targets[].`);
    }
    if (!Array.isArray(pkg.blocks)) {
      errors.push(`Package "${id}" must declare blocks[].`);
    } else {
      for (const blk of pkg.blocks) {
        const blockId = typeof blk === 'string' ? blk : blk?.id;
        if (typeof blockId !== 'string' || !blockId.startsWith(`${id}.`)) {
          errors.push(
            `E_BLOCK_NAMESPACE: Registry package "${id}" has invalid block id "${blockId}" (must start with "${id}.").`
          );
        } else if (seenBlocks.has(blockId)) {
          errors.push(
            `E_BLOCK_COLLISION: Global block collision "${blockId}" between "${seenBlocks.get(blockId)}" and "${id}".`
          );
        } else {
          seenBlocks.set(blockId, id);
        }
      }
    }

    const isOfficial = OFFICIAL_FIRST_PARTY_IDS.has(id);
    if (isOfficial) {
      if (pkg.verified !== true || pkg.badge !== null) {
        errors.push(
          `Official 1st-party package "${id}" must have verified: true and badge: null (got verified=${pkg.verified}, badge=${pkg.badge}).`
        );
      }
    } else {
      if (pkg.verified !== false || pkg.badge !== '미검증') {
        errors.push(
          `3rd-party package "${id}" must have verified: false and badge: "미검증" (got verified=${pkg.verified}, badge=${pkg.badge}).`
        );
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

function bundleSdkDirectoryToZip(sdkDir) {
  const payloadFiles = listSdkPayloadFiles(sdkDir);
  const allPaths = ['sdk.manifest.json', ...payloadFiles].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const entries = allPaths.map((relPath) => ({
    path: relPath,
    data: fs.readFileSync(path.join(sdkDir, relPath)),
  }));
  const zipBuf = createDeterministicZip(entries);
  const preflight = preflightZip(zipBuf, { requireDeterministicTimestamp: true });
  if (!preflight.ok) {
    throw new Error(`ZIP preflight failed for ${sdkDir}: ${preflight.errors.join(' / ')}`);
  }
  return zipBuf;
}

function normalizePackagesForComparison(pkgs) {
  return pkgs.map((p) => ({
    id: p.id,
    name: p.name,
    description: p.description,
    version: p.version,
    kind: p.kind,
    requiresLang: p.requiresLang,
    targets: p.targets,
    entry: p.entry,
    url: p.url,
    sha256: p.sha256,
    contentSha256: p.contentSha256,
    sizeBytes: p.sizeBytes,
    blocks: p.blocks,
    verified: p.verified,
    badge: p.badge,
  }));
}

/**
 * Scans `<rootDir>/sdks/* /sdk.manifest.json`, validates namespaces & sha256, builds deterministic
 * `dist/<id>-<version>.zip` bundles, and generates (or checks with `checkOnly: true`) `registry.json`.
 */
export function buildRegistry({
  rootDir = DEFAULT_ROOT_DIR,
  checkOnly = false,
  syncManifestDigests = false,
  baseUrl = REGISTRY_BASE_URL,
  officialIds = OFFICIAL_FIRST_PARTY_IDS,
  generatedAt = null,
} = {}) {
  const sdksRoot = path.join(rootDir, 'sdks');
  const distRoot = path.join(rootDir, 'dist');
  const registryPath = path.join(rootDir, 'registry.json');

  if (!fs.existsSync(sdksRoot)) {
    throw new Error(`E_SDKS_DIR_MISSING: Directory not found: ${sdksRoot}`);
  }

  const rawDirEntries = fs.readdirSync(sdksRoot, { withFileTypes: true });
  for (const d of rawDirEntries) {
    if (!d.name.startsWith('.') && d.isSymbolicLink()) {
      throw new Error(`E_SYMLINK_FORBIDDEN: Symbolic link not allowed under sdks/: ${d.name}`);
    }
  }
  const folderNames = rawDirEntries
    .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
    .map((d) => d.name)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

  if (folderNames.length === 0) {
    throw new Error('E_NO_SDKS: No SDK directories found under sdks/.');
  }

  const discovered = [];
  const manifests = [];

  for (const folderName of folderNames) {
    const sdkDir = path.join(sdksRoot, folderName);
    const manifestPath = path.join(sdkDir, 'sdk.manifest.json');
    if (!fs.existsSync(manifestPath)) {
      throw new Error(`E_MANIFEST_MISSING: Missing sdk.manifest.json in sdks/${folderName}/`);
    }
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

    if (syncManifestDigests && !checkOnly) {
      const files = listSdkPayloadFiles(sdkDir);
      manifest.files = files;
      manifest.sha256 = computeSdkContentSha256(sdkDir, files);
      fs.writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
    }

    // Fail immediately if sha256 is missing/placeholder or invalid
    if (
      typeof manifest.sha256 !== 'string' ||
      !SHA256_REGEX.test(manifest.sha256) ||
      /^0{64}$/.test(manifest.sha256)
    ) {
      throw new Error(
        `E_SHA256_MISSING: sdks/${folderName}/sdk.manifest.json is missing a valid sha256.`
      );
    }

    const check = validateExtSdkManifest(manifest, {
      sdkDir,
      expectedFolderId: folderName,
    });
    if (!check.ok) {
      throw new Error(`E_SDK_INVALID (${folderName}): ${check.errors.join(' | ')}`);
    }

    manifests.push(manifest);
    discovered.push({ folderName, sdkDir, manifest });
  }

  // Global duplicate ID & zero block collision check across all SDKs
  const globalCheck = validateGlobalSdkNamespaces(manifests);
  if (!globalCheck.ok) {
    throw new Error(`E_GLOBAL_NAMESPACE_FAILED: ${globalCheck.errors.join(' | ')}`);
  }

  if (!checkOnly) {
    fs.mkdirSync(distRoot, { recursive: true });
  }

  const packages = [];
  let verifiedCount = 0;
  let unverifiedCount = 0;
  let totalBlocks = 0;

  for (const { sdkDir, manifest } of discovered) {
    const zipFileName = `${manifest.id}-${manifest.version}.zip`;
    const zipPath = path.join(distRoot, zipFileName);
    const zipBuf = bundleSdkDirectoryToZip(sdkDir);
    const zipSha256 = sha256Hex(zipBuf);
    const sizeBytes = zipBuf.length;

    if (checkOnly) {
      if (!fs.existsSync(zipPath)) {
        throw new Error(`E_CHECK_ZIP_MISSING: Expected bundle missing on disk: dist/${zipFileName}`);
      }
      const existingZip = fs.readFileSync(zipPath);
      const existingSha = sha256Hex(existingZip);
      if (existingSha !== zipSha256 || existingZip.length !== sizeBytes) {
        throw new Error(
          `E_CHECK_ZIP_DRIFT: dist/${zipFileName} out of sync (expected sha256=${zipSha256}, actual=${existingSha}).`
        );
      }
      const existingPreflight = preflightZip(existingZip, { requireDeterministicTimestamp: true });
      if (!existingPreflight.ok) {
        throw new Error(
          `E_CHECK_ZIP_PREFLIGHT: dist/${zipFileName} failed preflight: ${existingPreflight.errors.join(' / ')}`
        );
      }
    } else {
      fs.writeFileSync(zipPath, zipBuf);
    }

    const isOfficial = officialIds.has(manifest.id);
    if (isOfficial) verifiedCount += 1;
    else unverifiedCount += 1;

    const blockIds = manifest.blocks.map((b) => (typeof b === 'string' ? b : b.id));
    totalBlocks += blockIds.length;

    packages.push({
      id: manifest.id,
      name: manifest.name,
      description: manifest.description ?? '',
      version: manifest.version,
      kind: 'ext',
      requiresLang: [...manifest.requiresLang],
      targets: [...manifest.targets],
      entry: manifest.entry,
      url: `${baseUrl.replace(/\/+$/, '')}/dist/${zipFileName}`,
      sha256: zipSha256,
      contentSha256: manifest.sha256,
      sizeBytes,
      blocks: blockIds,
      verified: isOfficial,
      badge: isOfficial ? null : '미검증',
    });
  }

  packages.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const counts = {
    total: packages.length,
    verified: verifiedCount,
    unverified: unverifiedCount,
    blocks: totalBlocks,
  };

  if (checkOnly) {
    if (!fs.existsSync(registryPath)) {
      throw new Error(`E_CHECK_REGISTRY_MISSING: registry.json does not exist at ${registryPath}`);
    }
    const existingRegistry = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
    const structCheck = validateRegistryJsonStructure(existingRegistry);
    if (!structCheck.ok) {
      throw new Error(`E_CHECK_REGISTRY_SCHEMA: ${structCheck.errors.join(' | ')}`);
    }
    if (JSON.stringify(existingRegistry.counts) !== JSON.stringify(counts)) {
      throw new Error(
        `E_CHECK_COUNTS_DRIFT: registry.json counts mismatch (expected ${JSON.stringify(counts)}, got ${JSON.stringify(existingRegistry.counts)}).`
      );
    }
    const expectedNorm = normalizePackagesForComparison(packages);
    const actualNorm = normalizePackagesForComparison(existingRegistry.packages);
    if (JSON.stringify(actualNorm) !== JSON.stringify(expectedNorm)) {
      throw new Error('E_CHECK_PACKAGES_DRIFT: registry.json packages[] out of sync with sdks/ and dist/.');
    }
    return existingRegistry;
  }

  // Preserve previous generatedAt if packages & counts did not change, unless overridden
  let effectiveGeneratedAt = generatedAt ?? new Date().toISOString();
  if (!generatedAt && fs.existsSync(registryPath)) {
    try {
      const prev = JSON.parse(fs.readFileSync(registryPath, 'utf8'));
      if (
        typeof prev?.generatedAt === 'string' &&
        JSON.stringify(prev.counts) === JSON.stringify(counts) &&
        JSON.stringify(normalizePackagesForComparison(prev.packages ?? [])) ===
          JSON.stringify(normalizePackagesForComparison(packages))
      ) {
        effectiveGeneratedAt = prev.generatedAt;
      }
    } catch {
      // ignore and generate fresh timestamp
    }
  }

  const registry = {
    schemaVersion: 1,
    platform: 'Codock Extension SDK Registry',
    domain: REGISTRY_DOMAIN,
    baseUrl: baseUrl.replace(/\/+$/, ''),
    generatedAt: effectiveGeneratedAt,
    counts,
    packages,
  };

  const selfCheck = validateRegistryJsonStructure(registry);
  if (!selfCheck.ok) {
    throw new Error(`E_REGISTRY_SELF_CHECK: ${selfCheck.errors.join(' | ')}`);
  }

  fs.writeFileSync(registryPath, `${JSON.stringify(registry, null, 2)}\n`, 'utf8');
  return registry;
}


const isMain = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isMain) {
  const args = new Set(process.argv.slice(2));
  const checkOnly = args.has('--check');
  const syncManifestDigests = args.has('--sync-manifests');
  try {
    const reg = buildRegistry({
      rootDir: DEFAULT_ROOT_DIR,
      checkOnly,
      syncManifestDigests,
    });
    if (checkOnly) {
      console.log(
        `[OK] registry.json verified (${reg.counts.total} SDKs, ${reg.counts.blocks} blocks, verified=${reg.counts.verified}, unverified=${reg.counts.unverified})`
      );
    } else {
      console.log(
        `[OK] Built dist/*.zip and registry.json (${reg.counts.total} SDKs, ${reg.counts.blocks} blocks)`
      );
    }
  } catch (err) {
    console.error(`[FAIL] ${err.message}`);
    process.exit(1);
  }
}
