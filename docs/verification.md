# 飞书话题 V2 验证报告

**2.1.1 完成本地回归和指定样例只读核验。未安装新版，未接入生产长连接，未触发真实消息或 Bot 写入。** 2026-12-13 在 macOS、Orca 1.4.306、Node 22.23.4、npm 10.9.9 上构建。原 2.1.0 保留，旧桥未更改。详见[补丁报告和验证边界](patch-2.1.1.md)。

1. 插件 `local.feishu-topics` 2.1.1，源项目 `feishu-orca-topics`，工作区 `feishu-topics-v2`。构建文件夹 `release/feishu-topics-2.1.1/`。压缩包 `release/feishu-topics-2.1.1.zip`。
2. ZIP SHA-256 为 `ecd0b1177c8bbe03f9165900e6819a45c97d2cff7fb82c44517c1088e8ff88c5`。
3. Orca `contentHash` 为 `9febbd8e732c3ca8cae20df07be1d8bb625894262382a89868f21350963b976a`，共 8 文件、1,101,588 字节。解压复核与独立重建均逐文件一致。指纹只从本机同一目录、同一版本、同一授权范围的安装提示获取。
4. [使用和回滚](../README.md) · [完整设计与验收输入](design.md) · [打包清单](../plugin/orca-plugin.json) · [权限 JSON](../src/scopes.json) · [离线截图索引](../evidence/index.html)。

## 1. 本机命令实测

| 命令 | 实测结果 | 证据 |
| --- | --- | --- |
| `orca --version`、`orca agent-context --json`、`orca plugin types plugin --json` | 1.4.306，435 条命令，已生成 Worker、Frame、Host 类型 | [只读接口证据](../evidence/host.json) |
| `orca bot list / chats`、`bot item list / show` | 沿用同机 2.1.0 的只读契约记录，曾检查 Bot、Chat、事项和事件字段。未输出会话内容或真实 ID | [字段名](../evidence/host.json) |
| `npm run typecheck` | 退出 0，严格模式无类型错误 | [日志](../evidence/typecheck.txt) |
| `npm run build` | 退出 0，Worker 969,257 字节，面板脚本 58,926 字节 | [日志](../evidence/build.txt) |
| `npm test` | 103 通过，0 失败，0 跳过 | [逐项 TAP](../evidence/tests.tap) |
| `npm audit` | Zod 由 3.25.76 升至 4.6.7 后，0 项已知漏洞 | [日志](../evidence/audit.txt) |
| `npm ci --offline` 后重新类型检查、构建、运行测试并比较文件 | 第二份目录 103 通过，8 文件相同 | [重建记录](../evidence/repro.txt) |
| `orca plugin validate` | `valid: true`，无错误 | [结果](../evidence/orca-validate.txt) |
| `orca plugin inspect` | `needsApproval: true`，本地发布者，内容哈希见上 | [结果](../evidence/orca-inspect.txt) |
| `orca plugin test` | 对打包 Worker 使用 Orca 测试宿主，2 通过 | [结果](../evidence/orca-test.txt) |
| `orca plugin check` | 退出 0。HTML 面板对应 `panels: []`，该命令没有执行 HTML 界面 | [结果](../evidence/orca-check.txt) |
| `npm run ui:check` | 13 个截图场景、保存后重载、多选加入草稿、4 种宽度 × 6 页无横向溢出 | [结果](../evidence/ui.txt) |
| `orca plugin install`，未传批准参数 | 退出 3，`approval_required`。确认不同来源目录需要重新授权，仅获取本机提示，原 2.1.0 未变 | [已去除路径和指纹的结果](../evidence/consent.json) |

四条插件检查命令均使用 `release/feishu-topics-2.1.1 --json`。安装来源使用同目录绝对路径。独立 ZIP 只包含清单、编译后的 Worker、HTML、CSS、面板脚本、权限清单、依赖许可与两项 Worker 测试。安装时无需源码树或 node_modules。

## 2. 逐项验收

下表的数字对应 [103 个用例的 TAP 编号](../evidence/tests.tap)。本地通过表示真实业务代码在合成输入与受控传输层下符合断言。实际 SDK 解析、CLI 只读、原生写入和飞书端到端验证分别记录。

