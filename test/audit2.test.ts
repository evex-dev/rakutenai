import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { Thread, User, type SendMessageChunk } from '../chat.ts'
import { rakutenAI } from '../ai.ts'
import { isTokenInvalidError, RakutenAIError } from '../core/types.ts'
import type { ChatResponseStream } from '../core/chat-types.ts'

// #10: OUTPUT_IMAGEの重複バリアント削除の型レベル確認。削除後も1つの
// バリアントでOUTPUT_IMAGE付きAPPENDが受け付けられる (tscがテスト)。
const _outputImageFrame: ChatResponseStream = {
  webSocket: {
    type: 'CONVERSATION',
    metadata: { messageId: 'm', traceId: 't', timestamp: 0 },
    payload: {
      action: 'AI_ANSWER',
      data: {
        chatResponseType: 'AI_ANSWER',
        chatResponseStatus: 'APPEND',
        threadId: 'thread-1',
        messageId: 'ai-1',
        reqMessageId: 'r',
        language: 'ja',
        contents: [
          {
            contentType: 'OUTPUT_IMAGE',
            outputImageData: {
              imageGens: [
                { thumbnail: 't0', preview: 'p0', index: 0, total: 1, width: 1, height: 1 },
              ],
            },
          },
        ],
        trace: { id: 't' },
        chatLimitExceeded: false,
        retry: false,
        isStopped: false,
        timestamp: 0,
      },
    },
  },
}

// ---------- fakes (chat.test.ts / audit.test.ts と同型) ----------

class FakeWebSocket {
  static instances: FakeWebSocket[] = []
  static failOpens = 0
  static hangOpens = false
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
      if (FakeWebSocket.hangOpens) return // 開かないままにする (#30のテスト用)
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
  emitRaw(data: string) {
    this.onmessage?.({ data })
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

function installFetch() {
  fetchCalls = []
  uploadAttempts = 0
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
      return jsonResponse({
        code: '0',
        message: '',
        data: { accessToken: 'fresh-token', refreshToken: 'r2', idToken: '', userType: 'ANON' },
      })
    }
    if (url.includes('/api/v1/files/upload')) {
      uploadAttempts++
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
    if (url.includes('/api/v1/thread')) {
      return jsonResponse({ code: '0', message: '', data: { id: 'thread-1', title: 't' } })
    }
    throw new Error(`unexpected fetch ${url}`)
  }) as typeof fetch
}

beforeEach(() => {
  FakeWebSocket.instances = []
  FakeWebSocket.failOpens = 0
  FakeWebSocket.hangOpens = false
  FakeWebSocket.onSend = null
  FakeWebSocket.onOpen = null
  globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket
  installFetch()
})

async function makeThread(opts: Record<string, unknown> = {}) {
  const user = await User.create()
  const thread = await Thread.connect('thread-1', user, {
    reconnectInitialDelayMs: 1,
    reconnectMaxDelayMs: 5,
    connectTimeoutMs: 2000,
    heartbeatIntervalMs: 0,
    ...opts,
  })
  return { user, thread }
}

async function collect(gen: AsyncGenerator<SendMessageChunk>) {
  const chunks: SendMessageChunk[] = []
  for await (const c of gen) chunks.push(c)
  return chunks
}
const sendText = (thread: Thread, t = 'hi', extra: Record<string, unknown> = {}) =>
  collect(
    thread.sendMessage({
      mode: 'USER_INPUT',
      contents: [{ type: 'text', text: t }],
      ...extra,
    }),
  )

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

async function streamParts(model: ReturnType<typeof rakutenAI>, options: Record<string, unknown>) {
  const { stream } = await model.doStream(options as never)
  const parts: any[] = []
  for await (const p of stream as AsyncIterable<any>) parts.push(p)
  return parts
}

// ---------- #1: headers警告 ----------

test('#1: user-agentだけのheadersでは警告しない / 独自ヘッダーでは警告する', async () => {
  const thread = fakeThread([{ type: 'done', messageIds: ['u', 'a'] }])
  const model = rakutenAI('normal')
  const base = {
    prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    providerOptions: { rakutenai: { thread } },
  }
  const sdkOnly = await streamParts(model, { ...base, headers: { 'user-agent': 'ai/7.1.5' } })
  const startSdk = sdkOnly.find((p) => p.type === 'stream-start')
  assert.ok(!startSdk.warnings.some((w: any) => w.setting === 'headers'))
  const custom = await streamParts(model, {
    ...base,
    headers: { 'x-custom': '1', 'user-agent': 'ai/7.1.5' },
  })
  const startCustom = custom.find((p) => p.type === 'stream-start')
  assert.ok(startCustom.warnings.some((w: any) => w.setting === 'headers'))
})

