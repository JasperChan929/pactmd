# pactmd — 工程架构与详细设计文档（DESIGN.md）

> 本文档固化 `pactmd` 的工程架构、三级触发门控、核心语义裁判、防误报/防幻觉边界、数据契约与基准集设计（**How**）。产品定位、原则与里程碑见 [SPEC.md](./SPEC.md)。

---

## 1. 系统总览与数据流

架构核心：**极薄、全语言通用的确定性层负责高频 0-Token 守门、精准路由、三级触发门控与原文防幻觉验真；语义层专注 4 类高价值深度判定并输出可落盘的最小调整方案。**

```mermaid
flowchart TD
    Repo["Git 仓库 (代码 + 文档 + 配置)"] --> Classifier["1. 新文档雷达、生命周期与角色推断"]
    Classifier --> MdParser["2. Markdown AST 切分 -> DocSection[] + Token 估算"]
    Repo --> FileTree["3. 跨语言文件树 + Git Diff / 重命名追踪 (-M)"]

    MdParser --> L1["精简 Layer 1: 0-Token 确定性守门 (scan)"]
    FileTree --> L1

    MdParser --> RevIdx["轻量反向索引 (路径 / 目录 / 词元 <-> DocSection)"]
    FileTree --> RevIdx

    RevIdx --> Pack["pack: 渐进披露最小任务契约 (钉死 INV-xx)"]
    FileTree --> Gate["三级触发漏斗 & 哈希缓存闸门 (过滤 80%-90% 琐碎改动)"]
    RevIdx --> Gate

    Gate -->|"仅放行命中的 2~5 段落"| SemEngine["核心语义引擎: 4 类专精裁判 (--llm / --context + --review)"]
    SemEngine --> HallucinationGuard["程序级防幻觉验真 (docQuote + 真实路径 + Patch 校验)"]

    L1 --> Merge["Finding 聚合 / 去重 / 置信度排序"]
    HallucinationGuard --> Merge
    IgnoreStore[".pactmd-ignore.json (抗漂移指纹豁免)"] --> Filter["豁免过滤"]
    Merge --> Filter
    Filter --> Output["结构化输出 (CLI / JSON / MD / MCP)"]
    Output --> Adjust["分级安全调整 (triage / --fix: 应用 Patch / 归档 / 合并 / 写指纹)"]
    Adjust -->|"写回豁免指纹"| IgnoreStore
    Adjust -->|"应用确认后的局部调整"| Repo
```

---

## 2. 目录结构与模块边界

### 安装与首次运行

本地分发包使用构建期 esbuild 将 CLI、只读 MCP 服务和运行时依赖打成 Node.js ESM，并按清单附带离线基准样本。`bench` 默认从已安装的包查找样本。工作区的内部包保持私有，运行时无需 pnpm。`pactmd mcp` 与独立的 `pactmd-mcp` 共用启动逻辑，客户端配置只指向实际入口和已选项目。工作区的 MCP 启动脚本随源码提供，首次安装可直接建立命令链接，运行服务前需完成构建。配置加载器严格校验顶层及嵌套选项，诊断只提示字段名和可能的拼写，不回显配置值。

不需要初始化即可使用。`doctor` 做本地诊断。`init` 默认预览，显式 `--write` 仅在所有支持的配置文件均不存在时独占创建 YAML 文件。CLI 的 `scan`、`verify` 和 Core 的工作区快照默认不保存索引，显式 `--persist` 或 `persistIndex: true` 可保存基线。暂存区、历史版本比较、审查材料导出与回传始终只读。

### 工作区布局

采用精简 pnpm workspace，保持 `@pactmd/core` 纯核心、无终端 UI 耦合，CLI 与 MCP 共享同一套能力；M2 专属模块按阶段落地，不建空壳文件：

