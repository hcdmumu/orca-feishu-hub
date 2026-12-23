import {
  effectiveReplyMode,
  requireThat,
  safe,
  sanitizeOutbound,
  type Ticket,
  type Feature,
  type Topic,
  type Job,
  type Click
} from './model'

const plain = (content: string) => ({ tag: 'plain_text', content })
const md = (content: string) => ({ tag: 'markdown', content })
const LONG_BODY_CHAR_LIMIT = 600
const LONG_BODY_LINE_LIMIT = 10
const PREVIEW_CHAR_LIMIT = 360
const PREVIEW_LINE_LIMIT = 6

function collapsiblePanel(headerTitle: string, elements: unknown[], expanded = false) {
  return {
    tag: 'collapsible_panel',
    expanded,
    border: { color: 'grey', corner_radius: '5px' },
    padding: '8px 12px',
    header: {
      title: md(headerTitle),
      vertical_align: 'center',
      icon: { tag: 'standard_icon', token: 'down-small-ccm_outlined', size: '16px 16px' },
      icon_position: 'right',
      icon_expanded_angle: -180
    },
    elements
  }
}

function closeUnclosedFence(text: string): string {
  const fences = text.match(/```/g)
  if (fences && fences.length % 2 === 1) return text + '\n```'
  return text
}

function buildBodyPreview(
  body: string,
  maxLines = PREVIEW_LINE_LIMIT,
  maxChars = PREVIEW_CHAR_LIMIT
): string {
  const lines = body.replace(/\r\n?/g, '\n').split('\n')
  const picked: string[] = []
  let chars = 0
  for (const line of lines) {
    if (picked.length >= maxLines) break
    const lineChars = Array.from(line)
    const sepLen = picked.length > 0 ? 1 : 0
    if (chars + sepLen + lineChars.length > maxChars) {
      if (picked.length === 0) {
        const slice = lineChars.slice(0, Math.max(1, maxChars - 1)).join('').trimEnd()
        picked.push(slice)
      }
      break
    }
    picked.push(line)
    chars += sepLen + lineChars.length
  }
  const preview = closeUnclosedFence(picked.join('\n').trimEnd())
  if (!preview) {
    return Array.from(body).slice(0, Math.max(1, maxChars - 1)).join('').trimEnd() + '…'
  }
  if (preview.endsWith('…')) return preview
  return preview.includes('\n') ? preview + '\n…' : preview + '…'
}
const action = (
  text: string,
  token: string,
  pick?: number,
  type: 'primary' | 'default' = 'primary',
  extra?: Record<string, unknown>
) => ({
  tag: 'button',
  text: plain(text),
  type,
  behaviors: [
    {
      type: 'callback',
      value: {
        token,
        ...(pick === undefined ? {} : { pick }),
        ...(extra || {})
      }
    }
  ]
})

export function summaryFromMarkdown(text: string, maxLen = 72): string {
  const cleaned = String(text || '')
    .replace(/\r\n?/g, '\n')
    .replace(/<at\s+[^>]*>([^<]*)<\/at>/gi, '$1')
    .replace(/<\/?font(?:\s+[^>]*)?>/gi, '')
    .replace(/```[^\n]*\n?/g, ' ')
    .replace(/!\[([^\]]*)\]\([^)]+\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .split('\n')
    .filter((line) => !/^\s*\|?(?:\s*:?-+:?\s*\|)+\s*:?-*:?\s*\|?\s*$/.test(line))
    .filter((line) => !/^\s*[-*_]{3,}\s*$/.test(line))
    .map((line) =>
      line
        .replace(/^\s{0,3}#{1,6}\s+/, '')
        .replace(/^\s*>\s?/, '')
        .replace(/^\s*(?:[-*+]|\d+\.)\s+/, '')
        .replace(/\|/g, ' ')
    )
    .join(' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(\*\*|__|~~)(.*?)\1/g, '$2')
    .replace(/(^|[\s(（【「『])[*_]([^*_\n]+?)[*_](?=[\s)）】」』，。！？；：、.,!?;:]|$)/g, '$1$2')
    .replace(/[`*_~]+/g, (m) => (m.length >= 2 ? '' : m))
    .replace(/\s+/g, ' ')
    .trim()
  if (!cleaned) return ''
  const chars = Array.from(cleaned)
  if (chars.length <= maxLen) return cleaned
  return chars.slice(0, Math.max(1, maxLen - 1)).join('') + '…'
}

