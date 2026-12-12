import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { Thread, User, type SendMessageChunk } from '../chat.ts'
import { rakutenAI } from '../ai.ts'
import {
  createShare,
  deleteMessages,
  fetchAnonymousToken,
  generateDeviceID,
  getShare,
  getSignedWsUrl,
  RakutenAIError,
} from '../core/types.ts'

// ---------- fakes (chat.test.tsと同型の最小版) ----------

class FakeWebSocket {
  static instances: FakeWebSocket[] = []
  static onSend: ((ws: FakeWebSocket, data: string) => void) | null = null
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
      this.readyState = 1
      this.onopen?.()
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
}

const jsonResponse = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...headers },
  })
const tokenBody = {
  code: 0, // 数値codeも受け付ける
  message: '',
  data: { accessToken: 'tok', refreshToken: 'ref' },
}

let fetchCalls: string[] = []
beforeEach(() => {
  FakeWebSocket.instances = []
  FakeWebSocket.onSend = null
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket
  fetchCalls = []
  globalThis.fetch = (async (url: string) => {
    fetchCalls.push(url)
    if (url.includes('/auth/anonymous')) return jsonResponse(tokenBody)
    if (url.includes('/auth/refresh')) return jsonResponse(tokenBody)
    if (url.includes('/api/v1/thread'))
      return jsonResponse({ code: '0', message: '', data: { id: 'thread-1' } })
    throw new Error(`unexpected fetch ${url}`)
  }) as typeof fetch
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
const sentId = (data: string) => JSON.parse(data).message.payload.data.messageId
const ackFor = (id: string) => ({
  webSocket: {
    type: 'ACK',
    payload: { action: 'MESSAGE_RECEIVED_ACK', data: { reqMessageId: id, threadId: 'thread-1' } },
  },
})
const conv = (data: Record<string, unknown>, action = 'AI_ANSWER') => ({
  webSocket: { type: 'CONVERSATION', payload: { action, data: { threadId: 'thread-1', ...data } } },
})

// ---------- REST層 ----------

test('REST: HTMLエラーページでもRakutenAIErrorになる', async () => {
  const fetchFn = async () =>
    new Response('<html><body>Bad Gateway</body></html>', { status: 502 })
  await assert.rejects(
    fetchAnonymousToken('dev', { fetch: fetchFn as typeof fetch }),
    (e: unknown) =>
      e instanceof RakutenAIError && e.status === 502 && /Bad Gateway/.test(e.message),
  )
})

test('REST: 必須フィールド欠落を形状検証で弾く', async () => {
  const fetchFn = async () =>
    jsonResponse({ code: '0', message: '', data: { refreshToken: 'r' } })
  await assert.rejects(
    fetchAnonymousToken('dev', { fetch: fetchFn as typeof fetch }),
    /accessToken/,
  )
})

test('REST: 壊れたexpiresヘッダでもNaNにならない', async () => {
  const fetchFn = async () => jsonResponse(tokenBody, 200, { expires: 'not-a-date' })
  const tokens = await fetchAnonymousToken('dev', { fetch: fetchFn as typeof fetch })
  assert.ok(Number.isFinite(tokens.expiresAt) && tokens.expiresAt > Date.now())
  assert.equal(tokens.idToken, '')
})

test('REST: タイムアウトとAbortSignal', async () => {
  const hang = (_url: string, init: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new Error('aborted')))
    })
  await assert.rejects(
    fetchAnonymousToken('dev', { fetch: hang as typeof fetch, timeoutMs: 20 }),
    (e: unknown) => e instanceof RakutenAIError && e.code === 'TIMEOUT',
  )
  const ac = new AbortController()
  const p = fetchAnonymousToken('dev', { fetch: hang as typeof fetch, signal: ac.signal })
  ac.abort()
  await assert.rejects(p, (e: unknown) => e instanceof Error && e.name === 'AbortError')
})

