import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { Thread, User, normalizeError, type SendMessageChunk } from '../chat.ts'
import { rakutenAI } from '../ai.ts'

// ---------- fakes ----------

class FakeWebSocket {
  static instances: FakeWebSocket[] = []
  static failOpens = 0
  static onSend: ((ws: FakeWebSocket, data: string) => void) | null = null
  static onOpen: ((ws: FakeWebSocket) => void) | null = null
  readyState = 0
  sent: string[] = []
  onmessage: ((e: { data: string }) => void) | null = null
  onerror: ((e: unknown) => void) | null = null
  onclose: ((e: { code: number }) => void) | null = null
  onopen: (() => void) | null = null
  #closeNotified = false

  url: string
  constructor(url: string) {
    this.url = url
    FakeWebSocket.instances.push(this)
    queueMicrotask(() => {
      if (this.readyState === 3) return
      if (FakeWebSocket.failOpens > 0) {
        FakeWebSocket.failOpens--
        this.onerror?.({ type: 'error' })
        return
      }
      this.readyState = 1
      this.onopen?.()
      FakeWebSocket.onOpen?.(this)
    })
  }
  send(data: string) {
    if (this.readyState !== 1) throw new Error('not open')
    this.sent.push(data)
    FakeWebSocket.onSend?.(this, data)
  }
  close() {
    if (this.readyState === 3) return
    this.readyState = 3
    if (!this.#closeNotified) {
      this.#closeNotified = true
      queueMicrotask(() => this.onclose?.({ code: 1006 }))
    }
  }
  emit(obj: unknown) {
    this.onmessage?.({ data: JSON.stringify(obj) })
  }
  emitError() {
    this.onerror?.({ type: 'error' })
  }
}

const ack = () => ({
  webSocket: { type: 'ACK', metadata: { traceId: 't', timestamp: 0 }, payload: {} },
})
const append = (contents: unknown, action = 'AI_ANSWER') => ({
  webSocket: {
    type: 'CONVERSATION',
    metadata: {},
    payload: {
      action,
      data: {
        chatResponseStatus: 'APPEND',
        threadId: 'thread-1',
        messageId: 'ai-1',
        contents,
      },
    },
  },
})
const done = () => ({
  webSocket: {
    type: 'CONVERSATION',
    metadata: {},
    payload: {
      action: 'AI_ANSWER',
      data: { chatResponseStatus: 'DONE', threadId: 'thread-1', messageId: 'ai-1' },
    },
  },
})
const text = (t: string) => ({ contentType: 'TEXT', textData: { text: t } })

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      expires: new Date(Date.now() + 3600_000).toUTCString(),
    },
  })
}

let fetchCalls: string[] = []
let uploadAttempts = 0
let refreshShouldFail = false
let uploadInvalidOnce = false

function installFetch() {
  fetchCalls = []
  uploadAttempts = 0
  refreshShouldFail = false
  uploadInvalidOnce = false
  globalThis.fetch = (async (url: string) => {
    fetchCalls.push(url)
    if (url.includes('/api/v2/auth/anonymous')) {
      return jsonResponse({
        code: '0',
        message: '',
        data: { accessToken: 'anon-token', refreshToken: 'r1', idToken: '', userType: 'ANON' },
      })
    }
    if (url.includes('/api/v2/auth/refresh')) {
      if (refreshShouldFail) return jsonResponse({ code: '401', message: 'refresh failed' }, 401)
      return jsonResponse({
        code: '0',
        message: '',
        data: { accessToken: 'fresh-token', refreshToken: 'r2', idToken: '', userType: 'ANON' },
      })
    }
    if (url.includes('/api/v1/files/upload')) {
      uploadAttempts++
      if (uploadInvalidOnce && uploadAttempts === 1) {
        return jsonResponse({ code: '4010300', message: 'Invalid token', data: null })
      }
      return jsonResponse({
        code: '0',
        message: '',
        data: {
          fileId: 'f1',
          fileUrl: 'https://example.com/f1',
          originalFilename: 'a.txt',
          objectKey: 'k',
          openaiFileId: '',
          azureFileId: '',
          bytes: 3,
          id: 'f1',
        },
      })
    }
    if (url.includes('/api/v2/thread/messages')) {
      return jsonResponse({ code: '0', message: '', data: true })
    }
    if (url.includes('/api/v1/thread')) {
      return jsonResponse({ code: '0', message: '', data: { id: 'thread-1', title: 't' } })
    }
    throw new Error(`unexpected fetch ${url}`)
  }) as typeof fetch
}

