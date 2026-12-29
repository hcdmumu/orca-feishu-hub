import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import assert from 'node:assert/strict'
import { mkdir, copyFile } from 'node:fs/promises'
import { ready, stopUI } from './ui'

const cli = process.env.ORCA_CLI_COMMAND || 'orca'
const abCli = process.env.AGENT_BROWSER_COMMAND || 'agent-browser'
const abSession = 'feishu-hub-ui-' + process.pid
let driver: 'orca' | 'agent-browser' =
  process.env.UI_CHECK_DRIVER === 'agent-browser' ? 'agent-browser' : 'orca'
let page = ''
let abOpen = false

const runAb = async (...args: string[]) => {
  const result = await promisify(execFile)(abCli, ['--session', abSession, ...args, '--json'], {
    maxBuffer: 8e6,
    timeout: 30000
  })
  const json = JSON.parse(result.stdout)
  assert.equal(json.success, true, json.error || args.join(' '))
  return json.data
}

const command = async (...args: string[]) => {
  if (driver === 'agent-browser') {
    const cmd = args[0]
    if (cmd === 'eval') {
      const expr = args[args.indexOf('--expression') + 1]
      const res = await runAb('eval', '-b', Buffer.from(expr, 'utf8').toString('base64'))
      return { result: res?.result }
    }
    if (cmd === 'select') {
      const selector = args[args.indexOf('--selector') + 1]
      const value = args[args.indexOf('--value') + 1]
      return runAb('select', selector, value)
    }
    if (cmd === 'viewport') {
      const width = args[args.indexOf('--width') + 1]
      const height = args[args.indexOf('--height') + 1]
      return runAb('set', 'viewport', width, height)
    }
    if (cmd === 'wait') {
      const textIdx = args.indexOf('--text')
      if (textIdx >= 0) return runAb('wait', '--text', args[textIdx + 1])
      const selIdx = args.indexOf('--selector')
      if (selIdx >= 0) return runAb('wait', args[selIdx + 1])
      return runAb('wait', '300')
    }
    if (cmd === 'fill') {
      const selector = args[args.indexOf('--selector') + 1]
      const value = args[args.indexOf('--value') + 1]
      return runAb('fill', selector, value)
    }
    if (cmd === 'goto') {
      const targetUrl = args[args.indexOf('--url') + 1]
      return runAb('open', targetUrl)
    }
    if (cmd === 'reload') {
      return runAb('reload')
    }
    if (cmd === 'screenshot' || cmd === 'full-screenshot') {
      const outPath = '/tmp/fh-ui-shot-' + process.pid + '-' + Date.now() + '.png'
      const extra = cmd === 'full-screenshot' ? ['--full'] : []
      await runAb('screenshot', outPath, ...extra)
      return { path: outPath }
    }
    if (cmd === 'snapshot') {
      const res = await runAb('snapshot', '-i')
      return { snapshot: String(res?.snapshot || '') }
    }
    throw new Error('Unsupported agent-browser command: ' + args.join(' '))
  }
  const result = await promisify(execFile)(cli, [...args, ...(page ? ['--page', page] : []), '--json'], {
    maxBuffer: 8e6,
    timeout: 30000
  })
  const json = JSON.parse(result.stdout)
  assert.equal(json.ok, true)
  return json.result
}

const evaluate = async (expression: string) => {
  const value = (await command('eval', '--expression', expression)).result
  return value === 'true' ? true : value === 'false' ? false : value
}

const click = async (selector: string) => {
  const code =
    '(()=>{const el=document.querySelector(' +
    JSON.stringify(selector) +
    '); if(!el||el.disabled||!el.getClientRects().length) return false; el.click();return true})()'
  assert.equal(await evaluate(code), true, selector)
}

const select = (selector: string, value: string) =>
  command('select', '--selector', selector, '--value', value)
const size = (width: number, height: number) =>
  command('viewport', '--width', String(width), '--height', String(height))
const wait = (v: string) => command('wait', '--text', v)
const field = (id: string, v: string) => command('fill', '--selector', id, '--value', v)
const act = (a: string) => click('[data-act="' + a + '"]')
const theme = async (value: string) => {
  await evaluate('document.documentElement.className=' + JSON.stringify(value))
  await new Promise((r) => setTimeout(r, 220))
}

const clean = async () => {
  const text = await evaluate('document.body.innerText')
  assert(
    !/特性|应用到草稿|临时连接|在线 · 临时|使用本机命名配置|开始配对|5 分钟后自动断开|配对位置|生成一次性配对码|带摘要的独立会话|飞书代答|人员白名单与飞书代答|群内自动关注|自动关注|己方|(?:cli_|oc_|ou_|om_|FT-|orca_session_id:)[a-z0-9-]+|总线|终端|Worker/i.test(
      text
    ),
    'Forbidden UI copy found: ' + text
  )
  assert.equal(await evaluate('document.documentElement.scrollWidth<=innerWidth'), true, 'Horizontal overflow!')
}

const shot = async (name: string, expected: string, allowCanvas = false) => {
  await wait(expected)
  await evaluate('window.scrollTo(0,0)')
  await clean()
  assert(
    await evaluate(
      'document.body.innerText.includes("本地测试数据") && !document.querySelector("input[type=password]")?.value' +
        (allowCanvas ? '' : ' && !document.querySelector("canvas")')
    ),
    'Pre-shot check failed for ' + name
  )
  const image = await command(
    (await evaluate('document.documentElement.scrollHeight<=innerHeight'))
      ? 'screenshot'
      : 'full-screenshot'
  )
  await copyFile(image.path, 'evidence/2.6.0-rc.24/' + name + '.png')
  console.log('PASS', name, expected, await evaluate('innerWidth'))
}