test('REST: shareIdはURLエンコードされ、空引数は弾く', async () => {
  let seenUrl = ''
  const fetchFn = async (url: string) => {
    seenUrl = url
    return jsonResponse({
      code: '0',
      message: '',
      data: { scenarioAgentId: 'a1', messageList: [] },
    })
  }
  await getShare('dev', 'tok', 'a/b?c', { fetch: fetchFn as typeof fetch })
  assert.ok(seenUrl.endsWith('/api/v1/share/a%2Fb%3Fc'), seenUrl)
  await assert.rejects(getShare('dev', 'tok', ''), /shareId/)
  await assert.rejects(
    createShare('dev', 'tok', { threadId: 't', messageIds: [] }),
    /messageIds/,
  )
})

test('REST: deleteMessages空リストはAPIを呼ばない', async () => {
  let called = false
  const fetchFn = async () => {
    called = true
    return jsonResponse({ code: '0', message: '', data: true })
  }
  const ok = await deleteMessages(
    'dev',
    'tok',
    { threadId: 't', messageIdList: [] },
    { fetch: fetchFn as typeof fetch },
  )
  assert.equal(ok, true)
  assert.equal(called, false)
})

test('deviceId生成とWS署名URL', async () => {
  const a = generateDeviceID()
  const b = generateDeviceID()
  assert.notEqual(a, b)
  assert.match(a, /^[0-9a-f-]{36}-.+/)
  const url = new URL(await getSignedWsUrl('/ws/v1/chat?deviceId=d%20e&x=1&x=2', 'tok'))
  assert.equal(url.searchParams.get('accessToken'), 'tok')
  assert.ok(url.searchParams.get('x-signature'))
  assert.deepEqual(url.searchParams.getAll('x'), ['1', '2'])
})

// ---------- WSプロトコル ----------

test('WS: 無関係なACK/別reqMessageId/重複ACKを読み飛ばす', async () => {
  const { thread } = await makeThread()
  FakeWebSocket.onSend = (ws, data) => {
    const id = sentId(data)
    ws.emit(ackFor('someone-else'))
    ws.emit(
      conv({
        chatResponseStatus: 'APPEND',
        reqMessageId: 'someone-else',
        contents: [{ contentType: 'TEXT', textData: { text: 'stale' } }],
      }),
    )
    ws.emit(ackFor(id))
    ws.emit(ackFor(id)) // 重複
    ws.emit(
      conv({
        chatResponseStatus: 'APPEND',
        reqMessageId: id,
        contents: [{ contentType: 'TEXT', textData: { text: 'fresh' } }],
      }),
    )
    ws.emit(conv({ chatResponseStatus: 'DONE', reqMessageId: id, messageId: 'ai-1' }))
  }
  const chunks = await collect(
    thread.sendMessage({ mode: 'USER_INPUT', contents: [{ type: 'text', text: 'hi' }] }),
  )
  assert.deepEqual(
    chunks.map((c) => c.type),
    ['ack', 'text-delta', 'done'],
  )
  assert.equal(chunks[1]?.type === 'text-delta' ? chunks[1].text : '', 'fresh')
  thread.close()
})

