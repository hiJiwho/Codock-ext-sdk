# 3분 만에 Codock Extension SDK 만들기

이 문서는 **Codock 2-Repo SDK 아키텍처** 중 확장·빌드(`kind: "ext"`) 파트인 `Codock-ext-sdk` 저장소에 새로운 Extension/Build SDK를 작성하고 검증·배포하는 방법을 안내합니다.

- **배포 도메인**: `https://adds.sdks.codock.753210.xyz`
- **레지스트리 URL**: `https://adds.sdks.codock.753210.xyz/registry.json`
- **런타임 요구 사항**: Node.js 18 이상 (**외부 npm 의존성 0개**, 내장 모듈만 사용)

---

## 1. 디렉터리 구조 만들기 (1분)

`sdks/<sdk-id>/` 아래에 다음 4가지 요소를 생성합니다. 폴더 이름은 반드시 `sdk.manifest.json`의 `id`와 일치해야 하며, 심볼릭 링크(symlink)는 허용되지 않습니다.

```text
sdks/my-school-ext/
├── sdk.manifest.json        # SDK 메타데이터, requiresLang, 블록/템플릿/파일 목록, sha256
├── blocks/
│   └── lunch-card.json      # 반드시 "my-school-ext.*" 접두사 사용
├── templates/
│   └── starter.json         # 스타터 프로젝트 템플릿
└── build/
    └── exporter.mjs         # exportProject(project, options) 실제 exporter 구현
```

### SDK ID 규칙
- 소문자 kebab-case `^[a-z0-9][a-z0-9-]{1,63}$` (2~64자)
- 예약 접두사(`sys-`, `mod-`) 및 예약 식별자(`constructor`, `prototype`, `tostring`, `valueof`, `hasownproperty`)는 사용할 수 없습니다(`E_RESERVED_SDK_ID`).

---

## 2. `sdk.manifest.json` 스키마 및 `requiresLang` 작성 (1분)

모든 Extension SDK는 `"kind": "ext"`를 선언하며, 기반 언어 SDK(`Codock-lang-sdk`의 `html-ts`, `flutter` 등)를 `requiresLang` 배열에 명시해야 합니다.

```json
{
  "id": "my-school-ext",
  "name": "학교 알림장 확장 SDK",
  "description": "교실 알림장 블록 및 웹 BDM 빌더 확장",
  "version": "1.0.0",
  "kind": "ext",
  "entry": "build/exporter.mjs",
  "apiVersion": "1.0",
  "minCodockVersion": "1.0.0",
  "targets": ["my-school.BDM"],
  "requiresLang": ["html-ts"],
  "compatibility": {
    "codockApi": "^1.0",
    "node": ">=18.0.0"
  },
  "blocks": [
    {
      "id": "my-school-ext.lunch-card",
      "file": "blocks/lunch-card.json",
      "label": "오늘의 급식 카드"
    }
  ],
  "templates": [
    {
      "id": "my-school-ext.starter",
      "file": "templates/starter.json",
      "name": "기본 알림장 스타터"
    }
  ],
  "files": [
    "blocks/lunch-card.json",
    "build/exporter.mjs",
    "templates/starter.json"
  ],
  "sha256": "<node scripts/build_registry.mjs --sync-manifests 실행 시 자동 계산>"
}
```

### 필수 스키마 필드 요약

| 필드 | 설명 |
| --- | --- |
| `id` | 소문자 kebab-case (`2~64`자), 폴더명 및 블록 접두사와 동일 (`sys-`, `mod-` 금지) |
| `name` | 사용자에게 표시되는 SDK 이름 |
| `version` | SemVer (`1.0.0`) |
| `kind` | 반드시 `"ext"` |
| `entry` | Exporter 진입점 상대 경로 (예: `"build/exporter.mjs"`, SDK 루트 이탈 금지) |
| `apiVersion` | Codock Extension API 버전 (`"1.0"`) |
| `minCodockVersion` | 최소 호환 Codock 버전 (`"1.0.0"`) |
| `targets` | 이 SDK가 내보내는 타깃 형식 배열 (예: `["web.BDM"]`, `["flutter.BDM"]`) |
| `requiresLang` | 필수 언어 SDK ID 배열 (예: `["html-ts"]`, `["flutter"]`) |
| `compatibility` | 런타임·스토어 호환성 메타 객체 |
| `blocks` | 제공하는 블록 목록 (**모든 블록 `id`는 `<sdk-id>.<kebab-case>` 필수**) |
| `templates` | 스타터 템플릿 목록 |
| `files` | `sdk.manifest.json`을 제외한 SDK 내부 파일 정렬 목록 (실제 디스크 파일과 정확히 일치해야 함) |
| `sha256` | `files` 전체의 결정적 콘텐츠 트리에 대한 64자 소문자 hex SHA-256 해시 (전부 `0`인 플레이스홀더 금지) |