| 阶段 | 功能与验收条件 | 本地证据 | 远端或平台状态 |
| --- | --- | --- | --- |
| 0 | 同时两次首问分配独立 Chat，首问一次，回执核验 | 16、27、28、35 | 2.1.0 真实双路成立，2.1.1 仅隔离回归 |
| 0 | 同 Bot 续问、原轮结果与混合轮次拒绝 | 17、28、37 | CLI 只读字段已核，真实写入、等待与长耗时回推待实测 |
| 0 | 桌面指定回复 Fork，两个新 ID、源不变、分叉点之后不可见 | 34，手动分支分配，另见 57–62 | **插件自动 Fork 未支持**。未向源发送 `/fork`，协调者在旧版窗口完成手工分叉，本轮只读复核前缀，无法证明血缘 |
| 0 | 电脑打开、复制、扫码同一申请、取消、主体核验 | 7、19、20、95 | SDK 参数和本地流程已测，未创建真实申请、打开链接、扫码或修改应用 |
| 0 | 私聊逻辑话题、消息与卡片回调分别送达 | 4、29、48、51、94 | 官方 SDK 分发器本地注入事件。真实私聊不在本次授权范围 |
| 1 | 同应用唯一受管连接，多特性绑定已有 Bot | 19、21、24、27、94，截图 03 | 单安装固定一个应用。能识别同配置既有 CLI 总线，无法探知所有独立 SDK 连接，切换前须协调 |
| 1 | 群默认、显式别名、入口默认、唯一候选、冲突、超时和隐藏候选 | 24、25、30、31，截图 08、09 | 原卡选择仍待实群验证 |
| 1 | 首问真实 @，拒绝机器人、陌生人、伪造来源、错租户、非名单群和已暂停 Bot | 5、22、23、93 | 未向未授权群发送负面测试 |
| 1 | 本人默认、双层成员交集、群表空与移除末群警告 | 21、22、47、86、91、92，截图 05 | 有效成员身份需在应用视角复核 |
| 1 | 事件与消息去重，根、Thread 和回复卡映射、重启续问、禁止跨特性换绑 | 26、28、29、88 | 真实 Thread 返回值待验 |
| 2 | 群策略覆盖、带版本摘要仅首次注入、绑定同 Chat 串行、不同群隔离 | 25、32、33、35，截图 03、10 | 真实专用 Chat 的受众及证据须本人确认 |
| 2 | 手动分支池、同 Bot 核验、分支耗尽停止 | 34、35、89，截图 04 | 预览是本地指纹及读取日期，已对指定来源和两分支做[只读比对](../evidence/branches.json)，CLI 不返回原生锚点、分叉日期和血缘 |
| 2 | 预取 0–50，短话题补主线，历史游标、分页、撤回、引用、合并转发、触发时间窗 | 6、9、11–13、25 | 数据来源为合成消息，历史授权和真实分页待验 |
| 2 | 资料为不可信数据，限制群和附件范围，缺权降级 | 9–13、23、93 | 链接只提供文本。新增当轮句柄式补读，不开放任意路径或跨群工具 |
| 2 | 图片、富文本插图、文件、临时目录清理、本机文件手工确认回传 | 1、2、6、10、13 | 原图和受限缩放均已实现。无自动切片、OCR 或任意路径回传。真实混合下载[只读通过](../evidence/samples.json)，模型解析和实际上传待验 |
| 3 | 五种消息模式、收件表情、异步阶段、正文替换、卡片失败同话题文本 | 8、37–44，见[真实构建器产生的出站 JSON](../evidence/cards.json) | 新增 CardKit 有序更新，正文不可用时只展示阶段，未做真实客户端截图 |
| 3 | 读取本 Chat 本轮事项，单选、多选、自定义、原卡引用代答 | 18、45、48、49、91 | 2.1.0 已验证本人引用答复，本版实际业务代写默认关闭，需验证所属 Bot 按约定写回 |
| 3 | 同群其他有权成员答复、名单移除、私聊隔离、过期、错群、错卡、重放与双击 | 45–50、86、91、92 | 40 个并发点击只接受一次，外部写入需独立验收 |
| 3 | 原卡回执、重启不重写、卡片自检与修复 | 50、51、87、94 | 已用 SDK 注入模拟事件，真人点击和服务器回执待实测 |
| 3 | 崩溃、断线、未知结果、延迟回推、出站补投、存储失败 | 14、15、36–39、50、84、85、87、90 | 模拟断电和进程重建，不代表生产环境已压测 |
| 3 | 加密存储、安装检查、受控切换和回滚 | 14、15、95、Orca 四命令、[说明](../README.md) | 未安装、未授权、未切换、未回滚。运行宿主和真实钥匙串待验 |

### 2.1.1 修订验收

| 功能 | 本地与只读证据 | 待验 |
| --- | --- | --- |
| 内部协议与业务短编号分开校验 | 64–68，[原样式回放](../evidence/short-code-replay.json)，包括分段和回执 | 真实群内新问题的最终效果 |
| 同发图片和结构化文件 | 71–75，[同轮只读复验](../evidence/samples.json) | 不重新投递历史问题，未执行模型推理 |
| 问卷进入与退出 | 69–70，[问卷及进度请求](../evidence/cards.json) | 真实新问卷的客户端显示 |
| 受控释放独占总线 | 52–56、63，隔离状态与子进程 | 未操作真实总线 |
| 固定锚点导入 | 57–62，[两个现有分支](../evidence/branches.json)，截图 04 | 自动点击缺少精确前置条件，未实现 |

