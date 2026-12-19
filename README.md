# Feishu Hub 2.6.0-rc.1

**多飞书应用同时在线，Orca Bot 独立访问与安全管控，泛化群内自动关注（免 @ 监听 + 防风暴）、群内低扰标记协议、群会话 `Needs you` 定向推送主人私聊，以及原生 Markdown 渲染与私聊自动开话题。** 底层插件标识保持 `local.feishu-topics` 不变，升级安装自动继承已有凭据、头像、配置与会话映射。

## 核心能力与配置

1. **添加飞书机器人**提供两种方式：
   - **一键授权创建**：先按需勾选应用权限（必选权限锁定、可选权限可按需取消，实时生成可复制的权限 JSON），生成授权链接后可在浏览器打开、复制链接或手机扫码。最终生效权限以飞书授权确认页展示为准。
   - **绑定已有应用**：输入 App ID 与 App Secret，通过系统钥匙串加密保存。
2. **自动连接与无缝配对**：完成授权或填写凭据后自动建立飞书长连接并同步机器人头像与名称。若尚未验证主人，顶部直接展示纯字母数字配对码（如 `ORCA-7F3K9A`）与一键复制按钮；打开飞书私聊该机器人并发送配对码后，当前连接自动无缝转为正式「在线」状态，无需先断开再重连。
3. **清爽主页与 Orca Bot 独立管控**：
   - 飞书机器人主页聚焦 **飞书连接**、**绑定的 Orca Bot**（带回复样式、会话方式与权限摘要标签）、**通用路由与上下文**（默认 Orca Bot 与群聊上下文预取条数）及底部折叠的 **排障与日志**。
   - 每个 Orca Bot 编辑页拥有独立完整的 **访问与安全** 配置（允许私聊、群内 @ 机器人、允许的群范围、人员白名单与同群白名单成员飞书代答），互不干扰。
4. **三种回复样式全面原生 Markdown 渲染与真实正文摘要**：
   - **流式卡片（推荐）**：飞书 Card 2.0 (`schema: "2.0"`) 搭配 `markdown` 组件，实时刷新正文且完结时将主窗口摘要更新为正文开头摘要。
   - **分步折叠**：飞书 Card 2.0 顶部以 `markdown` 渲染最终回复，底部使用原生 `collapsible_panel`（默认折叠）收纳处理记录，主窗口摘要同样显示正文开头。
   - **简洁文本**：使用飞书 `post` 富文本 `md` 组件输出无卡片外壳的轻量 Markdown 气泡，主窗口直接预览正文开头。
5. **私聊自动开话题 & 清晰新会话命名**：
   - 群聊与私聊统一默认以 `reply_in_thread: true` 拉起独立话题容器，仅当会话不支持话题时自动改用直接引用回复并记入日志。
   - 新建 Orca 会话标题统一采用 `{发起人} · {MM-DD HH:mm} · {任务内容摘要}`（如 `叶林飞 · 12-13 18:00 · 知道现在几点了不？`，引用消息仅 `@机器人` 时自动提取被引用消息开头；无内容时省略第三段），并自动调用 `orca chat rename --session <chatId> --name <title>` 去除宿主默认的 `plugin:feishu-topics:` 前缀。
   - 新话题模式提供 **2 选 1** 原生会话模式（完整命中 Provider Prompt Cache）：`新建独立会话（默认）`（每个飞书新话题创建全新 Orca 会话，互不干扰）与 `复用固定会话`（直接续写指定的已有 Orca 会话，支持选择 `Home（当前主会话）` 并清晰区分同名历史会话）。升级加载历史配置时自动统一为 `新建独立会话`，完整保留所有已有 Bot 绑定与凭据。
6. **增量上下文、规则指纹同步与 Worker 异步回传**：
   - 参照 `go-bots` 重构上下文格式：显式置顶 `[被引用消息]`、本地时间 + 实名 + `[bot]` + `↳` 缩进时间线并包裹于 `<UNTRUSTED_CHAT_HISTORY>`；持久化话题增量游标（`seen` / `lastSeenMessageId` / `lastSeenAtMs`），后续追问仅发游标后新消息，无新消息/无附件/无异常时完全省略空块；引用消息空 `@机器人` 不再误填「请检查随附资料」。
   - 按会话维度持久化桥接规则指纹（`syncedRulesHash` / `syncedChatId` / `chatRules`），首轮注入一次简洁规则，同一会话后续追问仅发增量消息体与单行回执标记。
   - 持久化每个绑定话题的已回传游标（`lastDeliveredAt` / `lastDeliveredTextHash` / `lastObservedActivityAt` / `watchActive`），为已连接且已验证主人的飞书应用维护轻量后台异步监听（活跃话题 4 秒、静默话题 20 秒、24 小时自动停止），同步支持独立会话与固定会话安全隔离。