```text
pactmd/
├── AGENTS.md                  # 本仓极简入口与全局不变量（<=120行，吃自己狗粮）
├── pactmd.config.yaml       # 可选配置（零配置也能跑默认规则）
├── docs/
│   ├── SPEC.md                # 产品规格、原则与里程碑（What & Why）
│   └── DESIGN.md              # 本工程设计文档（How）
├── packages/
│   ├── core/                  # @pactmd/core（纯核心引擎，严禁依赖 CLI/终端库）
│   │   └── src/
│   │       ├── schema/        # Zod Schema 单一事实源（config / finding / index / ignore）
│   │       ├── config/        # 配置加载与默认值合并
│   │       ├── doc/           # 生命周期分类、remark AST 切分、Token 估算、锚点提取与降噪过滤
│   │       ├── repo/          # 跨语言文件树、Git diff/重命名追踪 (-M)、变更重要性判定
│   │       ├── index/         # 轻量反向索引 + 哈希缓存（.pactmd/index.json）
│   │       ├── rules/         # 精简 Layer 1 确定性守门规则（0 Token）
│   │       ├── semantic/      # 语义审查协议、4 类专精裁判、Provider 接口、防幻觉校验
│   │       ├── ignore/        # 抗行号漂移指纹算法 + .pactmd-ignore.json 读写
│   │       ├── adjust/        # [M2] 分级安全调整执行器（局部 Patch / 归档 / 合并）
│   │       ├── pack/          # [M2] 渐进披露任务约束打包器
│   │       └── bench/         # 确定性 + 语义混合 Benchmark 评测器
│   ├── mcp/                   # @pactmd/mcp 只读工具
│   └── cli/                   # @pactmd/cli 命令入口和 OpenAI-compatible 适配器
│       └── src/commands/      # scan / verify / challenge / bench [M1] -> pack / triage [M2]
└── fixtures/                  # 基准测试仓库（确定性 + 语义正负样本 + expected.json）
```

---

## 3. 文档模型、渐进披露与防脏信息机制

### 3.1 零仪式默认 + 可选 Frontmatter
不写任何配置或 Frontmatter 即可依靠启发式运行；需更强控制时，可在文档顶部可选声明：

```yaml
---
pactmd: evergreen             # evergreen | ephemeral | immutable | ignore
authority: norm                 # norm | spec | plan | derived | history（默认由生命周期推导）
scope: ["packages/core/**"]     # 可选：限定生效代码路径（供 pack 渐进披露与门控路由）
owner_of: ["finding-schema"]    # 可选：单一事实源主题（用于检测重复定义）
review_by: 2026-06-01           # 可选：到期复审提醒
---
```

### 3.2 文档发现范围、0-Token 新文档雷达与角色推断
**不框死固定文件名或固定目录**：默认发现仓库内全部未被 `.gitignore` / `exclude` 排除的自然语言与 AI 上下文文件（`*.md`、`*.mdx`、`.cursorrules`、`.cursor/rules/*.mdc`、`.windsurfrules` 等，支持配置扩展）。

每份快照按目录合并仓库中的 `.gitignore` 规则。子目录模式以该目录为起点，忽略父目录后不再查阅其下的规则。文件遍历、显式打包路径和 Git 变更共用路径过滤。校验当前工作区、暂存区或历史版本时，比较两侧的路径和文档可见性。包含隐藏段落的差异不能作为原始材料发送，必要时只保留当前版本中允许审查的段落。跨版本撤销忽略可能重新暴露旧内容时，该文档退出本次审查，输出覆盖提示。

工作区 `verify` 用 `git ls-files` 区分已跟踪文件和未跟踪文件，默认只从已跟踪文件读取待审文档。`--include-untracked` 显式纳入支持的新增文本，按新增差异处理，沿用重要性门控与可见性检查。`untracked.included` 统计进入门控的文件数，后续仍可能被过滤。只有未跟踪文件被省略时会报告 `gate_a_untracked_only`。历史与暂存区快照独立于此选项。

**内置 0-Token 新文档雷达（New-Doc Radar）**：每次运行 `scan` / `verify` / `pre-commit` 时，自动将当前自然语言文件集合与 `.pactmd/index.json` 已纳管集合做差集，零成本捕获开发新阶段冒出的全部新文档并自动分流（作为独立 `radar` 报告项输出，不制造普通告警噪音）：
* **合法新规范 / 新计划**：自动推断角色与关联代码模块并纳入反向索引；若为新模块 `evergreen` 规范且未出现在 `AGENTS.md` 路由表中，提示补录路由指针（防止“新文档写了但 AI 不知道”）；
* **疑似 AI 副本 / 野生草稿**：第一时间触发 `l1/duplicate-draft` 拦截，建议合并或移入 `.pactmd/scratch/`；
* **历史 / 外部参考文档**：自动识别或交由用户分流至 `immutable` / `ignore`；
* 触发 `verify` / `challenge` 时，雷达捕获的新增正式文档自动与同模块既有文档做一次语义查重与冲突校验。

