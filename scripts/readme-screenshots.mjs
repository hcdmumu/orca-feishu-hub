import { createServer } from 'node:http'
import { execFile, execFileSync } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdirSync, readFileSync, writeFileSync, rmSync, statSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'

const execFileAsync = promisify(execFile)
const { PNG } = createRequire(import.meta.url)('pngjs')

const OUT_DIR = 'docs/screenshots'
const TMP_DIR = '/tmp/orca-feishu-readme-shots-' + process.pid
const AB_CLI = process.env.AGENT_BROWSER_COMMAND || 'agent-browser'
const AB_SESSION = 'feishu-readme-' + process.pid
const VIEWPORT_WIDTH = 780
const VIEWPORT_HEIGHT = 900
const DPR = 2

function makeAvatarPng(palette, shape) {
  const size = 96
  const png = new PNG({ width: size, height: size })
  const [r1, g1, b1, r2, g2, b2] = palette
  const cx = size / 2
  const cy = size / 2
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (size * y + x) << 2
      const t = (x * 0.6 + y * 0.8) / (size * 1.4)
      let R = Math.round(r1 + (r2 - r1) * t)
      let G = Math.round(g1 + (g2 - g1) * t)
      let B = Math.round(b1 + (b2 - b1) * t)
      const dx = x - cx
      const dy = y - cy
      const dist = Math.hypot(dx, dy)
      let emblem = false
      if (shape === 'diamond') {
        const manhattan = Math.abs(dx) + Math.abs(dy)
        emblem = manhattan < 24 && manhattan > 11
      } else if (shape === 'shield') {
        const ring = dist < 24 && dist > 15
        const dot = dist < 7
        emblem = ring || dot
      } else {
        const bar1 = Math.abs(dx + 9) < 4.5 && Math.abs(dy) < 18
        const bar2 = Math.abs(dx - 9) < 4.5 && Math.abs(dy) < 18
        const mid = Math.abs(dy) < 4.5 && Math.abs(dx) < 12
        emblem = bar1 || bar2 || mid
      }
      if (emblem) {
        R = 255
        G = 255
        B = 255
      }
      png.data[idx] = R
      png.data[idx + 1] = G
      png.data[idx + 2] = B
      png.data[idx + 3] = 255
    }
  }
  return 'data:image/png;base64,' + PNG.sync.write(png).toString('base64')
}

const AVATAR_DEV = makeAvatarPng([37, 99, 235, 14, 165, 233], 'diamond')
const AVATAR_ONCALL = makeAvatarPng([5, 150, 105, 20, 184, 166], 'shield')
const AVATAR_PERSONAL = makeAvatarPng([109, 40, 217, 139, 92, 246], 'hub')

const ALL_SCOPES = JSON.parse(readFileSync('plugin/scopes.json', 'utf8'))

const DEMO_GROUPS = [
  { id: 'grp-core-dev', name: '核心研发迭代群' },
  { id: 'grp-oncall', name: '线上告警值班群' },
  { id: 'grp-prod-review', name: '产品评审讨论群' },
  { id: 'grp-qa-sync', name: '测试联调群' }
]

const DEMO_MEMBERS_BY_ROOM = {
  'grp-core-dev': [
    { id: 'usr-chenyu', name: '陈宇' },
    { id: 'usr-zhoulan', name: '周岚' },
    { id: 'usr-wanggong', name: '王工' }
  ],
  'grp-oncall': [
    { id: 'usr-chenyu', name: '陈宇' },
    { id: 'usr-wanggong', name: '王工' }
  ],
  'grp-prod-review': [
    { id: 'usr-zhoulan', name: '周岚' },
    { id: 'usr-chenyu', name: '陈宇' }
  ],
  'grp-qa-sync': [
    { id: 'usr-wanggong', name: '王工' },
    { id: 'usr-zhoulan', name: '周岚' }
  ]
}

const DEMO_BOTS_BY_ROOM = {
  'grp-oncall': [
    {
      id: 'bot-alert-monitor',
      openId: 'bot-alert-monitor',
      appId: 'ext-alert-monitor',
      name: '监控告警机器人',
      kind: 'bot'
    },
    {
      id: 'bot-ci-notify',
      openId: 'bot-ci-notify',
      appId: 'ext-ci-notify',
      name: 'CI 发布通知机器人',
      kind: 'bot'
    }
  ]
}