7. **泛化群内自动关注（免 @ 监听 + 防风暴）**：
   - 每个 Orca Bot 绑定下支持配置多条「群内自动关注规则」（默认关闭），支持指定一个或多个监听群 ID、泛化发送者匹配（`specific_senders` / `any_external_bot` / `specific_or_external_bot`，支持混合普通人 `open_id`/`user_id` 与外部机器人 `open_id`/`app_id`）及不可关闭的防回环红线（永久跳过己方及 Feishu Hub 管理的全部飞书机器人消息）。
   - 0-Token 内容提取与预筛：解析 `text`、`post` 与飞书 `interactive` 卡片（含 Card 1.0/2.0）正文，支持可选 `includePatterns` 与 `excludePatterns` 关键词/正则过滤。
   - 0-Token 防风暴三件套：剥离时间戳、UUID/TraceID/ReqID、URL 查询参数、级别标签与波动数值生成稳定指纹；支持防抖合并（默认 `30s`）、同指纹冷却期（默认 `20m`）静默累加与可选升级词破冷却、单群并发上限（默认 `2`）及每小时触发上限（默认 `20`），并支持可选场景附加指令 `instructionPrompt`。
8. **群内低扰输出协议 & 群会话 `Needs you` 定向推送主人私聊**：
   - 自动关注触发默认以 `reply_in_thread: true` 回复原消息话题；开启低扰协议后不发多余进度卡，且当 Bot 回复仅含 `[FEISHU_REACT:<emoji_type>]` 时仅对原消息贴表情并跳过发送长消息卡片。
   - 支持按 Bot 或自动关注规则开启「群会话 `Needs you` 定向推送主人私聊」（自动关注规则默认开启）：群会话对应的 Orca Item 进入 `needs_you`（含多轮 `needs_you` → `in_progress` → 新一轮 `needs_you`）时不再发往公开群，而是定向推至已配对主人私聊，顶部展示来源群名与原群消息跳转链接、完整动态渲染所有 `--option` 按钮；主人点击后回写 Orca Item、旧卡更新为绿色回执，同时保留原群话题绑定供按需补发进展。

## 数据与权限

1. 本机执行级别为 `trusted-worker`，Orca 授权仅 `storage:own` 与 `secrets:own`。
2. [飞书权限清单](src/scopes.json)包含 12 项应用权限（2 组必选 + 5 组可选），个人身份权限为空；其中 `im:message.group_msg` 属于可选权限组「读取群聊历史与群消息」，仅在需要群历史预取或群内自动关注（免 @ 监听）时按需开启；事件为 `im.message.receive_v1`，卡片回调为 `card.action.trigger`。
3. 机器人头像通过 `GET /open-apis/bot/v3/info` 同步，在后台校验飞书官方图片域名、大小与图片魔数后转为安全内嵌数据保存，获取失败时自动使用首字母圆标。

## 本地安装

1. 需要 macOS 和 Orca 1.4.306 或更高版本。解压安装包，核对 `shasum -a 256 -c feishu-topics-2.6.0-rc.1.zip.sha256` 与 `orca plugin inspect ./feishu-topics-2.6.0-rc.1 --json`。
2. 本机安装入口为 `orca plugin install ./feishu-topics-2.6.0-rc.1 --json`。请勿转发密钥、配对码、授权链接或二维码。

## 在工作区复验

1. 使用 Node 22 执行 `npm run typecheck`、`npm test`、`npm run package`。
2. 执行 `npm run test:transport -- release/feishu-topics-2.6.0-rc.1` 验证多应用 SDK 长连接并发收发、无缝配对与故障隔离。
3. 执行 `npm run ui:check` 对真实编译面板进行多尺寸亮暗色交互与视觉验收。
4. 执行 `orca plugin validate`、`orca plugin inspect`、`orca plugin test` 与 `orca plugin check` 核验可安装目录。