// ---------- #4: prepare()のスレッドリーク ----------

test('#4: prepare()失敗時に自前スレッドが閉じられる', async () => {
  const model = rakutenAI('normal')
  await assert.rejects(
    async () =>
      model.doStream({
        prompt: [
          { role: 'user', content: [{ type: 'text', text: 'hi' }] },
          { role: 'assistant', content: [{ type: 'text', text: 'answer' }] },
        ],
      } as never),
    /Prompt must end with a user message/,
  )
  assert.ok(FakeWebSocket.instances.length >= 1)
  for (const ws of FakeWebSocket.instances) assert.equal(ws.readyState, 3)
  const count = FakeWebSocket.instances.length
  await new Promise((r) => setTimeout(r, 50))
  assert.equal(FakeWebSocket.instances.length, count)
})

test('#4: 渡されたスレッドはprepare()失敗時に閉じない', async () => {
  let closed = false
  const thread = fakeThread([{ type: 'done', messageIds: ['u', 'a'] }])
  thread.close = () => {
    closed = true
  }
  const model = rakutenAI('normal')
  await assert.rejects(
    async () =>
      model.doStream({
        prompt: [
          { role: 'user', content: [{ type: 'text', text: 'hi' }] },
          { role: 'assistant', content: [{ type: 'text', text: 'answer' }] },
        ],
        providerOptions: { rakutenai: { thread } },
      } as never),
    /Prompt must end with a user message/,
  )
  assert.equal(closed, false)
})

// ---------- nits #29–#31 ----------

test('#29: 解析不能フレームは数えて捨て、ストリームは続く', async () => {
  const { thread } = await makeThread()
  FakeWebSocket.onSend = (ws, data) => {
    const id = sentId(data)
    ws.emitRaw('this is not json')
    ws.emit(ackFor(id))
    ws.emitRaw('{bad json')
    ws.emit(
      conv({
        chatResponseStatus: 'APPEND',
        reqMessageId: id,
        contents: [text('ok')],
      }),
    )
    ws.emit(conv({ chatResponseStatus: 'DONE', reqMessageId: id, messageId: 'a' }))
  }
  const chunks = await sendText(thread)
  assert.deepEqual(
    chunks.map((c) => c.type),
    ['ack', 'text-delta', 'done'],
  )
  assert.equal(thread.droppedFrames, 2)
  thread.close()
})

test('#30: 接続タイムアウト後に死んだソケットのハンドラは外れている', async () => {
  FakeWebSocket.hangOpens = true
  const user = await User.create()
  await assert.rejects(
    Thread.connect('thread-1', user, {
      reconnectInitialDelayMs: 1,
      reconnectMaxDelayMs: 5,
      connectTimeoutMs: 30,
      heartbeatIntervalMs: 0,
    }),
    /Timed out waiting for WebSocket connection after 30ms/,
  )
  // タイムアウトしたソケットのハンドラは全てnull (遅れたフレームが新接続に混ざらない)。
  // 作成直後のソケットのタイマーが残っているため少し待つ。
  await new Promise((r) => setTimeout(r, 60))
  for (const ws of FakeWebSocket.instances) {
    assert.equal(ws.onmessage, null)
    assert.equal(ws.onerror, null)
    assert.equal(ws.onclose, null)
    assert.equal(ws.onopen, null)
  }
})

test('#31: createThreadの空titleは既定値になる', async () => {
  let sentTitle: unknown
  const fetchFn = (async (url: string, init?: RequestInit) => {
    if (url.includes('/api/v2/auth/anonymous')) {
      return jsonResponse({
        code: '0',
        message: '',
        data: { accessToken: 't', refreshToken: 'r', idToken: '', userType: 'ANON' },
      })
    }
    if (url.includes('/api/v1/thread')) {
      sentTitle = JSON.parse(String(init?.body)).title
      return jsonResponse({ code: '0', message: '', data: { id: 'thread-1', title: 't' } })
    }
    throw new Error(`unexpected fetch ${url}`)
  }) as typeof fetch
  const user = await User.create({ fetch: fetchFn })
  const thread = await user.createThread({ title: '' })
  assert.equal(sentTitle, '新しいスレッド')
  thread.close()
})