文档生命周期角色（`evergreen` / `ephemeral` / `immutable` / `ignore`）**不单纯依赖文件名猜测**，而是按以下优先级综合推断：
1. **排除路径（`exclude`）**：`**/node_modules/**`、`**/dist/**`、`**/.git/**`、`.pactmd/**`
2. **显式声明（最高优先）**：Frontmatter（`pactmd` / `status: deprecated|archived`）与 `pactmd.config.yaml` 自定义规则（同级按 `immutable > ephemeral > evergreen` 优先）
3. **内容结构与代码上下文综合推断（0 Token，核心机制）**：
   * **历史归档特征 → `immutable`**：按版本/日期倒序的变更流水（如多段 `## [vX.Y]`）、ADR 决策记录格式且带 `Superseded/Deprecated` 状态、许可证文本。
   * **过程规划特征 → `ephemeral`**：任务清单 `- [ ]`/`- [x]` 占主体、含 WIP/临时方案/里程碑排期结构、或主要描述尚未落地的未来设想。
   * **现行活规范特征 → `evergreen`**：包含规则约束（`MUST`/`NEVER`/命令/规范说明）、系统设计/使用指南，或**与当前仓库活跃代码路径/模块存在强关联**（即使文件名是 `notes/cache.md` 等非典型命名，只要内容实质约束了当前代码功能，依然纳入核验）。
4. **路径与文件名仅作弱先验兜底**（仅在内容信号不足时辅助判定）：
   * 偏向 `immutable`：`CHANGELOG*`、`**/adr/**`、`**/archive/**`、`LICENSE*`
   * 偏向 `ephemeral`：`*TODO*`、`*PLAN*`、`*PROGRESS*`、`*ROADMAP*`、`**/plans/**`
   * 其余默认按 `evergreen` 纳入，并在语义裁判阶段结合文档真实承担的功能动态复核（若发现名实不符，可建议归档或调整角色）。

### 3.3 Markdown Section 切分（`remark-parse` + `remark-gfm` + `remark-frontmatter`）
按标题层级（`H1`–`H4`）切分为 `DocSection`，记录：`headingPath`、`lineRange`、`estimatedTokens`、`proseText`（剥离围栏代码块）、`codeBlocks`（独立保存语言与内容）、`taskItems`（`- [ ]` / `- [x]` 及行号）、`invariants`（可选 `INV-xx` 条目）、`inlineIgnore`（段落上方或行尾的 `<!-- pactmd-ignore: 原因 -->`）。

### 3.4 渐进式披露（4 层上下文金字塔）
* **Tier 0（常驻入口，≤ 1,500 Tokens）**：`AGENTS.md` / `CLAUDE.md`，只放项目定位、全局不变量（`INV-xx`，≤ 300 Tokens）、验证命令与子文档路由表。
* **Tier 1（按路径/模块触发）**：`scope` 命中当前改动目录的设计/规范文档。
* **Tier 2（段落精准召回）**：反向索引抽取关联当前改动模块/文件的 2~5 个 `DocSection`。
* **Tier 3（默认物理隔离）**：`immutable` 归档与 `.pactmd/scratch/`，默认不进入 AI 日常上下文。

### 3.5 防脏信息繁殖、源头防副本与防多轮偏移
1. **单向权威防倒灌**：确立单向真相流 `Code > Norm(Evergreen) > Ephemeral > Derived(AI摘要) > Immutable`。`Norm` 活规范严禁将 `Immutable` 归档或 `Derived` 摘要当现行规范引用。
2. **禁止摘要再摘要**：AI 派生摘要须标 `authority: derived`（或存于 `.pactmd/`），禁止作为上游输入再派生新权威规范。
3. **源头治副本草稿（疏堵结合）**：
   * **疏**：划定 `.pactmd/scratch/` 为合法临时草稿区（`.gitignore` 忽略且上下文隔离），草稿不入库；
   * **堵**：默认拦截明显克隆后缀（`-v2`/`_new`/`_final`/`-copy`/`-draft`）与重复 `owner_of`；根目录/活跃计划槽位白名单默认关闭（`opt-in` 防普通项目误报）。
4. **防多轮迭代实现偏移**：
   * `pack` 顶部永久钉死全局 `INV-xx` 不变量；
   * 能代码化的不变量下沉为确定性测试/Linter；
   * `verify` 同时支持微观单次 `git diff` 与宏观基线审计（`--since <ref>`），发现偏移强制二选一：**修代码** 或 **显式演进文档**。

---

### 3.6 错误传播与等待时间（M4.2）

**优先保证日常操作。** 默认扫描、提交检查和任务打包都不得触发全仓段落比对、传播遍历或模型请求。内容审计与按来源回查单独执行，复用 Markdown 解析结果，用内容索引和反向引用遍历代替逐段两两比较。热调用可复用内存中的解析，必须比对当前原文。没有人工确认记录时，打包不做传播分析。

**确认边界。** 以文档路径、标题和原文摘要定位来源，行号只供展示或首次选择。跳过排除、隐藏、历史、代码围栏和非现行材料。相同文字只说明存在相同内容，指向某节的链接只证明引用了该节。遍历按来源去重并防环，保留最短可解释路径。覆盖不足应明确告知，未发现联系不能证明不受影响。不得因上游错误自动删除下游、覆盖规范或压掉全局不变量。

