# SymphonAI 기술 조사 · AI Engineer 포트폴리오 PT

현재 구현 기준은 `symphonai-harness`의 `132746c`다. 과거 구현은 별도 저장소 `/Users/hoyoungchung/symphonai`의 공개 이력과 로컬 `archive` 브랜치를 참고했다. **구현 확인**은 코드에서 경로를 확인했다는 뜻이다. **기록 확인**은 기존 보고서나 결과 표에서 확인한 내용이다. 확인에 필요한 증거가 없는 항목은 **미확인**으로 표시했다. 이번 조사는 파일과 Git 이력 열람으로 진행했다.

## 1. System Architecture

| 계층 | 기술과 역할 |
| --- | --- |
| 실행 기반 | Node.js 24.9+, DeepSeek Harness `0.2.2-rc.5`, Cordis. 에이전트 루프, 하위 에이전트, 세션·이벤트 투영, 모델 어댑터, 도구 실행·승인·샌드박스, compaction, 웹 게이트웨이 및 기본 대화 UI를 제공한다. |
| Leader Plugin | TypeScript. `tools/pre-execute`에서 호출자 preset, 역할, 부모 작업, 슬롯과 동시 실행 제한을 검사하고 새 세션·재개·대기 중 하나를 예약한다. `tools.guard`가 역할별 에이전트 생성 경로를 제한한다. |
| Board Plugin | TypeScript와 Zod. Plan 승인, Spec·Report·Review 도구, 큐, Git 작업 공간, 검증·통합·복구, Roadmap, 사용량, 메모리, 모바일 API를 구현한다. React 클라이언트가 Harness 웹 UI에 패널을 붙인다. |
| 배포 및 기기 | Electron macOS 셸이 로컬 호스트와 원격 연결을 관리한다. Ubuntu는 패키지된 Harness 실행 호스트다. Android는 Expo/React Native와 Kotlin 네이티브 모듈, Mac 노치 도우미는 Swift를 사용한다. Git은 코드 작업 공간·통합 및 검증 기준으로 사용한다. |

두 플러그인은 같은 Harness 호스트의 Cordis 컨텍스트에서 통신한다. Board가 `ctx.provide('symphonaiBoard', …)`로 저장소·큐·역할 설정 등을 공개한다. Leader가 이를 읽어 예약하고, Board의 `agent` 도구가 `symphonaiRouting.get(exec)`으로 해당 호출의 예약을 받아 전달한다. 지속 상태는 Board의 `WorkStore`가 Leader 세션 ID로 관리하며, Harness 세션·에이전트 상태는 Harness 공개 서비스에서 조회한다.

현재 저장소는 Harness를 핀한 별도 의존성으로 설치한다. 확장은 번들의 preset 및 `cordis.patch.yml`, 플러그인, 앱 셸을 통해 이루어진다. 패치는 stock 플러그인의 활성화와 설정을 바꾸며, 자체 위임 경로와 충돌하는 실험적 agent-team을 비활성화한다. 근거: 최초 번들 `2bce24f`, Team 비활성화 `0497a9a`. [번들](../bundle/package.json) · [프로필 패치](../bundle/cordis.patch.yml) · [Leader apply](../plugins/leader/src/index.ts) · [Board apply](../plugins/board/src/index.ts) · [로컬 Harness 아키텍처](../ref/deepseek-harness/docs/architecture.md)

## 2. Agent Orchestration

1. 사용자가 Leader에게 목표를 말한다. 일반 명령은 필요에 따라 Spec으로 직접 위임할 수 있다. `/plan` 경로에서는 파일 검색, 필요 시 질문, `propose_plan`으로 목표·검증·draft를 제시하고 사용자의 승인·수정·취소를 기다린다. 승인된 Plan은 Roadmap Phase를 만들거나 기존 Phase와 연결된다. Git 커밋이 있는 프로젝트에서는 Phase 브랜치가 생성된다. [프로필](../bundle/cordis.patch.yml) · [proposePlan](../plugins/board/src/propose-plan.ts) · [phaseFromPlan](../plugins/board/src/roadmap.ts) · [createPhaseRuns](../plugins/board/src/phase-work.ts)
2. Leader가 `agent`에 `role`, `follows: new` 또는 부모 작업 ID, Spec 또는 승인된 draft ID를 준다. Board가 구조화된 입력을 검증하고 S 번호, 관계, 배치와 작업 공간을 기록한다. 새 자식은 `subagents.startActivation`으로 continuable 세션을 시작하고 기존 자식은 `subagents.sendMessage`로 이어간다. 슬롯이 없거나 대상이 바쁘면 작업은 큐에 남는다. [tools.ts](../plugins/board/src/tools.ts) · [Leader 라우팅](../plugins/leader/src/index.ts)
3. Spec은 목표, 편집 범위, 배경·계약, 수용 기준, 명령 또는 검증 생략 사유를 담은 JSON 입력이다. 에이전트에게는 전체 사용자 요청 인용과 함께 Markdown 메시지로 전달된다. Implementer는 `submit_report`로 요약, 변경 파일, 번호별 충족 여부·근거, 위험을 제출한다. 시스템이 Check 결과를 붙여 완료·실패를 산출한다. `wait_work`는 자식 상태, 결과, 질문과 개입을 기다린다. [work.ts](../plugins/board/src/work.ts) · [messages.ts](../plugins/board/src/messages.ts) · [wait-work.ts](../plugins/board/src/wait-work.ts)
4. Git Phase에서는 미해결 큐·실패·필수 수정 사항이 정리되고, 작업 중인 자식이 없으며, 각 Spec 계보의 마지막 결과가 성공·통합되어야 최종 검증으로 넘어간다. 통합 트리 최종 Check와 필요한 Review를 거쳐 결정 단계에 들어간다. 성공한 작업은 Phase 브랜치에 남기거나 사용자 결정에 따라 병합한다. 취소·폐기·검증 실패 후 보존은 별도 상태다. Git 커밋이 없는 경우 같은 프로젝트 폴더로 승인 draft를 전달하는 경로가 있어 Git Phase와 동일한 통합 보장을 부여할 수 없다. [done/evaluate/mergeWork](../plugins/board/src/decisions.ts) · [reviews.ts](../plugins/board/src/reviews.ts) · [사용자 가이드](user-guide.md)

