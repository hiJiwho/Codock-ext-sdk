# Codock-ext-sdk

**Codock SDK 2-Repo 설계**의 **Extension / Build SDK (`kind: "ext"`)** 공식 레지스트리 및 스타터 저장소입니다.

- **배포 도메인 (GitHub Pages)**: [https://adds.sdks.codock.753210.xyz](https://adds.sdks.codock.753210.xyz)
- **레지스트리 엔드포인트**: `https://adds.sdks.codock.753210.xyz/registry.json`
- **런타임**: Node.js 18+ 내장 모듈 전용 (**외부 의존성 0개**)
- **SDK 제작 가이드**: [docs/CREATE_SDK.md](./docs/CREATE_SDK.md) (*3분 만에 SDK 만들기*)

---

## 포함된 공식 스타터 SDK (1st-Party `verified: true`)

| SDK ID | 타깃 | 필수 언어 SDK (`requiresLang`) | 설명 |
| --- | --- | --- | --- |
| `web-bdm` | `web.BDM` | `html-ts` | Bo-dock Store Tier-3 웹 모듈(`pr/third/<id>/` + `pr/third/<id>.web.BDM`) 빌더. `bodock-sdk.js` v2.0.0 (`26,722 B`) 정품 내장 |
| `flutter-bdm` | `flutter.BDM` | `flutter` | Bo-dock Store Tier-2 Flutter 모듈(`pr/second/<id>/` + `pr/second/<id>.flutter.BDM`, `dart_eval-0.7` `module.evc` `XVC\0`) 빌더 |

외부 기여 3rd-party Extension SDK는 `registry.json` 생성 시 자동으로 `"verified": false`, `"badge": "미검증"`이 부여됩니다.

---

## 핵심 아키텍처 & 하드 룰 4가지

1. **블록 네임스페이스 강제 (`<sdk-id>.*`)**
   - 모든 블록 ID는 반드시 소속 SDK ID 접두사(예: `web-bdm.meal-alarm`, `flutter-bdm.timer`)를 가져야 하며, 빌드/레지스트리 검증 단계에서 접두사 위반 및 전역 블록 ID 충돌을 즉시 차단합니다.
2. **결정적 ZIP + SHA-256 무결성 검증**
   - 모든 SDK 패키지는 비-ZIP64, EOCD 코멘트 0, 고정 DOS 타임스탬프, LFH/CD 완전 일치를 만족하는 결정적 ZIP(`dist/<id>-<version>.zip`)으로 번들링됩니다.
   - `sha256`이 없는 레지스트리 엔트리는 금지되며, 다운로드/설치 바이트 SHA-256 불일치 시 즉시 설치를 거부합니다.
3. **Fail-Closed 내보내기/배포**
   - 대상 `ext` SDK 미설치, `requiresLang`(`html-ts` / `flutter`) 언어 SDK 미설치, 또는 SDK `sha256` 불일치 시 내보내기와 배포를 즉시 차단하고 `{ blocked: true, code: "E_SDK_MISSING" }`를 반환합니다.
4. **Bo-dock Store PR 번들 규격 완벽 호환**
   - `web-bdm`과 `flutter-bdm` 모두 `pr/<tier>/<id>/` 폴더와 `pr/<tier>/<id>.<format>` 아카이브를 동시에 출력하며 `manifest.id == 폴더명 == 아카이브 파일명 베이스`를 강제합니다.
   - `.web.BDM` 및 PR 폴더 양쪽에 `bodock-sdk.js` v2.0.0(`766a04e5501b203e121a775325f3bb5e7f7cfce8d15e1026f98f1817e6e8ecf7`)을 동봉하고 로컬 상대 경로(`<script src="./bodock-sdk.js"></script>`)로 연결합니다.
   - `bdm-store-validator` 및 `Bodock-store` `validate_pr.mjs` v4 규칙(`auto-merge` / `review` / `reject`)과 완전히 정렬된 검증기를 포함합니다.

---

## 빠른 실행

```bash
# 레지스트리 및 결정적 SDK ZIP 빌드
node scripts/build_registry.mjs

# 기존 registry.json 및 dist/*.zip 무결성 재검증 (--check)
node scripts/build_registry.mjs --check

# 전체 단위/통합 테스트 실행
node --test tests/*.test.mjs
```

---

## 저장소 구조

```text
Codock-ext-sdk/
├── CNAME                          # adds.sdks.codock.753210.xyz
├── index.html                     # GitHub Pages SDK 카탈로그 랜딩
├── registry.json                  # 자동 생성된 SDK 레지스트리
├── dist/                          # 결정적 SDK ZIP 번들 (web-bdm, flutter-bdm)
├── docs/
│   └── CREATE_SDK.md              # 3분 만에 SDK 만들기 (한국어 가이드)
├── scripts/
│   └── build_registry.mjs         # SDK 스캔 · 결정적 ZIP 빌드 · registry.json 생성/--check
├── sdks/
│   ├── web-bdm/                   # 공식 Web BDM Extension SDK (requiresLang: ["html-ts"])
│   └── flutter-bdm/               # 공식 Flutter BDM Extension SDK (requiresLang: ["flutter"])
├── src/
│   ├── zip.mjs                    # 비-ZIP64 결정적 ZIP 빌더 및 preflight 검증기
│   ├── bdm-store-validator.mjs    # Store 아카이브 검증기 & validate_pr v4 검증기
│   └── sdk-manager.mjs            # 네임스페이스 · ZIP+SHA-256 설치 · Fail-Closed 런타임
└── tests/                         # Node 내장 러너(node:test) 검증 스위트
```

---

## 브랜치 및 기여 규칙

- **`main` 브랜치 직접 push 금지**: 모든 변경 사항은 기능 브랜치(예: `feat/...`)에서 작업한 뒤 Pull Request를 통해 머지합니다.
- PR 시 `.github/workflows/ci.yml`이 `CNAME`, `node scripts/build_registry.mjs --check`, `node --test tests/*.test.mjs`를 자동으로 검증합니다.