export type Card = ReturnType<typeof frame>

function frame(title: string, elements: unknown[], tone = 'blue', summary?: string) {
  const summaryText = summaryFromMarkdown(summary || title, 72) || '查看卡片'
  return {
    schema: '2.0',
    config: {
      update_multi: true,
      enable_forward: false,
      width_mode: 'fill',
      summary: { content: summaryText }
    },
    header: { template: tone, title: plain(title) },
    body: { elements }
  }
}

export function ticketCard(
  c: Ticket,
  title: string,
  labels: string[] = [],
  opts?: { replyInThread?: boolean }
) {
  const sourceLabel = c.sourceGroupName || c.sourceRoom || ''
  const sourceLine =
    c.targetDm && sourceLabel
      ? c.sourceUrl
        ? `**来源群**：${sourceLabel} · [查看原群消息](${c.sourceUrl})`
        : `**来源群**：${sourceLabel}`
      : ''
  if (c.receipt) {
    if (c.type === 'ask' && c.q) {
      const q = c.q
      const receiptTitle = q.title
        ? '已处理 · ' + q.title
        : title.startsWith('已处理')
          ? title
          : '已处理 · ' + (title || '处理回执')
      const els: unknown[] = []
      if (sourceLine) {
        els.push(md(sourceLine))
      }
      if (q.body && q.body.trim() && q.body.trim() !== q.decisions[0]?.prompt?.trim()) {
        const fullBody = q.body.replace(/\r\n?/g, '\n').trim()
        els.push(collapsiblePanel('**展开查看原排查正文**', [md(fullBody)], false))
      }
      if (q.decisions.length === 1) {
        els.push(md('**原问题**：' + q.decisions[0].prompt))
      } else if (q.decisions.length > 1) {
        const promptList = q.decisions.map((d, i) => `${i + 1}. ${d.prompt}`).join('\n')
        els.push(md('**原问题**：\n' + promptList))
      }
      const rawAnswer = c.answerSummary?.trim()
      let cleanAnswer = ''
      if (rawAnswer) {
        const sanitizedAnswer = sanitizeOutbound(rawAnswer)
        if (sanitizedAnswer.ok) {
          cleanAnswer = sanitizedAnswer.text
          const prefix = cleanAnswer.includes('\n') ? '**已提交答复**：\n' : '**已提交答复**：'
          els.push(md(prefix + cleanAnswer))
        }
      }
      els.push(md(c.receipt))
      const summaryText = [
        receiptTitle,
        cleanAnswer ? '已提交答复：' + cleanAnswer : c.receipt
      ]
        .filter(Boolean)
        .join(' · ')
      return frame(receiptTitle, els, 'green', summaryText)
    }
    const els: unknown[] = []
    if (sourceLine) els.push(md(sourceLine))
    const rawChoice = c.answerSummary?.trim()
    if (c.type === 'choose' && rawChoice && !c.receipt.includes(rawChoice)) {
      const sanitizedChoice = sanitizeOutbound(rawChoice)
      if (sanitizedChoice.ok) {
        els.push(md('**已选 Bot**：' + sanitizedChoice.text))
      }
    }
    els.push(md(c.receipt))
    return frame(title, els, 'green', c.receipt)
  }
  if (c.type === 'probe')
    return frame(
      '按钮验证',
      [md('请本人点击一次，收到回调后此卡会更新。'), action('验证回传', c.token)],
      'blue',
      '按钮回传验证'
    )
  if (c.type === 'choose')
    return frame(
      '选择 Orca Bot · 仅发起人可选',
      [
        md(
          opts?.replyInThread === false
            ? '原问题和附件保留 10 分钟。选定后以引用回复答复。'
            : '原问题和附件保留 10 分钟。选定后在本话题回复。'
        ),
        ...labels.map((l, i) => action(l, c.token, i))
      ],
      'blue',
      '请选择 Orca Bot'
    )

  const q = c.q!
  const cardTitle = q.title ? '待确认 · ' + q.title : title
  const summarySource = q.decisions[0]?.prompt || q.body || q.title || title
  const bodyElements: unknown[] = []
  if (sourceLine) {
    bodyElements.push(md(sourceLine))
  }
  if (q.body && q.body.trim() && q.body.trim() !== q.decisions[0]?.prompt?.trim()) {
    const fullBody = q.body.replace(/\r\n?/g, '\n').trim()
    const isLongBody =
      Array.from(fullBody).length > LONG_BODY_CHAR_LIMIT ||
      fullBody.split('\n').length > LONG_BODY_LINE_LIMIT
    if (isLongBody) {
      bodyElements.push(md(buildBodyPreview(fullBody)))
      bodyElements.push(collapsiblePanel('**展开查看完整正文**', [md(fullBody)], false))
    } else {
      bodyElements.push(md(fullBody))
    }
  }

  if (q.decisions.length === 1 && !q.decisions[0].multi && q.decisions[0].options.length > 0) {
    const d = q.decisions[0]
    bodyElements.push(md('**' + d.prompt + '**'))
    for (const [n, opt] of d.options.entries()) {
      const isPrimary = d.recommended === n || (d.recommended === undefined && n === 0)
      bodyElements.push(action(opt, c.token, n, isPrimary ? 'primary' : 'default'))
    }
    bodyElements.push({
      tag: 'form',
      name: 'answer',
      elements: [
        {
          tag: 'input',
          name: 'custom0',
          placeholder: plain('或输入自定义答复'),
          max_length: 500
        },
        {
          ...action('提交自定义答复', c.token, undefined, 'default'),
          name: 'submit',
          form_action_type: 'submit'
        }
      ]
    })
  } else {
    const elements: unknown[] = []
    for (const [i, d] of q.decisions.entries()) {
      elements.push(md('**' + d.prompt + (d.multi ? '（可多选）' : '') + '**'))
      if (d.options.length)
        elements.push({
          tag: d.multi ? 'multi_select_static' : 'select_static',
          name: 'pick' + i,
          placeholder: plain('选择答案'),
          options: d.options.map((v, n) => ({ text: plain(v), value: String(n) }))
        })
      elements.push({
        tag: 'input',
        name: 'custom' + i,
        placeholder: plain('或输入自定义答案'),
        max_length: 500
      })
    }
    elements.push({ ...action('提交答复', c.token), name: 'submit', form_action_type: 'submit' })
    bodyElements.push({ tag: 'form', name: 'answer', elements })
  }

  bodyElements.push(
    md(
      c.targetDm
        ? '已定向推送至主人私聊。点击按钮或直接引用此卡答复，结果将写回对应 Orca 事项。'
        : '提问和代答共用当前 Bot 白名单。也可直接引用此卡逐行作答。'
    )
  )
  return frame(cardTitle, bodyElements, 'orange', summarySource)
}