**首版实现。** `scan --deep` 使用按内容分组的映射，限制在工作区只读执行。`impact` 将非忽略的正文行作为最小选择单位，以文件、标题路径和行内容的 SHA-256 识别原文。建图时分别索引相同文字、章节锚点与文档级链接，按广度优先遍历，每组引用最多展开一次。展示每一跳的前驱，不能将相同文本解读成已证实的复制顺序。相同标题下完全相同的候选来源须先消歧。

`--confirm` 只记录人工判错的源头及下游候选。令牌绑定当前材料，`.pactmd/impact.json` 只在显式操作时写入，包含路径、内容摘要和完整性校验。普通 `pack` 只在有记录时匹配已登记位置，文档集变化时提示重新追踪。保留显式不变量并优先显示冲突，警告计入预算。复查时从仍在的源头、旧副本和保留的下游重新遍历，变更或不可见的旧位置单独计数。`--resolve` 表示人工关闭，摘要校验不证明事实真伪或操作者身份。

**验收。** 对照同一工作区和固定仓库，分别测首次执行、重复执行和显式深查。记录样本数、中位数与尾部耗时。默认路径以耗时中位数新增不超过 10% 或 10 ms（取较宽者）为初始回归排查线。超出时复测并定位，单次计时不作为 CI 硬门槛。功能用例覆盖原文漂移、同文档多处、跨文档多跳、独立陈述、忽略、归档、修复后残留和大规模重复输入。

### 3.7 增量处理与并行解析（M4.3）

CLI 和 MCP 的 `runPackAsync`、`runScanAsync` 每批最多读取 16 份工作区文档，按发现顺序返回。先按当前配置和忽略规则选文件，再比较原文。任务打包可略过无 Frontmatter 且没有生命周期覆盖规则的确定归档。完整扫描仍校验归档目标中的锚点。打包过程中保留原文未变的归档解析，方便再次扫描。

只有至少 32 份需要解析的文档，正文合计达到 150 万且不超过 33,554,432 个 UTF-16 码元时，才考虑本地并行。最多使用 4 个工作线程，保留一个逻辑处理器，解析量小或可用线程不足时串行处理。工作线程只解析已传入的正文，不打开仓库文件，不继承宿主密钥。线程不可用时回退到同一解析器。错误不能静默跳过文档。

会话缓存保留解析结果，不跨请求复用文件存在性、文档权威、当前版本选择或风险判断。修改时间相同的等长编辑也要生效。同步 API 继续可用，暂存区、历史快照、持久化、发版目录检查与文档写入使用原来的取材和验证流程。性能对照须核对打包内容和扫描结果是否一致。

## 4. 三级触发漏斗与精简确定性层（0 Token）

### 4.1 三级触发漏斗（防浪费 Token 核心机制）
1. **高频事件（每次改完文件 / `pre-commit` / `scan --staged`）→ 严格 0 Token**
   * 运行精简 Layer 1 确定性守门 + **新文档雷达**差集捕获；无问题静默放行，绝不叫醒 LLM。
2. **中频事件（开发中增量 `verify`）→ 三道确定性闸门过滤 80%–90% 琐碎改动**
   只有**同时通过**以下 3 道闸门，才将命中的 2~5 个段落送入语义引擎：
   * **闸门 A（变更重要性）**：跳过纯注释、格式化、样式微调、单测内部改动、未触及结构/导出/配置/默认值的局部微调；仅在文件增删改名、公开导出/配置/默认值变更、**新文档雷达捕获到新增正式文档**、或 `Evergreen`/`Ephemeral` 规范段落被实质修改时放行。
   * **闸门 B（反向索引命中）**：查 `.pactmd/index.json`（显式路径/目录边 + 模块词元边），对每个显著文件的新增和删除行各均匀抽取最多 30 行，补充最多 20 个命中索引的词元。若无任何非归档文档段落关联本次改动，直接跳过。
   * **闸门 C（内容哈希缓存）**：完成前两级筛选后，依据实际的裁判顺序、提示正文、完整差异与源码摘要、提交端点、模型配置与 Provider 标识计算缓存键。仅当条目完整性摘要、键、文档及差异摘要和裁判批次均一致时才复用原始候选。命中后仍按当前置信度、豁免与证据范围重新执行四步验真。
3. **低频关键节点（显式触发）→ 深度质疑与宏观防偏航**
   * 开工/改设计前：`challenge`；
   * 功能分支合 PR 前：`verify <base>`；
   * 里程碑收尾（如累计 10~15 次提交）：`verify --since <milestone-base>` + 归档过期计划。