test('#31: deleteMessages/createShareはmessageIdsの要素が文字列でないと弾く', async () => {
  const { thread } = await makeThread()
  await assert.rejects(
    thread.deleteMessages(['m1', 123 as never]),
    (e: unknown) => e instanceof RakutenAIError && e.code === 'INVALID_ARGUMENT',
  )
  await assert.rejects(
    thread.createShare(['m1', null as never]),
    (e: unknown) => e instanceof RakutenAIError && e.code === 'INVALID_ARGUMENT',
  )
  thread.close()
})

test('#31: isStoppedのdoneはAI SDKでfinishReason=otherになる', async () => {
  const thread = fakeThread([
    { type: 'text-delta', text: 'partial' },
    { type: 'done', messageIds: ['u', 'a'], isStopped: true },
  ])
  const model = rakutenAI('normal')
  const parts = await streamParts(model, {
    prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    providerOptions: { rakutenai: { thread } },
  })
  const finish = parts.find((p) => p.type === 'finish')
  assert.equal(finish.finishReason, 'other')
})

test('#24: 空のtext-delta/reasoning-deltaはyieldされない', async () => {
  const { thread } = await makeThread()
  FakeWebSocket.onSend = (ws, data) => {
    const id = sentId(data)
    ws.emit(ackFor(id))
    ws.emit(
      conv({
        chatResponseStatus: 'APPEND',
        reqMessageId: id,
        contents: [
          { contentType: 'TEXT', textData: { text: '' } },
          { contentType: 'SUMMARY_TEXT', textData: { text: '' } },
          text('ok'),
        ],
      }),
    )
    ws.emit(conv({ chatResponseStatus: 'DONE', reqMessageId: id, messageId: 'a' }))
  }
  const chunks = await sendText(thread)
  assert.deepEqual(
    chunks.map((c) => c.type),
    ['ack', 'text-delta', 'done'],
  )
  thread.close()
})

test('#24: AI SDK層でも空deltaはtext-startを誘発しない', async () => {
  const thread = fakeThread([
    { type: 'text-delta', text: '' },
    { type: 'text-delta', text: 'hi' },
    { type: 'done', messageIds: ['u', 'a'] },
  ])
  const model = rakutenAI('normal')
  const parts = await streamParts(model, {
    prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    providerOptions: { rakutenai: { thread } },
  })
  assert.deepEqual(
    parts.map((p) => p.type),
    ['stream-start', 'text-start', 'text-delta', 'response-metadata', 'text-end', 'finish'],
  )
})

test("#25: rakutenAI('__proto__')はUnknown model idで弾く", () => {
  assert.throws(
    () => rakutenAI('__proto__' as never),
    /Unknown Rakuten AI model id/,
  )
})

test('#26: 不正な%列のdata URL/URLファイル名はRakutenAIErrorになる', async () => {
  const model = rakutenAI('normal')
  const thread = fakeThread([{ type: 'done', messageIds: ['u', 'a'] }])
  const file = (data: unknown) => ({
    prompt: [{ role: 'user', content: [{ type: 'file', data, mediaType: 'text/plain' }] }],
    providerOptions: { rakutenai: { thread } },
  })
  await assert.rejects(
    async () => streamParts(model, file('data:text/plain,%E0%A4%A')),
    (e: unknown) => e instanceof RakutenAIError && e.code === 'INVALID_ARGUMENT',
  )
  const stubFetch = (async () =>
    new Response(new Uint8Array([1]), { status: 200 })) as typeof fetch
  await assert.rejects(
    async () =>
      streamParts(model, {
        ...file(new URL('https://example.com/%E0%A4%A.txt')),
        providerOptions: { rakutenai: { thread, fetch: stubFetch } },
      }),
    (e: unknown) => e instanceof RakutenAIError && e.code === 'INVALID_ARGUMENT',
  )
})

test('#27: 巨大なbase64は展開前にmaxFileBytesで弾く', async () => {
  const model = rakutenAI('normal')
  const thread = fakeThread([{ type: 'done', messageIds: ['u', 'a'] }])
  await assert.rejects(
    async () =>
      streamParts(model, {
        prompt: [
          {
            role: 'user',
            content: [
              {
                type: 'file',
                data: btoa('x'.repeat(100)),
                mediaType: 'text/plain',
                filename: 'big.txt',
              },
            ],
          },
        ],
        providerOptions: { rakutenai: { thread, maxFileBytes: 10 } },
      }),
    (e: unknown) => e instanceof RakutenAIError && /maxFileBytes/.test(e.message),
  )
  assert.equal(thread.uploads.length, 0)
})

