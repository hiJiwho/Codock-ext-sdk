import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { preflightZip } from './zip.mjs';

export const MAINTAINER_LOGIN = 'hijiwho';
export const BODOCK_SDK_FILENAME = 'bodock-sdk.js';
export const BODOCK_SDK_VERSION = '2.0.0';
export const BODOCK_SDK_SIZE_BYTES = 26722;
export const BODOCK_SDK_SHA256 =
  '766a04e5501b203e121a775325f3bb5e7f7cfce8d15e1026f98f1817e6e8ecf7';

export const BDM_STORE_MAX_PACKAGE_BYTES = 50 * 1024 * 1024;
export const BDM_STORE_WARN_ENTRY_BYTES = 10 * 1024 * 1024;
export const BDM_STORE_EVC_MAGIC_BYTES = Object.freeze([0x58, 0x56, 0x43, 0x00]); // "XVC\0"

// Slot 4 audit fix: bodock-sdk.js is explicitly in the allowed web files list
export const BDM_STORE_WEB_FILES = Object.freeze([
  'manifest.json',
  'index.html',
  'styles.css',
  'app.js',
  'widget.html',
  'widget.css',
  'bodock-sdk.js',
]);

export const BDM_STORE_FLUTTER_FILES = Object.freeze([
  'manifest.json',
  'module.evc',
  'lib/main.dart',
  'ui_ir.json',
  'widget_ir.json',
]);

export const ALLOWED_LOCAL_WEB_SCRIPTS = new Set([
  './bodock-sdk.js',
  'bodock-sdk.js',
  './app.js',
  'app.js',
  './widget.js',
  'widget.js',
]);

export const SAFE_LOCAL_PERMISSIONS = new Set(['storage', 'theme', 'toast']);
export const PUBLIC_API_PERMISSIONS = new Set(['school', 'neis', 'timetable', 'kv']);
export const FLUTTER_ALLOWED_OS_CAPABILITIES = new Set([
  'os.clipboard',
  'os.haptics',
  'os.share',
]);

// Bare `os` is strictly forbidden alongside privileged kernel modules & os.* / sys.* / sys-*
export const FORBIDDEN_EXACT_PERMISSIONS = new Set([
  'auth',
  'cloud-core',
  'class-messaging',
  'store.ab',
  'pen.engine',
  'webview',
  'fs',
  'net',
  'zip',
  'crypto',
  'ipc',
  'os',
]);
export const FORBIDDEN_PREFIXES = ['os.', 'sys.', 'sys-'];