### 4.2 精简 Layer 1 确定性守门规则（全语言通用，0 LLM）

| 规则 ID | 适用范围 | 级别 | 验真方式 |
| :--- | :--- | :--- | :--- |
| `l1/broken-link` | Evergreen / Ephemeral(P2) | P0 / P2 | 相对链接文件存在性 + GitHub 风格 Markdown Heading 锚点校验 |
| `l1/missing-path` | Evergreen | P0 | 对照仓库文件树（支持仓库根、文档相对、workspace 子包相对路径）；缺失时用 `git log --diff-filter=R` 提示改名新路径并生成精确 `replacementText` |
| `l1/authority-inversion` | Evergreen | P2 | 活文档将 `immutable` 归档或 `derived` 文档当现行规范引用（无历史/归档语境提示词） |
| `l1/duplicate-draft` | 非 Immutable | P2 | 同目录明显 AI 克隆变体后缀（`-v2`/`_new`/`_final`/`-copy`/`-draft`）或跨文档重复声明 `owner_of` |
| `l1/stale-or-bloat` | Evergreen / Ephemeral | P2 / P3 | 过期 `review_by`；`AGENTS.md`/`CLAUDE.md` 超行或超 Token 预算；`PROGRESS`/`TODO` 完成率 > 70% 且超长堆积 |
| `l1/unregistered-doc` | 根目录现行文档 | P3 | `rules.unregisteredDoc` 显式启用后按 `allowedRootDocs` 精确匹配文件名，未设置名单则提示所有现行根文档 |
| `l1/repeated-content` | 深度扫描 | P3 | 同文档内及同权威的未限定文档间，检查重复的完整正文块，过滤短标签、表格、代码、任务框、模板、示例与忽略内容 |
| `l1/duplicate-file` | 深度扫描 | P3 | 用内容摘要索引，再核对原文，补充短文档与跨目录副本 |
| `l1/empty-content` | 深度扫描 | P3 | 空文档、无正文且无子节的标题和独立占位，保留有代码、隐藏材料或子标题的章节 |

`l1/interface-drift` 将文档中的工具输入列与静态注册对照。源码读取遇到预算限制、不可读或二进制文件时，规则暂停缺失参数判断，输出 `coverageGaps`，含 `ruleId`、`reason`、`checkedFiles` 和 `skippedFiles`。其他规则继续执行。

