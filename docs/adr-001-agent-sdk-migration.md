# ADR-001: `@anthropic-ai/claude-agent-sdk` → `@anthropic-ai/sdk` 직접 사용

**날짜**: 2026-03-02  
**상태**: 결정됨

---

## 배경

Vercel 운영 중 아래 경고와 함께 agent 실행이 30초 만에 강제 종료되는 현상 발견:

```
The function `events.ts` is still running after 30s.
(hint: do you have a long-running waitUntil() promise?)
```

`vercel.json`에 `maxDuration: 60`이 명시되어 있음에도 불구하고 30초에 종료됨.

---

## 원인

`@anthropic-ai/claude-agent-sdk`의 `query()`는 내부적으로 **`claude` CLI 바이너리를 자식 프로세스(subprocess)로 spawn**한다.

```
Vercel Function (waitUntil)
  └── runAgent()
        └── query()  ←  claude CLI를 subprocess로 spawn
                              ↑ Vercel이 30초 후 강제 종료
```

`createSdkMcpServer()`는 `type: 'sdk'` (in-process) 방식으로 설계되어 있어 MCP 서버 자체는 별도 프로세스가 아니다. 그러나 MCP 서버 인스턴스는 `query()`가 spawn한 `claude` subprocess 내부에서 실행되므로, subprocess 제한을 피할 수 없다.

`maxDuration`은 HTTP 요청/응답 사이클에 적용되는 값이며, `waitUntil` 내에서 spawn된 자식 프로세스에는 별도의 30초 제한이 적용된다.

---

## 검토한 대안

| 방법 | 결론 |
|---|---|
| `maxDuration` 증가 | subprocess 제한은 별개이므로 해결 안 됨 |
| Vercel Pro 업그레이드 | 동일한 이유로 해결 안 됨 |
| GitHub Actions로 이전 | subprocess 제한 없음. 단, 아키텍처 복잡도 증가, 배포 파이프라인 분리 |
| Cloudflare Workers 등 다른 서버리스 | subprocess 자체가 불가능한 환경 (V8 isolate) |
| **`@anthropic-ai/sdk` 직접 사용** | **subprocess 없음, 배포 환경 제약 없음 → 채택** |

---

## 결정

**`@anthropic-ai/claude-agent-sdk`를 제거하고 `@anthropic-ai/sdk`로 agent loop를 직접 구현한다.**

변경 범위:
- `query()`가 하던 messages 배열 관리와 tool 호출 루프를 `runner.ts`에서 직접 구현
- `tools.ts`의 실제 tool 실행 함수들(`checkAvailability`, `bookMeeting` 등)은 그대로 재사용
- tool 정의를 zod 포맷에서 Anthropic Messages API의 JSON Schema 포맷으로 변환

---

## 결과

- subprocess가 없으므로 Vercel을 포함한 모든 서버리스 환경에서 정상 동작
- 추후 Cloudflare Workers 등 edge 환경으로 이전 가능
- `maxTurns`를 직접 제어하여 불필요한 LLM 호출 최소화 가능
- `@anthropic-ai/claude-agent-sdk` 의존성 제거로 번들 크기 감소