| 역할 | 주요 도구와 범위 |
| --- | --- |
| Leader | 파일 읽기·검색, 일반 shell의 포그라운드 실행 및 집중 검증, 질문, Plan·Roadmap, `agent`, `wait_work`, `read_report`, 작업 메시지와 중단·재개. 구현 지시는 위임한다. |
| Implementer | 편집·실행을 위한 `run_code`와 preset의 파일·검색·shell·job 기능, `submit_report`. 작업 세션과 할당된 cwd에서 구현한다. |
| Reviewer | 읽기·검색, shell·job, `read_spec`, `submit_review`. 사용자 요구와 변경 사항을 대조해 근거와 함께 `must_fix` 또는 `suggestion`을 제출한다. |

preset 구성, persona 지시, 실행 guard와 샌드박스가 각각 역할 제한에 관여한다. 두 자식 역할의 재위임은 guard에서 차단된다. 제품의 JSON·메시지 핸드오프와 이 저장소 개발에 사용한 `specs/` → `specs/report/` 파일 핸드오프를 발표에서 구분해야 한다. [역할 설정](../bundle/cordis.patch.yml) · [도구 등록](../plugins/board/src/tools.ts) · [Reviewer](../plugins/board/src/reviewer.ts) · [저장소 규칙](../AGENTS.md)

## 3. Context & Session Management

- **격리와 전달.** Leader와 Implementer는 서로 다른 세션 ID, preset, 대화 이벤트를 갖는다. 자식 메타데이터의 `parentSession`이 Board 상태를 연결한다. Leader에게는 작업 ID, 결과, 요약, 변경 파일, 실패한 수용 기준·명령과 제한된 출력이 전달된다. 전체 구조화 Report는 `read_report`로 읽는다. 자식의 모든 도구 호출·중간 대화가 부모의 프롬프트에 자동 합쳐지는 경로는 확인되지 않았다. 사용자는 별도의 자식 대화를 열 수 있다. [Board.root](../plugins/board/src/index.ts) · [leanReport](../plugins/board/src/messages.ts) · [read_report](../plugins/board/src/read-work.ts)
- **생성·재개·종료.** 작업마다 새 Implementer 세션을 우선하고, 기존 작업의 후속은 소유 세션을 재개하는 것이 기본이다. 턴 종료와 세션 폐기는 별개다. Harness의 continuable 자식은 유휴 또는 메모리에 없는 상태에서도 공개 전달 API로 다시 열 수 있다. 교체된 세션의 기록은 보존된다. 정지 시 자식 취소와 큐 보류를 적용하고, 재시작 후 중간 상태는 저장 기록과 세션 이력으로 복원·정리한다. [tools.ts](../plugins/board/src/tools.ts) · [recovery.ts](../plugins/board/src/recovery.ts) · [stops.ts](../plugins/board/src/stops.ts) · [Harness 수명주기](../ref/deepseek-harness/docs/agent-lifecycle.md)
- **작업 범위와 최근 활동.** Leader가 발급한 Spec ID 및 `follows` 계보에 편집 범위와 소유자가 저장된다. 라우터는 `subagentCatalog`와 Board 기록을 함께 보고, 유휴 시간은 메모리의 종료 시각 → 마지막 `turn/end` → 세션 생성 시각 순서로 복원한다. 대상이 한 시간 초과 유휴이거나 마지막 프롬프트가 20만 토큰 초과면 도구 응답에 두 수치를 제시하고 결정을 요구한다. 모든 기존 작업 범위와 마지막 활성 시각을 모아 Leader에 자동 제공하는 인벤토리는 미확인이다. [lastIdle / chooseIdle](../plugins/leader/src/index.ts) · [31b 보고서](../specs/report/31/31b-leader-chooses-continue-or-fresh-report.md)
- **Prompt Cache와 배정.** 후속 작업은 `follow_up: continue`로 같은 세션의 문맥을 이어가거나 `fresh`로 부모 Spec·최근 Report를 전달해 새 세션에서 수행할 수 있다. 역할 슬롯이 가득 찬 새 작업은 가장 오래 유휴인 세션의 슬롯을 교체한다. 축소된 역할 한도를 벗어난 소유자에게는 암묵적으로 다시 맡기지 않고 허용 슬롯에서 새로 시작한다. 같은 세션을 이으면 기존 프롬프트 접두어를 활용할 여지가 있다. 배정 조건은 전달 이력·유휴 시간·토큰 수이며 provider의 실제 캐시 적중 여부는 측정 로그가 필요하다. [Leader](../plugins/leader/src/index.ts) · [31dF Spec](../specs/31/31dF-above-limit-follow-ups.md) · Git `f1a1a7f`, `132746c`.
- **문맥 한도.** 역할 preset에 Harness compaction과 도구 결과 pruning이 있다. Implementer의 현재 Spec은 완료된 compaction 뒤 보강한다. Leader는 마지막 compaction 이후 두 Phase 병합을 계기로 유휴 시 compaction을 시도한다. 이 기능과 후속 라우팅의 20만 토큰 기준은 별도다. 공급자별 한도 도달 후 성공률은 미확인이다. [프로필](../bundle/cordis.patch.yml) · [rememberSpec](../plugins/board/src/tools.ts) · [scheduleCompaction](../plugins/board/src/decisions.ts) · Git `65aae2d`.

## 4. Parallel Execution