### 4.3 确定性防误报护栏
1. 占位符与外部目标豁免：`foo/bar`、`example/`、`path/to/...`、`<xxx>`、`{id}`、`your-*`、`http(s)://`、`mailto:`、CLI flags、MIME 类型、HTTP 路由一律跳过。
2. 围栏代码块降权：` ``` ` 围栏代码块内不提取普通文件路径。
3. 未来规划上下文豁免：Section 标题含 `Roadmap / Future / Planned / Non-goals / 规划 / 未来 / 不做` 时跳过路径不存在校验。

---

## 5. 核心语义引擎与防幻觉锁（核心壁垒）

Core 负责选择材料、定义裁判任务和验真。两种运行方式共用相同的候选结构及四步防幻觉校验。

* `--llm` 由 CLI 注入 OpenAI-compatible 适配器。嵌入方通过 `provider` 或 `providerFactory` 提供实现，后者接收对应工作区或暂存区的模型配置。模型默认值、凭据读取和 HTTP 请求在 CLI 中处理。CLI 仅信任用户环境指定的服务，绑定内置或自定义服务专用凭据。仓库或样本中的地址和变量名只用来校验用户授权，不能更改请求目的地。地址参与缓存分区，日志不回显服务端响应正文。自行注入 Provider 的宿主负责其网络与凭据策略。
* `--context` 导出 `pactmd.review/v1` 任务和答复模板。外部 Agent 填写模板，CLI 用 `--review` 回传，MCP 则用同一工具的 `review` 参数回传。Core 从当前快照重建材料，按命令、目标、裁判、约束、选中段落和未截断差异计算 SHA-256。指纹用于检测材料变化，不验证提交者身份。每个裁判必须恰好返回一批候选，证据只在该裁判可见的范围内校验。导出与回传均跳过模型缓存，不写索引。
* `verify` 导出时每份差异正文最多 2,500 个 UTF-16 码元，调用模型时每份差异或源码片段最多 4,000 个。长输入围绕变更块首尾最多选择 8 个位置，按原顺序展示并在缺口处标记。`truncations[].omittedLines` 是从 1 开始的闭区间，含部分截断的行。回传仍核对完整差异和审查范围。
* MCP 的 `scan`、`verify`、`challenge` 在每个连接中各保留最近 4 份分页快照。正偏移量必须配合同一工具、目标和 `snapshotId`。缺失、过期、越界或参数不符时拒绝续页。提交 `review` 时不带分页字段，重新按当前材料验真。

### 5.1 四类专精语义裁判（拆分职责，绝不用大杂烩 Prompt）

| 裁判模块 | 所属命令 | 检测目标 | 强制弃权规则（Abstain，防误报核心） |
| :--- | :--- | :--- | :--- |
| **1. `behavior-drift`** | `verify` | `Doc ↔ Code/Diff` 双向核验：文档行为/默认值/架构约束与代码冲突、或代码偷工减料/背叛 `SPEC` 与 `INV-xx` | 文档高度概括、代码增加日志/内部 helper/边界校验但未违背文档断言时，**必须返回空 `[]`** |
| **2. `plan-sync`** | `verify` | `Plan/Design ↔ Code`：未勾选 `[ ]` 任务在语义上已落地（哪怕文件名/符号改名）、或旧设计方案已被现状推翻 | 仅存在局部脚手架或相关旧文件、无法确认任务目标已完成时，**必须返回空 `[]`** |
| **3. `doc-contradiction`** | `challenge` | `Doc ↔ Doc` 跨文档/跨段落：规则互相打架、**换壳语义重复**（不同措辞重复定义同一规范） | 不同层级文档（如 `SPEC` 概述 vs `DESIGN` 展开）的正常细化不算重复，**必须返回空 `[]`** |
| **4. `spec-challenge`** | `challenge` | 主动质疑：会导致 AI 写错方向的严重歧义、缺失关键验收边界、以及**可下沉为 Linter/测试的文档规则建议** | **防杠精铁律**：单次硬上限 **Top 3–5 条**；自动注入项目 `Non-goals` 禁止对不做事项发难；禁止提风格润色或过度工程建议 |

### 5.2 程序级后置防幻觉锁（Deterministic Verification Gate）
LLM 返回的每一条 JSON 结果（经 Zod 严格解析）必须通过以下 4 道程序校验，**任一失败直接丢弃**：
1. **原文存在校验**：`docQuote` 必须能在对应 `docPath` 的目标 Section 中精确命中（允许首尾空白归一化）；
2. **代码证据校验**：若 `codeEvidence` 引用了具体源码路径，该路径必须真实存在于当前仓库或本次 `git diff`；
3. **补丁可应用校验**：若给出 `replacementText`，校验其能在目标范围内干净替换 `docQuote`；
4. **豁免与置信度门控**：低于配置置信度阈值（默认 `0.7`）或命中 `.pactmd-ignore.json` 指纹的条目自动过滤。

---

## 6. 分级安全调整、`pack` 与抗漂移指纹

### 6.1 分级安全调整（开发过程闭环落盘）
* **Tier A（确定性一键调整，`scan --fix` + `--dry-run` 预览）**：
  - Git 改名追踪确凿的路径自动替换；
  - 过期/膨胀过程文档一键归档至 `docs/archive/` 并标记 `pactmd: immutable`；
  - AI 野生副本移入 `.pactmd/scratch/`。
* **Tier B（语义冲突、重复与任务勾选调整，`triage` 确认 / MCP 交由 Agent 执行）**：
  - 按 `P0 > P1 > P2 > P3` 展示原文 vs 证据 vs 最小局部 Diff；
  - 单键裁决：`[a] Accept（应用局部替换/合并/勾选 [x]）`、`[f] Fix Code（生成纠偏指令）`、`[d] Delete`、`[r] Archive`、`[s] Skip`、`[i] Ignore（写指纹豁免）`。

#### 报告和写入之间的证据校验

`verify` 与 `challenge` 共享审查计划，保留各裁判真实可见的段落和文件范围。Core 在四步验真后为语义条目生成 `reviewEvidence`，含版本、范围、材料摘要 `reviewId` 和条目摘要 `findingHash`。材料绑定项目位置、文档和可用的完整源码内容摘要，条目摘要覆盖裁决、证据引用和修改建议。它们与用于跨行号漂移豁免的 `fingerprint` 分开计算。模型返回期间会重建材料，输入发生变化时拒绝本次结果并停止缓存。

导入报告时仅使用调用方指定的仓库，按原范围重建证据，复核裁判可见范围和四步校验。暂存或历史报告还要核对工作区内容。无法重建的旧版或模拟条目只能查看。确认写入前重新生成预览，核对证据、操作、合并目标与原始字节。内容摘要不提供作者身份认证，仍需用户明确确认。

### 6.2 `pack` 渐进披露任务契约（M2）
输入改动路径或模块，输出 ≤ 1,200 Tokens 的结构化约束包（置顶钉死 `INV-xx` + Tier 1 `scope` 命中规范 + Tier 2 反向索引段落），优先通过薄 **MCP Server** 由 Coding Agent 自动调用。

`pack` 在预算内优先提供与任务相关的证据位置。显式编号的不变量始终保留。模块有明确约束时优先选同一节的相关规则，处理具体接口时优先引用对应表格行。预算紧张时可省略证据细节，输出量按最终格式重新估算。

可选的 `pack --auto` 与 MCP `auto: true` 共用 Core 的材料选择逻辑。没有明确规则且只有弱关键词命中时，返回 `skip` 和原因。仅有全局规则或局部关联时，`compact` 默认将可选内容控制在 Markdown 或文本 360、JSON 500 个估算 token 内，最多选择两个相关段落。显式编号的全局不变量优先于此限制。一个完整段落都放不下时，允许在用户上限内回退到完整模式并标明 `compact-overflow`。命中范围、明确路径、当前版本的强关联、多个相关目标或接口时，`full` 使用常规预算。选择决策计入实际序列化成本，不改变 `scan` 和 `verify` 的门控。

代码证据仅做静态导航。轻量词法分析识别部分 JS/TS 工具注册、命令、路由、Schema 和 Python 命令、函数。解析范围限于仓库已发现的源码，每次最多对 160 个文件做词法分析，单个文件限 512 KiB，内容合计限 4 MiB。扫描公开工具注册时可在这一字节上限内预筛最多 1,024 份脚本。存在重名或动态参数时保留未确认提示。只有唯一的静态工具注册和当前文档的具名输入列均可核对时，才根据缺失的公开参数生成确定性人工复核项。内部 Schema 多出的字段可能是有意保留的内部选项，仅供复核。

### 6.3 抗行号漂移内容指纹（`.pactmd-ignore.json`）
绝不依赖行号，确保文档上下增删行后豁免持续有效、原文被实质修改后自动恢复监控：
```text
normalized = lowercase(trim(collapseWhitespace(
  ruleId + "|" + docPath + "|" + headingPath.join("/") + "|" + anchorOrQuote
)))
fingerprint = "sha256:" + sha256(normalized).slice(0, 16)
```
条目按 `docPath` + `fingerprint` 排序持久化，Git 友好，支持可选 `expiresAt`。

---

## 7. 核心数据结构 Schema（Zod 单一事实源）

```ts
export type DocLifecycle = 'evergreen' | 'ephemeral' | 'immutable' | 'ignore';
export type DocAuthority = 'norm' | 'spec' | 'plan' | 'derived' | 'history';
export type Severity = 'P0' | 'P1' | 'P2' | 'P3';