export function decode(c: Ticket, x: Click) {
  const decisions = c.q!.decisions
  if (!x.quote && x.pick !== undefined && decisions.length === 1 && !decisions[0].multi) {
    const d = decisions[0]
    requireThat(
      Number.isInteger(x.pick) && x.pick >= 0 && x.pick < d.options.length && !!d.options[x.pick],
      '无效选项'
    )
    const value = d.options[x.pick]
    requireThat(safe(value), '答复含敏感信息')
    return '1. ' + value
  }
  const lines = x.quote?.trim().split('\n')
  requireThat(!lines || lines.length === decisions.length, '请按问题顺序逐行回答')
  return decisions
    .map((d, i) => {
      const custom = lines?.[i] ?? x.form['custom' + i] ?? ''
      requireThat(typeof custom === 'string' && custom.length <= 500, '自定义答案过长')
      const pick = x.form['pick' + i]
      let values = Array.isArray(pick)
        ? pick
        : pick === undefined || pick === null || pick === ''
          ? []
          : [pick]
      if (lines && d.options.length && /^\d+(?:[,，]\d+)*$/.test(custom))
        values = custom.split(/[,，]/).map((v) => String(Number(v) - 1))
      const text = lines && values.length ? '' : custom.trim()
      requireThat(
        !(text && values.length) &&
          !!(text || values.length) &&
          new Set(values).size === values.length &&
          (d.multi || values.length <= 1),
        '请按单选或多选要求作答'
      )
      const value =
        text ||
        values
          .map((v) => {
            requireThat(
              typeof v === 'string' && /^\d{1,2}$/.test(v) && Number(v) < d.options.length && !!d.options[+v],
              '无效选项'
            )
            return d.options[+v]
          })
          .join('、')
      requireThat(safe(value), '答复含敏感信息')
      return i + 1 + '. ' + value
    })
    .join('\n')
}