- **분할 기준과 의존성.** 기본은 요청 또는 Phase당 Spec 한 개다. Leader가 검색을 통해 편집 파일·폴더를 명시하고 독립 영역에만 병렬 트랙을 제안한다. 공유 인터페이스는 양쪽 Contract에 쓰고, 결합 작업은 두 트랙 완료 후 그중 한 에이전트에게 후속으로 맡긴다. 구현에서 확인되는 구조적 의존성은 `follows`·소유자·배치와 승인 draft 연결이다. 파일 범위 자동 교집합 검사나 일반 DAG 스케줄러는 미확인이다. [Leader persona](../bundle/cordis.patch.yml) · [30f](../specs/30/30f-fewer-larger-specs.md) · [30p](../specs/30/30p-one-spec-phases-and-tracks.md)
- **작업 공간.** 단일 Spec Phase는 Phase 브랜치의 worktree에서 진행하며 후속도 해당 작업 공간을 유지한다. 복수 Spec Phase는 같은 Git 저장소의 별도 트랙 worktree에서 진행하고 결과를 Phase 브랜치로 순차 통합한다. 커밋 없는 프로젝트에는 원래 cwd로 전달하는 경로가 있다. [phase-work.ts](../plugins/board/src/phase-work.ts) · [workspaces.ts](../plugins/board/src/workspaces.ts) · [git.ts](../plugins/board/src/git.ts)
- **동시 실행과 대기.** 기본 슬롯은 대화당 Implementer 3, Reviewer 1이며 역할별 설정이 적용된다. 호출 중 예약, 실행 중 자식, 미정리 작업 및 시스템 Check 상태를 포함하여 중복 배정을 막는다. 큐 상태는 `queued / held / delivered / blocked / removed`이며 상태 변경으로 재시도 가능한 항목을 진행한다. Git 변경은 저장소 단위로 직렬화한다. [roles.ts](../plugins/board/src/roles.ts) · [Leader](../plugins/leader/src/index.ts) · [queue.ts](../plugins/board/src/queue.ts)
- **충돌과 실패.** Phase 통합 충돌은 충돌 파일·Spec을 기록하고 해당 트랙의 rebase·해결을 후속 Spec으로 요청할 수 있다. 사용자의 브랜치에 병합할 때는 병합 대상과 미커밋 변경의 겹침 및 Git 충돌을 점검한다. 배정·턴 실패, 취소 및 Report 누락은 상태로 남아 `wait_work`가 깨어난다. 복구 코드가 있는 것과 모든 실패가 자동 회복된다는 주장은 구분해야 한다. [phase-work.ts](../plugins/board/src/phase-work.ts) · [mergeWork](../plugins/board/src/decisions.ts) · [30dF 보고서](../specs/report/30/30dF-report.md)

## 5. Verification & Control

- **개발 Check.** Leader가 수용 기준과 연결되는 관련 명령을 Spec에 넣거나 `no_checks` 이유를 적는다. Implementer가 자기 검증을 할 수 있고, `submit_report`가 저장된 뒤 시스템이 해당 작업 공간에서 명령을 실행한다. Check당 한도는 10분이다. 종료 코드·타임아웃·중단·출력을 저장하고 실행 중에는 `checks_running`으로 표시한다. 최종 Check는 통합된 트리에서 중복 명령을 한 번씩 평가한다. 동일 명령·cwd 기준과 검증 중 불변이 확인된 Git 트리가 맞으면 통과 증거를 재사용한다. [work.ts](../plugins/board/src/work.ts) · [check-runner.ts](../plugins/board/src/check-runner.ts) · [decisions.ts](../plugins/board/src/decisions.ts) · [30mF](../specs/report/30/30mF-report.md)
- **판정과 수정.** 구조화 Report의 기준·Check가 모두 통과해야 시스템 결과가 `completed`다. Leader는 요약과 실패 근거, 필요 시 전체 Report를 읽고 Reviewer는 전체 사용자 요청과 변경을 대조한다. 필수 수정은 Spec별로 모아 `follows: S…`로 후속 티켓을 보내며, 예를 들어 `S2F1`로 저장한다. Reviewer는 `must_fix`와 `suggestion`을 구분한다. Review는 최대 두 라운드이며 두 번째에도 필수 수정이 남으면 사람에게 상태를 알린다. Check 타임아웃, 실행 슬롯 한도, Report 요청 보강 및 사용량 표시가 확인된다. 제품 전체의 자동 달러 예산 상한이나 모든 수정 루프에 적용되는 최대 횟수는 미확인이다. 벤치마크 드라이버의 시간 상한은 제품 정책과 별개다. [tools.ts](../plugins/board/src/tools.ts) · [messages.ts](../plugins/board/src/messages.ts) · [reviews.ts](../plugins/board/src/reviews.ts)
- **사람 개입과 권한.** Plan 승인·수정·취소, 질문 답변, 개별 명령 승인, Leader 중단·재개, Phase 취소 및 보존·병합 결정이 있다. Leader 중단은 자식 실행을 중단하고 큐를 보류한다. FS 도구 노출은 역할별 preset, shell 실행과 쓰기 허용 루트는 Harness 샌드박스·승인, agent 시작과 특정 도구는 플러그인 guard가 관리한다. Leader·Reviewer의 파일 편집 도구는 비활성화되어 있고, 현재 일반 shell 실행은 Harness 정책을 따른다. 작업 worktree에는 `createWorkspaces`가 샌드박스의 workspace root를 맞춘다. Spec의 `edit`·`do_not_touch`는 작업 계약이며 파일별 OS 쓰기 ACL을 생성하는 경로는 미확인이다. [프로필](../bundle/cordis.patch.yml) · [tools.ts](../plugins/board/src/tools.ts) · [stops.ts](../plugins/board/src/stops.ts) · [워크스페이스 권한 연결](../plugins/board/src/workspaces.ts) · [14aF 모바일 승인 실증](../specs/report/14/14aF-report.md)

## 6. Human Supervision

| 화면·객체 | 확인되는 정보 |
| --- | --- |
| Agents | Leader와 사용 중인 역할 슬롯, 활성 작업과 상태, 자식 대화 링크, 작업 상세의 Spec·Report·Check 로그·Git 변경, 대화 토큰과 추정 비용. 최신 UI는 역할 슬롯 중심이며 교체된 자식의 이전 기록도 남는다. |
| Roadmap | 프로젝트의 예정·진행·완료 Phase, 진행 상태와 Spec, Phase 상세의 비용·브랜치·작업 정보 및 적용 가능한 결정. |
| 객체 관계 | Roadmap은 프로젝트 내 Phase 목록이다. Plan은 승인할 요약·검증·Spec drafts다. Phase 실행은 승인된 Plan과 배치를 연결한다. Spec에는 한 개의 작업과 후속 계보가 있고, Report는 그 Spec의 결과·증거다. Review는 여러 Spec ID를 참조할 수 있다. |

UI는 Harness의 `subagentCatalog`, `subagentTiming`, 상태 및 세션 투영을 렌더링하고, Board의 `/symphonai/work` JSON을 약 2초 간격으로 새로 읽는다. Roadmap은 별도 API로 작업을 조합한다. 호스트 내부에서는 `symphonai/board-changed`, `symphonai/work-settled`, `agent/status`, `agent/inbox/inserted` 등이 큐·대기·결정에 관여한다. Board의 핵심 자료 구조는 `BoardSnapshot`과 그 안의 작업 항목, 큐, Phase 실행이다. 이 결합으로 시간순 대화에 더해 누가 무엇을 맡았는지, 어느 검증이 끝났는지, 어느 브랜치에 결과가 있는지를 볼 수 있다. [team.tsx](../plugins/board/src/client/team.tsx) · [use-work.ts](../plugins/board/src/client/use-work.ts) · [roadmap.ts](../plugins/board/src/roadmap.ts) · [wait-work.ts](../plugins/board/src/wait-work.ts)