test('#28: contentsが配列でないとINVALID_ARGUMENTになる', async () => {
  const { thread } = await makeThread()
  await assert.rejects(
    async () =>
      collect(thread.sendMessage({ mode: 'USER_INPUT', contents: 'not-an-array' as never })),
    (e: unknown) => e instanceof RakutenAIError && e.code === 'INVALID_ARGUMENT',
  )
  thread.close()
})

test('LIVE(c): ANNOTATIONは実測形状の型付きchunkになる', async () => {
  const { thread } = await makeThread()
  // audit2c.log [D2b] の実測ペイロード (TBS NEWS DIG 3件のうち1件を逐語で使用)。
  // 2件目は必須フィールドのみ、3件目は壊れた要素 (落とされる)。
  const real = {
    url: 'https://newsdig.tbs.co.jp/list/genre/%E5%9B%BD%E5%86%85',
    title: '国内のニュース一覧 | TBS NEWS DIG',
    startIndex: -1,
    endIndex: -1,
    type: 'News',
    snippet: '国内のニュース一覧 | TBS NEWS DIG 国内の記事一覧 405,495 件',
    iconUrl: 'https://www.google.com/s2/favicons?sz=64&domain_url=https%3A%2F%2Fnewsdig.tbs.co.jp',
    defaultIconUrl: 'https://www.google.com/s2/favicons?sz=64&domain_url=https://example.com',
    domainName: 'newsdig.tbs.co.jp',
  }
  FakeWebSocket.onSend = (ws, data) => {
    const id = sentId(data)
    ws.emit(ackFor(id))
    ws.emit(
      conv({
        chatResponseStatus: 'APPEND',
        reqMessageId: id,
        contents: [
          {
            contentType: 'ANNOTATION',
            annotationData: {
              annotations: [
                real,
                { url: 'https://example.com/x', title: 'x', type: 'News' },
                'not-an-object',
                { title: 'no-url' },
              ],
            },
          },
        ],
      }),
    )
    ws.emit(conv({ chatResponseStatus: 'DONE', reqMessageId: id, messageId: 'a' }))
  }
  const chunks = await sendText(thread)
  const ann = chunks.find((c) => c.type === 'annotation')
  assert.ok(ann?.type === 'annotation')
  if (ann?.type !== 'annotation') throw new Error('unreachable')
  assert.equal(ann.annotations.length, 2)
  assert.deepEqual(ann.annotations[0], real)
  assert.equal(ann.annotations[1]?.url, 'https://example.com/x')
  assert.equal(ann.annotations[1]?.startIndex, -1)
  assert.equal(ann.annotations[1]?.endIndex, -1)
  thread.close()
})

test('LIVE(c): annotationData欠落でも落ちず空配列になる', async () => {
  const { thread } = await makeThread()
  FakeWebSocket.onSend = (ws, data) => {
    const id = sentId(data)
    ws.emit(ackFor(id))
    ws.emit(
      conv({
        chatResponseStatus: 'APPEND',
        reqMessageId: id,
        contents: [{ contentType: 'ANNOTATION' }],
      }),
    )
    ws.emit(conv({ chatResponseStatus: 'DONE', reqMessageId: id, messageId: 'a' }))
  }
  const chunks = await sendText(thread)
  const ann = chunks.find((c) => c.type === 'annotation')
  assert.deepEqual(ann?.type === 'annotation' ? ann.annotations : null, [])
  thread.close()
})

test("LIVE(b): explicitSearch 'ON' は 'AUTO' に寄せて送る", async () => {
  const { thread } = await makeThread()
  const payloads: any[] = []
  FakeWebSocket.onSend = (ws, data) => {
    payloads.push(JSON.parse(data).message.payload.data)
    const id = sentId(data)
    ws.emit(ackFor(id))
    ws.emit(conv({ chatResponseStatus: 'DONE', reqMessageId: id, messageId: 'a' }))
  }
  await sendText(thread, 'hi', { explicitSearch: 'ON' })
  assert.equal(payloads[0].explicitSearch, 'AUTO')
  await sendText(thread, 'hi', { explicitSearch: 'OFF' })
  assert.equal(payloads[1].explicitSearch, 'OFF')
  await sendText(thread, 'hi')
  assert.equal(payloads[2].explicitSearch, 'AUTO')
  thread.close()
})