export const BDM_ID_REGEX = /^[a-z0-9][a-z0-9-]{1,63}$/;
export const RESERVED_ID_PREFIXES = ['sys-', 'mod-'];
export const SEMVER_REGEX =
  /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:\.(?:0|[1-9]\d*))?(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
export const VALID_TIERS = new Set(['system', 'first', 'second', 'third']);
export const VALID_MODES = new Set(['classroom', 'teacher', 'student', 'class']);

const CODOCK_SELF_ID_RE = /(^|[-_])co-?dock([-_0-9]|$)/i;
const FORBIDDEN_EXTENSIONS = [
  '.exe', '.dll', '.so', '.dylib', '.bat', '.cmd', '.ps1', '.sh',
  '.py', '.rb', '.pl', '.php', '.vbs', '.jar', '.msi', '.dmg',
  '.pkg', '.app', '.pem', '.key', '.p12', '.pfx', '.wasm',
];

const WEB_PRIVILEGED_API_RE =
  /\b(?:codock|BodockSDK)\s*(?:\??\.\s*(?:node|net|os|cloud|tbp|sysApi)\b|\[\s*['"`](?:node|net|os|cloud|tbp|sysApi)['"`]\s*\])/g;
const WEB_ELECTRON_BRIDGE_RE = /\bcodockDesktop\b/g;
const WEB_DYNAMIC_EXEC_RE = /\beval\s*\(|\bnew\s+Function\s*\(|\bFunction\s*\(/g;
const WEB_NETWORK_API_RE =
  /\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b|\bEventSource\b|\bnavigator\s*\.\s*sendBeacon\b/g;
const WEB_DOCUMENT_COOKIE_RE = /\bdocument\s*\.\s*cookie\b/g;
const WEB_DYNAMIC_IMPORT_RE = /\bimport\s*\(/g;
const HTML_SCRIPT_TAG_SRC_RE = /<script\b[^>]*\bsrc\s*=\s*(?:(["'])(.*?)\1|([^\s>]+))[^>]*>/gi;
const HTML_IFRAME_RE = /<iframe\b/gi;
const HTML_EXTERNAL_LINK_RE = /<link\b[^>]*\bhref\s*=\s*['"]?\s*(?:https?:)?\/\//gi;
const HTML_EMBED_OBJECT_RE = /<(?:object|embed)\b/gi;
const FLUTTER_PRIVILEGED_API_RE =
  /\b(?:codock|codockDesktop)\s*(?:\??\.\s*(?:node|net|os|cloud|tbp|sysApi)\b|\[\s*['"`](?:node|net|os|cloud|tbp|sysApi)['"`]\s*\])/g;
const FLUTTER_ALLOWED_DART_IMPORTS = new Set([
  'package:flutter/material.dart',
  'package:flutter/widgets.dart',
  'package:flutter/cupertino.dart',
  'package:flutter/foundation.dart',
  'dart:async',
  'dart:convert',
  'dart:math',
  'dart:core',
]);

export function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

const FORBIDDEN_PROTO_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

export function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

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

export function isCodockSelfModule(meta) {
  const id = typeof meta?.id === 'string' ? meta.id.trim().toLowerCase() : '';
  const name = typeof meta?.name === 'string' ? meta.name.trim() : '';
  if (id === 'codock' || id.startsWith('codock-') || CODOCK_SELF_ID_RE.test(id)) return true;
  if (name && /^co-?dock(\s+studio)?$/i.test(name)) return true;
  return false;
}

/**
 * Store PR policy forbidden permission check (aligned with Bodock-store validate_pr.mjs v4 + bare `os`).
 */
export function isForbiddenPermission(perm) {
  const p = String(perm ?? '').trim().toLowerCase();
  if (!p) return false;
  if (FORBIDDEN_EXACT_PERMISSIONS.has(p)) return true;
  return FORBIDDEN_PREFIXES.some((prefix) => p.startsWith(prefix));
}

/**
 * Exporter-level permission check:
 * - Bare `os` is ALWAYS forbidden on both web and flutter.
 * - On `web`: all `isForbiddenPermission(p)` permissions are forbidden.
 * - On `flutter`: real scoped capabilities like `os.clipboard` are allowed (triggering Store PR `review`),
 *   while bare `os` and kernel/system permissions (`auth`, `fs`, `net`, `sys.*`, `sys-*`, etc.) remain forbidden.
 */
export function isDisallowedExportPermission(perm, kind = 'web') {
  const raw = String(perm ?? '').trim();
  const p = raw.toLowerCase();
  if (!p) return true;
  if (p === 'os') return true;
  if (kind === 'flutter' && FLUTTER_ALLOWED_OS_CAPABILITIES.has(p)) {
    return false;
  }
  return isForbiddenPermission(p);
}

export function stripCodeComments(code) {
  return String(code ?? '')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:])\/\/.*$/gm, '$1 ');
}

const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])$/i;

export function isUnsafeArchivePath(rawPath) {
  const p = String(rawPath ?? '');
  if (!p || p.length > 240) return true;
  if (/[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/.test(p)) return true;
  if (p.includes('\\') || p.startsWith('/') || p.endsWith('/') || /^[A-Za-z]:/.test(p)) return true;
  const segments = p.split('/');
  for (const seg of segments) {
    if (!seg || seg === '.' || seg === '..' || seg.startsWith('.') || /[ .]$/.test(seg)) {
      return true;
    }
    const base = seg.split('.')[0];
    if (WINDOWS_RESERVED_NAME_RE.test(base)) {
      return true;
    }
  }
  return false;
}

/**
 * Scans HTML `<script src="...">` tags:
 * - Local relative bundle references such as `./bodock-sdk.js` (and `./app.js`) are explicitly allowed!
 * - External `https://...`, `http://...`, `//...`, `data:`, `javascript:`, traversal `..`, or unknown remote scripts fail `external-script`.
 */
export function findExternalScriptsInHtml(html, options = {}) {
  const allowedLocal = options.allowedLocalScripts ?? ALLOWED_LOCAL_WEB_SCRIPTS;
  const findings = [];
  const text = String(html ?? '');
  HTML_SCRIPT_TAG_SRC_RE.lastIndex = 0;
  let match;
  while ((match = HTML_SCRIPT_TAG_SRC_RE.exec(text)) !== null) {
    const rawSrc = String(match[2] ?? match[3] ?? '').trim();
    const cleanSrc = rawSrc.split('?')[0].split('#')[0];
    if (allowedLocal.has(cleanSrc)) {
      continue;
    }
    findings.push({
      src: rawSrc,
      sample: match[0].replace(/\s+/g, ' ').trim().slice(0, 120),
    });
  }
  return findings;
}

function scanRegex(findings, text, filePath, rule, regex) {
  const flags = regex.flags.includes('g') ? regex.flags : `${regex.flags}g`;
  const re = new RegExp(regex.source, flags);
  let count = 0;
  let sample = '';
  for (const m of text.matchAll(re)) {
    count += 1;
    if (!sample) sample = String(m[0] ?? '').replace(/\s+/g, ' ').trim().slice(0, 120);
  }
  if (count > 0) {
    findings.push({ path: filePath, rule, pattern: regex.source, count, sample });
  }
}

export function validateWidgetObject(widget, tier, errors, label) {
  if (!isPlainObject(widget)) {
    errors.push(`${label}: "widget" must be a JSON object.`);
    return;
  }
  if (typeof widget.enabled !== 'boolean') {
    errors.push(`${label}: "widget.enabled" must be a boolean.`);
  }
  for (const field of [
    'defaultSpanX',
    'defaultSpanY',
    'minSpanX',
    'minSpanY',
    'maxSpanX',
    'maxSpanY',
  ]) {
    if (
      widget[field] !== undefined &&
      (!Number.isInteger(widget[field]) || widget[field] < 1 || widget[field] > 6)
    ) {
      errors.push(`${label}: "widget.${field}" must be an integer between 1 and 6.`);
    }
  }
  if (widget.minSpanX && widget.maxSpanX && widget.minSpanX > widget.maxSpanX) {
    errors.push(`${label}: "widget.minSpanX" cannot exceed "widget.maxSpanX".`);
  }
  if (widget.minSpanY && widget.maxSpanY && widget.minSpanY > widget.maxSpanY) {
    errors.push(`${label}: "widget.minSpanY" cannot exceed "widget.maxSpanY".`);
  }
  if (widget.minSpanX && widget.defaultSpanX && widget.defaultSpanX < widget.minSpanX) {
    errors.push(`${label}: "widget.defaultSpanX" cannot be less than "widget.minSpanX".`);
  }
  if (widget.maxSpanX && widget.defaultSpanX && widget.defaultSpanX > widget.maxSpanX) {
    errors.push(`${label}: "widget.defaultSpanX" cannot exceed "widget.maxSpanX".`);
  }
  if (widget.minSpanY && widget.defaultSpanY && widget.defaultSpanY < widget.minSpanY) {
    errors.push(`${label}: "widget.defaultSpanY" cannot be less than "widget.minSpanY".`);
  }
  if (widget.maxSpanY && widget.defaultSpanY && widget.defaultSpanY > widget.maxSpanY) {
    errors.push(`${label}: "widget.defaultSpanY" cannot exceed "widget.maxSpanY".`);
  }
  if (
    widget.refreshSec !== undefined &&
    (typeof widget.refreshSec !== 'number' || !Number.isFinite(widget.refreshSec) || widget.refreshSec < 0)
  ) {
    errors.push(`${label}: "widget.refreshSec" must be a non-negative number.`);
  }
  if (widget.enabled === true) {
    if (tier === 'third') {
      if (widget.entry !== 'widget.html' && widget.entry !== 'index.html') {
        errors.push(`${label}: Web widget.entry must be "widget.html" or "index.html".`);
      }
    } else if (tier === 'second') {
      if (widget.entry !== 'buildWidget') {
        errors.push(`${label}: Flutter widget.entry must be "buildWidget".`);
      }
    }
  }
}

export function validateBdmManifest(manifest, options = {}) {
  const errors = [];
  const label = options.label ?? 'manifest';
  if (!isPlainObject(manifest)) {
    return [`${label}: manifest must be a JSON object.`];
  }
  const protoKey = findPrototypePollutionKey(manifest);
  if (protoKey) {
    return [`${label}: E_PROTO_POLLUTION forbidden key "${protoKey}" in manifest.`];
  }
  if (manifest.schemaVersion !== undefined && manifest.schemaVersion !== 3) {
    errors.push(`${label}: schemaVersion must be 3.`);
  }
  if (typeof manifest.id !== 'string' || !BDM_ID_REGEX.test(manifest.id)) {
    errors.push(`${label}: id must be lowercase kebab-case (2-64 chars).`);
  } else {
    if (RESERVED_ID_PREFIXES.some((p) => manifest.id.startsWith(p))) {
      errors.push(`${label}: id cannot start with reserved prefix (${RESERVED_ID_PREFIXES.join(', ')}).`);
    }
    if (isCodockSelfModule(manifest)) {
      errors.push(`${label}: Codock self-module id/name cannot be submitted as a Bo-dock module.`);
    }
  }
  if (typeof manifest.name !== 'string' || manifest.name.trim().length === 0) {
    errors.push(`${label}: name is required.`);
  }
  if (typeof manifest.version !== 'string' || !SEMVER_REGEX.test(manifest.version)) {
    errors.push(`${label}: version must be valid SemVer.`);
  }
  if (!VALID_TIERS.has(manifest.tier)) {
    errors.push(`${label}: tier must be one of system, first, second, third.`);
  }
  if (manifest.required === true && !options.isMaintainer) {
    errors.push(`${label}: external modules cannot set "required": true.`);
  }
  if (options.forbidHashAndUrl !== false) {
    if ('sha256' in manifest && manifest.sha256 !== undefined) {
      errors.push(`${label}: exporter manifest must not include "sha256".`);
    }
    if ('url' in manifest && manifest.url !== undefined) {
      errors.push(`${label}: exporter manifest must not include "url".`);
    }
  }
  if (!Array.isArray(manifest.permissions) || !manifest.permissions.every((p) => typeof p === 'string')) {
    errors.push(`${label}: permissions must be an array of strings.`);
  } else {
    const kind = manifest.kind || (manifest.tier === 'second' ? 'flutter' : 'web');
    for (const perm of manifest.permissions) {
      if (perm.trim().toLowerCase() === 'os') {
        errors.push(`${label}: bare "os" permission is forbidden.`);
      } else if (options.strictExportPermissions && isDisallowedExportPermission(perm, kind)) {
        errors.push(`${label}: forbidden permission "${perm}" for ${kind} module.`);
      }
    }
  }
  if (manifest.modes !== undefined) {
    if (
      !Array.isArray(manifest.modes) ||
      manifest.modes.length === 0 ||
      !manifest.modes.every((m) => VALID_MODES.has(m))
    ) {
      errors.push(`${label}: modes must be a non-empty array of classroom|teacher|student|class.`);
    }
  }
  if (manifest.tier === 'third') {
    if (manifest.format && manifest.format !== 'web.BDM') {
      errors.push(`${label}: Tier-3 format must be "web.BDM".`);
    }
    if (manifest.kind && manifest.kind !== 'web') {
      errors.push(`${label}: Tier-3 kind must be "web".`);
    }
    if (manifest.entry && manifest.entry !== 'index.html') {
      errors.push(`${label}: Tier-3 entry must be "index.html".`);
    }
  } else if (manifest.tier === 'second') {
    if (manifest.format && manifest.format !== 'flutter.BDM') {
      errors.push(`${label}: Tier-2 format must be "flutter.BDM".`);
    }
    if (manifest.kind && manifest.kind !== 'flutter') {
      errors.push(`${label}: Tier-2 kind must be "flutter".`);
    }
    if (manifest.entry && manifest.entry !== 'module.evc') {
      errors.push(`${label}: Tier-2 entry must be "module.evc".`);
    }
    if (options.requireFlutterCompat) {
      const c = manifest.compat;
      if (
        !isPlainObject(c) ||
        c.runtime !== 'flutter_eval' ||
        c.evcFormat !== 'dart_eval-0.7' ||
        c.bridgeProtocol !== 'bodock-ipc-v2' ||
        c.dualRuntime !== true
      ) {
        errors.push(
          `${label}: Tier-2 compat must specify runtime="flutter_eval", evcFormat="dart_eval-0.7", bridgeProtocol="bodock-ipc-v2", dualRuntime=true.`
        );
      }
    }
  }
  if (manifest.widget !== undefined) {
    validateWidgetObject(manifest.widget, manifest.tier, errors, label);
  }
  return errors;
}

function normalizeArchiveInput(archiveOrBuffer, options = {}) {
  if (Buffer.isBuffer(archiveOrBuffer) || archiveOrBuffer instanceof Uint8Array) {
    const buf = Buffer.isBuffer(archiveOrBuffer) ? archiveOrBuffer : Buffer.from(archiveOrBuffer);
    const zipCheck = preflightZip(buf);
    if (!zipCheck.ok) {
      return {
        zipError: zipCheck.errors.join(' / '),
        fileName: options.fileName ?? '(buffer)',
        archiveBytes: buf.length,
        entries: [],
      };
    }
    const entries = zipCheck.entries.map((e) => {
      const isBinary = e.path.endsWith('.evc') || e.path.endsWith('.png') || e.path.endsWith('.jpg');
      return {
        path: e.path,
        size: e.uncompressedSize,
        compressedSize: e.compressedSize,
        data: e.data,
        text: isBinary ? undefined : e.data.toString('utf8'),
        headBytes: Array.from(e.data.subarray(0, 8)),
      };
    });
    return {
      zipError: null,
      fileName: options.fileName ?? '(buffer)',
      archiveBytes: buf.length,
      entries,
    };
  }

  return {
    zipError: null,
    fileName: archiveOrBuffer?.fileName ?? options.fileName ?? '(unknown)',
    archiveBytes: archiveOrBuffer?.archiveBytes ?? 0,
    entries: Array.isArray(archiveOrBuffer?.entries) ? archiveOrBuffer.entries : [],
  };
}

/**
 * Archive-level BDM Store validator (`bdm-store-validator` with Slot 4 `bodock-sdk.js` fixes):
 * 1. Allows `bodock-sdk.js` in `BDM_STORE_WEB_FILES`
 * 2. Allows `<script src="./bodock-sdk.js"></script>` (local relative) without `external-script` failure
 * 3. Exempts `bodock-sdk.js` from dangerous pattern (`fetch(`, etc.) scanning while verifying its SHA-256
 * 4. Keeps failing external `https://...` / `//...` scripts in HTML
 */
export function validateBdmArchiveForStore(archiveOrBuffer, options = {}) {
  const norm = normalizeArchiveInput(archiveOrBuffer, options);
  const errors = [];
  const warnings = [];
  const securityFindings = [];
  const checks = [];

  const addCheck = (id, status, detail) => {
    checks.push({ id, status, detail });
    if (status === 'fail') errors.push(detail);
    if (status === 'warn') warnings.push(detail);
  };

  if (norm.zipError) {
    addCheck('archive:zip', 'fail', `ZIP preflight 실패: ${norm.zipError}`);
    return {
      eligible: false,
      verdict: 'rejected',
      decision: 'reject',
      errors,
      warnings,
      securityFindings,
      checks,
      manifest: null,
    };
  }

  const entries = norm.entries;
  if (entries.length === 0) {
    addCheck('archive:entries', 'fail', 'BDM 아카이브에 파일이 없습니다.');
  }

  const seenPaths = new Set();
  const byPath = new Map();
  let totalBytes = 0;

  for (const entry of entries) {
    const p = String(entry.path ?? '');
    if (isUnsafeArchivePath(p)) {
      addCheck('archive:paths', 'fail', `안전하지 않은 경로: ${p}`);
      continue;
    }
    if (FORBIDDEN_EXTENSIONS.some((ext) => p.toLowerCase().endsWith(ext))) {
      addCheck('archive:paths', 'fail', `금지된 실행 파일 확장자: ${p}`);
    }
    if (seenPaths.has(p)) {
      addCheck('archive:paths', 'fail', `중복된 아카이브 경로: ${p}`);
    }
    seenPaths.add(p);
    byPath.set(p, entry);
    totalBytes += Number(entry.size ?? entry.data?.length ?? 0);
  }

  if (norm.archiveBytes > BDM_STORE_MAX_PACKAGE_BYTES || totalBytes > BDM_STORE_MAX_PACKAGE_BYTES) {
    addCheck('archive:size', 'fail', 'BDM 패키지 최대 크기(50MB) 초과');
  }

  const manifestEntry = byPath.get('manifest.json');
  let manifest = null;
  if (!manifestEntry) {
    addCheck('manifest:present', 'fail', 'manifest.json 파일이 없습니다.');
  } else {
    try {
      const txt = manifestEntry.text ?? manifestEntry.data?.toString('utf8') ?? '';
      manifest = JSON.parse(txt);
    } catch (err) {
      addCheck('manifest:present', 'fail', `manifest.json 파싱 실패: ${err.message}`);
    }
  }

  if (manifest) {
    const manifestErrors = validateBdmManifest(manifest, {
      forbidHashAndUrl: options.forbidHashAndUrl !== false,
      strictExportPermissions: true,
      requireFlutterCompat: manifest.tier === 'second' || manifest.format === 'flutter.BDM',
    });
    for (const err of manifestErrors) {
      addCheck('manifest:schema', 'fail', err);
    }
  }

  // Extension parity if fileName is known
  if (norm.fileName && norm.fileName !== '(buffer)' && norm.fileName !== '(unknown)' && manifest) {
    const base = path.basename(norm.fileName);
    if (manifest.format === 'web.BDM') {
      if (!base.endsWith('.web.BDM')) {
        addCheck('format:extension', 'fail', `파일 확장자가 .web.BDM 이어야 합니다 (${base}).`);
      } else if (options.enforceFilenameMatchesId !== false) {
        const prefix = base.slice(0, -'.web.BDM'.length);
        if (prefix !== manifest.id) {
          addCheck('format:id-match', 'fail', `아카이브 파일명(${prefix})과 manifest.id(${manifest.id})가 일치하지 않습니다.`);
        }
      }
    } else if (manifest.format === 'flutter.BDM') {
      if (!base.endsWith('.flutter.BDM')) {
        addCheck('format:extension', 'fail', `파일 확장자가 .flutter.BDM 이어야 합니다 (${base}).`);
      } else if (options.enforceFilenameMatchesId !== false) {
        const prefix = base.slice(0, -'.flutter.BDM'.length);
        if (prefix !== manifest.id) {
          addCheck('format:id-match', 'fail', `아카이브 파일명(${prefix})과 manifest.id(${manifest.id})가 일치하지 않습니다.`);
        }
      }
    }
  }

  const isWeb = manifest?.tier === 'third' || manifest?.format === 'web.BDM' || manifest?.kind === 'web';
  const isFlutter = manifest?.tier === 'second' || manifest?.format === 'flutter.BDM' || manifest?.kind === 'flutter';

  if (isWeb && manifest) {
    if (!byPath.has('index.html')) {
      addCheck('layout:entry', 'fail', 'web.BDM 아카이브에 index.html이 없습니다.');
    }
    if (options.requireBodockSdk !== false) {
      const sdkEntry = byPath.get(BODOCK_SDK_FILENAME);
      if (!sdkEntry) {
        addCheck('layout:bodock-sdk', 'fail', 'web.BDM 아카이브에 bodock-sdk.js가 동봉되어 있지 않습니다.');
      } else if (options.verifyBodockSdkHash !== false) {
        const sdkBuf = sdkEntry.data ?? Buffer.from(sdkEntry.text ?? '', 'utf8');
        const actualHash = sha256Hex(sdkBuf);
        if (sdkBuf.length !== BODOCK_SDK_SIZE_BYTES || actualHash !== BODOCK_SDK_SHA256) {
          addCheck(
            'layout:bodock-sdk-hash',
            'fail',
            `bodock-sdk.js 해시/크기 불일치 (size=${sdkBuf.length}, sha256=${actualHash}).`
          );
        } else {
          addCheck('layout:bodock-sdk-hash', 'pass', 'bodock-sdk.js v2.0.0 해시 검증 통과');
        }
      }
    }
    const unexpected = [...byPath.keys()].filter((p) => !BDM_STORE_WEB_FILES.includes(p) && !p.startsWith('assets/'));
    if (unexpected.length > 0) {
      addCheck('layout:files', 'warn', `예상 외 파일 포함: ${unexpected.join(', ')}`);
    }
    if (manifest.widget?.enabled === true && manifest.widget?.entry === 'widget.html' && !byPath.has('widget.html')) {
      addCheck('layout:widget', 'fail', 'widget.entry가 "widget.html"이지만 아카이브에 widget.html이 없습니다.');
    }

    // Security scan: explicitly EXEMPT bodock-sdk.js from dangerous pattern scan!
    for (const htmlName of ['index.html', 'widget.html']) {
      const htmlEntry = byPath.get(htmlName);
      if (!htmlEntry) continue;
      const htmlText = htmlEntry.text ?? htmlEntry.data?.toString('utf8') ?? '';
      const extScripts = findExternalScriptsInHtml(htmlText);
      for (const ext of extScripts) {
        securityFindings.push({
          path: htmlName,
          rule: 'external-script',
          pattern: ext.src,
          count: 1,
          sample: ext.sample,
        });
      }
      scanRegex(securityFindings, htmlText, htmlName, 'iframe-embed', HTML_IFRAME_RE);
      scanRegex(securityFindings, htmlText, htmlName, 'external-stylesheet', HTML_EXTERNAL_LINK_RE);
      scanRegex(securityFindings, htmlText, htmlName, 'embedded-object', HTML_EMBED_OBJECT_RE);

      const cleaned = stripCodeComments(htmlText);
      scanRegex(securityFindings, cleaned, htmlName, 'privileged-api', WEB_PRIVILEGED_API_RE);
      scanRegex(securityFindings, cleaned, htmlName, 'electron-bridge', WEB_ELECTRON_BRIDGE_RE);
      scanRegex(securityFindings, cleaned, htmlName, 'dynamic-exec', WEB_DYNAMIC_EXEC_RE);
      scanRegex(securityFindings, cleaned, htmlName, 'network-api', WEB_NETWORK_API_RE);
      scanRegex(securityFindings, cleaned, htmlName, 'document-cookie', WEB_DOCUMENT_COOKIE_RE);
      scanRegex(securityFindings, cleaned, htmlName, 'dynamic-import', WEB_DYNAMIC_IMPORT_RE);
    }

    for (const jsName of ['app.js', 'widget.js']) {
      const jsEntry = byPath.get(jsName);
      if (!jsEntry) continue;
      const appText = stripCodeComments(jsEntry.text ?? jsEntry.data?.toString('utf8') ?? '');
      scanRegex(securityFindings, appText, jsName, 'privileged-api', WEB_PRIVILEGED_API_RE);
      scanRegex(securityFindings, appText, jsName, 'electron-bridge', WEB_ELECTRON_BRIDGE_RE);
      scanRegex(securityFindings, appText, jsName, 'dynamic-exec', WEB_DYNAMIC_EXEC_RE);
      scanRegex(securityFindings, appText, jsName, 'network-api', WEB_NETWORK_API_RE);
      scanRegex(securityFindings, appText, jsName, 'document-cookie', WEB_DOCUMENT_COOKIE_RE);
      scanRegex(securityFindings, appText, jsName, 'dynamic-import', WEB_DYNAMIC_IMPORT_RE);
    }
  } else if (isFlutter && manifest) {
    const evcEntry = byPath.get('module.evc');
    if (!evcEntry) {
      addCheck('module:evc', 'fail', 'flutter.BDM 아카이브에 module.evc가 없습니다.');
    } else {
      const head = evcEntry.headBytes ?? Array.from((evcEntry.data ?? Buffer.alloc(0)).subarray(0, 4));
      const magicOk =
        head.length >= 4 && BDM_STORE_EVC_MAGIC_BYTES.every((b, idx) => head[idx] === b);
      if (!magicOk) {
        addCheck('module:evc', 'fail', 'module.evc가 XVC\\0 매직 헤더로 시작하지 않습니다.');
      }
    }
    if (!byPath.has('lib/main.dart')) {
      addCheck('layout:dart', 'fail', 'flutter.BDM 아카이브에 lib/main.dart가 없습니다.');
    } else {
      const dartEntry = byPath.get('lib/main.dart');
      const dartText = dartEntry.text ?? dartEntry.data?.toString('utf8') ?? '';
      const cleanedDart = stripCodeComments(dartText);
      const importRe = /\b(?:import|export)\s+['"]([^'"]+)['"]/g;
      let m;
      while ((m = importRe.exec(cleanedDart)) !== null) {
        if (!FLUTTER_ALLOWED_DART_IMPORTS.has(m[1])) {
          securityFindings.push({
            path: 'lib/main.dart',
            rule: 'flutter-unsupported-import',
            pattern: m[1],
            count: 1,
            sample: m[0].trim(),
          });
        }
      }
      scanRegex(
        securityFindings,
        cleanedDart,
        'lib/main.dart',
        'privileged-api',
        FLUTTER_PRIVILEGED_API_RE
      );
    }
    const uiIrEntry = byPath.get('ui_ir.json');
    if (!uiIrEntry) {
      addCheck('layout:ui-ir', 'fail', 'flutter.BDM 아카이브에 ui_ir.json이 없습니다.');
    } else {
      try {
        const uiIrParsed = JSON.parse(uiIrEntry.text ?? uiIrEntry.data?.toString('utf8') ?? '');
        if (!isPlainObject(uiIrParsed)) {
          addCheck('layout:ui-ir', 'fail', 'ui_ir.json 최상위 값은 JSON 객체여야 합니다.');
        }
      } catch (err) {
        addCheck('layout:ui-ir', 'fail', `ui_ir.json JSON 파싱 실패: ${err.message}`);
      }
    }
    if (manifest.hasWidget === true || manifest.widget?.enabled === true) {
      const widgetIrEntry = byPath.get('widget_ir.json');
      if (!widgetIrEntry) {
        addCheck('layout:widget-ir', 'fail', '위젯이 활성화된 flutter.BDM 아카이브에 widget_ir.json이 없습니다.');
      } else {
        try {
          const wIrParsed = JSON.parse(widgetIrEntry.text ?? widgetIrEntry.data?.toString('utf8') ?? '');
          if (!isPlainObject(wIrParsed)) {
            addCheck('layout:widget-ir', 'fail', 'widget_ir.json 최상위 값은 JSON 객체여야 합니다.');
          }
        } catch (err) {
          addCheck('layout:widget-ir', 'fail', `widget_ir.json JSON 파싱 실패: ${err.message}`);
        }
      }
    }
  }

  if (securityFindings.length > 0) {
    addCheck(
      'security:scan',
      'fail',
      `보안 스캔 위반 ${securityFindings.length}건: ${securityFindings
        .map((f) => `${f.rule}(${f.path}:${f.pattern})`)
        .join(', ')}`
    );
  }

  const hasFail = errors.length > 0;
  let decision = 'reject';
  let verdict = 'rejected';
  if (!hasFail && manifest) {
    const perms = Array.isArray(manifest.permissions) ? manifest.permissions : [];
    const onlySafe = perms.every((p) => SAFE_LOCAL_PERMISSIONS.has(p));
    if (manifest.tier === 'third' && onlySafe) {
      decision = 'auto-merge';
      verdict = 'submittable-auto-merge';
    } else {
      decision = 'review';
      verdict = 'submittable-review';
    }
  }

  return {
    eligible: !hasFail,
    verdict,
    decision,
    errors,
    warnings,
    securityFindings,
    checks,
    manifest,
  };
}

/**
 * Bodock-store `validate_pr.mjs` v4 aligned PR bundle validator.
 * Returns `{ ok, decision: 'auto-merge' | 'review' | 'reject', autoMerge, labels, errors, reviewReasons, modules }`.
 */
export function validatePr({
  changedFiles = [],
  repoRoot = process.cwd(),
  isMaintainer = false,
  author = null,
} = {}) {
  const normalizedAuthor = typeof author === 'string' ? author.trim() : '';
  const maintainer = Boolean(isMaintainer) || normalizedAuthor.toLowerCase() === MAINTAINER_LOGIN;
  const errors = [];
  const reviewReasons = [];
  const touchedModules = new Map();
  const seenArchives = [];

  const normalizedFiles = changedFiles
    .map((f) => String(f ?? '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/^pr\//, '').trim())
    .filter(Boolean);

  // Determine actual root (supports either repoRoot/<tier>/... or repoRoot/pr/<tier>/...)
  const effectiveRoot =
    !fs.existsSync(path.join(repoRoot, 'third')) &&
    !fs.existsSync(path.join(repoRoot, 'second')) &&
    (fs.existsSync(path.join(repoRoot, 'pr', 'third')) || fs.existsSync(path.join(repoRoot, 'pr', 'second')))
      ? path.join(repoRoot, 'pr')
      : repoRoot;

  for (const filename of normalizedFiles) {
    if (filename.endsWith('.bdec')) {
      errors.push(`Legacy ".bdec" files are not allowed: \`${filename}\`.`);
      continue;
    }
    if (filename.includes('..') || filename.startsWith('/')) {
      errors.push(`Invalid external/traversal path: \`${filename}\`.`);
      continue;
    }

    const parts = filename.split('/');
    const top = parts[0];

    if (top === 'system' || top === 'first') {
      if (parts.length >= 3) {
        touchedModules.set(`${top}/${parts[1]}`, { tierDir: top, modId: parts[1] });
      } else if (!maintainer) {
        errors.push(`Invalid file path under \`${top}/\`: \`${filename}\`.`);
      }
      continue;
    }

    if (top === 'second' || top === 'third') {
      if (parts.length >= 3) {
        touchedModules.set(`${top}/${parts[1]}`, { tierDir: top, modId: parts[1] });
      } else if (
        parts.length === 2 &&
        (parts[1].endsWith('.web.BDM') || parts[1].endsWith('.flutter.BDM'))
      ) {
        const expectedExt = top === 'third' ? '.web.BDM' : '.flutter.BDM';
        if (!parts[1].endsWith(expectedExt)) {
          errors.push(`Archive \`${filename}\` does not match tier \`${top}\` (expected *${expectedExt}).`);
          continue;
        }
        const baseId = parts[1].replace(/\.(web|flutter)\.BDM$/, '');
        seenArchives.push({ tierDir: top, baseId, filename });
        touchedModules.set(`${top}/${baseId}`, { tierDir: top, modId: baseId });
      } else if (!maintainer) {
        errors.push(`Invalid file path under \`${top}/\`: \`${filename}\`. Expected \`${top}/<id>/...\`.`);
      }
      continue;
    }

    if (!maintainer) {
      errors.push(`External PRs may only modify files under \`second/<id>/\` or \`third/<id>/\`: \`${filename}\`.`);
    }
  }

  if (touchedModules.size === 0 && !maintainer && errors.length === 0) {
    errors.push('PR must include at least one module under `second/<id>/manifest.json` or `third/<id>/manifest.json`.');
  }

  const inspectedModules = [];

  for (const { tierDir, modId } of touchedModules.values()) {
    const modDir = path.join(effectiveRoot, tierDir, modId);
    const manifestPath = path.join(modDir, 'manifest.json');
    const label = `\`${tierDir}/${modId}\``;

    try {
      if (fs.existsSync(modDir) && fs.lstatSync(modDir).isSymbolicLink()) {
        errors.push(`${label}: Symlink module directory is not allowed.`);
        continue;
      }
    } catch {
      // ignore missing
    }

    if (!fs.existsSync(manifestPath)) {
      errors.push(`${label}: Missing required \`manifest.json\`.`);
      continue;
    }
    if (fs.lstatSync(manifestPath).isSymbolicLink()) {
      errors.push(`${label}: Symlink \`manifest.json\` is not allowed.`);
      continue;
    }

    let manifest;
    try {
      manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    } catch (err) {
      errors.push(`${label}: Invalid JSON in \`manifest.json\`: ${err.message}`);
      continue;
    }

    if (!isPlainObject(manifest)) {
      errors.push(`${label}: \`manifest.json\` must be a JSON object.`);
      continue;
    }
    const prProtoKey = findPrototypePollutionKey(manifest);
    if (prProtoKey) {
      errors.push(`${label}: E_PROTO_POLLUTION forbidden key \`${prProtoKey}\` in \`manifest.json\`.`);
      continue;
    }

    if (manifest.id !== modId) {
      errors.push(`${label}: Folder name (\`${modId}\`) must match \`manifest.id\` (\`${manifest.id}\`).`);
    }
    if (typeof manifest.id !== 'string' || !BDM_ID_REGEX.test(manifest.id)) {
      errors.push(`${label}: \`id\` must be lowercase kebab-case (2-64 chars).`);
    } else if (RESERVED_ID_PREFIXES.some((p) => manifest.id.startsWith(p))) {
      errors.push(`${label}: \`id\` (\`${manifest.id}\`) must not use reserved prefixes (${RESERVED_ID_PREFIXES.join(', ')}).`);
    } else if (isCodockSelfModule(manifest)) {
      errors.push(`${label}: Codock self-module cannot be submitted to Bo-dock Store.`);
    }

    if (typeof manifest.name !== 'string' || manifest.name.trim().length === 0) {
      errors.push(`${label}: \`name\` is required.`);
    }
    if (typeof manifest.version !== 'string' || !SEMVER_REGEX.test(manifest.version)) {
      errors.push(`${label}: \`version\` must be valid SemVer.`);
    }

    const tier = manifest.tier;
    if (!VALID_TIERS.has(tier)) {
      errors.push(`${label}: \`tier\` must be one of "system", "first", "second", "third" (got: \`${tier}\`).`);
      continue;
    }
    if (tier !== tierDir) {
      errors.push(`${label}: \`manifest.tier\` (\`${tier}\`) must match directory tier (\`${tierDir}\`).`);
    }

    if ((tier === 'system' || tier === 'first') && !maintainer) {
      reviewReasons.push(`${label}: Official tier \`${tier}\` requires @hiJiwho review.`);
    }

    if (manifest.required === true && !maintainer) {
      errors.push(`${label}: External PRs cannot set \`"required": true\`.`);
    }

    // Widget validation + widget.entry file existence
    if (tier === 'system') {
      if (manifest.hasWidget === true || manifest.widget?.enabled === true) {
        errors.push(`${label}: System tier modules cannot enable Home Screen Widgets.`);
      }
    } else if (manifest.widget !== undefined) {
      validateWidgetObject(manifest.widget, tier, errors, label);
      if (
        tier === 'third' &&
        isPlainObject(manifest.widget) &&
        manifest.widget.enabled === true &&
        typeof manifest.widget.entry === 'string' &&
        manifest.widget.entry.trim()
      ) {
        const wFile = manifest.widget.entry.split('?')[0];
        if (!fs.existsSync(path.join(modDir, wFile))) {
          errors.push(`${label}: Widget entry file not found: "${wFile}".`);
        }
      }
      if (
        tier === 'second' &&
        isPlainObject(manifest.widget) &&
        manifest.widget.enabled === true &&
        !fs.existsSync(path.join(modDir, 'widget_ir.json'))
      ) {
        errors.push(`${label}: Enabled Flutter widget requires "widget_ir.json" in module directory.`);
      }
    }

    const modes = Array.isArray(manifest.modes) ? manifest.modes : manifest.roles;
    if (modes !== undefined) {
      if (!Array.isArray(modes) || modes.length === 0 || !modes.every((m) => VALID_MODES.has(m))) {
        errors.push(`${label}: \`modes\` must be a non-empty array of "classroom", "teacher", "student", or "class".`);
      }
    }

    if (manifest.permissions !== undefined && !Array.isArray(manifest.permissions)) {
      errors.push(`${label}: \`permissions\` must be an array of strings.`);
    }
    const perms = Array.isArray(manifest.permissions) ? manifest.permissions : [];

    if (tier === 'second' || tier === 'third') {
      for (const perm of perms) {
        if (typeof perm !== 'string') {
          errors.push(`${label}: Every permission must be a string.`);
          break;
        }
      }

      if (tier === 'third') {
        const entryName = manifest.entry || 'index.html';
        const entryFile = path.join(modDir, entryName);
        const archiveFile = path.join(effectiveRoot, 'third', `${modId}.web.BDM`);
        const hasUrl = typeof manifest.url === 'string' && manifest.url.startsWith('https://');
        const hasHtml = fs.existsSync(entryFile);
        const hasPacked = fs.existsSync(archiveFile);
        if (!hasUrl && !hasHtml && !hasPacked) {
          errors.push(`${label}: Tier-3 module must provide entry file (\`${entryName}\`) or \`third/${modId}.web.BDM\`.`);
        }
        // Scan HTML files in folder for forbidden external scripts while allowing local ./bodock-sdk.js
        for (const htmlFile of ['index.html', 'widget.html']) {
          const hp = path.join(modDir, htmlFile);
          if (fs.existsSync(hp)) {
            const extScripts = findExternalScriptsInHtml(fs.readFileSync(hp, 'utf8'));
            if (extScripts.length > 0) {
              errors.push(
                `${label}: External script tag not allowed in \`${htmlFile}\`: ${extScripts.map((s) => s.src).join(', ')}.`
              );
            }
          }
        }
      }

      if (!maintainer) {
        const apiPerms = [];
        const forbiddenPerms = [];
        for (const perm of perms) {
          if (typeof perm !== 'string') continue;
          if (isForbiddenPermission(perm)) {
            forbiddenPerms.push(perm);
          } else if (!SAFE_LOCAL_PERMISSIONS.has(perm)) {
            apiPerms.push(perm);
          }
        }

        if (tier === 'second') {
          reviewReasons.push(
            `${label}: Tier-2 Flutter (\`.flutter.BDM\`) 모듈은 항상 @hiJiwho 검수가 필요합니다.`
          );
        }
        if (apiPerms.length > 0) {
          reviewReasons.push(
            `${label}: 공개 API 권한 [${apiPerms.map((p) => `\`${p}\``).join(', ')}] 요청 — 검수 필요.`
          );
        }
        if (forbiddenPerms.length > 0) {
          reviewReasons.push(
            `${label}: 금지된 특권 권한 [${forbiddenPerms.map((p) => `\`${p}\``).join(', ')}] 요청 — 검수 필요.`
          );
        }
      }
    }

    inspectedModules.push({
      id: manifest.id,
      tier,
      version: manifest.version,
      permissions: perms,
      hasWidget:
        tier !== 'system' &&
        Boolean(manifest.hasWidget === true || manifest.widget?.enabled === true),
    });
  }

  // Verify every archive in seenArchives has matching folder + valid ZIP preflight
  for (const arc of seenArchives) {
    const modDir = path.join(effectiveRoot, arc.tierDir, arc.baseId);
    const manifestPath = path.join(modDir, 'manifest.json');
    const arcFilePath = path.join(effectiveRoot, arc.filename);
    if (!fs.existsSync(manifestPath)) {
      errors.push(
        `Archive \`${arc.filename}\` has no matching module folder \`${arc.tierDir}/${arc.baseId}/manifest.json\`.`
      );
    }
    if (fs.existsSync(arcFilePath)) {
      if (fs.lstatSync(arcFilePath).isSymbolicLink()) {
        errors.push(`Archive \`${arc.filename}\` cannot be a symbolic link.`);
      } else {
        const pf = preflightZip(fs.readFileSync(arcFilePath));
        if (!pf.ok) {
          errors.push(`Archive \`${arc.filename}\` failed ZIP preflight: ${pf.errors.join(' / ')}`);
        }
      }
    }
  }

  const authorInfo = {
    author: normalizedAuthor || (maintainer ? MAINTAINER_LOGIN : null),
    isMaintainer: maintainer,
  };

  if (errors.length > 0) {
    return {
      ok: false,
      decision: 'reject',
      autoMerge: false,
      labels: ['validation-failed'],
      errors,
      reviewReasons,
      modules: inspectedModules,
      ...authorInfo,
    };
  }

  if (reviewReasons.length > 0 && !maintainer) {
    return {
      ok: true,
      decision: 'review',
      autoMerge: false,
      labels: ['needs-review'],
      errors: [],
      reviewReasons,
      modules: inspectedModules,
      ...authorInfo,
    };
  }

  return {
    ok: true,
    decision: 'auto-merge',
    autoMerge: true,
    labels: [],
    errors: [],
    reviewReasons: [],
    modules: inspectedModules,
    ...authorInfo,
  };
}
