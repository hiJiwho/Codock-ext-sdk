import fs from 'node:fs';
import path from 'node:path';
import { createDeterministicZip, preflightZip } from './zip.mjs';
import {
  BDM_ID_REGEX,
  BDM_STORE_EVC_MAGIC_BYTES,
  RESERVED_ID_PREFIXES,
  SEMVER_REGEX,
  VALID_MODES,
  findPrototypePollutionKey,
  isCodockSelfModule,
  isDisallowedExportPermission,
  isPlainObject,
  sha256Hex,
  validateBdmArchiveForStore,
  validateBdmManifest,
  validatePr,
} from './validator.mjs';

function buildDefaultMainDart(meta) {
  const lines = [
    "import 'package:flutter/material.dart';",
    '',
    `// Auto-generated from Codock Blocks (flutter-bdm v1.0.0) for ${meta.id}`,
    'Widget buildApp(BuildContext context) {',
    '  return Scaffold(',
    `    appBar: AppBar(title: const Text(${JSON.stringify(meta.name)})),`,
    '    body: Center(',
    `      child: Text(${JSON.stringify(meta.description)}),`,
    '    ),',
    '  );',
    '}',
  ];

  if (meta.hasWidget) {
    lines.push(
      '',
      'Widget buildWidget(BuildContext context) {',
      '  return Card(',
      '    child: Padding(',
      '      padding: const EdgeInsets.all(12),',
      `      child: Text(${JSON.stringify(`${meta.name} 위젯`)}),`,
      '    ),',
      '  );',
      '}'
    );
  }

  lines.push('');
  return lines.join('\n');
}

function buildDefaultUiIr(meta) {
  return {
    schemaVersion: 1,
    moduleId: meta.id,
    runtime: 'flutter_eval',
    root: {
      type: 'Scaffold',
      props: { title: meta.name },
      children: [
        {
          type: 'Center',
          children: [
            {
              type: 'Text',
              props: { text: meta.description },
            },
          ],
        },
      ],
    },
  };
}

function buildDefaultWidgetIr(meta) {
  return {
    schemaVersion: 1,
    moduleId: meta.id,
    entry: 'buildWidget',
    span: {
      defaultSpanX: meta.widget?.defaultSpanX ?? 2,
      defaultSpanY: meta.widget?.defaultSpanY ?? 2,
    },
    root: {
      type: 'Card',
      children: [
        {
          type: 'Text',
          props: { text: `${meta.name} 홈 위젯` },
        },
      ],
    },
  };
}

/**
 * Builds a deterministic `module.evc` container starting with exact `XVC\0` magic bytes
 * (`0x58, 0x56, 0x43, 0x00`), `dart_eval-0.7` header, symbol table, and payload digest.
 */
export function compileDeterministicEvc({ id, version, dartSource, uiIrJson, hasWidget }) {
  const magic = Buffer.from(BDM_STORE_EVC_MAGIC_BYTES); // "XVC\0"
  const headerMeta = JSON.stringify({
    evcFormat: 'dart_eval-0.7',
    bridgeProtocol: 'bodock-ipc-v2',
    moduleId: id,
    version,
    exports: hasWidget ? ['buildApp', 'buildWidget'] : ['buildApp'],
    sourceSha256: sha256Hex(Buffer.from(dartSource, 'utf8')),
    irSha256: sha256Hex(Buffer.from(uiIrJson, 'utf8')),
  });
  const payload = Buffer.from(headerMeta, 'utf8');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(payload.length, 0);
  return Buffer.concat([magic, lenBuf, payload]);
}