Harness 세션 로그와 Board의 `<DSH_HOME>/symphonai/work/<leader-id>.json`, 프로젝트의 Roadmap 및 Git 기록이 남으므로 해당 호스트에서 세션을 다시 열어 이력을 확인할 수 있다. WorkStore는 세션 단위 직렬화와 임시 파일 쓰기·rename을 사용한다. 복구는 미완료 검증·통합·대기 상태를 처리한다. 호스트가 종료된 순간의 프로세스가 그대로 계속 실행된다는 보장은 확인되지 않았다. [store.ts](../plugins/board/src/store.ts) · [roadmap.ts](../plugins/board/src/roadmap.ts) · [recovery.ts](../plugins/board/src/recovery.ts)

## 7. Multi-provider & Cost Management

- **모델 연결과 역할.** Harness의 LLM 서비스가 provider/model route를 선택하고 DeepSeek 전용 및 `llm-pi-ai` 등의 어댑터가 공급자별 인증·요청·스트리밍 응답·도구 호출 형식을 Harness 내부 표현에 연결한다. SymphonAI Board는 설정 UI와 역할별 모델·슬롯, 추론 및 지원되는 청구 정보 설정을 제공한다. Leader는 세션에서 모델을 선택하고, Implementer·Reviewer는 역할별 route를 적용한다. 역할 모델 미지정 시 Leader 모델을 이어받는 경로가 있다. [Harness LLM 패키지](../ref/deepseek-harness/packages/llm) · [settings.ts](../plugins/board/src/settings.ts) · [roles.ts](../plugins/board/src/roles.ts) · [사용자 가이드](user-guide.md)
- **토큰과 비용 귀속.** `conversationUsage`는 Leader 및 자식 세션의 모델 호출 이벤트를 읽는다. 미캐시 입력, 출력, cache read, cache write를 분리하고 `stepUsage`에서 각각 백만 토큰당 단가를 곱해 합산한다. 자식은 전달 시퀀스 또는 시각 경계로 작업에, Leader는 Plan·Phase 구간으로 귀속한다. 대화, 작업 ID, 역할, provider/model 및 Phase별 역할·모델 집계를 만든다. 공급자가 누락한 사용량·가격의 경우 전체 비용을 확정할 수 없다. 실험 전용 플러그인은 별도 호출 원장으로 에이전트 루프 밖 호출도 수집한다. [usage.ts](../plugins/board/src/usage.ts) · [eval/plugin](../eval/plugin/src/index.ts)
- **실청구와 추정.** 대화·작업별 숫자는 호출 토큰과 단가에 따른 추정치다. 별도의 provider billing 화면은 지원 API가 반환한 잔액·지출과 출처를 다룬다. 양쪽의 계정 범위, 가격 조건, 청구 기간이 다를 수 있어 작업 추정치를 실제 청구서 금액으로 발표할 근거가 없다. 벤치마크 역시 공통 list price이며 Claude Code 자체 비용 필드는 별도 집계할 수 있다. [provider-billing.ts](../plugins/board/src/provider-billing.ts) · [provider-api.ts](../plugins/board/src/provider-api.ts) · [price.mjs](../eval/run/price.mjs) · Git `714a394`.

## 8. Multi-device Architecture

- macOS는 앱 UI와 로컬 Harness를 제공하고 SSH로 Ubuntu 호스트에도 연결한다. Ubuntu는 독립적으로 작업을 실행하며 Home이면 공용 설정·메모리의 기준점이 된다. Android는 Home에 연결해 세션 보기·대화·승인·Preview를 제공한다. 에이전트 프로세스는 워크스페이스를 연 실행 호스트에 있다. Mac 앱을 닫아도 Ubuntu의 실행은 독립적으로 진행될 수 있다. [Home 서버](home-server.md) · [Phone](phone.md) · [apps/shell](../apps/shell/src)
- **Session Affinity.** 해당 workspace와 대화는 생성된 기기에 속한다. 클라이언트는 호스트를 지정해 그 기기의 세션으로 요청을 보낸다. UX에서 다시 보던 Home 대화를 대기·복원하는 경로가 있다. 실행 중 프로세스를 다른 호스트로 옮기거나 상태를 복제해 failover하는 구현은 미확인이다. [computer-sessions.ts](../plugins/board/src/computer-sessions.ts) · [computers.ts](../apps/shell/src/computers.ts) · Git `20f5fe0`.
- **통신·인증.** Mac↔Ubuntu는 OpenSSH와 포트 포워딩을 사용한다. Android↔Ubuntu는 QR 등록과 인증서 기반 TLS를 사용한다. Caddy가 확인한 클라이언트 fingerprint와 내부 프록시 식별을 loopback 모바일 API로 전달한다. 공개 주소는 DNS·직접 포트 또는 SSH reverse tunnel로 구성 가능하다. Android가 This Mac에 접근할 때는 Mac 연결에 딸린 Ubuntu 역방향 릴레이를 사용한다. 기기 등록 해제 경로와 선택적 FCM 알림이 있다. [remote-connection.ts](../apps/shell/src/remote-connection.ts) · [모바일 API](../plugins/board/src/mobile/index.ts) · [Android Pairing](../apps/mobile/modules/symphonai-secure/android/src/main/java/app/symphonai/secure/Pairing.kt)
- **검증 범위.** 14aF 보고서는 패키지된 Ubuntu ARM64 서버, 격리된 Android 에뮬레이터, 결정적 로컬 모델 어댑터로 양쪽 호스트의 대화, 계획 수정, 질문·일회성 승인, Preview, Mac 연결 복구를 확인했다. 현재 사용자의 운영 서버·폰·공개 DNS에서의 성공 여부는 미확인이다. [14aF 보고서와 화면](../specs/report/14/14aF-report.md) · [Phone 설정](phone.md)

## 9. Architecture Evolution

