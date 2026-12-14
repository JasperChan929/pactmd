# pactmd

在本地检查项目文档、AI 编程规则与代码的偏差，按当前任务提取约束。适用于已经有 Markdown 文档或 Agent 规则的仓库，无需迁移文档或配置模型。

## 快速开始

需要 Node.js 22 或更高版本。拿到本地安装包后，在安装包所在目录执行以下命令。当前版本通过本地文件分发，无需访问 npm 仓库。

```sh
npm install --global --offline --ignore-scripts ./pactmd-0.1.0.tgz
pactmd --version
```

进入要检查的项目，先确认环境，再执行只读扫描。暂存区检查和历史比较需要 Git，普通扫描和指定路径的打包无需 Git。

```sh
pactmd doctor
pactmd scan
pactmd pack src --auto
```

将 `src` 换成你的文件或目录。也可以在命令后添加 `--cwd <项目根目录>`。Windows PowerShell 如果限制脚本入口，可以用 `npm.cmd` 和 `pactmd.cmd`。

## 初始化和诊断

配置是可选的。`init` 只预览，`init --write` 才在目标目录创建 `pactmd.config.yaml`。已有 YAML、YML 或 JSON 配置时会保留原文件。它不会改写文档、安装提交钩子或修改 Agent 设置。

```sh
pactmd init
pactmd init --write
pactmd doctor --format json
```

`doctor` 检查 Node.js、Git、配置文件、文档发现、忽略规则和本地索引。JSON 的 `checks` 记录每项结果。出现错误时退出码为 1。没有 Git 仓库、没有文档或尚未创建索引时会说明影响。配置中出现未知选项时会报错并尽可能提示正确拼写。例如，应将 `packMaxToken` 改为 `packMaxTokens`。

<!-- source-only:start -->
## 从源码构建

