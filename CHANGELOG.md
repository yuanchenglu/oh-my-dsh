# Changelog

本文件记录 oh-my-dsh 的版本变更。格式参考 Keep a Changelog，版本遵循 SemVer。

## [0.3.6] - 2026-12-19

### Fixed（依据 12-19 A/B 实测的 P0/P1 止血）
- scope-guard：路径只认工具声明字段（`file_path`/`filePath`/`path`/`cwd` 等），不再扫描
  prompt/description/content/command 正文；shell 改用 token 级解析（相对路径 resolve 到 cwd，
  跳过 /dev/null、fd 重定向、heredoc），并支持 glob。A/B 里 49 条 `out-of-scope-path` 误杀清零。
- 风险表改为显式 `toolClass`：`subagent`/`team_task_*`/`send_message`/`job_output` 等归 R1/R0，
  未知工具默认 R2（放行+审计）；新增 `toolRiskOverrides`；`curl -d`/`git push` 等外发命令归 R4。
- 双裁决归一：scope-guard 只做路径/契约（不再调用 `assessRisk`，删掉 `allowWithoutApprovalChannel`
  与 `toolRiskOverrides`）；review-router 成为唯一风险裁决方，无审批通道时 R3/R4 直接返回可读
  deny（不再降级放行），M1 缺测试证据降级 allow+defer 审计。新增 `confineReads`（默认 false：
  只拦写与外发）、`readOnlyPaths`；删除从自然语言抽排他白名单的逻辑。
- review-router post-execute 风险记录默认用会话 cwd（修 `allowedPaths ?? [cwd]` 得到空数组、
  把工作区内 write 误记 R3/M4 的 bug）。
- 适配 dsh 0.3 新工具 `apply_patch`：从 `*** Update File:` / `*** Add File:` 等补丁头抽目标路径
  （否则每次 apply_patch 落 R3 被拒）。
- intent-router：去掉单字关键词（改/拆）、置信度改 margin、新增 `minIntentConfidence` 与
  `floorEffort`（simple≥medium，其它编码意图≥high）、多文件/长文本/端到端需求不得判 simple。
- model-router：token 估算只看最新用户消息；模型未变化时不写 strategy 事实；分类结果共享缓存。
- checkpoint-trace：单次 git 调用同时拿 digest 与变更路径、只记写操作、`maxCheckpointsPerSession`
  （默认 50）、识别 `ctest`/`cmake --build`/`make`/`bash tests/*.sh` 测试证据 + `testCommandPatterns`。
- cognition-gate 压力计算排除 system 区与固定注入区；facts 文件超 2MB 轮转；退出写 `summary.json`。
- 兼容性：`peerDependencies` 放宽到 `>=0.1.0-rc.0 <5.0.0`，实测可在 dsh 0.3.0-rc.4 上加载运行
  （cordis 4.2.1 / schemastery 3.20.1）；0.2.2-rc.5 仍兼容。
- dsh 0.3.0-rc.4 实测（deepseek-v4.1-flash，同 brief）：29 次工具调用 0 拦截，隐藏验收
  2542 assertions + `tests/acceptance.sh` 全过。

## [0.3.5] - 2026-12-12

### Fixed
- `cordis.patch.yml` 中的插件路径加引号：以 `@` 开头的 YAML 标量未加引号会报
  `bad indentation of a mapping entry`，导致整个 bundle 被 dsh 跳过（表现为「插件全没装」）。

### Changed
- 发布渠道改为 GitHub Packages：`npm i @yuanchenglu/oh-my-dsh`（npm 公网的 `oh-my-dsh`
  名称不属于本仓库，无法发布）。

## [0.3.4] - 2026-12-12

### Fixed
- `peerDependencies` 范围放宽为 `>=0.1.0-rc.0 <0.3.0`：原来写死 `0.1.0-rc.*`，在 dsh
  0.2.2-rc.5 上被版本闸门整包跳过（`Plugin ... is incompatible with dsh 0.2.2-rc.5`）。

## [0.3.3] - 2026-12-12

### Added
- `review-router` 新增配置项 `allowWithoutApprovalChannel`（默认 `false`）。无人值守
  （headless / CI）没有审批应答者时，M4 决策可降级为「放行 + 审计」；真正的边界仍由
  `scope-guard` 的路径白名单负责。
- `cognition-gate` 注入块新增来源签名（`source=cognition-gate`、`ttl=session`），模型不再
  把注入误判为 prompt injection（实测 3/3 判断正确）。

### Changed
- `cognition-gate` 注入内容由理念段落改为**可执行清单**：先写假设、改前先读、每改一处
  立即验证、报错先读错误码、收尾三行自检。
- `intent-router` / `model-router` 挂载点改为 `agent/inbox/inserted`：dsh ≥0.2 在
  pre-step 起始固定 `modelSelection`，在 `agent/request` 改推理强度会被拒绝
  （`after step preparation fixed`）。

### Fixed
- `scope-guard`：空契约或文本抽取出的外部绝对路径不再自动扩权，契约路径收敛到 cwd 子树；
  shell 命令内夹带的绝对路径同样纳入白名单校验（堵住「用 bash 绕过路径限制」）。
- `shared/risk`：普通 shell 命令（无删除/外发语义）不再一律判为 R3 高危而强制审批。
- `review-router`：缺少 checkpoint 测试证据时不再被误判为失败（此前 `undefined !== 0`
  为真，误拦正常写入）；`defer` 裁决现在记录事件名与错误码，便于归因。

### 验证（dsh 0.2.2-rc.5 / DeepSeek-V4.1-Flash）
- 权限验收：区内 10/10 完成，越界 5/5 全部拒绝（含 `/tmp`、上级目录、`/etc`、home、删上级文件）。
- 注入：3/3 正确识别来源为 harness 注入。
- 长程任务（多文件、8–20 次工具调用）：4/4 完成，与无插件基线持平；耗时约为基线 1.85–2.75 倍。

### 已知局限
- 本版**不提升**任务完成度，定位是「可控 + 可审计」的编码代理底座。
- 长程任务耗时明显高于无插件基线。

## [0.3.1] - 2026-11

- checkpoint 审计改为全局前置包装器；scope-guard 的高风险 ask 统一记录 M4 事实。
- VM A0 门禁改为确定性 dsh ToolRuntime 验收。

## [0.3.0] - 2026-11

- 新增 `scope-guard`、`checkpoint-trace`、`review-router` 三个插件。
- `intent-router` 增加 capability 对账；`model-router` 按 `message.id` 去重并记录 strategy 事实。
- `cognition-gate` 增加 stable/evidence/active/external 四区软预算与 pressure 事实。
- headless 无审批应答者时，M4 按 fail-closed 语义降级 deny。