### 매니페스트 금지 필드
- `verified`, `official`, `badge`: 신뢰 배지는 `scripts/build_registry.mjs`만 부여합니다. `sdk.manifest.json`에 직접 선언하면 `E_VERIFIED_SPOOFING` 오류로 즉시 거부됩니다.
- `__proto__`, `constructor`, `prototype`: 프로토타입 오염 방지 규칙에 따라 매니페스트 어디에든 포함되면 `E_PROTO_POLLUTION` 오류로 거부됩니다.

---

## 3. 하드 룰 4가지 (필수 준수)

### ① 블록 네임스페이스 강제 (`<sdk-id>.*`)
- 모든 블록 `id`는 반드시 `<sdk-id>.<suffix>` 형태여야 하며, `<suffix>`는 소문자 kebab-case(`^[a-z0-9][a-z0-9-]{0,63}$`, 추가 `.` 불가)만 허용됩니다.
  - 허용 예: `web-bdm.meal-alarm`, `flutter-bdm.timer`, `my-school-ext.lunch-card`
  - 금지 예: `meal-alarm`, `other-sdk.lunch-card`, `my-school-ext.a.b`
- `blocks/*.json`의 블록 ID와 `sdk.manifest.json`의 `blocks[]` 선언이 상호 일치해야 하며, 선언된 `file` 경로가 실제로 존재해야 합니다.
- `scripts/build_registry.mjs`는 접두사 위반(`E_BLOCK_NAMESPACE`), 중복 SDK ID(`E_DUPLICATE_SDK_ID`), 전역 블록 ID 충돌(`E_BLOCK_COLLISION`)을 발견하면 즉시 빌드를 실패(`FAIL`)시킵니다.

### ② 결정적 ZIP + SHA-256 무결성 검증
- 각 SDK는 `dist/<id>-<version>.zip`으로 패키징됩니다.
- SDK ZIP 규격 (`src/zip.mjs`):
  - **비-ZIP64**: 표준 32-bit ZIP (ZIP64 EOCD/Locator/센티넬 `0xFFFF`/`0xFFFFFFFF`/extra `0x0001` 금지)
  - **EOCD 코멘트 길이 0**: 파일 끝 정확히 22바이트 EOCD, 파일 코멘트 0, Data descriptor(bit 3) 및 암호화(bit 0) 금지
  - **LFH ↔ Central Directory 완전 일치**: 이름·크기·압축방식·타임스탬프·CRC-32 및 연속 오프셋 검증
  - **결정적 고정 타임스탬프**: `2026-01-01 00:00:00` DOS 타임스탬프(`0x5c21` / `0x0000`) + 파일 경로 사전순 정렬
  - **경로·심볼릭 링크·ZIP 폭탄 방어**: `..`/절대경로/역슬래시/드라이브 문자/제어문자·BiDi 문자/Windows 예약 파일명(`CON`, `NUL` 등)/Unix symlink(`S_IFLNK`) 차단, 단일 엔트리 `50 MB` · 전체 `100 MB` 압축 해제 상한 적용
- 설치기(`installExtSdkFromZip`)는 `registry.json`의 `sha256` 누락(`E_SHA256_MISSING`), 바이트 SHA-256 불일치(`E_SHA256_MISMATCH`), 크기 불일치(`E_SIZE_MISMATCH`), 레지스트리-매니페스트 ID/버전 불일치(`E_MANIFEST_ID_MISMATCH`/`E_MANIFEST_VERSION_MISMATCH`), 내부 파일 목록·콘텐츠 해시 불일치(`E_MANIFEST_FILES_MISMATCH`/`E_CONTENT_SHA256_MISMATCH`), 심볼릭 링크 설치 경로(`E_SYMLINK_FORBIDDEN`)를 즉시 차단합니다.

### ③ 공식 Verified vs 3rd-Party `"미검증"` 배지
- 공식 1st-party 스타터 SDK 2종(`web-bdm`, `flutter-bdm`)만 `registry.json`에 `"verified": true, "badge": null`로 등록됩니다.
- 그 외 모든 3rd-party SDK는 `registry.json` 생성 시 자동으로 `"verified": false, "badge": "미검증"`이 부여되며, `index.html` 카탈로그와 Codock 설치 UI에 **미검증** 배지가 표시됩니다.
- `validateRegistryJsonStructure` 및 `--check`는 `registry.json`의 배지 변조(3rd-party가 `verified: true`이거나 공식 SDK의 `badge`가 `null`이 아닌 경우)를 즉시 실패 처리합니다.

### ④ Fail-Closed 내보내기/배포 차단
- 내보내기(`export`) 또는 배포(`deploy`) 시 다음 중 하나라도 해당하면 부분 산출물을 생성하지 않고 즉시 차단합니다:
  1. 요청한 `target`을 지원하는 `ext` SDK가 미설치된 경우
  2. `requiresLang`(`html-ts`, `flutter` 등) 언어 SDK가 미설치되거나 해시가 불일치한 경우
  3. 설치된 SDK의 ZIP `sha256` 또는 디스크 파일 무결성(`manifest.sha256`) 검증이 실패한 경우
- 차단 시 반환 규격:
  ```json
  {
    "ok": false,
    "blocked": true,
    "code": "E_SDK_MISSING"
  }
  ```