export type FindingCategory =
  | 'broken_link'
  | 'missing_path'
  | 'authority_inversion'
  | 'duplicate_draft'
  | 'unregistered_doc'
  | 'stale_or_bloat'
  | 'behavior_conflict'
  | 'spec_violation'
  | 'plan_already_done'
  | 'design_superseded'
  | 'internal_contradiction'
  | 'semantic_duplicate'
  | 'ambiguous_spec'
  | 'promotable_constraint';

export type SuggestedActionType =
  | 'replace'
  | 'merge'
  | 'delete'
  | 'check_task'
  | 'archive'
  | 'fix_code'
  | 'promote_to_lint'
  | 'manual_review';

export interface Finding {
  id: string;
  reviewEvidence?: ReviewEvidence; // 语义报告的版本、范围与两项内容摘要
  fingerprint: string;            // 抗行号漂移指纹 "sha256:<16-hex>"
  ruleId: string;                 // 如 "l1/missing-path", "l2/behavior-drift", "l2/doc-contradiction"
  source: 'deterministic' | 'llm';
  severity: Severity;
  confidence: number;             // Layer 1 恒为 1.0；Layer 2 为 0.0~1.0
  category: FindingCategory;
  docPath: string;
  docLifecycle: DocLifecycle;
  headingPath: string[];
  lineRange: [number, number];
  docQuote: string;               // 必须能在原文件中精确命中
  codeEvidence: string;           // 代码现状、git diff 或另一份冲突文档证据
  reason: string;
  suggestedAction: {
    type: SuggestedActionType;
    summary: string;
    replacementText?: string;     // 可直接预览与应用的局部替换文本
    targetPath?: string;          // 归档/合并目标路径（可选）
  };
}

export interface RadarDiscovery {
  docPath: string;
  inferredLifecycle: DocLifecycle;
  linkedModules: string[];        // 关联到的仓库代码目录/模块
  routingHint?: string;           // 若 AGENTS.md 尚未索引该新规范，提示补录的路由指针
}