| 단계 | 구조와 실제 구현 | 유지·변경된 설계와 근거 |
| --- | --- | --- |
| MCP Prototype · 구 저장소 | `orchestra_mcp`가 작업 목록·생성·수정, Worker 등록, Validation 및 실행 기록, Git worktree 생성 도구를 제공했다. `.orchestra`에 작업 그래프와 이력을 저장했다. Claude의 조정 흐름이 Codex MCP를 실행 경로로 사용했다. 이 프로토타입은 저장소 개발을 조정하는 도구였다. | 작업 범위·검증·이력·worktree 개념이 이후에도 나타난다. `acd89e6`에서 MCP 서버와 상태 스캐폴딩, 별도 CLI 어댑터 경로를 제거하고 Markdown 명세 전달을 채택했다. 근거는 구 저장소 `d342c5a`, `5166d3f`, `acd89e6` 및 그 부모의 `orchestra_mcp/server.py`다. |
| Custom Runtime · 구 저장소 | Python `symphonai_api`가 에이전트 루프와 세션·tool 결과·provider streaming·compaction·권한을 관리했다. `symphonai_host`는 작업 실행과 상태 전달을 담당했고, TUI와 이후 데스크톱 셸이 이를 사용했다. Anthropic, OpenAI, Gemini 및 호환 API 어댑터가 있었다. Plan·일감 위임, 검증 및 실행 이벤트가 별도 구현으로 존재했다. | 구조화된 작업과 에이전트 분리, Git 격리, 검증, 사용량 관측을 유지했다. canonical event와 영속 transcript, provider wire format, 자동 수리 제한, host protocol을 자체 관리한 근거가 있다. 구 저장소 `580dd65`, `47ba6a7`, `2166041`, `2af767e`, `cdc50d3`, `f012b93`. |
| Harness Plugin · 현재 | 새 TypeScript 저장소의 `2bce24f`가 Leader·Implementer와 Harness 번들을 도입했다. Harness가 공통 에이전트 루프·어댑터·세션·샌드박스·웹 UI를 제공하고, SymphonAI는 위임 정책·워크플로·검증·패널·기기 연동을 확장한다. | Spec·Report 및 독립 작업 공간 같은 흐름은 유지하고 실행 기반은 Harness 공개 서비스에 맡긴다. 과거 Python 런타임을 그대로 이식한 증거는 없다. 구 저장소 `0118dab`는 Harness의 샌드박스 경계, 승인 결과, 도구 결과 보관을 비교한 당시 설계 검토다. 그 시점에는 플러그인 구조 채택을 권하지 않았으므로, 이 문서만으로 이후 전환의 최종 의사결정 이유를 확정할 수 없다. |

### 초기 Orchestra의 MCP 연결 구성

```text
Claude Code (MCP Host)
├─ 내장 MCP Client ── stdio ── Orchestra 서버 (직접 구현)
│                              ├─ .orchestra/tasks.json
│                              └─ Git worktree 생성
└─ 내장 MCP Client ─────────── Codex MCP 서버
                               └─ 작업 시작 / 기존 스레드 재개
```

- **Orchestra 연결.** 프로젝트 `.mcp.json`의 `mcpServers.orchestra`에 `type: stdio`, `command: .venv/bin/python`, `args: ["-m", "orchestra_mcp.server"]`를 등록했다. Claude Code가 Python 서버를 자식 프로세스로 시작하고 표준 입출력으로 통신했다. `orchestra_mcp/server.py`의 `FastMCP("orchestra")`와 `@app.tool()`로 `task_create`, `worktree_create`, `worker_register` 등을 노출했다. 근거는 구 Git `5628fee`와 `acd89e6^`의 `.mcp.json`, `orchestra_mcp/server.py`다.
- **Codex 연결.** Claude Code가 `mcp__codex__codex`로 구현을 시작하고 `mcp__codex__codex-reply`로 같은 스레드에 후속 지시를 보냈다. 당시 워크플로에 두 도구 이름이 기록되어 있다. 저장소의 `.mcp.json`에는 Orchestra만 등록되어 있으며, Codex 서버의 등록 명령과 전송 설정은 미확인이다. 근거는 구 Git `5166d3f` 및 `acd89e6^`의 `.claude/skills/orchestra/SKILL.md`다.
- **호출 순서.** Claude Code가 Orchestra의 `worktree_create`를 호출하고, 받은 경로와 작업 명세를 Codex에 넘겼다. Codex가 반환한 스레드 ID는 Claude Code가 Orchestra의 `worker_register`에 전달해 작업에 연결했다. 두 서버의 호출 순서와 데이터 전달은 Claude Code의 조정 흐름이 담당했다. 근거는 구 Git `acd89e6^`의 `.claude/commands/orchestra.md`, `.claude/skills/orchestra/SKILL.md`, `orchestra_mcp/server.py`다.

**MCP 측정의 범위.** `acd89e6` 커밋 메시지는 단일 작업의 입력 **810만 토큰**, 한 스레드 내 호출당 **1.4만 → 14만 토큰**, 디스패치 프롬프트 비중 **0.05%**, Spec 약 **1천 토큰**을 기록한다. 근거로 제시된 원인은 당시 Codex 호출이 늘어나는 대화 문맥을 다시 보낸 동작이다. 호출 사이 세션을 어떻게 유지하고 얼마의 대화를 공급자에게 보낼지는 호스트·클라이언트 및 런타임 구현에 달려 있다. 커밋 기록으로 MCP 프로토콜 자체의 필연적 비용, 통제된 방식 간 절감률, 동일 작업의 Harness 대비 속도 개선을 산출할 수 없다. 당시 원시 토큰 로그와 Custom Runtime → Harness의 동일 조건 A/B 결과는 미확인이다.

구 런타임의 별도 Terminal-Bench 2.1 파일럿은 구 Git `19388d4`, `b2a15d4`에 기록되어 있다. 당시 host 검증·최대 5회 수정과 Anthropic 1시간 정적 프롬프트 캐시의 구현 기록은 `b2a15d4`, `3320a63`에서 확인된다. 해당 러너는 구 Git `45fce27`에서 제거됐다. 이 파일럿과 현재 openGym 비교의 점수·토큰은 합산할 수 없다.

과거 코드와 문서 위치는 구 저장소의 `symphonai_api/agent_loop.py`, `symphonai_api/providers/`, `symphonai_api/compaction.py`, `symphonai_host/spec_loop.py`, `symphonai_host/PROTOCOL.md`, `docs/symphonai-api-runtime.md`다. [구 런타임 문서](../../symphonai/docs/symphonai-api-runtime.md) · [현재 번들](../bundle/cordis.patch.yml)

## 10. Benchmark & Evaluation

### 과제와 입력