const DEMO_ORCA_BOTS = [
  { id: 'bot-dev', name: '研发助手' },
  { id: 'bot-oncall', name: '值班哨兵' },
  { id: 'bot-personal', name: '私人助理' }
]

const DEMO_CHATS_BY_BOT = {
  'bot-dev': [
    { id: 'chat-home', name: 'Home 主会话', rawName: 'Home', home: true, closed: false },
    { id: 'chat-order-perf', name: '订单服务 · 性能排查主线', home: false, closed: false },
    { id: 'chat-v2-api', name: 'V2.0 接口设计讨论', home: false, closed: false }
  ],
  'bot-oncall': [
    { id: 'chat-oncall-home', name: 'Home 主会话', rawName: 'Home', home: true, closed: false },
    { id: 'chat-oncall-log', name: '值班应急排障记录', home: false, closed: false }
  ],
  'bot-personal': [
    { id: 'chat-personal-home', name: 'Home 主会话', rawName: 'Home', home: true, closed: false }
  ]
}

function createDemoModel() {
  const now = Date.now()
  const apps = new Map()

  apps.set('app-dev-collab', {
    scope: 'app-dev-collab',
    name: '研发协作助手',
    avatar: AVATAR_DEV,
    connected: true,
    online: true,
    paired: true,
    status: '在线',
    revision: 12,
    groups: DEMO_GROUPS,
    people: [
      { id: 'usr-chenyu', name: '陈宇' },
      { id: 'usr-zhoulan', name: '周岚' },
      { id: 'usr-wanggong', name: '王工' }
    ],
    lastMemberFetch: null,
    rules: {
      dm: true,
      groups: ['grp-core-dev', 'grp-prod-review'],
      members: [],
      delegate: false,
      history: 12,
      fallback: 'dev-helper',
      features: [
        {
          key: 'dev-helper',
          bot: 'bot-dev',
          name: '研发助手',
          alias: 'dev',
          enabled: true,
          public: true,
          dm: true,
          dmSessionMode: 'reuse',
          dmPolicy: { kind: 'bind', chat: 'chat-home', consent: true },
          groupAt: true,
          groupReplyMode: 'thread',
          groupReplyModeOverrides: {
            'grp-core-dev': 'quote'
          },
          groupPolicyOverrides: {
            'grp-core-dev': { kind: 'bind', chat: 'chat-order-perf', consent: true },
            'grp-prod-review': { kind: 'bind', chat: 'chat-v2-api', consent: true }
          },
          groups: ['grp-core-dev', 'grp-prod-review'],
          members: ['usr-chenyu', 'usr-zhoulan'],
          memberAccessMode: 'selected',
          groupConfirmMode: 'owner_dm',
          delegate: false,
          needsYouToOwnerDm: true,
          autoWatch: [],
          mode: '流式卡片',
          policy: { kind: 'new' }
        },
        {
          key: 'oncall-sentinel',
          bot: 'bot-oncall',
          name: '值班哨兵',
          alias: 'alert',
          enabled: true,
          public: true,
          dm: false,
          dmSessionMode: 'reuse',
          dmPolicy: { kind: 'new' },
          groupAt: true,
          groupReplyMode: 'thread',
          groupReplyModeOverrides: {},
          groupPolicyOverrides: {},
          groups: ['grp-oncall'],
          members: [],
          memberAccessMode: 'owner_and_group_members',
          groupConfirmMode: 'owner_dm',
          delegate: false,
          needsYouToOwnerDm: true,
          autoWatch: [
            {
              id: 'rule-order-5xx',
              name: '订单网关 · 5xx 异常率告警',
              enabled: true,
              chatIds: ['grp-oncall'],
              senderMode: 'specific_senders',
              senderIds: ['bot-alert-monitor'],
              includePatterns: ['5xx|502|503|异常率', 'order-gateway'],
              excludePatterns: ['已恢复|RESOLVED|演练'],
              debounceSec: 30,
              cooldownMin: 20,
              maxConcurrent: 2,
              maxPerHour: 60,
              escalatePatterns: ['P0|CRITICAL', '连续失败'],
              instructionPrompt:
                '先汇总异常接口、影响范围与初步根因；若为瞬时抖动已自愈，仅贴表情确认免刷屏。',
              allowLowNoiseReaction: true,
              needsYouToOwnerDm: true
            },
            {
              id: 'rule-api-latency',
              name: 'API 延迟超阈值告警',
              enabled: true,
              chatIds: ['grp-oncall'],
              senderMode: 'specific_senders',
              senderIds: ['bot-alert-monitor'],
              includePatterns: ['P99|延迟超阈值|响应超时'],
              excludePatterns: ['已恢复'],
              debounceSec: 45,
              cooldownMin: 30,
              maxConcurrent: 2,
              maxPerHour: 40,
              escalatePatterns: ['P0|核心链路降级'],
              instructionPrompt: '核对近 15 分钟 P99 耗时与上游依赖变化，给出 3 条以内排查建议。',
              allowLowNoiseReaction: true,
              needsYouToOwnerDm: true
            }
          ],
          mode: '简洁文本',
          policy: { kind: 'new' }
        }
      ]
    },
    logs: [
      { time: now - 180000, note: '已完成群聊目录同步（4 个已加入群）' },
      { time: now - 540000, note: '飞书长连接运行正常，已同步最新机器人头像与名称' }
    ],
    auth: null
  })

  apps.set('app-oncall-watch', {
    scope: 'app-oncall-watch',
    name: '值班告警哨兵',
    avatar: AVATAR_ONCALL,
    connected: true,
    online: true,
    paired: true,
    status: '在线',
    revision: 5,
    groups: DEMO_GROUPS,
    people: [...DEMO_BOTS_BY_ROOM['grp-oncall'], ...DEMO_MEMBERS_BY_ROOM['grp-oncall']],
    lastMemberFetch: null,
    rules: {
      dm: false,
      groups: ['grp-oncall'],
      members: [],
      delegate: false,
      history: 15,
      fallback: 'oncall-main',
      features: [
        {
          key: 'oncall-main',
          bot: 'bot-oncall',
          name: '值班哨兵',
          alias: 'alert',
          enabled: true,
          public: true,
          dm: false,
          dmSessionMode: 'reuse',
          dmPolicy: { kind: 'new' },
          groupAt: true,
          groupReplyMode: 'thread',
          groupReplyModeOverrides: {},
          groupPolicyOverrides: {},
          groups: ['grp-oncall'],
          members: [],
          memberAccessMode: 'owner_and_group_members',
          groupConfirmMode: 'owner_dm',
          delegate: false,
          needsYouToOwnerDm: true,
          autoWatch: structuredClone(apps.get('app-dev-collab').rules.features[1].autoWatch),
          mode: '流式卡片',
          policy: { kind: 'new' }
        }
      ]
    },
    logs: [],
    auth: null
  })

  apps.set('app-personal-hub', {
    scope: 'app-personal-hub',
    name: '个人总管',
    avatar: AVATAR_PERSONAL,
    connected: true,
    online: true,
    paired: true,
    status: '在线',
    revision: 3,
    groups: DEMO_GROUPS,
    people: [],
    lastMemberFetch: null,
    rules: {
      dm: true,
      groups: [],
      members: [],
      delegate: false,
      history: 8,
      fallback: 'personal-main',
      features: [
        {
          key: 'personal-main',
          bot: 'bot-personal',
          name: '私人助理',
          alias: 'me',
          enabled: true,
          public: false,
          dm: true,
          dmSessionMode: 'reuse',
          dmPolicy: { kind: 'bind', chat: 'chat-personal-home', consent: true },
          groupAt: false,
          groupReplyMode: 'thread',
          groupReplyModeOverrides: {},
          groupPolicyOverrides: {},
          groups: [],
          members: [],
          memberAccessMode: 'owner_only',
          groupConfirmMode: 'owner_dm',
          delegate: false,
          needsYouToOwnerDm: true,
          autoWatch: [],
          mode: '简洁文本',
          policy: { kind: 'new' }
        }
      ]
    },
    logs: [],
    auth: null
  })

  let activeScope = 'app-dev-collab'
  let wizardDraft = null

  function appList() {
    return [...apps.values()].map((a) => ({
      key: a.scope,
      name: a.name,
      avatar: a.avatar,
      connected: a.connected,
      online: a.online,
      paired: a.paired,
      status: a.status
    }))
  }

  function snapshotOf(scopeKey) {
    const target = scopeKey === '__wizard__' ? wizardDraft : apps.get(scopeKey || activeScope)
    if (!target) {
      return {
        scope: '',
        apps: appList(),
        sender: 'plugin:feishu-topics',
        connected: false,
        status: '未连接',
        app: '',
        avatar: '',
        paired: false,
        registered: false,
        pairing: null,
        problem: '',
        revision: 0,
        rules: { dm: true, groups: [], members: [], delegate: false, history: 12, fallback: '', features: [] },
        groups: [],
        people: [],
        botScanWarning: '',
        lastMemberFetch: null,
        checks: [],
        logs: [],
        diff: { missing: [], extra: [] },
        ipc: { ready: true, socketPath: '~/Library/Application Support/orca/feishu-hub/ipc.sock' },
        auth: null,
        jobs: [],
        topics: []
      }
    }
    return {
      scope: target.scope,
      apps: appList(),
      sender: 'plugin:feishu-topics',
      connected: target.connected,
      status: target.status,
      app: target.name,
      avatar: target.avatar,
      paired: target.paired,
      registered: target.paired,
      pairing: null,
      problem: '',
      revision: target.revision,
      rules: structuredClone(target.rules),
      groups: target.groups,
      people: target.people,
      botScanWarning: '',
      lastMemberFetch: target.lastMemberFetch,
      checks: ALL_SCOPES,
      logs: target.logs,
      diff: { missing: [], extra: [] },
      ipc: { ready: true, socketPath: '~/Library/Application Support/orca/feishu-hub/ipc.sock' },
      auth: target.auth,
      jobs: [],
      topics: []
    }
  }

  function handle(action, data = {}) {
    const scopeKey = data.scope || activeScope
    if (action === 'snapshot') return snapshotOf(scopeKey)
    if (action === 'selectApp') {
      if (data.scope && apps.has(data.scope)) activeScope = data.scope
      return snapshotOf(activeScope)
    }
    if (action === 'addApp') {
      wizardDraft = {
        scope: '__wizard__',
        name: '',
        avatar: '',
        connected: false,
        online: false,
        paired: false,
        status: '未连接',
        revision: 0,
        groups: [],
        people: [],
        lastMemberFetch: null,
        rules: { dm: true, groups: [], members: [], delegate: false, history: 12, fallback: '', features: [] },
        logs: [],
        auth: null
      }
      activeScope = '__wizard__'
      return snapshotOf('__wizard__')
    }
    if (action === 'authorize') {
      const target = apps.get(scopeKey) || wizardDraft
      if (target) {
        target.auth = {
          url: 'https://open.feishu.cn/app-auth-demo/orca-feishu-hub',
          expires: Date.now() + 9 * 60 * 1000
        }
      }
      return target?.auth || null
    }
    if (action === 'cancel') {
      const target = apps.get(scopeKey) || wizardDraft
      if (target) target.auth = null
      return null
    }
    if (action === 'abandon') {
      wizardDraft = null
      activeScope = 'app-dev-collab'
      return null
    }
    if (action === 'bots') return DEMO_ORCA_BOTS
    if (action === 'chats') return DEMO_CHATS_BY_BOT[data.bot] || []
    if (action === 'groups') {
      const target = apps.get(scopeKey)
      if (target) target.groups = DEMO_GROUPS
      return snapshotOf(scopeKey)
    }
    if (action === 'members') {
      const target = apps.get(scopeKey)
      if (target) {
        const room = String(data.room || '')
        const roomEntry = DEMO_GROUPS.find((g) => g.id === room)
        const roomMembers = DEMO_MEMBERS_BY_ROOM[room] || []
        const roomBots = data.includeBots ? DEMO_BOTS_BY_ROOM[room] || [] : []
        const merged = new Map()
        for (const p of [...target.people, ...roomMembers, ...roomBots]) {
          merged.set(p.id, p)
        }
        target.people = [...merged.values()]
        target.lastMemberFetch = {
          room,
          roomName: roomEntry?.name || room,
          includeBots: Boolean(data.includeBots),
          totalMembers: roomMembers.length + 1,
          selectableMembers: roomMembers.length,
          selectableBots: roomBots.length,
          ownerIncluded: true,
          at: Date.now()
        }
      }
      return snapshotOf(scopeKey)
    }
    if (action === 'save') {
      const target = apps.get(scopeKey)
      if (target && data.rules) {
        target.rules = structuredClone(data.rules)
        target.revision += 1
      }
      return snapshotOf(scopeKey)
    }
    return snapshotOf(scopeKey)
  }

  return { handle }
}