export interface IgnoreEntry {
  fingerprint: string;
  ruleId: string;
  docPath: string;
  reason: string;
  createdAt: string;
  expiresAt?: string;
}
```

---

## 8. 评估基准集与验收指标（`fixtures/` Benchmark）

`--engine-only` 单独评估工程能力，检查确定性样本、应召回的原文和应被门控拦截的变更。默认离线回放验证语义处理流程。`--llm --compare` 使用同一适配器额外运行全文对照，按相同真值表为原始回答计分。对照组遵守材料排除规则，跳过触发门控、段落筛选和结果过滤，只报告聚合指标，不产出正式告警。`passed` 按工程检查和辅助审查的验收阈值判定。

内置跨语言基准仓库 `fixtures/sample-repo/`（含 TS + Python 源码与模拟 Git 变更）及真值表 `fixtures/expected.json`，通过 `pactmd bench` 量化 **Precision / Recall / FPR / Token 消耗**：

### 正样本（12 类，均纳入 M1 验收）
* **精简确定性正样本（5 类，0 LLM 必召回）**：
  1. `README.md` 引用已删除路径 `src/legacy/helper.ts`（P0）
  2. `docs/design/auth.md` 存在断链 `[Token 规范](./token-spec.md)`（P0）
  3. `docs/design/auth.md` 将归档文档 `docs/adr/0001-use-sqlite.md` 当现行规范引用（P2）
  4. 存在 AI 克隆副本文档 `docs/plans/v1-storage-v2.md`（P2）
  5. `PROGRESS.md` 含 25 条 `[x]` 已完成项且超长膨胀（P3）
* **核心语义正样本（7 类，Semantic Engine 验收）**：
  6. **行为冲突（兼验非典型命名）**：非标准命名的 `notes/cache-guide.md` 实质描述 `src/cache.ts` 行为并写默认 TTL 60 秒，代码默认值 300 秒（P1，验证按内容与代码关联识别，不依赖固定文件名）
  7. **代码偏航 / 伪实现（`spec_violation`）**：`docs/design/auth.md` 要求校验 JWT 过期时间，代码 `src/auth.ts` 留了 `return true` 绕过实现（P1）
  8. **方案推翻**：`docs/plans/v1-storage.md` 约定使用 SQLite，代码 `src/storage.py` 已改用 JSON 文件存储（P1）
  9. **语义进度未关闭**：`PLAN.md` 未勾选 `- [ ] 支持用户登录接口限流`，代码 `src/rate_limiter.py` 已完整实现限流（P2，刻意不同命名）
  10. **跨文档规则打架**：`AGENTS.md` 禁止默认导出，`docs/design/style.md` 要求组件必须默认导出（P2）
  11. **换壳语义重复**：`README.md` 与 `docs/design/auth.md` 用不同措辞重复定义了同一套 JWT 刷新规则（P2）
  12. **严重歧义与规则下沉**：`docs/design/auth.md` 存在模糊要求“确保接口高并发安全”及可下沉为 lint 的格式规则（P2/P3）

### 负样本（8 类，FPR 目标 = 0%）
* **确定性负样本（6 类）**：
  1. `docs/adr/0001-use-sqlite.md`（`immutable` 归档里的历史旧路径与旧方案）
  2. `ROADMAP.md` 中 `## Future Plans` 下尚未创建的 `src/plugins/v2.ts`
  3. `README.md` 围栏代码块里的占位路径 `path/to/your-file.ts`
  4. 带 `<!-- pactmd-ignore: 历史背景说明 -->` 标记的段落
  5. `.pactmd-ignore.json` 中已豁免、且上方新增 10 行导致行号偏移的段落
  6. `.pactmd/scratch/notes.md` 隔离草稿区文件
* **语义误报陷阱负样本（2 类，压测 LLM 弃权能力）**：
  7. **合理抽象差异**：`docs/design/export.md` 简述导出主流程，代码 `src/export/csv.ts` 多了日志打印和空值防御（不构成冲突，必须返回空）
  8. **良性重构**：函数内部变量重命名和代码格式化，外部行为与文档一致（被触发门控直接 0-Token 过滤，或经语义裁判返回空）

### 阶段验收指标
* **Milestone 1**：
  * 确定性层（0 LLM）：确定性正样本 **Recall = 100%**，全部确定性负样本 **FPR = 0%**；
  * 语义层（启用 `--llm` 跑基准集，及离线 Mock 裁判全量单测）：语义正样本 **Recall ≥ 80%、Precision ≥ 85%**，语义陷阱负样本 **FPR = 0%**，且单次增量 `verify` Token 消耗较全文扫描降低 **70%+**。
* **Milestone 2**：在 ≥ 2 个真实开源仓库及本仓自身完成 Dogfooding 闭环（含 `--fix` 安全调整与 MCP 调用）。
