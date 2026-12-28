import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDeterministicZip, preflightZip } from './zip.mjs';
import {
  BDM_ID_REGEX,
  BODOCK_SDK_FILENAME,
  BODOCK_SDK_SHA256,
  BODOCK_SDK_SIZE_BYTES,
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

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const VENDORED_BODOCK_SDK_PATH = path.join(__dirname, 'vendor', BODOCK_SDK_FILENAME);

function escapeHtml(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function loadVendoredBodockSdk() {
  if (!fs.existsSync(VENDORED_BODOCK_SDK_PATH)) {
    throw new Error(`E_BODOCK_SDK_MISSING: Vendored ${BODOCK_SDK_FILENAME} not found at ${VENDORED_BODOCK_SDK_PATH}.`);
  }
  const buf = fs.readFileSync(VENDORED_BODOCK_SDK_PATH);
  const actualSha = sha256Hex(buf);
  if (buf.length !== BODOCK_SDK_SIZE_BYTES || actualSha !== BODOCK_SDK_SHA256) {
    throw new Error(
      `E_BODOCK_SDK_HASH_MISMATCH: Vendored ${BODOCK_SDK_FILENAME} failed integrity check (size=${buf.length}, sha256=${actualSha}).`
    );
  }
  return buf;
}

function buildDefaultStylesCss(accentColor = '#3B82F6') {
  return [
    '* { box-sizing: border-box; margin: 0; padding: 0; }',
    'body {',
    '  min-height: 100vh;',
    '  background: #0A0D14;',
    '  color: #F8FAFC;',
    '  font-family: Pretendard, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;',
    '  display: grid;',
    '  place-items: center;',
    '  padding: 24px;',
    '}',
    '.bdm-card {',
    '  width: min(460px, 100%);',
    '  background: #151E30;',
    '  border: 1px solid #26334D;',
    '  border-radius: 20px;',
    '  padding: 28px;',
    '  display: flex;',
    '  flex-direction: column;',
    '  gap: 16px;',
    '}',
    `.bdm-badge { font-size: 12px; font-weight: 700; color: ${accentColor}; letter-spacing: 0.05em; text-transform: uppercase; }`,
    '.bdm-title { font-size: 24px; font-weight: 800; }',
    '.bdm-desc { font-size: 14px; color: #94A3B8; line-height: 1.5; }',
    '.bdm-btn {',
    '  cursor: pointer;',
    `  background: ${accentColor};`,
    '  border: none;',
    '  color: #FFFFFF;',
    '  border-radius: 12px;',
    '  padding: 10px 18px;',
    '  font-size: 14px;',
    '  font-weight: 600;',
    '}',
    '',
  ].join('\n');
}

function buildDefaultAppJs(meta, userCode = '') {
  const cleanUserCode = String(userCode ?? '').trim();
  return [
    '// Auto-generated from Codock Blocks (web-bdm v1.0.0)',
    '(async function () {',
    '  const sdk = window.BodockSDK;',
    '  const statusEl = document.getElementById("bdm-status");',
    '  const btnEl = document.getElementById("bdm-action");',
    '  if (sdk && sdk.storage && statusEl) {',
    '    const visits = Number((await sdk.storage.get("visit_count")) || 0) + 1;',
    '    await sdk.storage.set("visit_count", visits);',
    '    statusEl.textContent = "실행 횟수: " + visits;',
    '  }',
    '  if (btnEl && sdk && sdk.toast) {',
    `    btnEl.addEventListener("click", () => sdk.toast.show({ message: ${JSON.stringify(`${meta.name} 준비 완료`)}, type: "info" }));`,
    '  }',
    cleanUserCode ? `  ${cleanUserCode}` : '',
    '})();',
    '',
  ]
    .filter((line) => line !== undefined)
    .join('\n');
}

function buildDefaultIndexHtml(meta, customBodyHtml = '') {
  const safeTitle = escapeHtml(meta.name);
  const safeDesc = escapeHtml(meta.description);
  const safeIdLiteral = JSON.stringify(meta.id);
  const bodyInner = customBodyHtml.trim()
    ? customBodyHtml.trim()
    : [
        '  <main class="bdm-card">',
        '    <div class="bdm-badge">Bo-dock Web BDM</div>',
        `    <h1 class="bdm-title">${safeTitle}</h1>`,
        `    <p class="bdm-desc">${safeDesc}</p>`,
        '    <div class="bdm-desc" id="bdm-status">준비됨</div>',
        '    <button class="bdm-btn" id="bdm-action" type="button">알림 테스트</button>',
        '  </main>',
      ].join('\n');

  return [
    '<!DOCTYPE html>',
    '<html lang="ko">',
    '<head>',
    '  <meta charset="UTF-8" />',
    '  <meta name="viewport" content="width=device-width, initial-scale=1.0" />',
    `  <title>${safeTitle} · Bo-dock</title>`,
    '  <link rel="stylesheet" href="./styles.css" />',
    `  <script>window.__BODOCK_MODULE_ID__ = ${safeIdLiteral};</script>`,
    '  <script src="./bodock-sdk.js"></script>',
    '</head>',
    '<body>',
    bodyInner,
    '  <script src="./app.js"></script>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

function buildDefaultWidgetHtml(meta, customWidgetBodyHtml = '') {
  const safeTitle = escapeHtml(meta.name);
  const safeIdLiteral = JSON.stringify(meta.id);
  const inner = customWidgetBodyHtml.trim()
    ? customWidgetBodyHtml.trim()
    : [
        '  <div class="widget-wrap">',
        `    <div class="widget-title">${safeTitle}</div>`,
        '    <div class="widget-meta" id="widget-meta">홈 위젯 준비됨</div>',
        '  </div>',
      ].join('\n');

  return [
    '<!DOCTYPE html>',
    '<html lang="ko">',
    '<head>',
    '  <meta charset="UTF-8" />',
    '  <meta name="viewport" content="width=device-width, initial-scale=1.0" />',
    `  <title>${safeTitle} 위젯</title>`,
    '  <script>',
    `    window.__BODOCK_MODULE_ID__ = ${safeIdLiteral};`,
    '    window.__BODOCK_WIDGET_MODE__ = true;',
    '  </script>',
    '  <script src="./bodock-sdk.js"></script>',
    '  <style>',
    '    * { box-sizing: border-box; margin: 0; padding: 0; }',
    '    body {',
    '      min-height: 100vh;',
    '      background: linear-gradient(135deg, #111726, #192236);',
    '      color: #F8FAFC;',
    '      font-family: Pretendard, system-ui, sans-serif;',
    '      padding: 12px 16px;',
    '      display: flex;',
    '      align-items: center;',
    '      justify-content: space-between;',
    '      cursor: pointer;',
    '    }',
    '    .widget-title { font-size: 13px; font-weight: 700; color: #22D3EE; }',
    '    .widget-meta { font-size: 12px; color: #94A3B8; margin-top: 4px; }',
    '  </style>',
    '</head>',
    '<body>',
    inner,
    '  <script>',
    '    (async function () {',
    '      const sdk = window.BodockSDK;',
    '      if (!sdk || !sdk.widget) return;',
    '      const metaEl = document.getElementById("widget-meta");',
    '      const size = sdk.widget.getSize();',
    '      if (metaEl && size) metaEl.textContent = size.spanX + "x" + size.spanY + " 위젯";',
    '      document.body.addEventListener("click", () => sdk.widget.openApp({ from: "widget" }));',
    '    })();',
    '  </script>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

function normalizeWebProjectMeta(rawProject) {
  const src = isPlainObject(rawProject?.meta) ? { ...rawProject, ...rawProject.meta } : { ...(rawProject ?? {}) };
  const id = typeof src.id === 'string' ? src.id.trim() : '';
  const name = typeof src.name === 'string' ? src.name.trim() : '';
  const version = typeof src.version === 'string' ? src.version.trim() : '1.0.0';
  const category = typeof src.category === 'string' && src.category.trim() ? src.category.trim() : 'education';
  const description =
    typeof src.description === 'string' && src.description.trim()
      ? src.description.trim()
      : `${name || id} Bo-dock Web Module`;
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
    const entry = w.entry !== undefined ? w.entry : src.customWidget === false ? 'index.html' : 'widget.html';
    widget = {
      enabled: true,
      entry,
      defaultSpanX: w.defaultSpanX ?? 2,
      defaultSpanY: w.defaultSpanY ?? 1,
      minSpanX: w.minSpanX ?? 1,
      minSpanY: w.minSpanY ?? 1,
      maxSpanX: w.maxSpanX ?? 4,
      maxSpanY: w.maxSpanY ?? 2,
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
    accentColor:
      typeof src.accentColor === 'string' && /^#[0-9a-fA-F]{6}$/.test(src.accentColor.trim())
        ? src.accentColor.trim()
        : '#3B82F6',
    customHtml: typeof src.indexHtml === 'string' ? src.indexHtml : '',
    customBodyHtml: typeof src.bodyHtml === 'string' ? src.bodyHtml : '',
    customWidgetHtml: typeof src.widgetHtml === 'string' ? src.widgetHtml : '',
    customWidgetBodyHtml: typeof src.widgetBodyHtml === 'string' ? src.widgetBodyHtml : '',
    customCss: typeof src.stylesCss === 'string' ? src.stylesCss : '',
    customWidgetCss: typeof src.widgetCss === 'string' ? src.widgetCss : '',
    appCode: typeof src.appJs === 'string' ? src.appJs : typeof src.tsCode === 'string' ? src.tsCode : '',
    folderNameOverride: src.folderName,
    archiveBaseOverride: src.archiveName,
  };
}

/**
 * Exports a Bo-dock Tier-3 `.web.BDM` Store PR bundle:
 * - Writes BOTH `pr/third/<id>/` folder AND `pr/third/<id>.web.BDM` archive
 * - Enforces `manifest.id === folderName === archiveFilenameBase`
 * - Embeds exact `bodock-sdk.js` v2.0.0 (26,722 B, SHA-256 verified) in BOTH folder & archive
 * - Never includes `sha256` or `url` in `manifest.json`
 * - Enforces 0 forbidden permissions (including bare `os`)
 */
const LOCAL_BODOCK_SDK_SCRIPT_RE =
  /<script\b[^>]*\bsrc\s*=\s*(?:["'](?:\.\/)?bodock-sdk\.js["']|(?:\.\/)?bodock-sdk\.js)[^>]*>/i;

function hasActiveLocalBodockSdkScript(html) {
  const withoutComments = String(html ?? '').replace(/<!--[\s\S]*?-->/g, '');
  return LOCAL_BODOCK_SDK_SCRIPT_RE.test(withoutComments);
}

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

export async function exportWebBdm(rawProject, options = {}) {
  const protoKey = findPrototypePollutionKey(rawProject);
  if (protoKey) {
    return {
      ok: false,
      code: 'E_PROTO_POLLUTION',
      error: `허용되지 않는 프로토타입 오염 키("${protoKey}")가 입력에 포함되어 있습니다.`,
    };
  }
  const meta = normalizeWebProjectMeta(rawProject);

  // Enforce id === folderName === archiveFilenameBase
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

  const forbidden = meta.permissions.filter((p) => isDisallowedExportPermission(p, 'web'));
  if (forbidden.length > 0) {
    return {
      ok: false,
      code: 'E_FORBIDDEN_PERMISSION',
      forbiddenPermissions: forbidden,
      error: `웹 BDM 모듈에 금지된 권한이 포함되어 있습니다: ${forbidden.join(', ')}`,
    };
  }

  // Construct canonical manifest WITHOUT `sha256` or `url`
  const manifest = {
    schemaVersion: 3,
    id: meta.id,
    name: meta.name,
    version: meta.version,
    tier: 'third',
    format: 'web.BDM',
    kind: 'web',
    entry: 'index.html',
    category: meta.category,
    description: meta.description,
    author: meta.author,
    developer: meta.developer,
    modes: [...meta.modes],
    permissions: [...meta.permissions],
    hasWidget: Boolean(meta.hasWidget),
    ...(meta.widget ? { widget: meta.widget } : {}),
  };

  const manifestErrors = validateBdmManifest(manifest, {
    forbidHashAndUrl: true,
    strictExportPermissions: true,
  });
  if (manifestErrors.length > 0) {
    return {
      ok: false,
      code: 'E_INVALID_MANIFEST',
      errors: manifestErrors,
      error: manifestErrors.join(' / '),
    };
  }

  const bodockSdkBuf = loadVendoredBodockSdk();
  const manifestJson = `${JSON.stringify(manifest, null, 2)}\n`;
  const stylesCss = meta.customCss.trim() ? `${meta.customCss.trim()}\n` : buildDefaultStylesCss(meta.accentColor);
  const appJs = buildDefaultAppJs(meta, meta.appCode);
  const indexHtml = meta.customHtml.trim()
    ? meta.customHtml
    : buildDefaultIndexHtml(meta, meta.customBodyHtml);

  // Verify index.html references local ./bodock-sdk.js (outside HTML comments)
  if (!hasActiveLocalBodockSdkScript(indexHtml)) {
    return {
      ok: false,
      code: 'E_MISSING_LOCAL_SDK_SCRIPT',
      error: 'index.html에는 로컬 상대 경로 `<script src="./bodock-sdk.js"></script>`가 포함되어야 합니다.',
    };
  }

  const fileEntries = [
    { path: 'manifest.json', data: Buffer.from(manifestJson, 'utf8') },
    { path: 'index.html', data: Buffer.from(indexHtml, 'utf8') },
    { path: 'styles.css', data: Buffer.from(stylesCss, 'utf8') },
    { path: 'app.js', data: Buffer.from(appJs, 'utf8') },
    { path: BODOCK_SDK_FILENAME, data: bodockSdkBuf },
  ];

  if (manifest.widget?.enabled === true && manifest.widget.entry === 'widget.html') {
    const widgetHtml = meta.customWidgetHtml.trim()
      ? meta.customWidgetHtml
      : buildDefaultWidgetHtml(meta, meta.customWidgetBodyHtml);
    if (!hasActiveLocalBodockSdkScript(widgetHtml)) {
      return {
        ok: false,
        code: 'E_MISSING_LOCAL_SDK_SCRIPT',
        error: 'widget.html에는 로컬 상대 경로 `<script src="./bodock-sdk.js"></script>`가 포함되어야 합니다.',
      };
    }
    fileEntries.push({ path: 'widget.html', data: Buffer.from(widgetHtml, 'utf8') });
    if (meta.customWidgetCss.trim()) {
      fileEntries.push({ path: 'widget.css', data: Buffer.from(`${meta.customWidgetCss.trim()}\n`, 'utf8') });
    }
  }

  const archiveFileName = `${manifest.id}.web.BDM`;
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
    requireBodockSdk: true,
    verifyBodockSdkHash: true,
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

  const relFolder = `pr/third/${manifest.id}`;
  const relArchive = `pr/third/${archiveFileName}`;
  const changedFiles = [
    ...fileEntries.map((f) => `third/${manifest.id}/${f.path}`),
    `third/${archiveFileName}`,
  ];

  let folderDir = null;
  let archivePath = null;
  let prValidation = null;

  if (options.outDir) {
    const prRoot = path.join(options.outDir, 'pr');
    const tierRoot = path.join(prRoot, 'third');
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
    tier: 'third',
    format: 'web.BDM',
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

export const exportProject = exportWebBdm;
export default exportWebBdm;