function normalizeFlutterProjectMeta(rawProject) {
  const src = isPlainObject(rawProject?.meta) ? { ...rawProject, ...rawProject.meta } : { ...(rawProject ?? {}) };
  const id = typeof src.id === 'string' ? src.id.trim() : '';
  const name = typeof src.name === 'string' ? src.name.trim() : '';
  const version = typeof src.version === 'string' ? src.version.trim() : '1.0.0';
  const category = typeof src.category === 'string' && src.category.trim() ? src.category.trim() : 'education';
  const description =
    typeof src.description === 'string' && src.description.trim()
      ? src.description.trim()
      : `${name || id} Bo-dock Flutter Module`;
  const author = typeof src.author === 'string' && src.author.trim() ? src.author.trim() : 'Codock Creator';
  const developer = isPlainObject(src.developer)
    ? {
        name: typeof src.developer.name === 'string' && src.developer.name.trim() ? src.developer.name.trim() : author,
        ...(typeof src.developer.github === 'string' && src.developer.github.trim()
          ? { github: src.developer.github.trim() }
          : {}),
      }
    : { name: author };

  const modes = Array.isArray(src.modes) && src.modes.length > 0
    ? src.modes
    : ['classroom', 'teacher', 'student'];
  const permissions = Array.isArray(src.permissions) ? [...src.permissions] : ['storage', 'theme', 'toast'];

  const widgetRequested = Boolean(
    src.hasWidget === true ||
      src.widgetEnabled === true ||
      (isPlainObject(src.widget) && src.widget.enabled === true)
  );

  let widget;
  if (widgetRequested) {
    const w = isPlainObject(src.widget) ? src.widget : {};
    widget = {
      enabled: true,
      entry: w.entry !== undefined ? w.entry : 'buildWidget',
      defaultSpanX: w.defaultSpanX ?? 2,
      defaultSpanY: w.defaultSpanY ?? 2,
      minSpanX: w.minSpanX ?? 1,
      minSpanY: w.minSpanY ?? 1,
      maxSpanX: w.maxSpanX ?? 4,
      maxSpanY: w.maxSpanY ?? 4,
      refreshSec: w.refreshSec ?? 0,
    };
  }

  return {
    id,
    name,
    version,
    category,
    description,
    author,
    developer,
    modes,
    permissions,
    required: src.required,
    hasWidget: widgetRequested,
    widget,
    dartCode: typeof src.dartCode === 'string' ? src.dartCode : '',
    uiIr: isPlainObject(src.uiIr) ? src.uiIr : null,
    widgetIr: isPlainObject(src.widgetIr) ? src.widgetIr : null,
    evcBytes: Buffer.isBuffer(src.evcBytes)
      ? src.evcBytes
      : src.evcBytes instanceof Uint8Array
        ? Buffer.from(src.evcBytes)
        : null,
    folderNameOverride: src.folderName,
    archiveBaseOverride: src.archiveName,
  };
}

/**
 * Exports a Bo-dock Tier-2 `.flutter.BDM` Store PR bundle:
 * - Writes BOTH `pr/second/<id>/` folder AND `pr/second/<id>.flutter.BDM` archive
 * - Enforces `manifest.id === folderName === archiveFilenameBase`
 * - Emits `module.evc` (`XVC\0` magic), `lib/main.dart`, `ui_ir.json`, and `widget_ir.json` (when widget enabled)
 * - Never includes `sha256` or `url` in `manifest.json`
 * - Rejects bare `os` and kernel/system permissions while allowing real capabilities like `os.clipboard`
 */