async function runAb(...args) {
  const { stdout } = await execFileAsync(AB_CLI, ['--session', AB_SESSION, ...args, '--json'], {
    maxBuffer: 16 * 1024 * 1024,
    timeout: 30000
  })
  const parsed = JSON.parse(stdout)
  if (!parsed.success) {
    throw new Error('agent-browser failed: ' + (parsed.error || args.join(' ')))
  }
  return parsed.data
}

async function evalJs(expr) {
  const res = await runAb('eval', '-b', Buffer.from(expr, 'utf8').toString('base64'))
  return res?.result
}

async function clickSel(selector) {
  const ok = await evalJs(
    `(() => {
      const el = document.querySelector(${JSON.stringify(selector)});
      if (!el || el.disabled) return false;
      el.click();
      return true;
    })()`
  )
  if (!ok) throw new Error('Failed to click selector: ' + selector)
}

async function setTheme(mode) {
  await runAb('set', 'media', mode)
  await evalJs(`document.documentElement.className = ${JSON.stringify(mode)}`)
  await new Promise((r) => setTimeout(r, 180))
}

function cropAndSavePng(srcPath, destPath, cropBox, bgRgb, padTopPx, padBottomPx) {
  const raw = readFileSync(srcPath)
  const src = PNG.sync.read(raw)
  const sx = Math.max(0, Math.min(src.width - 1, Math.round(cropBox.x)))
  const sy = Math.max(0, Math.min(src.height - 1, Math.round(cropBox.y)))
  const sw = Math.max(1, Math.min(src.width - sx, Math.round(cropBox.w)))
  const sh = Math.max(1, Math.min(src.height - sy, Math.round(cropBox.h)))

  const outH = sh + padTopPx + padBottomPx
  const out = new PNG({ width: sw, height: outH })
  const [br, bg, bb] = bgRgb
  for (let i = 0; i < out.data.length; i += 4) {
    out.data[i] = br
    out.data[i + 1] = bg
    out.data[i + 2] = bb
    out.data[i + 3] = 255
  }
  for (let y = 0; y < sh; y++) {
    const srcStart = ((sy + y) * src.width + sx) << 2
    const dstStart = ((y + padTopPx) * sw) << 2
    src.data.copy(out.data, dstStart, srcStart, srcStart + (sw << 2))
  }
  const candidates = [
    PNG.sync.write(out, { colorType: 2, deflateLevel: 9, deflateStrategy: 0, filterType: -1 }),
    PNG.sync.write(out, { colorType: 2, deflateLevel: 9, deflateStrategy: 1, filterType: 4 }),
    PNG.sync.write(out, { colorType: 2, deflateLevel: 9, deflateStrategy: 3, filterType: 4 })
  ]
  const buf = candidates.reduce((best, cur) => (cur.length < best.length ? cur : best))
  writeFileSync(destPath, buf)
  try {
    const palOut = join(TMP_DIR, 'opt-' + Math.random().toString(36).slice(2) + '.png')
    execFileSync(
      'ffmpeg',
      [
        '-y',
        '-v',
        'error',
        '-i',
        destPath,
        '-vf',
        'split[s0][s1];[s0]palettegen=max_colors=256:reserve_transparent=0[p];[s1][p]paletteuse=dither=none',
        '-compression_level',
        '9',
        palOut
      ],
      { timeout: 15000 }
    )
    const palBuf = readFileSync(palOut)
    if (palBuf.length > 0 && palBuf.length < buf.length) {
      writeFileSync(destPath, palBuf)
    }
  } catch {
    // Keep lossless RGB PNG if ffmpeg is unavailable
  }
  const bytes = statSync(destPath).size
  console.log(
    `SAVED ${destPath} (${sw}x${outH}, ${(bytes / 1024).toFixed(1)} KB)`
  )
}