从源码构建请使用 Node.js 22.13 或更高版本。仓库通过 `packageManager` 指定 pnpm 11.24.0。在仓库根目录依次执行下列命令。开发时可以将下文命令开头的 `pactmd` 换成 `pnpm pactmd`。

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm pactmd doctor
pnpm test
pnpm package:local
pnpm test:package
pnpm bench:governance . packages/core/src/pipeline.ts 7
```

`bench:governance` 分别测量任务打包、日常扫描和显式深查的首次调用与重复调用耗时。参数依次为项目目录、任务路径和重复次数。计时覆盖 Core 调用，不含每次启动 CLI 的时间。

`package:local` 生成 `dist` 目录中的本地安装包和 SHA-256 校验文件。`test:package` 在临时目录离线安装成品，检查两个命令入口、内置样本、只读行为和 MCP 通信。
<!-- source-only:end -->

## 开发时怎么用

**开工前**，用 `pack` 提取全局不变量、模块约束和关联段落。可传入多个仓库相对路径，省略路径和符号时使用 Git 变更，没有变更时仅返回全局不变量。默认预算为 1,200 个估算 tokens，全局不变量超限时会保留原文并提示。打包不会核验每条陈述是否仍然成立。

```sh
pactmd pack src tests --max-tokens 900 --format json
```

**审查改动时**，把 `--context` 的输出交给当前 Coding Agent。`verify` 根据改动筛选段落并报告跳过原因，`challenge` 适合检查设计矛盾、重复和严重歧义。导出审稿材料本身不代表语义审查通过。

```sh
pactmd verify --context --format md
pactmd verify --include-untracked --context --format json
pactmd challenge README.md --context --format md
```

**回传 Agent 判断时**，用 `--format json` 读取 `contextBundle.reviewPrompt` 和 `contextBundle.responseTemplate`。让 Agent 在模板的各个 `batches[].rawFindings` 数组里填写候选问题，保留全部裁判及原有的 `reviewId`。没有发现时保留空数组。审查包、模型调用和回传三种模式互斥。

```sh
pactmd challenge README.md --context --format json
# 只把填写后的模板对象作为 JSON 输入到下列命令的标准输入
pactmd challenge README.md --review - --format json
```

`verify` 同样接受 `--review <file>` 或 `--review -`。两次调用要使用同一目标和 Git 范围。门控跳过时没有可填写的模板。材料已变化时重新导出。输出的 `findings` 是通过本地校验的问题，`rejections` 列出被拒绝的候选及原因。空数组只代表本次没有通过校验的候选。

**复核已保存的报告**　`verify` 和 `challenge` 的语义结果会在每个条目附上 `reviewEvidence`。保留该字段，将完整报告或其中的 `findings` 数组交给 `triage --from <file>`。使用 `--dry-run` 可以先查看复核结果。重新核对只读本地文件，不会调用模型。

| JSON 字段 | 含义 |
| --- | --- |
| `findings` | 当前仍通过校验的条目。可用操作由问题类型决定。 |
| `readOnly` | 能定位原文，但没有可重建证据的旧版或模拟报告。需重新审查才能应用。 |
| `rejected` | 已过期、已忽略、内容不一致或无法验证的条目数。 |

报告与当前项目位置和审查范围绑定。暂存区或历史报告还需与当前工作区的相关文件一致。在等待模型或确认写入期间，如果相关证据改变，重新审查后再处理。摘要用于检测变化，不能验证报告作者身份。

**保存基线**　旧缓存缺少完整性摘要时自动失效。`scan` 和 `verify` 默认只读，可以读取之前保存的基线。需要跟踪新文档时，首次执行 `pactmd scan --persist`，后续普通扫描只比较，确认后再次加 `--persist` 更新基线。`verify --persist` 也可保存索引和模型审查缓存。建议将 `.pactmd/` 加入项目忽略规则。已有的 `--no-persist` 仍然可用。比较历史版本或暂存区时，不会改写工作区基线。

## 审查范围与模型授权

`--context` 和 `--review` 均不写索引、不调用模型。`verify` 使用选定范围内的忽略规则。默认比较 HEAD 和工作区的已跟踪变更（首次提交前以空树为基线），`--staged` 比较暂存区，指定基线时以提交版本为准。仓库根目录和子目录中的 `.gitignore` 都生效。只有一个文件在差异两侧都允许审查时，才会提供其原始文档差异。删除、改名或取消忽略时，工具会根据需要省略原始差异或整份文档。看到 `Partial review` 时请在本地检查未覆盖部分。

工作区 `verify` 默认仅统计未跟踪文件。若要审查新增的源码或文档，导出和回传时都加 `--include-untracked`，MCP 对应 `includeUntracked: true`。此选项不能和暂存区或历史比较一起使用。仅纳入支持的文本类型，单文件最多 512 KiB，合计最多 4 MiB。忽略项、隐藏路径、部分敏感文件名和二进制文件会跳过。启用前请自行确认内容可以分享。JSON 中的 `untracked` 记录范围内的总数、纳入数和省略数。

长差异和源码只展示部分片段。`truncations` 标出每个文件省略的行，`diff` 行号从该文件的差异首行开始，`source` 行号从源码首行开始。部分省略的行也会列入。

只有显式选择 `--llm` 才会把可见的文档、差异或代码片段发送给模型服务。先在自己控制的运行环境中设置服务和凭据，不要将凭据写入项目文件。

| 用途 | 用户环境中的地址 | 使用的凭据变量 |
| --- | --- | --- |
| 内置服务 | 不设置 `PACTMD_LLM_BASE_URL`，默认使用 `https://api.openai.com/v1` | `PACTMD_API_KEY` |
| 自定义服务 | 设置 `PACTMD_LLM_BASE_URL` 为完整 API 根地址，包含所需路径 | `PACTMD_LLM_API_KEY` |

**旧配置迁移**　CLI 不再自动读取 `OPENAI_API_KEY`。自定义服务需要独立凭据。建议从项目配置中移除 `llm.baseUrl` 和 `llm.apiKeyEnv`。如保留，它们必须和用户环境中的授权一致。仅支持 HTTPS 及本机回环地址的 HTTP，禁止自动跟随重定向。`doctor` 可提示配置冲突，不读取密钥或测试连通性。模型基准使用同一套授权规则。

## 检查与修复

先预览。扫描发现 P0 时退出码为 1，预览也遵循这条规则。

```sh
pactmd scan --dry-run
pactmd triage --dry-run
```

检查已解包的发布目录时，可运行 `pactmd scan --artifact release`。只检查该目录内的文档链接，不会借用源码目录里的文件，也不会写入索引或应用修复。将 `release` 替换为实际的仓库内目录。

普通扫描还会提示已完成的下一任务、目录树与工作区包清单的依赖差异，以及命令概览与 CLI 帮助文本之间的覆盖差异。命令清单提示属于 P3，便于人工判断是否需要补充。检查过程只读取清单和源码，不执行目标项目的命令。

- `scan --fix` 会写入工作区，自动修复范围限于有明确 Git 改名依据的引用。修复后重新扫描。`--dry-run` 优先，`--staged` 禁止应用修改。
- `triage` 逐条显示证据和操作预览。在交互式终端输入 `yes` 才执行当前修改。非交互模式、JSON 和 Markdown 输出均只读。`--from <file>` 可读取 scan、verify 或 challenge 的 JSON 结果，并在当前仓库重新验真。
- 归档只抽取可独立分离的已完成清单项，或将确认的草稿移入隔离区。合并重复规则时需指定保留的权威文档，原引用处会改成链接。修代码选项只生成指令。
- `pre-commit` 检查 Git 暂存区，不写文件、不调用模型、不自动暂存。默认 P0 阻断，`--fail-on P2` 可收紧阈值。需要时从项目现有的提交钩子调用此命令，安装依赖不会改动钩子。