---

## 4. Bo-dock Store PR 번들 규격 (`web-bdm` / `flutter-bdm`)

Bo-dock Store(`hiJiwho/Bodock-store`) 제출용 exporter는 **폴더와 아카이브를 반드시 동시에 생성**하며 `manifest.id == 폴더명 == 아카이브 파일명 베이스`를 강제하고, 출력 경로에 심볼릭 링크가 있으면 즉시 차단(`E_SYMLINK_FORBIDDEN`)합니다.

### `web-bdm` (`tier: "third"`, `format: "web.BDM"`)
- 출력 산출물:
  - `pr/third/<id>/` (`manifest.json`, `index.html`, `styles.css`, `app.js`, `bodock-sdk.js`, 커스텀 위젯 시 `widget.html` 및 선택 `widget.css`)
  - `pr/third/<id>.web.BDM` (동일 파일이 루트에 담긴 결정적 ZIP)
- **`bodock-sdk.js` v2.0.0 동봉 필수**:
  - 크기 `26,722 B`, SHA-256 `766a04e5501b203e121a775325f3bb5e7f7cfce8d15e1026f98f1817e6e8ecf7`
  - `index.html`(및 커스텀 위젯 시 `widget.html`)에는 HTML 주석 외부에 실제 로컬 상대 경로 `<script src="./bodock-sdk.js"></script>` 태그가 포함되어야 합니다(외부 `https://` 또는 `//` 스크립트는 `external-script` 보안 검사에서 거부됨).
  - `bdm-store-validator`는 `bodock-sdk.js`를 허용 파일 목록에 포함하고 로컬 `<script src="./bodock-sdk.js">` 참조 및 SDK 본문 내부 런타임 코드를 스캔 예외 처리합니다.
  - `accentColor` 입력은 `#RRGGBB` 형식만 허용해 CSS 인젝션을 방지합니다.

### `flutter-bdm` (`tier: "second"`, `format: "flutter.BDM"`)
- 출력 산출물:
  - `pr/second/<id>/` (`manifest.json`, `module.evc`, `lib/main.dart`, `ui_ir.json`, 위젯 활성화 시 `widget_ir.json`)
  - `pr/second/<id>.flutter.BDM`
- 매니페스트 및 아카이브 필수 항목:
  - `entry: "module.evc"` (`XVC\0` 매직 헤더 `0x58 0x56 0x43 0x00` 필수)
  - `compat: { "runtime": "flutter_eval", "evcFormat": "dart_eval-0.7", "bridgeProtocol": "bodock-ipc-v2", "dualRuntime": true }`
  - `ui_ir.json`(및 위젯 활성화 시 `widget_ir.json`)은 유효한 JSON 객체여야 합니다.
  - `lib/main.dart`는 허용된 Flutter/Dart 코어 패키지 외 `import`/`export`(예: `dart:io`, `dart:ffi`) 및 특권 API 호출이 차단됩니다.
  - 위젯 사용 시 `widget.entry: "buildWidget"` + `widget_ir.json` 필수

### 매니페스트 & 권한 심사(`validate_pr` v4) 규칙
- Exporter가 생성하는 `manifest.json`에는 `sha256` 및 `url` 필드를 절대 넣지 않습니다.
- Bare `"os"` 권한은 웹과 Flutter 모두에서 금지됩니다(Flutter는 `"os.clipboard"`, `"os.haptics"`, `"os.share"` 같은 구체적 capability만 허용).
- Store PR 검증 결과(`decision`):
  - **`auto-merge`**: `third` 티어 + 안전 로컬 권한(`storage`, `theme`, `toast` 또는 빈 배열)만 요청
  - **`review`** (`needs-review`): `second` 티어(`.flutter.BDM`), 공개 API 권한(`school`, `neis`, `timetable`, `kv` 등), 또는 특권 권한 요청
  - **`reject`** (`validation-failed`): `manifest.json` 누락, `id != 폴더명 != 아카이브명`, 잘못된 SemVer, `required: true`, 허용 외 경로/트래버설/심볼릭 링크 수정, 프로토타입 오염 키, `widget.entry` 파일 누락, 외부 스크립트 태그, 손상된 ZIP 아카이브 등

---

## 5. 빌드 · 검증 · PR 제출 (1분)

```bash
# 1) 새 SDK의 files 목록 및 sha256 계산 후 dist/*.zip + registry.json 생성
node scripts/build_registry.mjs --sync-manifests

# 2) 레지스트리 및 결정적 ZIP 재검증 (CI 동일 명령)
node scripts/build_registry.mjs --check

# 3) 전체 테스트 실행 (Node 18+ 내장 테스트 러너, 의존성 0)
node --test tests/*.test.mjs
```

모든 검사가 통과하면 기능 브랜치(`feat/<sdk-id>`)에서 커밋·푸시한 뒤 `main` 브랜치를 대상으로 Pull Request를 생성하세요(**`main` 직접 push 금지**). 머지되면 `https://adds.sdks.codock.753210.xyz/registry.json`에 자동 반영됩니다.