beforeEach(() => {
  FakeWebSocket.instances = []
  FakeWebSocket.failOpens = 0
  FakeWebSocket.onSend = null
  FakeWebSocket.onOpen = null
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket
  installFetch()
})

async function makeThread() {
  const user = await User.create()
  const thread = await Thread.connect('thread-1', user, {
    reconnectInitialDelayMs: 1,
    reconnectMaxDelayMs: 5,
    connectTimeoutMs: 2000,
    heartbeatIntervalMs: 0,
  })
  return { user, thread }
}

async function collect(gen: AsyncGenerator<SendMessageChunk>) {
  const chunks: SendMessageChunk[] = []
  for await (const c of gen) chunks.push(c)
  return chunks
}
const sendText = (thread: Thread, t = 'hi') =>
  collect(thread.sendMessage({ mode: 'USER_INPUT', contents: [{ type: 'text', text: t }] }))

// ---------- tests ----------

test('normalizeError: ErrorEventをErrorに正規化する (#26)', () => {
  const err = normalizeError({ type: 'error' }, 'WebSocket connection failed')
  assert.ok(err instanceof Error)
  assert.match(err.message, /WebSocket connection failed/)
  assert.doesNotMatch(String(err), /\[object/)
})

test('接続直後に届いたメッセージを取りこぼさない (#11)', async () => {
  FakeWebSocket.onOpen = (ws) => {
    // 消費側がsendMessageを呼ぶ前に届く
    ws.emit(ack())
    ws.emit(append([text('early')]))
    ws.emit(done())
  }
  const { thread } = await makeThread()
  const chunks = await sendText(thread)
  assert.deepEqual(
    chunks.map((c) => c.type),
    ['ack', 'text-delta', 'done'],
  )
  thread.close()
})

test('接続失敗が続いてもバックオフ再試行して繋がる (#22)', async () => {
  FakeWebSocket.failOpens = 2
  const { thread } = await makeThread()
  assert.equal(FakeWebSocket.instances.length, 3)
  thread.close()
})

test('ACK前にWSエラーで切れたら再接続して送り直す (#26/#22)', async () => {
  const { thread } = await makeThread()
  let sends = 0
  FakeWebSocket.onSend = (ws) => {
    sends++
    if (sends === 1) {
      ws.emitError() // [object ErrorEvent] になっていたケース
    } else {
      ws.emit(ack())
      ws.emit(append([text('recovered')]))
      ws.emit(done())
    }
  }
  const chunks = await sendText(thread)
  assert.equal(sends, 2)
  assert.ok(chunks.some((c) => c.type === 'text-delta' && c.text === 'recovered'))
  // 同じmessageIdで送り直している
  const ids = FakeWebSocket.instances.flatMap((ws) =>
    ws.sent.map((s) => JSON.parse(s).message.payload.data.messageId),
  )
  assert.equal(ids[0], ids[1])
  thread.close()
})

test('contentsが無いペイロードでも落ちず、新contentTypeをyieldする (#20/#1/#21/#24)', async () => {
  const { thread } = await makeThread()
  FakeWebSocket.onSend = (ws) => {
    ws.emit(ack())
    ws.emit(append(undefined)) // #20: contents is not iterable
    ws.emit(
      append([
        { contentType: 'ANNOTATION', annotationData: { annotations: [{
          "url": "https://newsdig.tbs.co.jp/list/genre/%E5%9B%BD%E5%86%85",
          "title": "国内のニュース一覧 | TBS NEWS DIG",
          "startIndex": -1,
          "endIndex": -1,
          "type": "News",
          "snippet": "国内のニュース一覧 | TBS NEWS DIG 国内の記事一覧 405,495 件 1〜20件を表示中 長野県産食材を...",
          "iconUrl": "https://www.google.com/s2/favicons?sz=64&domain_url=https%3A%2F%2Fnewsdig.tbs.co.jp",
          "defaultIconUrl": "https://www.google.com/s2/favicons?sz=64&domain_url=https://example.com",
          "domainName": "newsdig.tbs.co.jp"
}] } },
        { contentType: 'FOLLOWUP_FILTERS', followupFiltersData: { filters: ['Lenovo', 'HP'] } },
        {
          contentType: 'AGENT_STEP',
          agentStepData: { label: 'l', stepType: 'think', details: { reasoning: 'r', next: 'DONE' }, source: 'LLM' },
        },
        { contentType: 'SOMETHING_NEW', whatever: true },
        text('ok'),
      ]),
    )
    ws.emit(done())
  }
  const chunks = await sendText(thread)
  assert.deepEqual(
    chunks.map((c) => c.type),
    ['ack', 'annotation', 'followup-filters', 'agent-step', 'unknown', 'text-delta', 'done'],
  )
  const ann = chunks.find((c) => c.type === 'annotation')
  assert.equal(ann?.type === 'annotation' ? ann.annotations.length : -1, 1)
  assert.equal(
    ann?.type === 'annotation' ? ann.annotations[0]?.domainName : '',
    'newsdig.tbs.co.jp',
  )
  assert.equal(ann?.type === 'annotation' ? ann.annotations[0]?.startIndex : 0, -1)
  const ff = chunks.find((c) => c.type === 'followup-filters')
  assert.deepEqual(ff?.type === 'followup-filters' ? ff.filters : null, ['Lenovo', 'HP'])
  thread.close()
})

test('NEXT_SUGGESTIONが型付きchunkで流れる (ライブテスト 2026-12-12)', async () => {
  const { thread } = await makeThread()
  FakeWebSocket.onSend = (ws) => {
    ws.emit(ack())
    ws.emit(
      append([
        text('ok'),
        {
          contentType: 'NEXT_SUGGESTION',
          nextSuggestionData: { followups: ['もっと詳しく', '別の角度で'] },
        },
        { contentType: 'NEXT_SUGGESTION', nextSuggestionData: {} },
      ]),
    )
    ws.emit(done())
  }
  const chunks = await sendText(thread)
  assert.deepEqual(
    chunks.map((c) => c.type),
    ['ack', 'text-delta', 'next-suggestion', 'next-suggestion', 'done'],
  )
  const sug = chunks.filter((c) => c.type === 'next-suggestion')
  assert.deepEqual(sug[0]?.type === 'next-suggestion' ? sug[0].followups : null, [
    'もっと詳しく',
    '別の角度で',
  ])
  // nextSuggestionData欠落でも落ちず空配列
  assert.deepEqual(sug[1]?.type === 'next-suggestion' ? sug[1].followups : null, [])
  thread.close()
})

test('トークン使用量が累計される (#23)', async () => {
  const { thread } = await makeThread()
  FakeWebSocket.onSend = (ws) => {
    ws.emit(ack())
    ws.emit(
      append([
        {
          contentType: 'RESPONSE_METRICS',
          responseMetricsData: {
            usage: { inputTokens: 10, outputTokens: 5, cachedInputTokens: 2 },
          },
        },
      ]),
    )
    ws.emit(done())
  }
  await sendText(thread)
  await sendText(thread)
  assert.deepEqual(thread.usage, {
    inputTokens: 20,
    outputTokens: 10,
    cachedInputTokens: 4,
    totalTokens: 30,
    messages: 2,
  })
  assert.equal(thread.lastUsage?.inputTokens, 10)
  thread.close()
})

test('uploadFileがInvalid tokenならリフレッシュしてリトライする (#15)', async () => {
  uploadInvalidOnce = true
  const user = await User.create()
  const res = await user.uploadFile({ file: new File(['abc'], 'a.txt') })
  assert.equal(res.fileId, 'f1')
  assert.equal(uploadAttempts, 2)
  assert.ok(fetchCalls.some((u) => u.includes('/api/v2/auth/refresh')))
})

test('リフレッシュ失敗時は匿名トークンにフォールバックする (#15)', async () => {
  uploadInvalidOnce = true
  refreshShouldFail = true
  const user = await User.create()
  const res = await user.uploadFile({ file: new File(['abc'], 'a.txt') })
  assert.equal(res.fileId, 'f1')
  assert.equal(uploadAttempts, 2)
  // 初回 + フォールバックで匿名取得が2回
  assert.equal(fetchCalls.filter((u) => u.includes('/auth/anonymous')).length, 2)
})

test('WSのToken validation failedで更新+再接続+再送する (#13)', async () => {
  const { thread } = await makeThread()
  let sends = 0
  FakeWebSocket.onSend = (ws) => {
    sends++
    if (sends === 1) {
      ws.emit({
        webSocket: {
          type: 'ERROR',
          metadata: { traceId: '0', timestamp: 0 },
          error: { code: '4010300', message: 'Token validation failed' },
        },
      })
    } else {
      ws.emit(ack())
      ws.emit(append([text('after refresh')]))
      ws.emit(done())
    }
  }
  const chunks = await sendText(thread)
  assert.equal(sends, 2)
  assert.ok(fetchCalls.some((u) => u.includes('/api/v2/auth/refresh')))
  assert.ok(chunks.some((c) => c.type === 'text-delta' && c.text === 'after refresh'))
  thread.close()
})

test('並行sendMessageは直列化される', async () => {
  const { thread } = await makeThread()
  const order: string[] = []
  FakeWebSocket.onSend = (ws, data) => {
    const t = JSON.parse(data).message.payload.data.contents[0].textData.text
    order.push(`send:${t}`)
    setTimeout(() => {
      ws.emit(ack())
      ws.emit(append([text(`reply:${t}`)]))
      ws.emit(done())
      order.push(`done:${t}`)
    }, 10)
  }
  const [a, b] = await Promise.all([sendText(thread, 'a'), sendText(thread, 'b')])
  assert.deepEqual(order, ['send:a', 'done:a', 'send:b', 'done:b'])
  assert.ok(a.some((c) => c.type === 'text-delta' && c.text === 'reply:a'))
  assert.ok(b.some((c) => c.type === 'text-delta' && c.text === 'reply:b'))
  thread.close()
})

test('ai.ts: reasoning start/endが対になり、DONE無しでもfinishする', async () => {
  const fakeThread = {
    async *sendMessage() {
      yield { type: 'reasoning-delta', text: 'thinking' }
      yield { type: 'text-delta', text: 'hello' }
      // done無しで終了
    },
    close() {},
  }
  const model = rakutenAI('normal')
  const { stream } = await model.doStream({
    prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    providerOptions: { rakutenai: { thread: fakeThread } },
  } as never)
  const parts: string[] = []
  for await (const part of stream as AsyncIterable<{ type: string }>) parts.push(part.type)
  assert.deepEqual(parts, [
    'stream-start',
    'reasoning-start',
    'reasoning-delta',
    'reasoning-end',
    'text-start',
    'text-delta',
    'text-end',
    'finish',
  ])
})

test('deleteMessagesが削除APIを呼ぶ (#14)', async () => {
  const { thread } = await makeThread()
  const ok = await thread.deleteMessages(['m1', 'm2'])
  assert.equal(ok, true)
  assert.ok(fetchCalls.some((u) => u.includes('/api/v2/thread/messages')))
  thread.close()
})