const goto = async (path: string) => {
  await command('goto', '--url', (await ready) + path)
  await command('wait', '--selector', '[data-act]')
}

const assertNotClipped = async (selector: string) => {
  const ok = await evaluate(
    `(()=>{
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el) return false;
      const r = el.getBoundingClientRect();
      if (r.height < 12 || r.width < 20) return false;
      if (el.scrollHeight > el.clientHeight + 2) return false;
      let p = el.parentElement;
      while (p && p !== document.body) {
        const s = getComputedStyle(p);
        if (s.overflowY === 'hidden' || s.overflowY === 'clip') {
          const pr = p.getBoundingClientRect();
          if (r.bottom > pr.bottom + 1 || r.top < pr.top - 1) return false;
        }
        p = p.parentElement;
      }
      return true;
    })()`
  )
  assert.equal(ok, true, 'Element appears clipped or collapsed: ' + selector)
}

try {
  await mkdir('evidence/2.6.0-rc.24', { recursive: true })
  const url = await ready
  if (driver === 'orca') {
    page = (await command('tab', 'create', '--url', url + '/')).browserPageId
    assert(page)
    await wait('Feishu Hub')
    try {
      await command('screenshot')
    } catch (probeErr: any) {
      const msg = String(probeErr?.stdout || probeErr?.message || '')
      if (/did not draw a frame/i.test(msg)) {
        await command('tab', 'close').catch(() => {})
        page = ''
        driver = 'agent-browser'
        console.log('INFO Orca tab offscreen (no compositor frame); falling back to headless agent-browser')
      } else {
        throw probeErr
      }
    }
  }
  if (driver === 'agent-browser') {
    await runAb('open', url + '/')
    abOpen = true
  }
  await wait('Feishu Hub')
  await wait('通用路由与上下文')

  // Verify main page does NOT have the old global 访问与安全 card
  assert.equal(
    await evaluate('!document.body.innerText.includes("访问与安全") && document.body.innerText.includes("通用路由与上下文")'),
    true,
    'Main page must move 访问与安全 into Orca Bot editor and only keep 通用路由与上下文'
  )

  // 1. Main page: dark & light at 582px and 1080px (Feishu Hub header, cleaner main page)
  assert.equal(
    await evaluate('!!document.querySelector(".avatar img[src^=\\"data:image/png;base64,\\"]")'),
    true,
    'Synced avatar image must render via data URI'
  )
  await size(582, 860)
  await theme('dark')
  await shot('01-main-582-dark', 'Feishu Hub')
  await theme('light')
  await shot('02-main-582-light', '通用路由与上下文')
  await size(1080, 900)
  await theme('dark')
  await shot('03-main-1080-dark', '通用路由与上下文')
  await theme('light')
  await shot('04-main-1080-light', 'Feishu Hub')

  // Expand bottom troubleshoot section & verify read-only IPC bridge status row
  await size(582, 860)
  await theme('dark')
  await click('#troubleshoot summary')
  assert.equal(
    await evaluate(
      'document.querySelector("#ipc-bridge-status")?.textContent?.includes("本地会话外发桥接：已就绪（Unix Socket）") && !!document.querySelector("#ipc-bridge-status .ipc-path")'
    ),
    true,
    'Troubleshoot section must show read-only IPC bridge ready status and socket path'
  )
  await assertNotClipped('#ipc-bridge-status')
  await shot('05-troubleshoot-582-dark', '本地会话外发桥接：已就绪（Unix Socket）')
  await theme('light')
  await shot('05b-troubleshoot-582-light', '重置话题会话绑定')
  await theme('dark')
  await click('#troubleshoot summary')

  // Switch between robots & inline quick-toggle connection
  await click('[data-robot-card]:nth-child(2) .robot-tab-main')
  await wait('青禾助手')
  await wait('任务清单')
  await click('[data-robot-card]:nth-child(2) .switch-input')
  await wait('1 / 2 在线')
  await click('[data-robot-card]:nth-child(2) .switch-input')
  await wait('2 / 2 在线')
  await click('[data-robot-card]:nth-child(1) .robot-tab-main')
  await wait('数据分析师')
  console.log('PASS 多机器人切换与快捷在线开关')

  // 1b. Newly bound Orca Bot defaults to 简洁文本（推荐） as the first option
  await click('[data-act="add"][data-value="fba3ca87-f0d6-431a-9e48-f55e36aae966"]')
  await wait('回复样式')
  assert.equal(
    await evaluate(
      'Array.from(document.querySelectorAll("[data-act=setMode]")).map(b => b.textContent.trim()).join("|") === "简洁文本（推荐）|流式卡片|分步折叠" && Array.from(document.querySelectorAll("[data-act=setMode]")).map(b => b.getAttribute("data-value")).join("|") === "简洁文本|流式卡片|分步折叠"'
    ),
    true,
    'Reply mode buttons must be ordered 简洁文本（推荐）|流式卡片|分步折叠'
  )
  assert.equal(
    await evaluate(
      'document.querySelector("[data-act=setMode][data-value=简洁文本]")?.getAttribute("aria-pressed") === "true" && document.querySelector("#mode-desc")?.textContent?.includes("轻量气泡消息") && document.querySelector("#reply-preview")?.textContent?.includes("轻量 Markdown 气泡")'
    ),
    true,
    'Newly added Orca Bot must default to 简洁文本 with live Markdown bubble preview'
  )
  await act('back')
  await wait('任务清单')
  await click('[data-act="unbind"][aria-label="移除 任务清单"]')
  await wait('已取消添加「任务清单」')
  console.log('PASS 新建 Bot 默认回复样式为简洁文本（推荐）')

  // 2. Orca Bot Editor: 3-tier 「会话与回复方式」 (私聊 / 群聊默认 / 按群单独覆盖), NO old #bindFixedSession toggle, auto-prefetch chats
  await click('[data-act="edit"][data-value="portrait"]')
  await wait('回复样式')
  await wait('会话与回复方式')
  await wait('访问与安全')
  await command('wait', '--selector', '#dmPolicyChat:has(option[value=chat-home])')
  assert.equal(
    await evaluate(
      'document.querySelector("[data-act=setMode][data-value=流式卡片]")?.getAttribute("aria-pressed") === "true" && document.querySelector("#mode-desc").textContent.includes("流式刷新") && !Array.from(document.querySelectorAll(".group-title")).some(el => el.textContent.trim() === "新话题") && !document.querySelector("[data-act=setPolicy]") && !document.querySelector("#bindFixedSession") && !document.querySelector("#bindChat") && Array.from(document.querySelectorAll(".group-title")).every(el => !el.textContent.includes("·"))'
    ),
    true,
    'Old 新话题 section, setPolicy, and #bindFixedSession toggle must be removed, and chats must auto-prefetch on editor entry'
  )
  await size(582, 860)
  await theme('dark')
  // Default memberAccessMode is owner_and_group_members -> member picker must stay hidden
  assert.equal(
    await evaluate(
      'document.querySelector("#memberAccessMode")?.value === "owner_and_group_members" && !document.querySelector("#room")'
    ),
    true,
    'Member picker must be hidden unless 仅限指定人员 is selected'
  )
  // Verify Row 1 (私聊): 2-column selects (回复方式 + 目标会话), auto-prefetched Home sessions, exact full-width desc
  assert.equal(
    await evaluate(
      'document.querySelector("#dmSessionMode")?.value === "reuse" && Array.from(document.querySelectorAll("#dmSessionMode option")).map(o => o.textContent.trim()).join("|") === "直接引用回复|独立话题回复" && document.querySelector("#dmPolicyChat")?.value === "" && Array.from(document.querySelectorAll("#dmPolicyChat option")).some(o => o.textContent.includes("固定：Home（当前主会话）")) && document.querySelector("#dm-reply-desc")?.textContent?.trim() === "不开话题框，自动连续复用 1 条私聊专属会话；发 /new 切换，发 /solo 开独立会话" && !document.body.innerText.includes("/thread")'
    ),
    true,
    'Row 1 (私聊) must expose 直接引用回复|独立话题回复, auto-prefetched target sessions, and exact /solo desc'
  )
  await assertNotClipped('#dmSessionMode')
  await assertNotClipped('#dmPolicyChat')
  // Verify Row 2 (群聊默认) & Row 3 (按群单独覆盖 collapsed by default when empty)
  assert.equal(
    await evaluate(
      'document.querySelector("#groupReplyMode")?.value === "thread" && Array.from(document.querySelectorAll("#groupReplyMode option")).map(o => o.textContent.trim()).join("|") === "独立话题回复|直接引用回复" && document.querySelector("#groupPolicyChat")?.value === "" && document.querySelector("#group-reply-desc")?.textContent?.trim() === "群内每次新 @ 机器人拉起独立飞书话题并新开独立会话，话题内追问免 @" && document.querySelector("#group-overrides")?.dataset.open === "false" && document.querySelector("#group-overrides-count")?.textContent?.trim() === "未设置" && !!document.querySelector("#add-group-override-btn")'
    ),
    true,
    'Row 2 (群聊默认) and Row 3 (按群单独覆盖 collapsed with 未设置 & +添加群) must render cleanly'
  )
  await assertNotClipped('#groupReplyMode')
  await assertNotClipped('#groupPolicyChat')
  // Verify 群内待确认卡片 has all 3 options
  assert.equal(
    await evaluate(
      'Array.from(document.querySelectorAll("#groupConfirmMode option")).map(o => o.textContent.trim()).join("|") === "发在原群 · 仅主人与发起人可确认|发在原群 · 同群已授权成员均可确认|仅私发给主人 · 不发到公开群"'
    ),
    true,
    '群内待确认卡片 dropdown must expose the exact 3 options'
  )
  await shot('06-editor-stream-582-dark', '会话与回复方式')
  await theme('light')
  await shot('07-editor-stream-582-light', '群内待确认卡片')

  // Verify unified auto-save across ALL 3 tiers (DM reply/chat + Group Default reply/chat + Per-Group overrides + 恢复默认)
  await theme('dark')
  // 1) DM target session -> chat-home (auto-saves immediately, Group Default stays auto-manage!)
  await select('#dmPolicyChat', 'chat-home')
  await wait('已自动保存：私聊目标会话已更新')
  assert.equal(
    await evaluate(
      'document.querySelector("#bar")?.hidden === true && document.querySelector("#dmPolicyChat")?.value === "chat-home" && document.querySelector("#groupPolicyChat")?.value === "" && document.querySelector("#dm-reply-desc")?.textContent?.trim() === "不开话题框，固定写入「Home（当前主会话）」；/new 不切换，仍支持 /solo 开独立会话"'
    ),
    true,
    'DM target session must auto-save without affecting group default'
  )
  // 2) Group default reply -> quote & group default target -> chat-home (auto-saves + shows shared badges on both DM & Group Default!)
  await select('#groupReplyMode', 'quote')
  await wait('已自动保存：群聊默认回复方式已切换为直接引用回复')
  assert.equal(
    await evaluate(
      'document.querySelector("#bar")?.hidden === true && document.querySelector("#groupReplyMode")?.value === "quote" && document.querySelector("#group-reply-desc")?.textContent?.trim() === "主群直接引用回复，按群自动维护 1 条专属会话；发 /new 重置，发 /solo 开独立会话"'
    ),
    true
  )
  await select('#groupPolicyChat', 'chat-home')
  await wait('已自动保存：群聊默认目标会话已更新')
  assert.equal(
    await evaluate(
      'document.querySelector("#bar")?.hidden === true && document.querySelector("[data-shared-hint=\\"dm\\"]")?.textContent?.trim() === "共享此会话" && document.querySelector("[data-shared-hint=\\"group-default\\"]")?.textContent?.trim() === "未覆盖群共享此会话" && document.querySelector("#group-reply-desc")?.textContent?.trim() === "主群直接引用回复，未单独覆盖的群均固定写入「Home（当前主会话）」；/new 不切换，仍支持 /solo 开独立会话"'
    ),
    true,
    'Sharing chat-home between DM and Group Default must auto-save and display shared badges on both rows'
  )
  await command('reload')
  await wait('私聊固定会话')
  await wait('群默认固定会话')
  await wait('群直接引用')
  await click('[data-act="edit"][data-value="portrait"]')
  await wait('会话与回复方式')
  await command('wait', '--selector', '#dmPolicyChat:has(option[value=chat-home])')
  assert.equal(
    await evaluate(
      'document.querySelector("#dmPolicyChat")?.value === "chat-home" && document.querySelector("#groupPolicyChat")?.value === "chat-home" && document.querySelector("#groupReplyMode")?.value === "quote"'
    ),
    true,
    'Auto-saved DM & Group Default fixed sessions must persist across reload'
  )

  // 3) Verify clean-draft #dmSessionMode auto-saves with fixed-session topic copy, then clear DM target -> Group Default unaffected
  await select('#dmSessionMode', 'topic')
  await wait('已自动保存：私聊回复方式已切换为独立话题回复')
  assert.equal(
    await evaluate(
      'document.querySelector("#bar")?.hidden === true && document.querySelector("#dm-reply-desc")?.textContent?.trim() === "每条新私聊拉起独立话题框，固定写入「Home（当前主会话）」；/new 不切换，仍支持 /solo 开独立会话"'
    ),
    true
  )
  await select('#dmPolicyChat', '')
  await wait('已自动保存：私聊已切回自动管理')
  assert.equal(
    await evaluate(
      'document.querySelector("#dmPolicyChat")?.value === "" && document.querySelector("#groupPolicyChat")?.value === "chat-home" && !document.querySelector("[data-shared-hint=\\"dm\\"]") && document.querySelector("#dm-reply-desc")?.textContent?.trim() === "每条新私聊拉起独立飞书话题并新开独立会话，话题内追问续在同一会话"'
    ),
    true,
    'Unbinding DM must not alter Group Default'
  )
  await select('#dmSessionMode', 'reuse')
  await wait('已自动保存：私聊回复方式已切换为直接引用回复')

  // 4) Verify auto-save failure rolls back memory draft cleanly (zero fake-success state!) and next selection succeeds
  await evaluate(
    'window.orca.plugin.request("topics", { action: "simulateSaveErrorOnce", data: { message: "模拟保存临时失败，已回滚" } })'
  )
  await select('#groupReplyMode', 'thread')
  await wait('模拟保存临时失败，已回滚')
  assert.equal(
    await evaluate(
      'document.querySelector("#bar")?.hidden === true && document.querySelector("#groupReplyMode")?.value === "quote" && document.querySelector("#session-save-status")?.classList.contains("err")'
    ),
    true,
    'Auto-save failure must roll back draft to last saved value (quote) and surface inline error without leaving fake success'
  )
  await select('#groupReplyMode', 'thread')
  await wait('已自动保存：群聊默认回复方式已切换为独立话题回复')
  assert.equal(
    await evaluate(
      'document.querySelector("#bar")?.hidden === true && document.querySelector("#groupReplyMode")?.value === "thread" && document.querySelector("#group-reply-desc")?.textContent?.trim() === "群内每次新 @ 机器人拉起独立话题框（话题内免 @），未单独覆盖的群均固定写入「Home（当前主会话）」；/new 不切换，仍支持 /solo 开独立会话"'
    ),
    true
  )

  // 5) Test Per-Group compact collapsible overrides: + 添加群, auto-expand, unified auto-save, shared badges, row collapse/expand, outer collapse/expand, 恢复默认
  await click('#add-group-override-btn')
  await command('wait', '--selector', '#group-override-picker')
  await click('[data-act="addGroupOverride"][data-value="project"]')
  assert.equal(
    await evaluate(
      'document.querySelector("[data-group-override-row=\\"project\\"]")?.dataset.expanded === "true" && document.querySelector("#group-overrides-count")?.textContent?.trim() === "已设 1 群"'
    ),
    true,
    'Adding a group must auto-expand its inline editor and update count badge'
  )
  await select('[data-group-session-override="project"]', 'bind:chat-weekly')
  await wait('已自动保存：按群目标会话已更新')
  assert.equal(
    await evaluate(
      'document.querySelector("#bar")?.hidden === true && document.querySelector("[data-group-override-row=\\"project\\"]")?.dataset.expanded === "true" && document.querySelector("[data-group-override-desc=\\"project\\"]")?.textContent?.includes("Q4 指标复盘主会话")'
    ),
    true,
    'Per-group target session must auto-save and preserve row expansion state across re-render'
  )
  // Add 2nd group (design) sharing the same chat-weekly -> both show 共享 badge!
  await click('#add-group-override-btn')
  await command('wait', '--selector', '[data-act="addGroupOverride"][data-value="design"]')
  await click('[data-act="addGroupOverride"][data-value="design"]')
  await select('[data-group-session-override="design"]', 'bind:chat-weekly')
  await wait('已自动保存：按群目标会话已更新')
  assert.equal(
    await evaluate(
      'document.querySelector("[data-shared-hint=\\"project\\"]")?.textContent?.trim() === "共享" && document.querySelector("[data-shared-hint=\\"design\\"]")?.textContent?.trim() === "共享"'
    ),
    true,
    'Two groups sharing chat-weekly must display 共享 badge on both rows'
  )
  // Add 3rd group (ops-alert) -> test explicit opt-out 自动管理（不绑定固定会话） + reply override quote
  await click('#add-group-override-btn')
  await command('wait', '--selector', '[data-act="addGroupOverride"][data-value="ops-alert"]')
  await click('[data-act="addGroupOverride"][data-value="ops-alert"]')
  assert.equal(
    await evaluate(
      'document.querySelector("[data-group-session-override=\\"ops-alert\\"] option[value=\\"__new__\\"]")?.textContent?.trim() === "自动管理（不绑定固定会话）" && document.querySelector("[data-group-session-override=\\"ops-alert\\"] option[value=\\"\\"]")?.textContent?.includes("跟随默认（Home")'
    ),
    true,
    'With Group Default bound, per-group session select must offer 跟随默认（Home…） and 自动管理（不绑定固定会话）'
  )
  await select('[data-group-session-override="ops-alert"]', '__new__')
  await wait('已自动保存：按群目标会话已更新')
  await select('[data-group-reply-override="ops-alert"]', 'quote')
  await wait('已自动保存：按群回复方式已更新')
  assert.equal(
    await evaluate(
      'document.querySelector("[data-group-override-desc=\\"ops-alert\\"]")?.textContent?.trim() === "主群直接引用回复，本群自动维护 1 条专属会话；发 /new 重置，发 /solo 开独立会话"'
    ),
    true
  )
  // Add 4th group (super-agent-test), set reply override, then click 恢复默认 -> auto-saves & removes row!
  await click('#add-group-override-btn')
  await command('wait', '--selector', '[data-act="addGroupOverride"][data-value="super-agent-test"]')
  await click('[data-act="addGroupOverride"][data-value="super-agent-test"]')
  await select('[data-group-reply-override="super-agent-test"]', 'quote')
  await wait('已自动保存：按群回复方式已更新')
  assert.equal(
    await evaluate('document.querySelector("#group-overrides-count")?.textContent?.trim() === "已设 4 群"'),
    true
  )
  await click('[data-act="removeGroupOverride"][data-value="super-agent-test"]')
  await wait('已自动保存：该群已恢复跟随默认')
  assert.equal(
    await evaluate(
      'document.querySelector("#bar")?.hidden === true && !document.querySelector("[data-group-override-row=\\"super-agent-test\\"]") && document.querySelector("#group-overrides-count")?.textContent?.trim() === "已设 3 群"'
    ),
    true,
    'Clicking 恢复默认 must auto-save and remove the group row'
  )
  // Collapse single row (design) while keeping project & ops-alert open; verify compact summary + outer fold collapse/expand
  await click('[data-act="toggleGroupOverrideRow"][data-value="design"]')
  assert.equal(
    await evaluate(
      'document.querySelector("[data-group-override-row=\\"design\\"]")?.dataset.expanded === "false" && document.querySelector("[data-group-override-row=\\"project\\"]")?.dataset.expanded === "true"'
    ),
    true
  )
  await click('[data-act="toggleGroupOverridesList"]')
  assert.equal(
    await evaluate(
      'document.querySelector("#group-overrides")?.dataset.open === "false" && !document.querySelector("#group-overrides-list")'
    ),
    true,
    'Clicking outer header must collapse the entire per-group override list'
  )
  await click('[data-act="toggleGroupOverridesList"]')
  assert.equal(
    await evaluate(
      'document.querySelector("#group-overrides")?.dataset.open === "true" && document.querySelector("[data-group-override-row=\\"project\\"]")?.dataset.expanded === "true" && document.querySelector("[data-group-override-row=\\"design\\"]")?.dataset.expanded === "false"'
    ),
    true,
    'Re-expanding outer list must preserve per-row expansion state'
  )

  // Bind DM to chat-daily as well so all 3 tiers are exercised cleanly, and capture multi-width dark/light shots!
  await select('#dmPolicyChat', 'chat-daily')
  await wait('已自动保存：私聊目标会话已更新')
  await select('#dmSessionMode', 'topic')
  await wait('已自动保存：私聊回复方式已切换为独立话题回复')
  await size(582, 860)
  await theme('dark')
  await assertNotClipped('#group-overrides')
  await shot('10-editor-3tier-582-dark', '按群单独覆盖')
  await theme('light')
  await shot('11-editor-3tier-582-light', '按群单独覆盖')
  await size(480, 860)
  await theme('dark')
  await assertNotClipped('#session-reply-section')
  await shot('11b-editor-3tier-480-dark', '未覆盖群共享此会话')
  await size(760, 900)
  await theme('light')
  await shot('12-editor-3tier-760-light', '未覆盖群共享此会话')
  console.log('PASS 三层会话与回复方式统一即改即存、失败回滚、按群双层折叠列表与多尺寸亮暗验收完成')

  // Verify UUID-bound Bot on secondary robot (青禾助手 / 任务清单 with targetKind=session topic) also auto-saves #groupReplyMode cleanly
  await act('back')
  await click('[data-robot-card]:nth-child(2) .robot-tab-main')
  await wait('任务清单')
  await click('[data-act="edit"][data-value="checklist"]')
  await wait('会话与回复方式')
  await select('#groupReplyMode', 'quote')
  await wait('已自动保存：群聊默认回复方式已切换为直接引用回复')
  await command('reload')
  await click('[data-robot-card]:nth-child(2) .robot-tab-main')
  await wait('群直接引用')
  await click('[data-act="edit"][data-value="checklist"]')
  await wait('会话与回复方式')
  assert.equal(
    await evaluate('document.querySelector("#groupReplyMode")?.value === "quote"'),
    true,
    'UUID-bound Bot auto-saved groupReplyMode=quote must persist across reload'
  )
  await select('#groupReplyMode', 'thread')
  await wait('已自动保存：群聊默认回复方式已切换为独立话题回复')
  await act('back')
  await click('[data-robot-card]:nth-child(1) .robot-tab-main')
  await wait('数据分析师')
  await click('[data-act="edit"][data-value="portrait"]')
  await wait('会话与回复方式')
  console.log('PASS UUID Bot（含本地会话外发 topic）群聊回复方式自动保存并跨重载持久化')

  // Expand 仅限指定人员 -> verify default first group is pre-selected & clicking 读取成员 directly WITHOUT changing dropdown works!
  await select('#memberAccessMode', 'selected')
  await command('wait', '--selector', '#room')
  assert.equal(
    await evaluate('getComputedStyle(document.querySelector("#bar")).position === "sticky" && document.querySelector("#bar").hidden === false'),
    true,
    'Unsaved changes bar #bar must stay visible via position: sticky'
  )
  assert.equal(
    await evaluate('document.querySelector("#room")?.value === "project"'),
    true,
    'Default first group must be pre-selected in #room without requiring manual change'
  )
  // Click 读取成员 directly without touching #room dropdown first
  await act('members')
  await wait('已从「产品测试群」读取到 2 位可勾选成员')
  await wait('同事小林')
  await assertNotClipped('#member-feedback')
  await assertNotClipped('.setting-sub .check-grid')
  await select('#groupConfirmMode', 'owner_dm')
  await size(582, 860)
  await theme('dark')
  await shot('08-editor-access-selected-582-dark', '已从「产品测试群」读取到 2 位可勾选成员')
  await theme('light')
  await shot('08b-editor-access-selected-582-light', '同事小林')

  // Select owner-only group (Test For Super Agent) -> clicking 读取成员 must show clear 0-other-members feedback (never look dead!)
  await select('#room', 'super-agent-test')
  await act('members')
  await wait('已读取「Test For Super Agent」成员：当前仅包含已配对主人本人，暂无其他可勾选成员。')
  await assertNotClipped('#member-feedback')
  await size(582, 860)
  await theme('dark')
  await shot('08d-editor-members-empty-582-dark', '当前仅包含已配对主人本人，暂无其他可勾选成员')

  // Select permission-denied group -> clicking 读取成员 must show clear inline error feedback (never clipped!)
  await select('#room', 'perm-denied-room')
  await act('members')
  await wait('读取群成员失败：缺少飞书群成员读取权限')
  await assertNotClipped('#member-feedback')
  await size(582, 860)
  await theme('dark')
  await shot('08e-editor-members-error-582-dark', '读取群成员失败：缺少飞书群成员读取权限')

  // Switch back to project & re-read cleanly for subsequent shots
  await select('#room', 'project')
  await act('members')
  await wait('已从「产品测试群」读取到 2 位可勾选成员')
  await size(1080, 900)
  await theme('dark')
  await shot('08c-editor-access-selected-1080-dark', '允许人员范围')

  // Switch reply style -> 简洁文本 and 分步折叠
  await size(582, 860)
  await theme('dark')
  await click('[data-act="setMode"][data-value="简洁文本"]')
  await shot('09-editor-text-582-dark', '轻量 Markdown 气泡')
  await click('[data-act="setMode"][data-value="分步折叠"]')
  await select('#groupReplyMode', 'quote')

  // Verify 群消息监听（免@监听）section (v2.6.0-rc.13 direct watch target picker without senderMode dropdown):
  // - 5 primary fields visible at top level: 规则名称 / 监听群聊 / 选择监听对象 / 包含关键词 / 正则 / 场景附加提示词
  // - NO select[data-watch-field="senderMode"] and NO 监听人员范围 label
  // - Expanded body left edge strictly aligned with header rule title text (群消息监听规则 1)
  // - 防刷屏与高级过滤（高级） <details> collapsed by default & expandable on click
  // - Default empty target state shows 选择监听对象 immediately + clear hint + header summary 群内全部成员与外部机器人
  // - Single checked group hides duplicate room dropdown & shows 选择监听对象（群名） + 读取成员与机器人
  // - Multi-group selection shows room dropdown
  // - Selecting 1 / 2 targets updates header summary to `<name>` / `<name> 等 2 个对象`
  // - Collapse/expand toggle hides/shows rule body cleanly
  await size(582, 860)
  await theme('dark')
  await wait('群消息监听（免@监听）')
  await act('addWatchRule')
  await wait('监听群聊')
  await wait('选择监听对象')
  await wait('包含关键词 / 正则')
  await wait('场景附加提示词')
  await wait('防刷屏与高级过滤（高级）')
  assert.equal(
    await evaluate(
      `(()=>{
        const title = document.querySelector('.watch-rule-copy strong');
        const body = document.querySelector('.watch-rule-body');
        const firstField = body?.firstElementChild;
        if (!title || !body || !firstField) return false;
        const diff = Math.abs(firstField.getBoundingClientRect().left - title.getBoundingClientRect().left);
        return diff <= 1.5;
      })()`
    ),
    true,
    'Expanded rule body left edge must strictly align with header rule title text (<= 1.5px)'
  )
  assert.equal(
    await evaluate(
      `(()=>{
        const body = document.querySelector('.watch-rule-body');
        const adv = document.querySelector('details.watch-advanced');
        const inc = document.querySelector('textarea[data-watch-lines="includePatterns"]');
        const prompt = document.querySelector('textarea[data-watch-field="instructionPrompt"]');
        if (!body || !adv || !inc || !prompt) return false;
        if (adv.open) return false;
        if (adv.contains(inc) || adv.contains(prompt)) return false;
        const incRect = inc.getBoundingClientRect();
        const promptRect = prompt.getBoundingClientRect();
        return incRect.height > 20 && promptRect.height > 20 && !document.body.innerText.includes('发送者匹配模式') && !document.body.innerText.includes('场景附加指令');
      })()`
    ),
    true,
    '包含关键词 / 正则 & 场景附加提示词 must be visible at primary level while 防刷屏与高级过滤（高级） starts collapsed'
  )
  assert.equal(
    await evaluate(
      '!document.querySelector(\'select[data-watch-field="senderMode"]\') && !document.body.innerText.includes("监听人员范围") && !!document.querySelector("[data-watch-targets-picker]") && document.body.innerText.includes("勾选需要免 @ 监听的成员或外部机器人；未勾选时默认监听所选群内所有成员与外部机器人（始终自动排除本插件内已绑定机器人防回环）。") && document.querySelector("[data-watch-head-summary]")?.textContent?.includes("群内全部成员与外部机器人") && document.body.innerText.includes("自动忽略本插件内已绑定的机器人回复，防止互相触发循环（不影响监听群内其他告警/通知机器人）") && document.querySelector(\'input[data-watch-num="maxPerHour"]\')?.value === "60" && document.querySelector("[data-watch-advanced-summary]")?.textContent?.includes("防抖 30s · 冷却 20m · 并发 2 · 60/时")'
    ),
    true,
    'Auto-watch rule must remove senderMode dropdown, always show target picker with clear hint & 群内全部成员与外部机器人 summary, default maxPerHour=60, and live advanced summary'
  )
  assert.equal(
    await evaluate(
      '!document.body.innerText.includes("im:message.group_msg") && !document.body.innerText.includes("手动添加单个 ID") && !document.querySelector("[data-watch-list]") && !document.querySelector(".watch-manual-fold") && !document.querySelector("[data-watch-chat-search]") && !document.querySelector("[data-watch-chats-picker] .chip")'
    ),
    true,
    'Auto-watch section must omit im:message.group_msg hint, watch-chat chips/search, and manual single-ID entry'
  )
  // Capture default newly-added watch rule state (0 targets selected -> 群内全部成员与外部机器人)
  await shot('12a-editor-watch-default-582-dark', '群内全部成员与外部机器人')
  // Check 1 group -> duplicate room select disappears, replaced by 选择监听对象（线上监控告警群） + 读取成员与机器人
  await click('input[data-watch-chat="ops-alert"]')
  assert.equal(
    await evaluate(
      '!document.querySelector("[data-watch-chats-picker] .chip") && !document.querySelector("select[data-watch-room]") && document.body.innerText.includes("选择监听对象（线上监控告警群）") && document.querySelector("[data-watch-head-summary]")?.textContent?.includes("1 个群 · 群内全部成员与外部机器人")'
    ),
    true,
    'Checking a single watch group must hide duplicate room select, show 选择监听对象（线上监控告警群）, and keep 群内全部成员与外部机器人 summary'
  )
  // Check a 2nd group -> room select reappears for choosing which group to fetch from; then uncheck 2nd group
  await click('input[data-watch-chat="project"]')
  assert.equal(
    await evaluate('!!document.querySelector("select[data-watch-room]")'),
    true,
    'Checking multiple watch groups must show room select dropdown'
  )
  await click('input[data-watch-chat="project"]')
  assert.equal(
    await evaluate('!document.querySelector("select[data-watch-room]") && document.body.innerText.includes("选择监听对象（线上监控告警群）")'),
    true
  )
  // Verify enabling & saving a rule with 0 selected targets (empty senderIds -> any_sender) succeeds without error
  await click('input[data-watch-bool="enabled"]')
  await act('save')
  await wait('已保存「云帆助手」')
  await act('watchMembers')
  await wait('已从「线上监控告警群」读取到 2 位成员、2 个外部机器人（已自动排除本插件内已绑定的机器人）。')
  await wait('告警机器人')
  await assertNotClipped('[data-watch-feedback]')
  await click('input[data-watch-sender="ext-alert-bot"]')
  assert.equal(
    await evaluate(
      'document.querySelector("[data-watch-head-summary]")?.textContent?.includes("1 个群 · 告警机器人 · 防抖")'
    ),
    true,
    'Selecting 1 watch target must display its name in the rule header summary'
  )
  await click('input[data-watch-sender="colleague"]')
  assert.equal(
    await evaluate(
      'document.querySelectorAll(".chip").length === 2 && document.body.innerText.includes("机器人") && document.body.innerText.includes("成员") && document.querySelector("[data-watch-head-summary]")?.textContent?.includes("1 个群 · 告警机器人 等 2 个对象 · 防抖")'
    ),
    true,
    'Selected member and external bot chips with badges must render cleanly and update header summary to 告警机器人 等 2 个对象'
  )
  await shot('12b-editor-watch-582-dark', '防刷屏与高级过滤（高级）')
  await theme('light')
  await shot('12c-editor-watch-582-light', '告警机器人')

  // Click 防刷屏与高级过滤（高级） to verify expand & non-clipping of advanced fields
  await theme('dark')
  await click('details.watch-advanced > summary')
  assert.equal(
    await evaluate(
      'document.querySelector("details.watch-advanced")?.open === true && document.querySelector("textarea[data-watch-lines=\\"excludePatterns\\"]").getBoundingClientRect().height > 20'
    ),
    true,
    'Clicking 防刷屏与高级过滤（高级） must expand and reveal advanced fields'
  )
  await assertNotClipped('details.watch-advanced')
  await shot('12f-editor-watch-adv-582-dark', '排除关键词 / 正则')

  await size(1080, 900)
  await theme('dark')
  assert.equal(
    await evaluate(
      'Math.abs(document.querySelector(".watch-rule-body").firstElementChild.getBoundingClientRect().left - document.querySelector(".watch-rule-copy strong").getBoundingClientRect().left) <= 1.5'
    ),
    true,
    'Expanded rule body must remain left-aligned with title text at 1080px'
  )
  await shot('12d-editor-watch-1080-dark', '读取成员与机器人')
  await size(390, 820)
  await theme('dark')
  await assertNotClipped('#dmSessionMode')
  await assertNotClipped('#group-overrides')
  await assertNotClipped('details.watch-advanced')
  await shot('12e-editor-watch-390-dark', '群消息监听（免@监听）')

  // Test collapsing and re-expanding rule card via header toggle
  await size(582, 860)
  await click('.watch-expand-btn')
  assert.equal(
    await evaluate('!document.querySelector(".watch-rule-body")'),
    true,
    'Clicking 收起 must collapse rule body'
  )
  await click('.watch-expand-btn')
  assert.equal(
    await evaluate('!!document.querySelector(".watch-rule-body")'),
    true,
    'Clicking 展开 must re-expand rule body'
  )

  // Save editor changes & verify persistence across reload
  await size(582, 860)
  await act('save')
  await wait('已保存「云帆助手」')
  await command('reload')
  await wait('私聊固定会话')
  await wait('群默认固定会话')
  await wait('按群固定会话 2 群')
  await wait('私聊独立话题')
  await wait('群直接引用')
  await wait('含按群覆盖')
  await wait('私发主人确认')
  await wait('免@监听 1 条')
  await size(582, 860)
  await theme('dark')
  await shot('12g-main-after-3tier-582-dark', '私聊固定会话')
  console.log('PASS Bot 编辑页 3 种回复样式预览 + 3 层会话与回复方式 + 紧凑双层折叠按群覆盖 + 群消息监听保存与重载')

  // 3. Add Robot & Permission Checkboxes + Auth Link & QR Code
  await size(582, 860)
  await theme('dark')
  await act('addApp')
  await wait('必选权限')
  // Verify required checkboxes are checked & disabled, optional are checked & enabled
  assert.equal(
    await evaluate(
      'document.querySelectorAll("input[data-perm][disabled][checked]").length===2 && document.querySelectorAll("input[data-perm]:not([disabled])").length===6'
    ),
    true,
    'Permission checkboxes must have 2 locked required + 6 toggleable optional'
  )
  // Uncheck one optional permission and open scope names fold
  await click('input[data-perm="emoji_reaction"]')
  await click('#scope-details summary')
  await act('authorize')
  await wait('在浏览器打开飞书授权')
  await act('qr')
  await command('wait', '--selector', '#qr canvas')
  await shot('13-add-perms-qr-582-dark', '最终生效权限以飞书授权确认页展示为准', true)
  await theme('light')
  await shot('14-add-perms-qr-582-light', '最终生效权限以飞书授权确认页展示为准', true)
  await size(1080, 900)
  await theme('dark')
  await shot('15-add-perms-qr-1080-dark', '在浏览器打开飞书授权', true)
  await act('cancel')
  await wait('生成授权链接 / 二维码')

  // Switch to Bind Existing App tab
  await size(582, 860)
  await theme('dark')
  await click('[data-act="setupTab"][data-value="manual"]')
  await shot('16-add-manual-582-dark', '保存并自动连接')

  // 4. Bind existing app -> auto-connect -> Simplified Pairing Card (pure alphanumeric code + copy + single guidance)
  await field('#appId', 'cli_newbot0000000003')
  await field('#secret', 'test-only-secret-3')
  await act('manual')
  await wait('验证本人身份')
  const code = await evaluate('document.querySelector("#pair-code").textContent')
  assert.match(String(code), /^ORCA-[A-Z0-9]{6}$/, 'Pairing code must be pure alphanumeric: ' + code)
  await size(582, 860)
  await theme('dark')
  await shot('17-pairing-582-dark', '打开飞书，私聊该机器人并发送上方配对码即可完成验证')
  await theme('light')
  await shot('18-pairing-582-light', '复制配对码')
  await size(1080, 900)
  await theme('dark')
  await shot('19-pairing-1080-dark', '刷新配对码')
  // Test refresh pairing code produces new pure alphanumeric code
  await act('refreshPair')
  const nextCode = await evaluate('document.querySelector("#pair-code").textContent')
  assert.match(String(nextCode), /^ORCA-[A-Z0-9]{6}$/)
  assert.notEqual(nextCode, code)
  console.log('PASS 简化配对卡片、纯字母数字配对码与刷新验证')

  // 5. Narrow 390px responsive & empty welcome state
  await size(390, 820)
  await theme('dark')
  await shot('20-narrow-390-dark', '飞书连接')
  await goto('/blank/')
  await size(582, 720)
  await theme('dark')
  await shot('21-empty-582-dark', '添加飞书机器人')
  await theme('light')
  await shot('22-empty-582-light', '添加飞书机器人')
  console.log('PASS 全部 30 张亮暗色多尺寸视觉验收截图完成')
} catch (err) {
  if (page) {
    console.error(
      await command('snapshot', '--interactive')
        .then((r) => r.snapshot.slice(-1600))
        .catch(() => '')
    )
  }
  throw err
} finally {
  if (page && driver === 'orca') await command('tab', 'close').catch(() => {})
  if (abOpen) await runAb('close').catch(() => {})
  await stopUI()
}