export const MAX_CARD_BYTES = 24 * 1024
const OVERFLOW_PREVIEW_LINES = 24
const OVERFLOW_PREVIEW_CHARS = 1500

export function cardByteLength(card: Card): number {
  return Buffer.byteLength(JSON.stringify(card), 'utf8')
}

export function buildOverflowPreviewMarkdown(answer: string, fileName = 'reply.md'): string {
  const preview = buildBodyPreview(answer, OVERFLOW_PREVIEW_LINES, OVERFLOW_PREVIEW_CHARS)
  const kb = (Buffer.byteLength(answer, 'utf8') / 1024).toFixed(1)
  return [
    preview,
    '---',
    `📎 **内容较长（约 ${kb} KB，已超单张卡片上限）**，完整 Markdown 报告已作为附件 \`${fileName}\` 发送在下方。`
  ].join('\n\n')
}

export function overflowPreviewCard(
  f: Feature,
  t: Topic,
  j: Job,
  status: string,
  answer: string,
  fileName = 'reply.md',
  opts?: { prefix?: string }
): Card {
  const previewMd = buildOverflowPreviewMarkdown(answer, fileName)
  const card = statusCard(f, t, j, status, previewMd, opts)
  card.config.summary.content = summaryFromMarkdown(answer, 72) || `完整报告见附件 ${fileName}`
  return card
}

export function queueNoticeCard(c: Ticket, dm: boolean): Card {
  const ahead = Math.max(1, c.ahead ?? 2)
  const botName = (c.botName || '机器人').trim()
  const tip = dm
    ? '提示：下次可直接发 /thread 问题，并行处理不排队'
    : `提示：下次可直接发 @${botName} /thread 问题，并行处理不排队`
  return frame(
    '排队等待中',
    [
      md(`前方还有 ${ahead} 条排队中，可继续等待或立即转独立会话并行处理。`),
      action('转独立会话立即处理', c.token, undefined, 'primary', {
        action: 'transfer_thread',
        ...(c.nonce ? { nonce: c.nonce } : {})
      }),
      md(`<font color='grey'>${tip}</font>`)
    ],
    'blue',
    `前方还有 ${ahead} 条排队中，点开可转独立会话立即处理（或发 /thread 并行不排队）`
  )
}

export function queueStatusCard(text: string, tone: 'blue' | 'green' | 'grey' = 'blue'): Card {
  const title = tone === 'green' ? '状态更新' : '排队状态'
  return frame(title, [md(text)], tone, text)
}

export function statusCard(
  f: Feature,
  _t: Topic,
  j: Job,
  status: string,
  answer?: string,
  opts?: { prefix?: string }
) {
  const title = [f.name, status].filter(Boolean).join(' · ')
  const elapsed = Math.max(0, Math.floor((Date.now() - j.start) / 1000))
  const summaryText = answer ? summaryFromMarkdown(answer, 72) : status
  const tone = status === '暂时无法处理' ? 'red' : answer ? 'green' : 'blue'
  const bodyText = (opts?.prefix || '') + (answer || status)
  if (effectiveReplyMode(f) === '分步折叠') {
    const facts = [
      '耗时 ' + elapsed + ' 秒 · 补充资料 ' + (j.sourceCount ?? 0) + ' 条' + (j.partial ? ' · ' + j.partial : ''),
      '状态 · ' + status
    ].join('\n')
    return frame(
      title,
      [md(bodyText), collapsiblePanel('**查看处理记录**', [md(facts)], false)],
      tone,
      summaryText
    )
  }
  return frame(title, [md(bodyText)], tone, summaryText)
}