async function captureRegion(filename, selector, padTop = 24, padBottom = 26) {
  // Hide transient toast notifications so screenshots stay crisp and unobstructed
  await evalJs('(() => { const n = document.querySelector("#notice"); if (n) n.hidden = true; })()')
  await evalJs('window.scrollTo(0, 0)')
  await new Promise((r) => setTimeout(r, 140))

  // Verify zero horizontal overflow
  const noOverflow = await evalJs('document.documentElement.scrollWidth <= window.innerWidth')
  if (!noOverflow) {
    throw new Error('Horizontal overflow detected before capturing ' + filename)
  }

  const metrics = await evalJs(`(() => {
    const targets = ${JSON.stringify(Array.isArray(selector) ? selector : [selector])};
    let top = Infinity, bottom = -Infinity;
    for (const sel of targets) {
      const el = document.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      top = Math.min(top, r.top + window.scrollY);
      bottom = Math.max(bottom, r.bottom + window.scrollY);
    }
    const bgStr = getComputedStyle(document.body).backgroundColor || 'rgb(13, 13, 16)';
    const m = bgStr.match(/\\d+/g) || ['13', '13', '16'];
    return {
      top,
      bottom,
      width: window.innerWidth,
      docHeight: document.documentElement.scrollHeight,
      dpr: window.devicePixelRatio || 2,
      bgRgb: [Number(m[0]), Number(m[1]), Number(m[2])]
    };
  })()`)

  if (!metrics) {
    throw new Error('Target selector not found for ' + filename + ': ' + JSON.stringify(selector))
  }

  const tmpShot = join(TMP_DIR, filename)
  await runAb('screenshot', '--full', tmpShot)
  const dpr = metrics.dpr
  const y0 = Math.max(0, metrics.top * dpr - 2)
  const y1 = Math.min(metrics.docHeight * dpr, metrics.bottom * dpr + 2)
  cropAndSavePng(
    tmpShot,
    join(OUT_DIR, filename),
    {
      x: 0,
      y: y0,
      w: metrics.width * dpr,
      h: y1 - y0
    },
    metrics.bgRgb,
    Math.round(padTop * dpr),
    Math.round(padBottom * dpr)
  )
}