test('#20: threadId省略時はランダムUUIDでアップロードされる (文書化された挙動)', async () => {
  let sentThreadId = ''
  const fetchFn = (async (url: string, init?: RequestInit) => {
    if (url.includes('/api/v2/auth/anonymous')) {
      return jsonResponse({
        code: '0',
        message: '',
        data: { accessToken: 't', refreshToken: 'r', idToken: '', userType: 'ANON' },
      })
    }
    if (url.includes('/api/v1/files/upload')) {
      const form = init?.body as FormData
      sentThreadId = JSON.parse(await (form.get('request') as File).text()).threadId
      return jsonResponse({
        code: '0',
        message: '',
        data: { fileId: 'f1', fileUrl: 'https://example.com/f1', originalFilename: 'a.txt' },
      })
    }
    throw new Error(`unexpected fetch ${url}`)
  }) as typeof fetch
  const user = await User.create({ fetch: fetchFn })
  const res = await user.uploadFile({ file: new File(['abc'], 'a.txt') })
  assert.equal(res.fileId, 'f1')
  assert.match(
    sentThreadId,
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
  )
  await user.uploadFile({ file: new File(['abc'], 'a.txt'), threadId: 'thread-1' })
  assert.equal(sentThreadId, 'thread-1')
})

test('#18: URLファイルはproviderOptions.fetchを使い、タイムアウトする', async () => {
  const model = rakutenAI('normal')
  let usedCustomFetch = false
  const customFetch = (async () => {
    usedCustomFetch = true
    return new Response(new Uint8Array([9, 9]), {
      status: 200,
      headers: { 'content-type': 'application/octet-stream' },
    })
  }) as typeof fetch
  const thread = fakeThread([{ type: 'done', messageIds: ['u', 'a'] }])
  await streamParts(model, {
    prompt: [
      {
        role: 'user',
        content: [
          {
            type: 'file',
            data: new URL('https://example.com/f.bin'),
            mediaType: 'application/octet-stream',
          },
        ],
      },
    ],
    providerOptions: { rakutenai: { thread, fetch: customFetch } },
  })
  assert.equal(usedCustomFetch, true)
  assert.equal(thread.uploads.length, 1)
  assert.equal(await thread.uploads[0].file.text(), '\t\t')

  // ハングするダウンロードはfetchTimeoutMsで打ち切られる
  const hangingFetch = ((_url: string, init: RequestInit) =>
    new Promise<Response>((_resolve, reject) => {
      init.signal?.addEventListener('abort', () =>
        reject(new DOMException('aborted', 'AbortError')),
      )
    })) as typeof fetch
  const thread2 = fakeThread([{ type: 'done', messageIds: ['u', 'a'] }])
  await assert.rejects(
    async () =>
      streamParts(model, {
        prompt: [
          {
            role: 'user',
            content: [
              {
                type: 'file',
                data: new URL('https://example.com/hang.bin'),
                mediaType: 'application/octet-stream',
              },
            ],
          },
        ],
        providerOptions: { rakutenai: { thread: thread2, fetch: hangingFetch, fetchTimeoutMs: 20 } },
      }),
    (e: unknown) => e instanceof RakutenAIError && e.code === 'TIMEOUT',
  )
  assert.equal(thread2.uploads.length, 0)
})

test('#18: providerOptions.userのfetchがURLダウンロードに使われる', async () => {
  const model = rakutenAI('normal')
  let usedUserFetch = false
  const userFetch = (async (url: string | URL) => {
    if (String(url).includes('/api/v2/auth/anonymous')) {
      return jsonResponse({
        code: '0',
        message: '',
        data: { accessToken: 't', refreshToken: 'r', idToken: '', userType: 'ANON' },
      })
    }
    usedUserFetch = true
    return new Response(new Uint8Array([7]), {
      status: 200,
      headers: { 'content-type': 'application/octet-stream' },
    })
  }) as typeof fetch
  const user = await User.create({ fetch: userFetch })
  const thread = fakeThread([{ type: 'done', messageIds: ['u', 'a'] }])
  await streamParts(model, {
    prompt: [
      {
        role: 'user',
        content: [
          {
            type: 'file',
            data: new URL('https://example.com/u.bin'),
            mediaType: 'application/octet-stream',
          },
        ],
      },
    ],
    providerOptions: { rakutenai: { thread, user } },
  })
  assert.equal(usedUserFetch, true)
  assert.equal(thread.uploads.length, 1)
})

