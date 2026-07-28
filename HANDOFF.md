# HANDOFF

다른 PC나 새 세션에서 이어 작업할 때 읽는 문서. 진행 상태와, 코드만 봐서는 알 수 없는 판단 근거를 남긴다.

최종 갱신: 2026-07-28

---

## 지금 상태

`main` = `210892f`. README를 비개발자용으로 개편한 커밋 2개가 반영돼 있다.

| 커밋 | 내용 |
| --- | --- |
| `5260308` | 노션 AI 기준으로 다시 쓰고 원리 설명 추가 |
| `210892f` | 왜 MCP 서버를 직접 만드는지 설명 추가 |

`test` 브랜치는 `main`과 같은 지점이다. 따로 볼 것 없다.

### 이번에 바꾼 것

- **`Custom Agent` 표현 전면 제거.** MCP는 Business 이상 워크스페이스의 노션 AI에서 그대로 호출되고, 그 호출에 노션 AI 크레딧이 따로 들지 않는다. 별도 에이전트를 만들 필요가 없으므로 문서 전제를 바꿨다. README·`DEVELOPING.md`·`package.json`·`src/lib/notion.ts` 주석까지 맞췄고, GitHub 리포 description도 갱신했다.
- **동료 공유 시나리오 삭제.** 워크스페이스에 한 명만 설치하면 된다는 안내가 개인 설치를 실제보다 어려워 보이게 만들었다. 개인 설치·개인 사용 기준으로 통일했다.
- **"노션에도 이미지 생성이 있다"를 엔진 차이로 재정리.** 노션 쪽은 제미나이 나노 바나나다. 따라서 판단 기준은 "삽화냐 아니냐"가 아니라 **"나노 바나나 대신 gpt-image-2를 쓸 이유가 있느냐"** 하나뿐이다. 용도별 구분은 오해만 낳아서 버렸다. 4K와 한도 무관은 부수 효과로 내렸다.
- **`어떻게 돌아가나요` 섹션 신설.** 계정 3개와 키 3개를 왜 모아야 하는지 모른 채 설치를 시작하는 것이 이 문서의 가장 큰 이탈 지점이었다. MCP 개념 → 만든다·연결한다·도구가 생긴다 3단계 → Mermaid 플로차트 → 키 3개 대응표 순으로 풀었다.

---

## 남은 일

둘 다 노션 앱이 정상일 때만 확인 가능해서 보류 중이다. **이 두 건이 남아 있는 동안에는 링크를 배포하지 말 것** — 지금 문서를 따라오면 4단계에서 막힌다.

### [#1](https://github.com/1000ssam/notion-gpt-image-mcp/issues/1) 노션 연결 경로가 실제 UI와 다름

README `4-2`와 `DEVELOPING.md`에 적힌 `연결 추가 → 사용자 지정 MCP 서버`는 틀렸다. 실제 경로는 **노션 AI 채팅창 → 제어판 모양 아이콘 → MCP 서버 설정 → 추가**. 경로는 실물로 확인했으나 정확한 메뉴 명칭을 옮기려면 캡처가 필요하다.

### [#2](https://github.com/1000ssam/notion-gpt-image-mcp/issues/2) 자연어 호출 예제가 미검증

문서의 "이렇게 말하면 됩니다" 예제들이 실제로 도구 호출을 유발하는지 확인되지 않았다. #1이 풀려야 검증할 수 있다.

**순서**: 연결 경로 캡처 → 실제 연결 → 예제 문장 그대로 던져보기 → 도구가 안 불리면 지침 블록 문구 조정.

---

## 삽질 기록

### GitHub의 "Unable to render rich display"는 문법 오류가 아닐 수 있다

README의 Mermaid 다이어그램이 이 메시지와 함께 안 그려진 적이 있는데, **다이어그램은 멀쩡했다.**

GitHub은 ` ```mermaid ` 블록을 브라우저에서 그리지 않고 **`viewscreen.githubusercontent.com`** 이라는 자체 렌더 서버에 맡겨 iframe으로 끼워넣는다. 그 서버 호출이 실패하면(당시 `503`) 문법과 무관하게 같은 메시지가 뜬다. 문법이 실제로 틀렸다면 `Parse error on line N` 같은 구체적 문구가 함께 나온다.

**→ 다이어그램을 뜯어고치기 전에 새로고침부터 해볼 것.**

검증에 쓴 방법 (WSL, sudo 없이):

- **문법만 확인** — `npm i mermaid jsdom` 후 `mermaid.parse()`. 단 `mermaid.render()` 는 jsdom에 `CSSStyleSheet` 가 없어 입력과 무관하게 전부 실패하므로 렌더 검증에는 쓸 수 없다.
- **실제 렌더 확인** — puppeteer가 받아둔 `chrome-headless-shell` 은 `libnspr4` 등이 없어 실행되지 않는다. 아래로 sudo 없이 해결된다.
  ```bash
  apt-get download libnspr4 libnss3 libatk1.0-0t64 libatk-bridge2.0-0t64 \
    libcups2t64 libdrm2 libxkbcommon0 libxcomposite1 libxdamage1 libxfixes3 \
    libxrandr2 libgbm1 libpango-1.0-0 libcairo2 libasound2t64 libatspi2.0-0t64
  for f in *.deb; do dpkg -x "$f" ./chromelibs; done
  export LD_LIBRARY_PATH="$PWD/chromelibs/usr/lib/x86_64-linux-gnu:$LD_LIBRARY_PATH"
  ```
- **GitHub이 실제로 그려준 결과 확인** — 헤드리스 크롬으로 blob 페이지를 열고 `iframe[src*="viewscreen"]` 프레임의 `document.body.innerText` 와 `svg` 개수를 읽으면 된다.

---

## 개발 환경 메모

- 로컬 클론 경로는 `/mnt/c/dev/notion-gpt-image-mcp`. Windows에서 바로 열려야 해서 WSL 네이티브 폴더가 아닌 `/mnt/c/` 아래에 둔다.
- 이 PC에는 git 전역 `user.name` / `user.email` 이 비어 있었다. 리포 로컬에 기존 커밋과 같은 `1000ssam <slowly007@goedu.kr>` 로 설정해 뒀다. 새 PC에서도 확인할 것.