async function main() {
  mkdirSync(OUT_DIR, { recursive: true })
  mkdirSync(TMP_DIR, { recursive: true })

  const model = createDemoModel()
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store')
    try {
      if (req.url === '/bridge' && req.method === 'POST') {
        let body = ''
        for await (const chunk of req) body += chunk
        const { action, data } = JSON.parse(body)
        res.setHeader('Content-Type', 'application/json')
        res.end(JSON.stringify({ ok: true, data: model.handle(action, data) }))
        return
      }
      if (req.url === '/') {
        res.setHeader('Content-Type', 'text/html; charset=utf-8')
        const html = readFileSync('plugin/panel.html', 'utf8').replace(
          '<body>',
          '<body><script>window.orca={shell:{openExternal:async()=>({opened:true})},plugin:{on:()=>{},request:async(_,d)=>(await fetch("./bridge",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(d)})).json()}}</script>'
        )
        res.end(html)
        return
      }
      if (req.url === '/panel.css' || req.url === '/panel.js') {
        res.setHeader('Content-Type', req.url.endsWith('.css') ? 'text/css' : 'text/javascript')
        res.end(readFileSync('plugin' + req.url))
        return
      }
      res.writeHead(404)
      res.end()
    } catch (err) {
      res.setHeader('Content-Type', 'application/json')
      res.end(JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) }))
    }
  })

  const baseUrl = await new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address()
      resolve(`http://127.0.0.1:${addr.port}`)
    })
  })

  try {
    await runAb('open', baseUrl + '/')
    await runAb('set', 'viewport', String(VIEWPORT_WIDTH), String(VIEWPORT_HEIGHT), String(DPR))
    await setTheme('dark')
    await runAb('wait', '--text', '通用路由与上下文')
    await runAb('wait', '--text', '研发助手')

    // 1. Multi-app overview & bot bindings (Dark)
    await captureRegion('01-overview-multi-app.png', ['.top-bar', '#troubleshoot'], 18, 24)

    // Open 研发助手 editor
    await clickSel('[data-act="edit"][data-value="dev-helper"]')
    await runAb('wait', '--text', '会话与回复方式')
    await runAb('wait', '#dmPolicyChat:has(option[value="chat-home"])')

    // 2. Reply style & live preview (Dark) - Streaming card preview (already default on dev-helper so dirty stays false)
    await runAb('wait', '--text', '单卡实时流式刷新')
    await captureRegion(
      '02-reply-style.png',
      ['#app section.group:nth-of-type(2)'],
      24,
      26
    )

    // 3. Three-tier session & reply settings (Dark)
    // Expand 核心研发迭代群 row, keep 产品评审讨论群 collapsed, and trigger genuine auto-save status indicator
    await clickSel('[data-act="toggleGroupOverrideRow"][data-value="grp-core-dev"]')
    await runAb('wait', '[data-group-override-desc="grp-core-dev"]')
    await runAb('select', '#dmPolicyChat', 'chat-v2-api')
    await runAb('wait', '#session-save-status.show.ok')
    await runAb('select', '#dmPolicyChat', 'chat-home')
    await runAb('wait', '#session-save-status.show.ok')
    await captureRegion('03-session-and-reply.png', '#session-reply-section', 24, 26)

    // 4. Access & security boundaries (Dark)
    await clickSel('[data-act="members"]')
    await runAb('wait', '--text', '已从「核心研发迭代群」读取到 3 位可勾选成员')
    await captureRegion(
      '04-access-and-security.png',
      ['#app section.group:nth-of-type(4)'],
      22,
      26
    )

    // 5. Auto-watch (Zero-@ group message monitoring) (Dark)
    await clickSel('[data-act="back"]')
    await runAb('wait', '--text', '值班告警哨兵')
    await clickSel('[data-robot-card="app-oncall-watch"] .robot-tab-main')
    await runAb('wait', '--text', '值班哨兵')
    await clickSel('[data-act="edit"][data-value="oncall-main"]')
    await runAb('wait', '--text', '群消息监听（免@监听）')
    await clickSel('[data-act="toggleWatchExpand"][data-value="rule-order-5xx"]')
    await runAb('wait', '[data-watch-body="rule-order-5xx"]')
    await clickSel('[data-act="watchMembers"]')
    await runAb('wait', '--text', '监控告警机器人')
    await clickSel('#watch-adv-rule-order-5xx > summary')
    await runAb('wait', '--text', '排除关键词 / 正则')
    await captureRegion('05-auto-watch.png', '#auto-watch-section', 24, 26)

    // 6. Light theme appearance + One-click OAuth onboarding & permission scopes
    await clickSel('[data-act="back"]')
    await runAb('wait', '--text', 'Feishu Hub')
    await setTheme('light')
    await clickSel('[data-act="addApp"]')
    await runAb('wait', '--text', '应用权限范围')
    await clickSel('[data-act="authorize"]')
    await runAb('wait', '--text', '在浏览器打开飞书授权')
    await clickSel('[data-act="qr"]')
    await runAb('wait', '#qr canvas')
    await captureRegion('06-light-theme.png', ['.stack > .between', '#app section.group:last-of-type'], 20, 26)
  } finally {
    await runAb('close').catch(() => {})
    server.close()
    rmSync(TMP_DIR, { recursive: true, force: true })
  }
}

await main()