test('#14: 400業務エラーのunauthorized文言ではリトライ判定にならない', () => {
  assert.equal(
    isTokenInvalidError(
      new RakutenAIError('unauthorized action', { status: 400, code: '4000101' }),
    ),
    false,
  )
  assert.equal(
    isTokenInvalidError(new RakutenAIError('Invalid token', { status: 200, code: '4010300' })),
    true,
  )
  assert.equal(
    isTokenInvalidError(new RakutenAIError('Invalid access token', { status: 200, code: '4000300' })),
    true,
  )
  assert.equal(isTokenInvalidError(new RakutenAIError('x', { status: 401 })), true)
  assert.equal(
    isTokenInvalidError(new RakutenAIError('unauthorized', { status: 403 })),
    true,
  )
  assert.equal(
    isTokenInvalidError(new RakutenAIError('forbidden resource', { status: 403 })),
    false,
  )
  assert.equal(isTokenInvalidError(new Error('unauthorized')), true)
})

test('#13: 送信直前にソケットが閉じるとRakutenAIErrorになる', async () => {
  const { thread } = await makeThread()
  // waitConnected通過後にsend()で投げるソケットにする
  FakeWebSocket.onSend = (ws) => {
    ws.readyState = 3
    throw new DOMException('The operation is insecure.', 'InvalidStateError')
  }
  await assert.rejects(
    sendText(thread),
    (e: unknown) => e instanceof RakutenAIError && /WebSocket send failed/.test(e.message),
  )
  thread.close()
})

test('#12: スレッド既定の無受信タイムアウトが働く', async () => {
  const { thread } = await makeThread({ responseTimeoutMs: 50 })
  FakeWebSocket.onSend = (ws, data) => ws.emit(ackFor(sentId(data)))
  await assert.rejects(
    sendText(thread),
    (e: unknown) => e instanceof RakutenAIError && e.code === 'TIMEOUT',
  )
  thread.close()
})

test('#12/LIVE(a): 生成中の切断後に再開しなくてもタイムアウトし、後続送信ができる', async () => {
  const { thread } = await makeThread({ responseTimeoutMs: 50 })
  FakeWebSocket.onSend = (ws, data) => {
    const id = sentId(data)
    ws.emit(ackFor(id))
    ws.emit(
      conv({
        chatResponseStatus: 'APPEND',
        reqMessageId: id,
        contents: [text('partial')],
      }),
    )
    ws.close() // 生成中にソケットを外部から切断。サーバーは再開しない (I2)。
    // 再接続後のソケットには何も届かない
  }
  await assert.rejects(
    sendText(thread),
    (e: unknown) => e instanceof RakutenAIError && e.code === 'TIMEOUT',
  )
  // sendChainが解放され、同じスレッドで次が送れる
  FakeWebSocket.onSend = (ws, data) => {
    const id = sentId(data)
    ws.emit(ackFor(id))
    ws.emit(conv({ chatResponseStatus: 'DONE', reqMessageId: id, messageId: 'a' }))
  }
  const chunks = await sendText(thread, 'recovered')
  assert.equal(chunks.at(-1)?.type, 'done')
  thread.close()
})

test('#12: 送信ごとのresponseTimeoutMsがスレッド既定より優先される', async () => {
  const { thread } = await makeThread({ responseTimeoutMs: 5000 })
  FakeWebSocket.onSend = (ws, data) => ws.emit(ackFor(sentId(data)))
  const started = Date.now()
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
  assert.ok(Date.now() - started < 2000, 'per-message timeout should win over 5000ms default')
  thread.close()
})

test('#11: 他エージェント/ピン留め/質問ありのNOTIFICATIONが型で通る', async () => {
  // 型レベルの確認 (tsc)。別シナリオの通知ペイロードを型付きで受ける。
  const frame: ChatResponseStream = {
    webSocket: {
      type: 'NOTIFICATION',
      payload: {
        action: 'THREAD_DATA',
        data: {
          id: 'thread-1',
          scenarioAgentId: 'agent-x',
          scenarioAgentName: { en: 'Translator', ja: '翻訳' },
          scenarioAgentDescription: 'd',
          scenarioAgentDisplayDescriptions: { en: 'd', zh: 'd', ja: 'd' },
          scenarioAgentIcon: 'icon',
          scenarioAgentCreatedBy: 'Partner',
          title: 'My thread',
          pin: true,
          lastOperationTime: 0,
          createdAt: 0,
          updatedAt: 0,
          allowedInputTypes: ['TEXT_INPUT'],
          quickQuestionsMap: { ko: [], ja: ['質問1'], en: [], zh: [] },
          threadMode: 'USER_INPUT',
        },
      },
    },
  }
  const { thread } = await makeThread()
  FakeWebSocket.onSend = (ws) => {
    ws.emit(frame)
    ws.emit(ack())
    ws.emit(done())
  }
  const chunks = await sendText(thread)
  assert.ok(chunks.some((c) => c.type === 'notification'))
  thread.close()
})