## 清理重复内容与追踪错误传播

日常继续用 `scan`、`pack --auto` 和 `pre-commit`。它们不会自行执行以下两项全仓分析。持续开发时，保持同一 MCP 连接可以复用未变更文档的解析结果。工具仍会核对原文，包括时间戳相同的修改。大项目首次打包和只读扫描可自动并行解析，最多使用 4 个本地工作线程，无需启动后台服务。在交互终端使用文本输出时，读取较久会显示文档处理进度。

```sh
pactmd scan --deep
pactmd impact README.md --line 12
```

`scan --deep` 额外检查重复正文、跨目录副本、空白文档、空叶子章节和单独成段的占位文字。它只给复核建议，适合整理文档或准备发布时运行。MCP 传入 `pactmd_scan` 的 `deep: true` 可做同样检查。若项目需要约束根目录文档，在配置的 `rules` 下设置 `unregisteredDoc: true`，并用 `allowedRootDocs` 逐一列出允许的根目录文件名。此白名单在普通扫描也生效。

确认一条规则可能有错时，将示例中的文件和行号换成实际原文位置。

1. `impact` 先预览该行和关联位置。它沿显式 Markdown 链接和相同文字查找同一文件的后文及其他文档。链接可能只是导航，文字相同也可能源自独立测量。请核实实际依据。
2. 确认这行确实错误后，在同一条命令末尾加 `--confirm` 和预览返回的令牌。若有多处错误，逐条确认。CLI 和 MCP 的 `pack` 会排除已确认的普通错误行。显式不变量保留并提示冲突。下游内容保留并标为待复核，JSON 中查看 `riskWarnings`。
3. 修改源头后执行 `pactmd impact`，复查仍在引用或保留旧说法的内容，以及已变化的位置。人工核对完成后用 `pactmd impact --resolve` 加本次返回的令牌关闭对应记录。原文变化会使旧令牌失效。

只有 `--confirm` 和 `--resolve` 会更新本地 `.pactmd/impact.json`，其中保存路径和摘要。不要把此目录提交到仓库。以上操作不会改写文档。`verify` 与 `challenge` 仍保留原文供审查。没有明确链接的改写、隐含推导和代码执行关系不在本次追踪范围内。

## 按任务决定是否添加上下文

`pack --auto` 在本地筛选材料，并给出本次选择的原因。省略 `--auto` 时沿用普通打包。已知只需改动单个函数、所需信息已齐全时，可以直接阅读源码。如果不确定是否还有专门约束，可先查询自动模式。

```sh
pactmd pack src --auto --format json
```

| `decision.mode` | 建议用法 |
| --- | --- |
| `skip` | 只返回跳过原因，调用方可省略上下文注入。没有识别到明确依据时，仍需自行查阅。 |
| `compact` | 保留全局规则和少量相关段落，适合局部改动。 |
| `full` | 在原预算内优先提供匹配的范围约束、明确引用或接口证据，适合涉及跨模块契约的任务。 |

MCP 客户端在 `pactmd_pack` 中传入 `auto: true` 可取得相同决策。`skip` 仍需读取本地项目，不调用模型。所有模式都保留显式编号的全局不变量。需要补查时，指定 `--symbol`、调整路径或使用普通 `pack`。

## 查找公开接口的证据

遇到外部接口与内部实现可能不一致的情况，可用 `--symbol` 指定工具名、命令名、路由路径、函数名或 Schema 名。MCP 的 `pactmd_pack` 支持同名参数 `symbol`。

```sh
pactmd pack src --symbol exportData --format md
pactmd pack src --symbol load_queue --format json
```

对常见入口文件，`pack` 会自动选择一个接口，优先展示有文档参数差异的条目。JSON 的 `evidence.refs` 给出源码位置及可确认的声明，`warnings` 列出未找到的环节或差异。工具只读取源码，不能据此认定测试已执行。指定符号但不传路径时搜索整个仓库，建议优先提供目标路径。

`scan` 对照 Markdown 表中明确标注的输入参数列和可静态识别的 MCP 工具注册。文档有而注册未声明的参数会产生 `l1/interface-drift` 人工复核提示。动态参数、重名注册等情况需检查源码。出现 `Partial scan` 时，请查看 JSON 的 `coverageGaps`，其中列出受影响的规则、已检查与跳过的文件数。只读检查不会调用工具或修改接口。