대상은 openGym의 고정 커밋 `97f0c91925106f505838e22e7cdc9ce49a323deb`에 Fit3 SDK를 고정 입력으로 추가한 작업용 저장소다. 공개 결과는 Chain 1의 4단계 연속 실행이다. Chain 2, 독립 단계 실행, 4개 brief를 합친 combined 실행 경로도 코드에서 확인되며, 해당 방식의 비교 결과는 README 표에 포함되지 않는다. [스냅숏](../eval/tasks/repo/README.md) · [실행 가이드](../eval/run/README.md) · [29t 보고서](../specs/report/29/29t-report.md)

| 단계 | 요청과 주요 검사 대상 | 신규 / 이전 항목 재평가 |
| --- | --- | --- |
| 1. Lift goals | 운동별 중량·횟수·선택 마감일, 워밍업 제외, 달성·최고 세트·기한 초과, 목표 편집 및 Home 카드, 다기기 추가·삭제 보존, 번역·단위 검사 | 9 / 0 |
| 2. Goal suggestions | 최근 28일 중 두 번 이상 한 적격 운동, 프로필의 1RM 공식과 중량 step, 42일 기한, 최대 5개와 즉시 추가, 추천 계산의 비영속성 | 7 / 9 |
| 3. Fit3 routine | 오늘 루틴과 진행 중량을 Latin-1 제한 포맷으로 내보내기, Fit3 빌드·화면·세트 전환·오류 처리, 첫 턴 종료 뒤 rest countdown·skip 변경 | 8 / 16 |
| 4. Fit3 logging | 밴드에서 중량·횟수 조절, append-only 기록과 재시작 후 고유 ID, 루틴 날짜별 History import, 중복 방지·오류 시 프로필 보존 | 8 / 24 |

[1단계](../eval/tasks/chain-1/stage-1/brief.md) · [2단계](../eval/tasks/chain-1/stage-2/brief.md) · [3단계](../eval/tasks/chain-1/stage-3/brief.md) · [중간 변경](../eval/tasks/chain-1/stage-3/change.md) · [4단계](../eval/tasks/chain-1/stage-4/brief.md)

각 arm은 공통 초기 스냅숏과 동일한 단계 brief, 같은 질문 주제별 답변표, 같은 변경 전달 시점 규칙으로 시작한다. 실제 질문·응답 횟수와 내용의 순서는 달라질 수 있다. 2단계부터는 각 arm 자신의 직전 최종 Git 트리와 새로운 실행 home·workspace·세션으로 시작한다. 공통 베이스에서 출발한 누적 개발 비교로 해석해야 한다. 각 단계 진입·완료 트리와 개입 횟수는 `run.json`에 기록하도록 구현되어 있다. [driver.mjs](../eval/run/driver.mjs) · [29r 보고서](../specs/report/29/29r-report.md)

### 비교군과 결과

| 비교군 | 모델과 실행 구성 | 검사 | 완전 통과 단계 | 전체 토큰 | API 정가 추정 | 활성 시간 |
| --- | --- | ---: | ---: | ---: | ---: | ---: |
| SymphonAI mixed | README 기준 Opus Leader + GPT Implementer·Reviewer, medium. 가격표의 mixed 모델은 Claude Opus 5.5와 GPT-6.1-sol이며 역할 상세는 실행 template·로그로 검증해야 한다. | 78/81 | 3/4 | 18.3M | $7.74 | 60분 |
| Claude Code | `claude-opus-5-5`, medium. CLI와 프로젝트 지침 사용. | 75/81 | 2/4 | 43.3M | $20.77 | 56분 |
| Codex | `gpt-6.1-sol`, medium. CLI와 workspace-write 사용. | 81/81 | 4/4 | 12.4M | $2.86 | 56분 |

