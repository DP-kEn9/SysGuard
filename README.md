# SysGuard

面向计算机系统的安全运营研发平台。V2 采用 Python、FastAPI、SQLite、React 和 TypeScript，原 Node.js 实验保留在 `prototype/`。世界模型和元智能体分别读取受保护系统的观测。元智能体能独立检测异常，也能复核预测链，合并证据后向 SIEM 和 CMS 提交研判。

[技术方案](./docs/技术文档.md) · [V2 运行与实现边界](./docs/V2.md) · [合成遥测](./examples/telemetry.json) · [Python 测试](./tests/test_sysguard.py)

![三层安全运营架构与系统外红蓝评测](./docs/智能安全运营框架_配图/智能安全运营系统三层执行架构总图_双路接入.png)

## V2 本地运行

使用 Python 3.12 和 Node.js 24，在仓库根目录执行。推荐先激活独立 Python 虚拟环境。

```sh
python -m pip install -r requirements.txt
npm --prefix frontend ci --ignore-scripts
npm --prefix frontend run build
python sysguard.py demo
python sysguard.py serve
```

在 [本机工作台](http://127.0.0.1:8765) 使用首次初始化时打印的随机账号口令登录。演示完全离线。重启直接运行 `serve`，无需重复创建演示用户。数据库默认在 `var/sysguard.sqlite`。

在已通过 ChatGPT 登录 Codex CLI 的主机上，可用下面的命令对合成样例启用订阅复核。此操作将向模型发送所选活动记录，消耗当前登录账号的额度。

```sh
python sysguard.py scan examples/telemetry.json --provider codex
python -m unittest discover -s tests -v
```

不需要模型时给 `scan` 加 `--provider offline`。订阅不可用时保留待核记录。按量计费的 API 需要显式指定 `--provider api`、模型名和环境变量。详见 [V2 指南](./docs/V2.md)。

## 原型对照实验（Node.js）

使用 Node.js 22 或更新版本，无需安装第三方依赖。以下命令均在仓库根目录执行。

```sh
node --test
node prototype/cli.mjs console examples/telemetry.json
```

打开终端打印的本机地址。在 SIEM 选择 `app-01`，点击“转为案件”，按页面提示完成分派、审批、模拟执行、独立复测和结案。切换回 SIEM 可以查看研判修订。按 Ctrl+C 停止服务。

控制台只监听本机。内置合成样例允许演示操作，其他输入只读。案件、授权、回执和复测都在本地内存中模拟，服务重启后清空。演示不会更改主机、网络或线上安全策略。

### 原型命令行分析

```sh
node prototype/cli.mjs monitor examples/telemetry.json
node prototype/cli.mjs monitor examples/telemetry.json --direct
node prototype/cli.mjs monitor examples/telemetry.json --prediction
```

默认运行两条路径。样例中，`app-01` 的文件读取和外发流量合并为一条研判，传输内容仍待核实。`edge-03` 的连续认证失败仅由独立检测发现。`db-02` 的敏感文件读取可单独形成条件预测。`--direct` 完全跳过快照与预测，`--prediction` 仅复核预测线索。输出包含观测、快照、线索、研判和案件列表。命令行扫描本身不会立案。

默认使用可追溯的本地规则。可显式加 `--model` 并配置环境变量 `META_MODEL_ENDPOINT`、`META_MODEL_NAME` 和可选的 `META_MODEL_KEY`，调用兼容 Chat Completions 的服务。启用后会向所配端点发送选定活动的观测与预测，请仅使用获准外发的数据。模型仅提供候选解释，超时、异常或无效引用会转为待核。

### 输入约定

从 [telemetry.json](./examples/telemetry.json) 复制一份，再替换为经授权、标准化的记录。时间字段采用同一时钟下的非负整数毫秒，样例使用相对时间。

| 字段 | 含义 |
| --- | --- |
| `scope` | 租户、主机白名单、事件时间闭区间 `start` 和 `end` |
| `predictionCutoff` / `cutoff` | 预测与研判各自可使用的最晚接收时刻 |
| `records` | 原始事件，包含租户内唯一的 `id`、`tenant`、`host`、`source`、`type`、发生时间 `at`、接收时间 `received` 和布尔值 `readable` |
| `account` / `request` / `session` | 在租户、主机及账号内优先依据请求关联，其次使用会话。两者均缺失时按单条事件处理 |
| `changes` | 可信变更记录，按租户、主机和事件标识核对操作时刻是否在授权有效期内，支持 `revokedAt`。只用于历史研判 |
| `limit` | 单条外发流量记录的字节阈值，默认 1 MiB |

输入文件模拟可信采集与授权适配器。生产接入时，访问边界、时间、身份、记录来源和授权须由可信服务提供。日志正文不能定义这些字段。记录中可用的来源包括 `host`、`identity`、`audit`、`network`、`alert`、`asset` 与 `probe`。

### 原型代码与方案对应关系

| 章节 | 实现 |
| --- | --- |
| 2.2 威胁预测 | [系统观测与快照](./prototype/telemetry.mjs) 维护有时间和证据依据的实体关系，分别保存实际状态和条件分支。[原任务世界模型](./prototype/world.mjs) 保留工具调用与动作推演 |
| 2.3 风险判定与归因 | [第二层](./prototype/assessment.mjs) 识别认证、服务、权限、外发流量和原生告警线索，回查预测依据、授权和冲突。[运行入口](./prototype/operations.mjs) 提供增量接收、扫描、复测回流和报告 |
| 2.4 安全运营界面 | [控制台](./prototype/console.html) 支持检索和调查。[案件账本](./prototype/cases.mjs) 校验修订号、审批范围、有效期、撤销和重复执行。回执与独立环境复测分开记录 |
| 2.5 红蓝评测 | [评测矩阵](./prototype/redblue-game.mjs) 和[版本注册表](./prototype/redblue.mjs) 支持离线交叉评估、固定策略对审计、留出及影子验收、人工发布和回滚 |

原任务演示仍可通过 `node prototype/cli.mjs demo` 运行。可用 `node prototype/cli.mjs redblue status registry` 读取本地评测注册表。设置 `META_BLUE_REGISTRY` 后，监测入口会读取已发布的策略版本并校验构建。原红蓝评测使用带独立标签的业务动作回放，结果只适用于登记场景。完整模型试验需要单独准备样本和模型服务，参见[运行说明](./prototype/运行多轮测试.md)。

仓库提供可复现的合成测试，未包含历史实验输出和第三方语料。设置 `PUBLIC_PAIRS_PLAN` 可使用本地准备的公开配对测试计划。企业采集器、持久化账本、身份提供方、真实执行器和独立探针仍需按部署环境接入。