## 约束来源

`pack` 优先保留显式编号的 `INV-xx`，并从入口文档和全局规则段落中提取有明确禁止或必须措辞的原文。JSON 中的 `rule:` 标识来自内容哈希，属于启发式提取，按任务相关性和剩余预算选择。会话交接日志及已标明不进入当前上下文的远期草案不参与日常召回。

同一目录有多版设计时，`scan --format json` 在 `versionGroups` 中列出同名版本。例如，根目录 README 用“当前设计”明确链接到 `design-v1.2.md`，同目录的 `design-v1.1.md` 仍会检查断链，但默认不再提供任务指令。入口未指定版本或指向多个版本时，`current` 留空。`priorityReview` 列出阶段优先级变化的原文和行号，供人工复核。

`referenceDocs` 统计按来源标记或镜像目录结构识别的外部资料，`referenceCopies` 统计其中内容相同的额外副本。常规扫描跳过这些资料，发布目录检查仍会验证随包附带的链接。可用 `pactmd.config.yaml` 的 `lifecycleRules` 明确纳入需要管理的文件。普通笔记在同目录出现足够长的相同正文时，只提示人工复核。

## 给 Coding Agent 使用

在目标项目目录选择对应命令，或用 `--cwd` 指定其他项目。将输出合并到客户端的 MCP 配置，保留已有的其他服务器。Codex 使用 TOML，Claude 和 Cursor 使用 JSON。命令只打印片段，不会修改客户端。

```sh
pactmd mcp --print-config codex
pactmd mcp --print-config claude
pactmd mcp --print-config cursor
```

配置使用本机 Node.js 和入口文件的绝对路径。移动项目、更换 Node.js 或改变安装位置后，应重新生成。连接后可让 Agent 调用 `pactmd_scan` 检查当前项目，再用 `pactmd_pack` 为具体任务获取规则。直接执行 `pactmd mcp` 或 `pactmd-mcp` 会启动服务并等待客户端消息。

MCP 服务通过 stdio 提供只读的 `pactmd_pack`、`pactmd_scan`、`pactmd_verify` 和 `pactmd_challenge`。扫描可用 `dryRun` 查看建议修改。后两个工具返回供调用方判断的审稿材料。

读取长结果时，首次请求省略分页标识。续页须保持连接和目标参数不变，携带首页的 `snapshotId`，将上页的 `nextOffset` 作为 `offset`，直到 `nextOffset` 为 `null`。若快照过期，请丢弃已读页面，从首页重新获取。读完所有页后，把填好的 `responseTemplate` 作为 `review` 传回原工具，保留目标参数并省略全部分页参数，包括 `snapshotId`。

## 验证与设计

以下基准默认使用安装包自带的样本，任意目录均可运行。用 `--fixtures <dir>` 指定自己的样本集。

| 命令 | 衡量内容 |
| --- | --- |
| `pactmd bench --engine-only` | 本地确定性规则、目标原文召回、门控与文档筛选量，无需模型或回放文件 |
| `pactmd bench` | 加入离线语义回放，验证流程与验真逻辑 |
| `pactmd bench --llm` | 使用配置的模型实测辅助审查效果 |
| `pactmd bench --llm --compare --model <name>` | 额外运行同一模型的全文对照，比较准确率、召回率、误报率、调用次数、耗时与用量 |

`--compare` 会额外发送允许审查的全文样本并产生调用费用。更换 `--model` 可复用同一套样本。对照组按原始候选计分，辅助组按验真后的结果计分。两者差异包含门控、材料选择与验真的共同作用。离线回放分数不能衡量真实模型能力，估算输入量也不能直接换算为账单。

对已有的本地仓库重复运行只读扫描，可用下面的命令。每个目录独立计时，第一次为冷启动，后续扫描复用内存中的 Markdown 解析结果。每轮仍会读取文件并重新判断生命周期和路径是否存在。

```sh
pactmd bench --repos ../project-a ../project-b --repeat 3 --format json
```

`stable` 检查各轮文档数、告警指纹与级别是否一致。只有干净的 Git 仓库根目录且提交与 `fixtures/ecosystem.json` 中的版本一致时才会核对人工标注。`cases` 为空表示本次没有可用标注。告警总数不能直接换算成误报率。

<!-- source-only:start -->
[产品规格](./docs/SPEC.md) · [工程设计](./docs/DESIGN.md) · [仓库开发约束](./AGENTS.md)
<!-- source-only:end -->

## 许可

pactmd 采用 [MIT 许可证](./LICENSE)，署名为 pactmd contributors。发行包中各第三方组件保留原有许可，完整声明随安装包附在 `THIRD-PARTY-NOTICES.txt` 中。