집계 출처는 README다. 실행 가이드는 Ubuntu 24.04 x86_64, Node 24.9+, pnpm, Git, Python, Playwright Chromium 및 Fit3 툴체인을 명시한다. 정확한 실행 바이너리 버전, 역할별 모델·effort 관측값, 시작·완료 해시, 사용량 수집률은 해당 실행의 `run.json`·세션 로그가 필요하다. 현재 `arms.yaml`의 DeepSeek arm 설정은 위 3군 결과 외 경로다. 관측된 검사 통과 수를 기준으로 이 실행에서는 Codex가 1위였으며, 표에 기록된 비용과 토큰 사용량도 가장 낮았다. [README 결과](../README.md#benchmark) · [arms.yaml](../eval/run/arms.yaml) · [가격표](../eval/run/prices.yaml) · [Ubuntu 실행 구성](../eval/run/README.md)

### 검사 설계와 계측

- 32는 네 단계의 신규 필수 요구 항목 합계다. 49는 이전 단계 항목의 후속 평가 슬롯을 더한 값 `9 + 16 + 24`다. 별도 요구 사항 49개를 뜻하지 않는다. 후속 단계의 회귀 집계용 항목 R2.7·R3.8·R4.8도 각 단계의 신규 항목 목록에 들어가며, 변경 전달 여부에 따른 적용 예외와 스코어러의 회귀 분모 규칙이 있다. 요구 YAML·seed·테스트가 고정 시계, kg/lb, 동기화, 브라우저 접근성 이름, API 프로필 상태, Fit3 헤드리스 빌드·텍스트·탭·파일을 검증한다. 기존 suite는 변경 경로로 골라 진입·완료 트리의 같은 검사를 비교한다. [요구·테스트 디렉터리](../eval/tasks/chain-1) · [숨은 평가 실행기](../eval/tasks/harness/run.mjs) · [suite 선택](../eval/tasks/harness/suites.mjs) · [score.mjs](../eval/run/score.mjs)
- 개발 Check는 에이전트가 볼 수 있는 Spec과 작업 환경에서 수행한다. 평가자는 별도 복사본에서 단계 종료 뒤 숨은 요구 검사와 회귀를 실행한다. reference patch와 평가 테스트는 arm에 전달하지 않도록 별도 사용자·워크스페이스 및 네트워크 격리를 구성한다. 정해진 질문 응답은 사용자 요구 해소를 위한 입력이다. 세 arm의 실제 격리 통과·예외·노출 부재는 해당 `run.json` probe와 이벤트 원장을 확인해야 한다. [평가 가이드](../eval/tasks/harness/README.md) · [격리 설계](../eval/run/README.md#set-up-once) · [29s 보고서](../specs/report/29/29s-report.md)
- `usage.jsonl`을 정가표로 환산하며 입력·출력·cache read/write와 해당 공급자의 cache tier·긴 문맥·피크 조건을 반영한다. Claude Code 자체 보고 비용은 세션 최신 누적값을 별도로 취급한다. `run.json`의 활성 시간은 질문·운영자 대기 및 기록된 provider·네트워크 pause를 제외하고, wall time은 별도로 보존한다. 최종 verdict의 적용 가능한 필수 pass를 집계하고 실패·오류를 분모에 포함한다. blind judge의 완료 주장과 근거 추적 표기는 자동 기능 점수와 별도다. [eval ledger](../eval/plugin/src/index.ts) · [CLI 수집](../eval/run/cli.mjs) · [가격 계산](../eval/run/price.mjs) · [채점](../eval/run/score.mjs) · [judge.mjs](../eval/run/judge.mjs)

### 해석과 미확인

README에서 확인되는 실패 차이는 SymphonAI 3개 검사 미통과·1단계 미완전, Claude Code 6개 검사 미통과·2단계 미완전, Codex 전부 통과다. **확인된 개별 사례는 SymphonAI의 R3.3 누락**이다. Phase 30 감사는 당시 Reviewer가 이 항목을 놓쳤다고 기록한다. R3.3은 오늘 운동 화면과 같은 중량·횟수 및 워밍업 표기를 요구한다. 어느 하위 assertion에서 실패했는지와 나머지 요구 ID는 원시 평가 기록이 필요하다. [Phase 30 감사](../specs/30/30-audit.md) · [R3.3 요구 사항](../eval/tasks/chain-1/stage-3/requirements.yaml) 과거에는 브라우저가 로딩 중인 화면을 검사하는 경우, Fit3 `fopen`의 실패 반환값, Stage 4의 추가 필드를 Stage 3 재평가에 주입하는 문제 등 평가기 수정 기록이 있다. 이를 비교군의 제품 실패 사례로 인용하려면 해당 실행의 최신 assessment와 이전 판정을 대조해야 한다. [29dF14 보고서](../specs/report/29/29dF14-report.md) · Git `e10cf8c`, `c0b9ba2`.

같은 요청 계열에서 세 제품의 관측값은 비교할 수 있다. README의 집계에서 SymphonAI는 Claude Code 대비 약 58% 적은 토큰, 63% 낮은 정가 추정과 더 많은 통과 항목을 보였다. 이 관측은 혼합 모델·도구 정책·시스템 프롬프트·샌드박스·캐시 상태·다르게 누적되는 작업 트리·답변 및 재시도·공급자 변동·검사 수정의 영향을 함께 받는다. 단계당 한 번이므로 재현성, 통계적 우위, 오케스트레이션만의 인과 효과, 실청구 비용 절감, 동일 모델 조건의 모델 효율은 검증 범위 밖이다. 세 arm의 전체 실패 목록과 실제 사용량 커버리지·재평가 이력은 미확인이다. Phase 30 감사는 기존 mixed 실행 4단계에서 자동 Review 10회, Reviewer 호출 약 37회, 실제 지적 1건을 기록했다. 이 관측이 Phase 단위 Review로 줄이는 설계의 직접 근거이며, 변경 후 비용을 다시 측정한 결과는 미확인이다. [Phase 30 감사](../specs/30/30-audit.md) [README 결과](../README.md#benchmark) · [실험 메타데이터와 로그](../eval/run/README.md)

## 11. Technical Challenges

| Problem | Root Cause | Alternatives | Solution | Validation | Remaining Limitations |
| --- | --- | --- | --- | --- | --- |
| MCP 디스패치의 입력 토큰 증가 | 당시 실행이 늘어나는 대화 문맥을 호출마다 다시 전달했다는 기록 | 기존 MCP 디스패치, 압축된 명세로 별도 실행. 다른 MCP 세션 구현 실측은 미확인 | Markdown Spec으로 스코프와 맥락을 전달하는 워크플로로 전환 | 구 Git `acd89e6`의 단일 작업 계측과 삭제 diff | 원시 로그 및 통제 A/B 미확인 |
| 리뷰 실행량과 실질적 발견 건수의 불균형 | 당시 매 작업 라운드 뒤 자동 Review가 실행되어 Reviewer 호출과 Leader 재개가 누적됐다 | 매 라운드 자동 Review, Phase 마지막에 사용자 요구 중심으로 검토 | Phase당 기본 Review 한 번으로 줄이고 필수 수정 확인은 제한된 라운드로 처리 | 이전 실행의 10회 자동 Review·약 37회 호출·실제 지적 1건이 감사에 기록됨 | 변경 전후 정량 비교 미확인. [Phase 30 감사](../specs/30/30-audit.md) · Git `8455da2` |
| 재사용 자식이 Report 없이 종료하면 Leader의 대기가 끝나지 않음 | 기존 자식에게 전달한 메시지를 어느 턴이 처리했는지 추적할 필요가 있었고, 응답이 반환되기 전에 그 턴이 끝나는 순서도 가능했다 | 기존 Board 결과 중심 대기, 전달 메시지와 실제 턴 연결 | `watchDeliveredTurn`으로 턴 종료·실패를 전달과 연결하고 Report 또는 기존 중단 상태를 보존하면서 결과를 기록 | 빠른 정상 종료, 실패 시 대기 종료, 기존 Report 보존을 임시 fixture로 확인 | 실모델·데스크톱 실행 미검증. [30dF](../specs/report/30/30dF-report.md) · Git `e8edf4a` |
| Report 저장 직후 Check 대기가 완료·실패처럼 노출됨 | Report의 존재와 시스템 Check의 종료 시각이 분리됐다 | Check 반환까지 Report 저장을 늦추기, 저장과 진행 상태를 각각 표현 | 먼저 Report를 저장하고 `checks_running`을 panel·Roadmap·`wait_work`에 연결. 중단 시 결과 보존 | typecheck·빌드·패키징 기록 | 당시 panel·abort·restart E2E 미검증. [30rF3](../specs/report/30/30rF3-report.md) · Git `a5eb701` |
| Spec과 최종 Phase에서 동일 검사 반복 | 다른 작업 트리·cwd에 대한 검증 증거를 그대로 재사용할 수 없었다 | 매번 재실행, 명령·tree·cwd가 일치할 때만 재사용 | 임시 Git index로 스냅숏 생성, 검증 중 불변인 tree와 cwd prefix·명령이 맞는 통과만 재사용 | typecheck·빌드·패키징 기록 | Report에서 최종 검증까지 E2E 및 시간 절감량 미검증. [30mF](../specs/report/30/30mF-report.md) · Git `79c3e5c` |
| 후속 작업 문맥이 오래되거나 슬롯 축소 뒤 기존 소유자를 재사용할 수 없음 | 소유자 계보를 지켜야 하지만 유휴 시간·문맥량·현재 슬롯 한도가 달라질 수 있다 | 같은 세션 계속, 부모 자료를 전달해 새 세션 생성 | Leader에게 계속·새로 시작 선택을 요구하고, 한도 밖 후속은 허용 슬롯에 새 배정하거나 대기 | 두 선택, 부적격 슬롯 차단, 큐 재배정과 부모 Spec·Report 전달을 fixture로 확인 | 실제 캐시 적중·비용 개선 미검증. [31b](../specs/report/31/31b-leader-chooses-continue-or-fresh-report.md) · [31dF](../specs/report/31/31dF-above-limit-follow-ups-report.md) |

## 12. Supporting Materials

### 아키텍처 슬라이드용 연결 관계

```mermaid
flowchart LR
    UI["Mac / 웹 UI"] --> H["선택한 실행 호스트의 DeepSeek Harness"]
    A["Android"] --> U["Ubuntu Home · TLS / 모바일 API"]
    U --> H
    H --> L["Leader 세션"]
    L --> P["Leader Plugin · 역할 / 슬롯 / 세션 배정"]
    P <--> B["Board Plugin · Spec / Report / 검증 / 큐"]
    B --> I["Implementer · 독립 세션"]
    B --> R["Reviewer · 독립 세션"]
    I --> G["Git 작업 공간 → Phase 브랜치"]
    R --> G
    B --> S["WorkStore / Roadmap"]
    B --> UI
    H --> M["Provider adapters → LLM APIs"]
```

Mac에서 Ubuntu에 연결할 때는 SSH, Android가 Mac 세션을 볼 때는 Ubuntu를 통한 역방향 릴레이를 별도 화살표로 표시할 수 있다. 세션별 모델 호출은 공통 Harness 실행층을 경유한다. [현재 아키텍처](../README.md#project-structure) · [Home 서버](home-server.md) · [모바일](phone.md)

### 발표에 인용할 자료

| 자료 | 위치와 활용 |
| --- | --- |
| 실제 실행 경로를 검증한 재현 사례 | 31b 보고서의 기존 자식 → 유휴 기준 감지 → 명시적 계속/새로 시작 → 부모 Spec·Report 전달. 31dF 보고서의 한도 축소 → 큐 → 허용 슬롯 배정. 둘 다 컴파일된 실제 플러그인과 메모리 fixture를 사용했다. [31b 보고서](../specs/report/31/31b-leader-chooses-continue-or-fresh-report.md) · [31dF 보고서](../specs/report/31/31dF-above-limit-follow-ups-report.md) |
| 기존 실모델 실행의 예 | 공개 README에 집계된 Chain 1 mixed arm. 3단계 초기 brief → 첫 턴 종료 → rest 요구 변경 → 최종 평가를 스토리보드로 구성할 수 있다. 30차 감사에서 Reviewer가 R3.3을 놓친 사례와 자동 Review 횟수를 함께 인용할 수 있다. 실제 자식의 Spec·Report 내용과 개별 위임 시각은 해당 stage session 원장이 필요하다. [초기 brief](../eval/tasks/chain-1/stage-3/brief.md) · [변경 메시지](../eval/tasks/chain-1/stage-3/change.md) · [결과](../README.md#benchmark) |
| 실제 파일 Spec·Report | 이 프로젝트를 만든 사람과 에이전트의 개발 핸드오프 예시로 31b를, 검증 재사용의 설계와 검증 범위 예시로 30mF를 사용할 수 있다. 앱 실행의 저장 JSON을 보여주려면 격리 데모 또는 공개 가능한 기존 기록에서 S·Report를 확보해야 한다. [31b Spec](../specs/31/31b-leader-chooses-continue-or-fresh.md) · [31b Report](../specs/report/31/31b-leader-chooses-continue-or-fresh-report.md) · [30mF Spec](../specs/30/30mF-skip-repeated-final-checks-scope.md) · [30mF Report](../specs/report/30/30mF-report.md) |
| 화면 | 기존 Agents·Roadmap 이미지를 사용한다. 추가 촬영 대상은 다크 모드의 활성 역할 슬롯과 Spec 상세·실행 중 Check, 완료 Phase의 Report·브랜치·비용이다. 기기 개입 예시로 에뮬레이터의 Plan·승인 화면이 있다. [Agents](images/agent_panel.png) · [Roadmap](images/roadmap.png) · [전체 화면](images/mainpage.png) · [Android Plan](../specs/report/14/14aF-real-plan.png) · [Android 승인](../specs/report/14/14aF-real-approval.png) |
| 원시 로그 위치 | 드라이버 기본은 `eval/results/runs/chain-1/<arm>/stage-<n>/`, 서버 설정 시 `$SYMPHONAI_EVAL_RESULTS/chain-1/<arm>/stage-<n>/`. `run.json`, `messages.jsonl`, `usage.jsonl`, CLI `events.jsonl` 또는 SymphonAI `sessions/`, `assessment/results.json`, `assessment/evidence/`, `cost.json`을 조인한다. 이번 로컬 확인에서는 레퍼런스 검증 산출물이 있는 `eval/results/validate-chain-1/`을 찾았고, 공개 표의 세 arm 원시 로그는 찾지 못했다. [로그 규약](../eval/run/README.md) · [로컬 레퍼런스 검증](../eval/results/validate-chain-1/) |
| 결정과 Git 이력 | 현재 `2bce24f` Harness 번들, `ea79c0f` 시스템 Check, `31f0bb1` 트랙 worktree, `79c3e5c` 검증 재사용, `7ee1301` 역할 도구·Report 저장, `e8edf4a` 대기 복구, `f1a1a7f`·`132746c` 세션 배정, `d7d58f4` 모바일 연동, `638a78b` 공개 결과. 구 저장소 `acd89e6` MCP 제거 및 토큰 기록, `0118dab` Harness 설계 비교. [개발 Roadmap](../specs/ROADMAP.md) · [30차 설계 감사](../specs/30/30-audit.md) |

현재 확인 가능한 발표 범위는 설계와 구현 경로, 명시된 fixture 검증, 공개 벤치마크 집계다. 원시 실행 증거가 필요한 실패 이유·모델 버전·실제 캐시 효과·운영 기기 실증은 미확인으로 남겼다. 개인 기여도는 이 자료에서 산정하지 않았다.