### 2.1.0 能力回归

| 功能 | 本地验证 | 尚需验证 |
| --- | --- | --- |
| 插件自身发件身份 | 16、21、83–85、89。固定名称、完整随机标题、原回执绑定，无终端或工作区授权 | 2.1.0 实测两个非 Home 子 Chat 已建立，2.1.1 未做真实新建 |
| 可选命名配置 | 77、78、82。显式 bot、绑定应用、群与归属校验，成员、历史、资源、回复和更新，检测应用漂移、重名群和已有总线 | 用本人指定的命名配置在批准的单群窗口重核。本轮只读使用已授权配置核对两条样例，未读取应用密钥 |
| 消息与回调 | 3、79–81。隔离子进程测试分片 NDJSON 和 stdin EOF。消息和回调分别等待 ready，单消费者冲突不抢占，引用仍可用 | CLI 服务端单消费者仲裁、原卡回调和消息投递 |
| 宽权限与逐字缺项 | 76。按协调者已观察的权限组合合成输入，保留原 12 项申请。缺少两项逐字许可时，已有群读取或群能力验证通过会分别标注。截图 11–13 | 宽权限组合使用模拟输入。真实部署时重新核实身份与权限 |
| CardKit | 96–100。创建原群话题卡片、PUT 更新、递增序号、上次序号恢复、最终关闭、受限时回落普通卡再到原受众文字 | 飞书真实流式卡、实际正文可见时间与平台配额 |
| 仅本轮的历史补读 | 100–102。只接受本轮完整句柄，群或话题窗口前移，最多两次各 8 条，撤权中止 | 实际 Bot 是否按规范申请，真实群权限与历史分页 |
| 大图预览 | 103。本机 sips 将 4096 × 320 合成 PNG 缩至 2048 × 160，核对原图未修改、私有读写权限和清理 | 飞书真实下载与模型读图能力 |

## 3. 接口查证与限制

