import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { Thread, User, type SendMessageChunk } from '../chat.ts'

// 不足API M17 / M10 / M13 の実装テスト。
// ライブ検証は ~/workspace/research/rakutenai-audit2-live/missing-apis-live/
// に記録 (2026-12-12)。形状・挙動は既存スイートの FakeWebSocket / Fake
// fetch と同じハーネスで検証する設計。

// ---------- fakes (chat.test.ts / audit2.test.ts と同型) ----------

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

function installFetch() {
  globalThis.fetch = (async (url: string) => {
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
    if (url.includes('/api/v1/thread')) {
      return jsonResponse({
        code: '0',
        message: '',
        data: {
          id: 'thread-1',
          threadId: 'thread-1',
          scenarioAgentId: '6812e64f9dfaf301f7000001',
          scenarioAgentName: { en: 'Rakuten AI', ja: '楽天AI', zh: '乐天AI' },
          scenarioAgentDescription: 'desc',
          scenarioAgentIcon: 'https://example.com/icon.png',
          scenarioAgentGreetingsMessage: { ja: 'こんにちは、なにをお手伝いしますか？', en: 'Hello' },
          title: 't',
          createdAt: 1,
          updatedAt: 2,
          allowedInputTypes: ['TEXT_INPUT', 'IMAGE_INPUT'],
          quickQuestionsMap: { ja: ['q1', 'q2'], en: [], ko: [], zh: [] },
        },
      })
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

/** 送信のたびに ack + テキスト1件 + done を返す */
function autoRespond() {
  FakeWebSocket.onSend = (ws) => {
    ws.emit(ack())
    ws.emit(append([text('hi')]))
    ws.emit(done())
  }
}

// ---------- M17: スレッドメタデータの表面化 ----------

test('M17: createThread が ThreadData を Thread に載せる', async () => {
  const user = await User.create()
  const thread = await user.createThread({ heartbeatIntervalMs: 0 })
  try {
    assert.equal(thread.data?.title, 't')
    assert.equal(thread.agentName, '楽天AI')
    assert.equal(thread.agentDescription, 'desc')
    assert.equal(thread.agentIcon, 'https://example.com/icon.png')
    assert.equal(thread.greeting, 'こんにちは、なにをお手伝いしますか？')
    assert.deepEqual(thread.quickQuestions, ['q1', 'q2'])
    assert.deepEqual(thread.allowedInputTypes, ['TEXT_INPUT', 'IMAGE_INPUT'])
  } finally {
    thread.close()
  }
})

test('M17: メタデータ無しの Thread は getter が null/空配列', async () => {
  const { thread } = await makeThread()
  try {
    assert.equal(thread.data, null)
    assert.equal(thread.agentName, null)
    assert.equal(thread.agentDescription, null)
    assert.equal(thread.agentIcon, null)
    assert.equal(thread.greeting, null)
    assert.deepEqual(thread.quickQuestions, [])
    assert.deepEqual(thread.allowedInputTypes, [])
  } finally {
    thread.close()
  }
})

// ---------- M10: 再試行 / 再生成 ----------

test('M10: retry は直近ターンを retry:true で再送する', async () => {
  const { thread } = await makeThread()
  const sentPayloads: Array<Record<string, any>> = []
  FakeWebSocket.onSend = (ws, data) => {
    sentPayloads.push(JSON.parse(data).message.payload.data)
    ws.emit(ack())
    ws.emit(append([text('hi')]))
    ws.emit(done())
  }
  try {
    const first = await collect(
      thread.sendMessage({ mode: 'USER_INPUT', contents: [{ type: 'text', text: 'hi' }] }),
    )
    assert.equal(first.at(-1)?.type, 'done')
    const second = await collect(thread.retry())
    assert.equal(second.at(-1)?.type, 'done')
    assert.equal(sentPayloads.length, 2)
    const [firstPayload, secondPayload] = sentPayloads
    assert.ok(firstPayload)
    assert.ok(secondPayload)
    assert.equal(firstPayload.retry, false)
    assert.equal(secondPayload.retry, true)
    const secondContent = secondPayload.contents[0]
    assert.ok(secondContent)
    assert.equal(secondContent.textData.text, 'hi')
    assert.equal(secondPayload.chatRequestType, 'USER_INPUT')
    // messageId は再送ごとに新規発行される → 再試行は直近ターンの
    // messageId を再利用する (新規IDだとサーバーが INTERNAL_ERROR で拒否)
    assert.equal(firstPayload.messageId, secondPayload.messageId)
  } finally {
    thread.close()
  }
})

test('M10: 未送信のスレッドで retry すると INVALID_STATE', async () => {
  const { thread } = await makeThread()
  try {
    await assert.rejects(
      () => collect(thread.retry()),
      (err: unknown) =>
        err instanceof Error && (err as { code?: string }).code === 'INVALID_STATE',
    )
  } finally {
    thread.close()
  }
})

// ---------- M13: 生成停止 ----------

test('M13: stop() は進行中のターンを AbortError で止め、スレッドは再利用できる', async () => {
  const { thread } = await makeThread()
  try {
    assert.equal(thread.stop(), false) // 進行中のターン無し
    const p = collect(
      thread.sendMessage({ mode: 'USER_INPUT', contents: [{ type: 'text', text: 'hi' }] }),
    )
    await new Promise((r) => setTimeout(r, 10))
    assert.equal(thread.stop(), true)
    await assert.rejects(p, (err: unknown) => (err as Error).name === 'AbortError')
    // 止めた後も同じスレッドで送信できる
    autoRespond()
    const again = await collect(
      thread.sendMessage({ mode: 'USER_INPUT', contents: [{ type: 'text', text: 'hi' }] }),
    )
    assert.equal(again.at(-1)?.type, 'done')
  } finally {
    thread.close()
  }
})

test('M13: 外部signalのabortも従来通り AbortError になる', async () => {
  const { thread } = await makeThread()
  try {
    const controller = new AbortController()
    const p = collect(
      thread.sendMessage({
        mode: 'USER_INPUT',
        contents: [{ type: 'text', text: 'hi' }],
        signal: controller.signal,
      }),
    )
    await new Promise((r) => setTimeout(r, 10))
    controller.abort()
    await assert.rejects(p, (err: unknown) => (err as Error).name === 'AbortError')
  } finally {
    thread.close()
  }
})