test('WS: doneフラグ・複数画像・EVENTテキスト・未知action/status', async () => {
  const { thread } = await makeThread()
  FakeWebSocket.onSend = (ws, data) => {
    const id = sentId(data)
    ws.emit(ackFor(id))
    ws.emit(
      conv(
        {
          chatResponseStatus: 'APPEND',
          reqMessageId: id,
          contents: [{ contentType: 'TEXT', textData: { text: '検索中...' } }],
        },
        'EVENT',
      ),
    )
    ws.emit(
      conv({
        chatResponseStatus: 'APPEND',
        reqMessageId: id,
        contents: [
          {
            contentType: 'OUTPUT_IMAGE',
            outputImageData: {
              imageGens: [
                { thumbnail: 't0', preview: 'p0', index: 0, total: 2 },
                { thumbnail: 't1', index: 1, total: 2 },
                null,
              ],
            },
          },
        ],
      }),
    )
    ws.emit(conv({ chatResponseStatus: 'WEIRD', reqMessageId: id }))
    ws.emit({
      webSocket: { type: 'CONVERSATION', payload: { action: 'NEW_ACTION', data: {} } },
    })
    ws.emit(
      conv({
        chatResponseStatus: 'DONE',
        reqMessageId: id,
        messageId: 'ai-1',
        chatLimitExceeded: true,
        isStopped: false,
        retry: true,
      }),
    )
  }
  const chunks = await collect(
    thread.sendMessage({ mode: 'USER_INPUT', contents: [{ type: 'text', text: 'hi' }] }),
  )
  assert.deepEqual(
    chunks.map((c) => c.type),
    ['ack', 'event', 'image-thumbnail', 'image', 'image-thumbnail', 'unknown', 'unknown', 'done'],
  )
  const done = chunks.at(-1)
  assert.equal(done?.type === 'done' ? done.chatLimitExceeded : null, true)
  assert.equal(done?.type === 'done' ? done.retry : null, true)
  thread.close()
})

test('WS: locale系オプションがペイロードに反映される', async () => {
  const { thread } = await makeThread()
  let payload: any
  FakeWebSocket.onSend = (ws, data) => {
    payload = JSON.parse(data).message.payload.data
    ws.emit(ackFor(sentId(data)))
    ws.emit(conv({ chatResponseStatus: 'DONE', reqMessageId: sentId(data), messageId: 'a' }))
  }
  await collect(
    thread.sendMessage({
      mode: 'USER_INPUT',
      contents: [{ type: 'text', text: 'hi' }],
      language: 'en',
      city: 'Osaka',
      timezoneString: 'Asia/Tokyo',
      countryCode: 'JP',
      explicitSearch: 'OFF',
    }),
  )
  assert.equal(payload.language, 'en')
  assert.equal(payload.city, 'Osaka')
  assert.equal(payload.explicitSearch, 'OFF')
  thread.close()
})

test('WS: abortで打ち切り、ソケットを張り替える', async () => {
  const { thread } = await makeThread()
  const ac = new AbortController()
  FakeWebSocket.onSend = (ws, data) => {
    ws.emit(ackFor(sentId(data)))
    setTimeout(() => ac.abort(), 5)
    // 応答は来ない
  }
  await assert.rejects(
    collect(
      thread.sendMessage({
        mode: 'USER_INPUT',
        contents: [{ type: 'text', text: 'hi' }],
        signal: ac.signal,
      }),
    ),
    (e: unknown) => e instanceof Error && e.name === 'AbortError',
  )
  // 再接続で新しいソケットが作られる
  await new Promise((r) => setTimeout(r, 30))
  assert.ok(FakeWebSocket.instances.length >= 2)
  thread.close()
})

test('WS: 無受信タイムアウト', async () => {
  const { thread } = await makeThread()
  FakeWebSocket.onSend = (ws, data) => ws.emit(ackFor(sentId(data)))
  await assert.rejects(
    collect(
      thread.sendMessage({
        mode: 'USER_INPUT',
        contents: [{ type: 'text', text: 'hi' }],
        responseTimeoutMs: 30,
      }),
    ),
    (e: unknown) => e instanceof RakutenAIError && e.code === 'TIMEOUT',
  )
  thread.close()
})

// ---------- AI SDK層 ----------

function fakeThread(chunks: unknown[]) {
  const sent: any[] = []
  const uploads: any[] = []
  return {
    sent,
    uploads,
    async *sendMessage(msg: any) {
      sent.push(msg)
      for (const c of chunks) yield c
    },
    async uploadFile(opts: any) {
      uploads.push(opts)
      return { fileId: 'f', fileUrl: 'u', fileName: opts.file.name, isImage: opts.isImage }
    },
    close() {},
  }
}