test('#10: OUTPUT_IMAGEのchunkが1つのバリアントで流れる', async () => {
  // 型レベルの確認はファイル先頭の _outputImageFrame (tsc)。
  assert.equal(_outputImageFrame.webSocket.type, 'CONVERSATION')
  const { thread } = await makeThread()
  FakeWebSocket.onSend = (ws, data) => {
    const id = sentId(data)
    ws.emit(ackFor(id))
    ws.emit(
      conv({
        chatResponseStatus: 'APPEND',
        reqMessageId: id,
        contents: [
          {
            contentType: 'OUTPUT_IMAGE',
            outputImageData: {
              imageGens: [{ thumbnail: 't0', preview: 'p0', index: 0, total: 1 }],
            },
          },
        ],
      }),
    )
    ws.emit(conv({ chatResponseStatus: 'DONE', reqMessageId: id, messageId: 'a' }))
  }
  const chunks = await sendText(thread)
  assert.deepEqual(
    chunks.map((c) => c.type),
    ['ack', 'image-thumbnail', 'image', 'done'],
  )
  thread.close()
})

test('#9: uploadFileは未検証フィールドが欠けてもfileId/fileUrlを返す', async () => {
  const fetchFn = (async () =>
    new Response(
      JSON.stringify({
        code: '0',
        message: '',
        data: { fileId: 'f9', fileUrl: 'https://example.com/f9' },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    )) as typeof fetch
  const { uploadFile } = await import('../core/types.ts')
  const res = await uploadFile(
    'dev',
    'tok',
    { file: new File(['abc'], 'a.txt'), threadId: 't1' },
    { fetch: fetchFn },
  )
  assert.equal(res.fileId, 'f9')
  assert.equal(res.fileUrl, 'https://example.com/f9')
  assert.equal(res.originalFilename, 'a.txt')
  assert.equal(res.objectKey, undefined)
})

test('#8: EVENTの思考中テキストは言語によらずreasoning-startになる', async () => {
  const { thread } = await makeThread()
  FakeWebSocket.onSend = (ws, data) => {
    const id = sentId(data)
    ws.emit(ackFor(id))
    for (const t of ['思考中...', 'Thinking...', '検索中...']) {
      ws.emit(
        conv(
          {
            chatResponseStatus: 'APPEND',
            reqMessageId: id,
            contents: [{ contentType: 'TEXT', textData: { text: t } }],
          },
          'EVENT',
        ),
      )
    }
    ws.emit(conv({ chatResponseStatus: 'DONE', reqMessageId: id, messageId: 'a' }))
  }
  const chunks = await sendText(thread)
  assert.deepEqual(
    chunks.map((c) => c.type),
    ['ack', 'reasoning-start', 'reasoning-start', 'event', 'done'],
  )
  thread.close()
})

test('#7: パーセントエンコードdata URLもmaxFileBytesで弾く', async () => {
  const thread = fakeThread([{ type: 'done', messageIds: ['u', 'a'] }])
  const model = rakutenAI('normal')
  const big = 'x'.repeat(100)
  await assert.rejects(
    async () =>
      streamParts(model, {
        prompt: [
          {
            role: 'user',
            content: [
              {
                type: 'file',
                data: `data:text/plain,${encodeURIComponent(big)}`,
                mediaType: 'text/plain',
                filename: 'big.txt',
              },
            ],
          },
        ],
        providerOptions: { rakutenai: { thread, maxFileBytes: 10 } },
      }),
    (e: unknown) => e instanceof RakutenAIError && /maxFileBytes/.test(e.message),
  )
  assert.equal(thread.uploads.length, 0)
})

test('#6: disconnectedはerror + finish(error)になる', async () => {
  const thread = fakeThread([
    { type: 'text-delta', text: 'partial' },
    { type: 'disconnected' },
  ])
  const model = rakutenAI('normal')
  const parts = await streamParts(model, {
    prompt: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    providerOptions: { rakutenai: { thread } },
  })
  assert.deepEqual(
    parts.map((p) => p.type),
    ['stream-start', 'text-start', 'text-delta', 'error', 'text-end', 'finish'],
  )
  const error = parts.find((p) => p.type === 'error')
  assert.match(error.error.message, /Disconnected/)
  const finish = parts.find((p) => p.type === 'finish')
  assert.equal(finish.finishReason, 'error')
})

test('#5: 同じUint8Arrayを別スレッドで使うと再アップロードされる', async () => {
  const model = rakutenAI('normal')
  const data = new Uint8Array([1, 2, 3])
  const filePart = {
    type: 'file',
    data,
    mediaType: 'application/octet-stream',
    filename: 'a.bin',
  }
  const threadA = fakeThread([{ type: 'done', messageIds: ['u', 'a'] }])
  const threadB = fakeThread([{ type: 'done', messageIds: ['u', 'a'] }])
  const prompt = [{ role: 'user', content: [filePart] }]
  await streamParts(model, { prompt, providerOptions: { rakutenai: { thread: threadA } } })
  await streamParts(model, { prompt, providerOptions: { rakutenai: { thread: threadB } } })
  assert.equal(threadA.uploads.length, 1)
  assert.equal(threadB.uploads.length, 1)
})

test('#5: 同じ呼び出し内では同じデータを1回だけアップロードする', async () => {
  const model = rakutenAI('normal')
  const data = new Uint8Array([1, 2, 3])
  const filePart = {
    type: 'file',
    data,
    mediaType: 'application/octet-stream',
    filename: 'a.bin',
  }
  const thread = fakeThread([{ type: 'done', messageIds: ['u', 'a'] }])
  await streamParts(model, {
    prompt: [{ role: 'user', content: [filePart, filePart] }],
    providerOptions: { rakutenai: { thread } },
  })
  assert.equal(thread.uploads.length, 1)
})

test('#3: sendMessageCollectが全chunkを返し、後続送信を塞がない', async () => {
  const { thread } = await makeThread()
  FakeWebSocket.onSend = (ws, data) => {
    ws.emit(ackFor(sentId(data)))
    ws.emit(
      conv({
        chatResponseStatus: 'APPEND',
        reqMessageId: sentId(data),
        contents: [text('hello')],
      }),
    )
    ws.emit(conv({ chatResponseStatus: 'DONE', reqMessageId: sentId(data), messageId: 'a' }))
  }
  const chunks = await thread.sendMessageCollect({
    mode: 'USER_INPUT',
    contents: [{ type: 'text', text: 'hi' }],
  })
  assert.deepEqual(
    chunks.map((c) => c.type),
    ['ack', 'text-delta', 'done'],
  )
  // 2回目も同じスレッドで送れる (ロックが解放されている)
  const chunks2 = await thread.sendMessageCollect({
    mode: 'USER_INPUT',
    contents: [{ type: 'text', text: 'again' }],
  })
  assert.equal(chunks2.at(-1)?.type, 'done')
  thread.close()
})

test('#3: for await...breakで送信ロックが解放される', async () => {
  const { thread } = await makeThread()
  FakeWebSocket.onSend = (ws, data) => {
    ws.emit(ackFor(sentId(data)))
    ws.emit(
      conv({
        chatResponseStatus: 'APPEND',
        reqMessageId: sentId(data),
        contents: [text('one')],
      }),
    )
    // DONEは送らない (breakで打ち切る)
  }
  for await (const c of thread.sendMessage({
    mode: 'USER_INPUT',
    contents: [{ type: 'text', text: 'hi' }],
  })) {
    assert.equal(c.type, 'ack')
    break
  }
  // break後に次の送信ができる
  FakeWebSocket.onSend = (ws, data) => {
    ws.emit(ackFor(sentId(data)))
    ws.emit(conv({ chatResponseStatus: 'DONE', reqMessageId: sentId(data), messageId: 'a' }))
  }
  const chunks = await thread.sendMessageCollect({
    mode: 'USER_INPUT',
    contents: [{ type: 'text', text: 'next' }],
  })
  assert.equal(chunks.at(-1)?.type, 'done')
  thread.close()
})

test('#2: Thread.connect失敗時に再接続ループが止まる', async () => {
  FakeWebSocket.failOpens = 1000
  const user = await User.create()
  await assert.rejects(
    Thread.connect('thread-1', user, {
      reconnectInitialDelayMs: 1,
      reconnectMaxDelayMs: 5,
      connectTimeoutMs: 50,
      heartbeatIntervalMs: 5,
    }),
    /Timed out waiting for WebSocket/,
  )
  const count = FakeWebSocket.instances.length
  await new Promise((r) => setTimeout(r, 100))
  assert.equal(FakeWebSocket.instances.length, count)
})