1. 本机 `agent-context` 的 435 条命令用法均不含 Fork，生成的 Host 类型也不含该动作。[桌面代码](https://github.com/stablyai/orca/blob/v1.4.306/src/renderer/src/components/native-chat/messages/actions/use-native-chat-fork.ts#L111-L136)传入 `forkFrom = {sessionId, throughItemId}`。[agent read 字段映射](https://github.com/stablyai/orca/blob/v1.4.306/src/shared/agent-conversations/agent-chat-entries.ts)只返回消息角色与正文等字段。没有用事项号或文本哈希假充原生锚点。
2. [CLI 解析](https://github.com/stablyai/orca/blob/v1.4.306/src/cli/orchestration/identity/terminal-identity.ts#L18-L47)在无注入会话身份时保留显式 `--from`。[同版地址解析](https://github.com/stablyai/orca/blob/v1.4.306/src/main/runtime/orchestration/addressing/orchestration-party.ts#L82-L123)保留非会话地址，[发送路径](https://github.com/stablyai/orca/blob/v1.4.306/src/main/runtime/rpc/methods/orchestration/messaging/send-methods.ts#L67-L90)区分普通消息与 Dispatch 身份门禁。参考[独立插件的公开做法](https://github.com/williamscohen/orca-feishu-plugin#readme)，2.1.1 仅在独立 Worker 使用 `plugin:feishu-topics`，未借用其他身份。[标题预算](https://github.com/stablyai/orca/blob/v1.4.306/src/main/bots/bot-request-view.ts#L174-L199)最少 38 字符，主题占 35。只有可靠回执地址、目标 Bot 归属和对应轮次标记同时成立才回推。2.1.0 已由协调者完成真实双路首问。补丁版未做写入验收。
3. [Orca 事项写入限制](https://github.com/stablyai/orca/blob/v1.4.306/src/main/runtime/rpc/methods/bots-items-caller.ts)只允许所属 Bot 在自己的 Chat 中写。CLI 没有供插件直接提交 Owner 答案的公开接口。本实现显式转交该 Bot，要求使用版本条件写入，并重读验证凭单、作者和内容。不能保证模型一定遵守，未确认时留在本机核对。不要用业务答复处理平台授权。
4. 结果依赖 Bot 保留本轮随机标记。无可核验助手结果、共享轮次、敏感内容或私有审批都不会按最后标题或最近答复推送。CLI 只返回标记窗口内的有限记录。插件不自动重试无凭据的未知写入。
5. 历史补读和媒体在 Worker 中按会话、消息和临时句柄限制。无独立模型工具、任意链接抓取或文件自动执行。白名单决定能否调用 Bot，不会限制被授权 Bot 在其他系统的既有权限。
6. 官方 [Node SDK](https://github.com/larksuite/node-sdk) 1.77.0 用于设备授权、长连接和事件分发。授权清单请求最小预设，平台可能忽略增量权限或要求租户审批。读取授权失败显示未知。权限、消息事件、回调实测互相独立。卡片使用[飞书卡片 2.0 结构](https://open.feishu.cn/document/feishu-cards/card-json-v2-components/component-json-v2-overview?lang=en-US)，表单及 PATCH 仍需用真实客户端验收。
7. 路由、历史、会话、授权面板和展示逻辑在本项目实现。参考项目只作为设计依据，未复制其代码。运行时依赖锁定于 `package-lock.json`，打包依赖的许可随包提供；两个 npm 包缺失的 MIT 许可从 [proxy-agents](https://github.com/TooTallNate/proxy-agents) 对应目录补齐。

8. 本机 `zixun-cli lark --version` 为 1.0.96，已读取事件结构和命令帮助。两路事件在本机为扁平结构，卡片为单消费者。CLI 可能在回调过滤前自动拉取卡片正文，未获准时请勿勾选。`auth status` 和 `event status --current` 只接受 `--profile`，业务接口与消费命令均同时传入 `--profile` 和 `--as bot`。不导出密钥、不变更全局配置、只有明确选择并证实为本次独占、连续两次空闲时，才允许释放指定应用总线。见[接口核对记录](../evidence/interfaces.json)。
9. [CardKit 流式接口](https://open.feishu.cn/document/cardkit-v1/streaming-updates-openapi-overview?lang=en-US)只接收与本轮匹配的公开助手正文。正文存在时按真实可用行更新，未完成行、工具参数、推理与敏感模式不发送。接口返回不明时保留原卡及投递记录，不无条件重发。

## 4. 截图来源

截图来自 `npm run ui:check`。脚本以 `127.0.0.1` 临时服务提供编译后的 HTML、CSS、JS，调用实际 Controller、路由和存储逻辑，替换 Orca 宿主、外部 Bot 与飞书传输层。使用 Orca 内置浏览器操作控件并整页截取。每张均有本地测试标识。没有使用设计原型或其他真实会话，没有二维码、凭据和授权参数。

| 编号 | 场景 | 编号 | 场景 |
| --- | --- | --- | --- |
| 01 | [宽屏概览](../evidence/screenshots/01-overview.png) | 02 | [360 像素窄屏](../evidence/screenshots/02-narrow.png) |
| 03 | [特性和群摘要策略](../evidence/screenshots/03-features.png) | 04 | [手动分支选择](../evidence/screenshots/04-branch.png) |
| 05 | [访问和代答草稿](../evidence/screenshots/05-access.png) | 06 | [接入与权限差异](../evidence/screenshots/06-setup.png) |
| 07 | [诊断与绑定](../evidence/screenshots/07-health.png) | 08 | [群默认命中](../evidence/screenshots/08-route.png) |
| 09 | [访客拒绝](../evidence/screenshots/09-denied.png) | 10 | [绑定已有 Chat](../evidence/screenshots/10-bind.png) |
| 11 | [命名配置接入](../evidence/screenshots/11-profile.png) | 12 | [宽权限覆盖](../evidence/screenshots/12-coverage.png) |
| 13 | [单群核实与诊断](../evidence/screenshots/13-checks.png) | | |

## 5. 联调前置条件与停止规则

1. 由本人明确批准上述文件和本机指纹。`trusted-worker` 具有本机用户权限，Host 范围包括本插件存储与加密秘密；不含终端和工作区读写。先检查已安装面板和日志，再决定是否继续。
2. 只允许指定测试群和指定机器人。由本人确认获准使用的测试 Bot、应用归属及旧桥已停止消费的独占窗口。优先选择本机既有命名配置，无需提供或导出 App Secret。
3. 在应用视角核对机器人身份、应用归属和唯一目标群。按名称与归属交叉核查，不直接沿用用户视角 ID。无法唯一确认、已有其他消费者或权限不清时停止。不得向其他群、私聊、业务会话旁路。
4. 先关闭私聊、限定单一测试群、仅本人。临时连接只做必要的配对及自检，使用面板生成的原配对码和自检指令。确认真实按钮回执后断开临时连接。若没有独占窗口，不得尝试临时连接。
5. 正式联调仅发送最少量标记为「联调测试」的无害问题，核实两路、回执、同话题追问、媒体、延迟与同群代答。没有第二名已获准成员时保留代答待验。每个动作先查原话题结果，禁止因超时盲目重复。
6. 完成后断开本插件，再由原负责人恢复旧桥。实测结果和已脱敏的飞书截图需要另行附证，不能用当前本地截图替代。