function findSymlinkInPaths(paths) {
  for (const target of paths) {
    try {
      if (fs.lstatSync(target).isSymbolicLink()) return target;
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
  }
  return null;
}

export async function exportFlutterBdm(rawProject, options = {}) {
  const protoKey = findPrototypePollutionKey(rawProject);
  if (protoKey) {
    return {
      ok: false,
      code: 'E_PROTO_POLLUTION',
      error: `허용되지 않는 프로토타입 오염 키("${protoKey}")가 입력에 포함되어 있습니다.`,
    };
  }
  const meta = normalizeFlutterProjectMeta(rawProject);

  if (!BDM_ID_REGEX.test(meta.id)) {
    return {
      ok: false,
      code: 'E_INVALID_ID',
      error: `유효하지 않은 모듈 ID("${meta.id}"): 소문자 kebab-case 2~64자여야 합니다.`,
    };
  }
  if (RESERVED_ID_PREFIXES.some((p) => meta.id.startsWith(p)) || isCodockSelfModule(meta)) {
    return {
      ok: false,
      code: 'E_RESERVED_ID',
      error: `예약되었거나 허용되지 않는 모듈 ID입니다: "${meta.id}".`,
    };
  }
  if (meta.folderNameOverride && meta.folderNameOverride !== meta.id) {
    return {
      ok: false,
      code: 'E_ID_MISMATCH',
      error: `manifest.id("${meta.id}")와 폴더명("${meta.folderNameOverride}")이 일치해야 합니다.`,
    };
  }
  if (meta.archiveBaseOverride && meta.archiveBaseOverride !== meta.id) {
    return {
      ok: false,
      code: 'E_ID_MISMATCH',
      error: `manifest.id("${meta.id}")와 아카이브 파일명 베이스("${meta.archiveBaseOverride}")가 일치해야 합니다.`,
    };
  }
  if (!meta.name) {
    return { ok: false, code: 'E_MISSING_NAME', error: '모듈 이름(name)은 필수입니다.' };
  }
  if (!SEMVER_REGEX.test(meta.version)) {
    return { ok: false, code: 'E_INVALID_VERSION', error: `유효하지 않은 SemVer 버전: "${meta.version}".` };
  }
  if (!Array.isArray(meta.modes) || meta.modes.length === 0 || !meta.modes.every((m) => VALID_MODES.has(m))) {
    return { ok: false, code: 'E_INVALID_MODES', error: 'modes는 classroom|teacher|student|class 배열이어야 합니다.' };
  }
  if (meta.required === true) {
    return { ok: false, code: 'E_FORBIDDEN_REQUIRED', error: '외부 모듈은 required: true를 설정할 수 없습니다.' };
  }
  if (!Array.isArray(meta.permissions) || !meta.permissions.every((p) => typeof p === 'string')) {
    return { ok: false, code: 'E_INVALID_PERMISSIONS', error: 'permissions는 문자열 배열이어야 합니다.' };
  }

  const forbidden = meta.permissions.filter((p) => isDisallowedExportPermission(p, 'flutter'));
  if (forbidden.length > 0) {
    return {
      ok: false,
      code: 'E_FORBIDDEN_PERMISSION',
      forbiddenPermissions: forbidden,
      error: `Flutter BDM 모듈에 금지된 권한이 포함되어 있습니다 (bare os 및 시스템 권한 금지): ${forbidden.join(', ')}`,
    };
  }

  const manifest = {
    schemaVersion: 3,
    id: meta.id,
    name: meta.name,
    version: meta.version,
    tier: 'second',
    format: 'flutter.BDM',
    kind: 'flutter',
    entry: 'module.evc',
    category: meta.category,
    description: meta.description,
    author: meta.author,
    developer: meta.developer,
    modes: [...meta.modes],
    permissions: [...meta.permissions],
    compat: {
      runtime: 'flutter_eval',
      evcFormat: 'dart_eval-0.7',
      bridgeProtocol: 'bodock-ipc-v2',
      dualRuntime: true,
    },
    hasWidget: Boolean(meta.hasWidget),
    ...(meta.widget ? { widget: meta.widget } : {}),
  };

  const manifestErrors = validateBdmManifest(manifest, {
    forbidHashAndUrl: true,
    strictExportPermissions: true,
    requireFlutterCompat: true,
  });
  if (manifestErrors.length > 0) {
    return {
      ok: false,
      code: 'E_INVALID_MANIFEST',
      errors: manifestErrors,
      error: manifestErrors.join(' / '),
    };
  }

  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
  const dartSource = meta.dartCode.trim() ? `${meta.dartCode.trim()}\n` : buildDefaultMainDart(meta);
  const uiIrJson = `${JSON.stringify(meta.uiIr ?? buildDefaultUiIr(meta), null, 2)}\n`;
  const moduleEvc =
    meta.evcBytes ??
    compileDeterministicEvc({
      id: manifest.id,
      version: manifest.version,
      dartSource,
      uiIrJson,
      hasWidget: manifest.hasWidget,
    });

  const fileEntries = [
    { path: 'manifest.json', data: Buffer.from(manifestJson, 'utf8') },
    { path: 'module.evc', data: moduleEvc },
    { path: 'lib/main.dart', data: Buffer.from(dartSource, 'utf8') },
    { path: 'ui_ir.json', data: Buffer.from(uiIrJson, 'utf8') },
  ];

  if (manifest.hasWidget) {
    const widgetIrJson = `${JSON.stringify(meta.widgetIr ?? buildDefaultWidgetIr(meta), null, 2)}\n`;
    fileEntries.push({ path: 'widget_ir.json', data: Buffer.from(widgetIrJson, 'utf8') });
  }

  const archiveFileName = `${manifest.id}.flutter.BDM`;
  const archiveBuffer = createDeterministicZip(fileEntries);

  const zipPreflight = preflightZip(archiveBuffer, { requireDeterministicTimestamp: true });
  if (!zipPreflight.ok) {
    return {
      ok: false,
      code: 'E_ZIP_PREFLIGHT_FAILED',
      errors: zipPreflight.errors,
      error: zipPreflight.errors.join(' / '),
    };
  }

  const storeCheck = validateBdmArchiveForStore(archiveBuffer, {
    fileName: archiveFileName,
    forbidHashAndUrl: true,
  });
  if (!storeCheck.eligible) {
    return {
      ok: false,
      code: 'E_STORE_VALIDATION_FAILED',
      errors: storeCheck.errors,
      securityFindings: storeCheck.securityFindings,
      error: storeCheck.errors.join(' / '),
    };
  }

  const relFolder = `pr/second/${manifest.id}`;
  const relArchive = `pr/second/${archiveFileName}`;
  const changedFiles = [
    ...fileEntries.map((f) => `second/${manifest.id}/${f.path}`),
    `second/${archiveFileName}`,
  ];

  let folderDir = null;
  let archivePath = null;
  let prValidation = null;

  if (options.outDir) {
    const prRoot = path.join(options.outDir, 'pr');
    const tierRoot = path.join(prRoot, 'second');
    folderDir = path.join(tierRoot, manifest.id);
    archivePath = path.join(tierRoot, archiveFileName);
    const sym = findSymlinkInPaths([options.outDir, prRoot, tierRoot, folderDir, archivePath]);
    if (sym) {
      return {
        ok: false,
        code: 'E_SYMLINK_FORBIDDEN',
        error: `심볼릭 링크 출력 경로는 허용되지 않습니다: ${sym}`,
      };
    }
    fs.rmSync(folderDir, { recursive: true, force: true });
    fs.mkdirSync(folderDir, { recursive: true });
    for (const f of fileEntries) {
      const dest = path.join(folderDir, f.path);
      fs.mkdirSync(path.dirname(dest), { recursive: true });
      fs.writeFileSync(dest, f.data);
    }
    fs.writeFileSync(archivePath, archiveBuffer);

    prValidation = validatePr({
      changedFiles,
      repoRoot: path.join(options.outDir, 'pr'),
    });
    if (!prValidation.ok) {
      return {
        ok: false,
        code: 'E_PR_BUNDLE_INVALID',
        errors: prValidation.errors,
        error: prValidation.errors.join(' / '),
      };
    }
  }

  return {
    ok: true,
    id: manifest.id,
    tier: 'second',
    format: 'flutter.BDM',
    manifest,
    folderRelativePath: relFolder,
    archiveRelativePath: relArchive,
    folderDir,
    archivePath,
    archiveFileName,
    archiveBuffer,
    archiveSha256: sha256Hex(archiveBuffer),
    archiveSizeBytes: archiveBuffer.length,
    files: fileEntries.map((f) => f.path),
    changedFiles,
    decision: prValidation ? prValidation.decision : storeCheck.decision,
    storeReport: storeCheck,
    prValidation,
  };
}

export const exportProject = exportFlutterBdm;
export default exportFlutterBdm;