test('AI SDK: 複数プロンプト平坦化 + warnings + cachedInputTokens + length', async () => {
  const thread = fakeThread([
    { type: 'text-delta', text: 'answer' },
    {
      type: 'usage',
      usage: { inputTokens: 10, outputTokens: 3, cachedInputTokens: 4 },
      totalUsage: {},
    },
    { type: 'done', messageIds: ['u', 'a'], chatLimitExceeded: true },
  ])
  const model = rakutenAI('normal')
  const { stream } = await model.doStream({
    prompt: [
      { role: 'system', content: 'be brief' },
      { role: 'user', content: [{ type: 'text', text: 'q1' }] },
      { role: 'assistant', content: [{ type: 'text', text: 'a1' }] },
      { role: 'user', content: [{ type: 'text', text: 'q2' }] },
    ],
    temperature: 0.5,
    tools: [
      { type: 'function', name: 'lookup', inputSchema: { type: 'object', properties: {} } },
    ],
    providerOptions: { rakutenai: { thread } },
  } as never)
  const parts: any[] = []
  for await (const p of stream as AsyncIterable<any>) parts.push(p)
  const start = parts.find((p) => p.type === 'stream-start')
  assert.ok(start.warnings.some((w: any) => w.type === 'unsupported-setting'))
  assert.ok(start.warnings.some((w: any) => w.type === 'unsupported-tool'))
  assert.ok(start.warnings.some((w: any) => w.type === 'other'))
  const texts = thread.sent[0].contents.map((c: any) => c.text).join('\n')
  assert.match(texts, /\[system\]\nbe brief/)
  assert.match(texts, /\[assistant\]\na1/)
  assert.match(texts, /\[user\]\nq2/)
  const finish = parts.find((p) => p.type === 'finish')
  assert.equal(finish.finishReason, 'length')
  assert.equal(finish.usage.cachedInputTokens, 4)
  assert.ok(parts.some((p) => p.type === 'response-metadata'))
})

test('AI SDK: toolChoice requiredは明示エラー、doGenerateが動く', async () => {
  const thread = fakeThread([
    { type: 'reasoning-delta', text: 'think' },
    { type: 'text-delta', text: 'hello' },
    { type: 'done', messageIds: ['u', 'a'] },
  ])
  const model = rakutenAI('deep-think')
  await assert.rejects(
    async () => model.doStream({
      prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      toolChoice: { type: 'required' },
      providerOptions: { rakutenai: { thread } },
    } as never),
    /tool calling/,
  )
  const result = await model.doGenerate({
    prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    providerOptions: { rakutenai: { thread } },
  } as never)
  assert.deepEqual(result.content, [
    { type: 'reasoning', text: 'think' },
    { type: 'text', text: 'hello' },
  ])
  assert.equal(result.finishReason, 'stop')
})

test('AI SDK: base64/data URL/URLファイル', async () => {
  const thread = fakeThread([{ type: 'done', messageIds: ['u', 'a'] }])
  globalThis.fetch = (async () =>
    new Response(new Uint8Array([1, 2, 3]), {
      status: 200,
      headers: { 'content-type': 'image/png' },
    })) as typeof fetch
  const model = rakutenAI('normal')
  const { stream } = await model.doStream({
    prompt: [
      {
        role: 'user',
        content: [
          { type: 'file', data: btoa('abc'), mediaType: 'text/plain', filename: 'a.txt' },
          {
            type: 'file',
            data: `data:text/plain;base64,${btoa('xyz')}`,
            mediaType: 'text/plain',
            filename: 'b.txt',
          },
          { type: 'file', data: new URL('https://example.com/pic.png'), mediaType: 'image/*' },
        ],
      },
    ],
    providerOptions: { rakutenai: { thread } },
  } as never)
  for await (const _ of stream as AsyncIterable<any>) {
    // drain
  }
  assert.equal(thread.uploads.length, 3)
  assert.equal(await thread.uploads[0].file.text(), 'abc')
  assert.equal(await thread.uploads[1].file.text(), 'xyz')
  assert.equal(thread.uploads[2].file.name, 'pic.png')
  assert.equal(thread.uploads[2].isImage, true)
})
