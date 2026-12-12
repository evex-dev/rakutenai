import {
  createChatThread,
  fetchAnonymousToken,
  generateDeviceID,
  getSignedWsUrl,
  isTokenInvalidError,
  RakutenAIError,
  refreshAuthToken,
  uploadFile,
  type AuthTokens,
  createShare,
  deleteMessages,
  getShare,
  type CreateShareResponse,
  type RequestOptions,
} from './core/types.ts'
import type { ChatRequestMessage, ChatResponseStream } from './core/chat-types.ts'

const DEFAULT_AGENT_ID = '6812e64f9dfaf301f7000001'

export { RakutenAIError }
export type { RequestOptions }

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function abortReason(signal: AbortSignal): Error {
  const reason = signal.reason
  if (reason instanceof Error) return reason
  const err = new Error('The operation was aborted')
  err.name = 'AbortError'
  return err
}

/**
 * WebSocketのErrorEvent等、Errorでない値を必ずErrorに正規化する。
 * そのままthrowすると `[object ErrorEvent]` としか表示されず原因が分からない (#26)。
 */
export function normalizeError(err: unknown, context = 'WebSocket error'): RakutenAIError {
  if (err instanceof RakutenAIError) return err
  if (err instanceof Error) {
    return new RakutenAIError(`${context}: ${err.message}`, { cause: err })
  }
  const anyErr = err as { type?: unknown; message?: unknown; code?: unknown } | null
  const detail =
    typeof anyErr?.message === 'string' && anyErr.message
      ? anyErr.message
      : typeof anyErr?.type === 'string'
        ? `event type "${anyErr.type}"`
        : String(err)
  return new RakutenAIError(`${context}: ${detail}`, { cause: err })
}

export interface UserOptions {
  /** 固定のdeviceId。省略時はランダム生成（毎回別セッションになる） */
  deviceId?: string
  /** 差し替え用fetch（プロキシ/テスト用） */
  fetch?: typeof fetch
  /** RESTタイムアウト (ms)。default: 30000 */
  timeoutMs?: number
}

export class User {
  private accessToken: string
  private refreshToken: string
  private expiresAt: number
  readonly deviceId: string
  private refreshPromise: Promise<void> | null = null
  #requestDefaults: RequestOptions

  private constructor(deviceId: string, tokens: AuthTokens, opts?: UserOptions) {
    this.deviceId = deviceId
    this.accessToken = tokens.accessToken
    this.refreshToken = tokens.refreshToken
    this.expiresAt = tokens.expiresAt
    this.#requestDefaults = { fetch: opts?.fetch, timeoutMs: opts?.timeoutMs }
  }

  static async create(opts?: UserOptions & { signal?: AbortSignal }): Promise<User> {
    const deviceId = opts?.deviceId ?? generateDeviceID()
    const tokens = await fetchAnonymousToken(deviceId, {
      fetch: opts?.fetch,
      timeoutMs: opts?.timeoutMs,
      signal: opts?.signal,
    })
    return new User(deviceId, tokens, opts)
  }

  /** User既定値と呼び出し側オプションをマージする */
  requestOptions(opts?: RequestOptions): RequestOptions {
    return { ...this.#requestDefaults, ...opts }
  }

  // 有効なアクセストークンを返す（必要ならリフレッシュ）
  async getAccessToken(): Promise<string> {
    // 有効期限の60秒前を切っていたらリフレッシュ
    if (Date.now() >= this.expiresAt - 60_000) {
      await this.refreshAccessToken()
    }
    return this.accessToken
  }

  /**
   * トークンを強制的にリフレッシュする。
   * `failedToken` を渡すと、そのトークンから既に更新済みの場合は何もしない
   * （並行リクエストが二重にリフレッシュするのを防ぐ）。
   * リフレッシュ自体が失敗した場合は匿名トークンの再取得にフォールバックする (#15)。
   */
  async refreshAccessToken(failedToken?: string): Promise<string> {
    if (failedToken !== undefined && failedToken !== this.accessToken) {
      return this.accessToken
    }
    if (!this.refreshPromise) {
      this.refreshPromise = (async () => {
        let newTokens: AuthTokens
        try {
          newTokens = await refreshAuthToken(
            this.deviceId,
            this.accessToken,
            this.refreshToken,
            this.#requestDefaults,
          )
        } catch {
          // refresh token自体が失効している等。匿名セッションとして作り直す。
          newTokens = await fetchAnonymousToken(this.deviceId, this.#requestDefaults)
        }
        this.accessToken = newTokens.accessToken
        this.refreshToken = newTokens.refreshToken
        this.expiresAt = newTokens.expiresAt
      })().finally(() => {
        this.refreshPromise = null
      })
    }
    await this.refreshPromise
    return this.accessToken
  }

  /**
   * 認証付きREST呼び出しを実行し、トークン無効エラー (#13/#15) の場合は
   * 強制リフレッシュして1回だけリトライする。
   * リトライするのはトークン無効時のみ（処理前に弾かれている前提）。
   * タイムアウト/ネットワークエラー等、処理されたか不明な場合はリトライしない
   * （createThread/upload/shareは非冪等なため）。
   */
  async withAuthRetry<T>(fn: (token: string) => Promise<T>): Promise<T> {
    const token = await this.getAccessToken()
    try {
      return await fn(token)
    } catch (err) {
      if (!isTokenInvalidError(err)) throw err
      const newToken = await this.refreshAccessToken(token)
      return fn(newToken)
    }
  }

  async createThread(
    opts?: {
      scenarioAgentId?: string
      title?: string
      sourceLanguage?: string
      targetLanguage?: string
    } & ThreadOptions &
      RequestOptions,
  ): Promise<Thread> {
    const scenarioAgentId = opts?.scenarioAgentId ?? DEFAULT_AGENT_ID
    const thread = await this.withAuthRetry((token) =>
      createChatThread(
        this.deviceId,
        token,
        {
          scenarioAgentId,
          title: opts?.title ?? '新しいスレッド',
          sourceLanguage: opts?.sourceLanguage,
          targetLanguage: opts?.targetLanguage,
        },
        this.requestOptions(opts),
      ),
    )
    return Thread.connect(thread.id, this, { ...opts, scenarioAgentId })
  }

  async uploadFile(
    opts: {
      file: File
      threadId?: string
      isImage?: boolean
      agentId?: string
    } & RequestOptions,
  ): Promise<UploadedFile> {
    const threadId = opts.threadId ?? crypto.randomUUID()
    const res = await this.withAuthRetry((token) =>
      uploadFile(
        this.deviceId,
        token,
        {
          file: opts.file,
          threadId,
          isImage: opts.isImage,
          agentId: opts.agentId,
        },
        this.requestOptions(opts),
      ),
    )
    return {
      fileId: res.fileId,
      fileUrl: res.fileUrl,
      fileName: res.originalFilename,
      isImage: Boolean(opts.isImage),
    }
  }
}
export interface UploadedFile {
  fileId: string
  fileUrl: string
  fileName: string
  isImage: boolean
}

export interface UsageStats {
  inputTokens: number
  outputTokens: number
  cachedInputTokens: number
  totalTokens: number
  /** usageが報告されたメッセージ数 */
  messages: number
}

export type LastUsageStats = { inputTokens: number; outputTokens: number; cachedInputTokens?: number } | null

export interface AgentStepData {
  label?: string
  stepType?: string
  details?: {
    reasoning?: string
    status?: string
    next?: string
    [key: string]: unknown
  }
  source?: string
  [key: string]: unknown
}

export type SendMessageChunk =
  | { type: 'ack'; messageId: string }
  | { type: 'text-delta'; text: string }
  | { type: 'reasoning-start' }
  | { type: 'reasoning-delta'; text: string }
  | {
      type: 'done'
      messageIds: string[]
      /** チャット上限に達したか（サーバーのchatLimitExceeded） */
      chatLimitExceeded?: boolean
      /** サーバー側で停止されたか（isStopped） */
      isStopped?: boolean
      /** サーバーがリトライ可能と示したか（retry） */
      retry?: boolean
    }
  /** EVENTの進捗テキスト（「検索中...」等） */
  | { type: 'event'; text: string }
  | {
      type: 'usage'
      usage: { inputTokens: number; outputTokens: number; cachedInputTokens?: number }
      /** このスレッドでの累計 (#23) */
      totalUsage: UsageStats
    }
  | { type: 'notification'; data: any }
  | { type: 'disconnected' }
  | {
      type: 'tool-call'
      data: Array<{
        contentType: string
        textData?: { text: string }
        [key: string]: unknown
      }>
    }
  | {
      type: 'tool-call-detail'
      data: { name: string; description: string; groupId: string }
    }
  | { type: 'image-thumbnail'; url: string; index?: number; total?: number }
  | { type: 'image'; url: string; index?: number; total?: number }
  /** contentType: 'ANNOTATION' (#1)。形状が未確定のため生データをそのまま渡す */
  | { type: 'annotation'; data: Record<string, unknown> }
  /** contentType: 'FOLLOWUP_FILTERS' (#21) */
  | { type: 'followup-filters'; filters: string[] }
  /** contentType: 'NEXT_SUGGESTION' (ライブテスト 2026-12-12 で実測) */
  | { type: 'next-suggestion'; followups: string[] }
  /** contentType: 'AGENT_STEP' (#24/#25) */
  | { type: 'agent-step'; data: AgentStepData }
  /** 未知のcontentType。console.warnで捨てずにそのまま渡す */
  | { type: 'unknown'; contentType: string; data: Record<string, unknown> }
  | {
      type: 'error'
      code: string
      message: string
      trace: { id: string; url: string }
      threadId: string
    }

export interface ThreadOptions {
  /** 再接続の初回待機時間 (ms)。指数バックオフの基底。default: 500 */
  reconnectInitialDelayMs?: number
  /** 再接続待機時間の上限 (ms)。default: 30000 */
  reconnectMaxDelayMs?: number
  /** 接続確立を待つ上限 (ms)。default: 30000 */
  connectTimeoutMs?: number
  /** 切断検知のためのreadyState確認間隔 (ms)。0で無効。default: 30000。
   *  WSプロトコルのpingはブラウザAPIから送れないため、これは死活確認ではなく
   *  CLOSED/CLOSING状態の検知のみ。半開き接続は送信/受信タイムアウトで検知する。 */
  heartbeatIntervalMs?: number
  /** 受信キューの上限。溢れたら古いものから捨てる。default: 1000 */
  maxQueueSize?: number
  /** 紐付くシナリオエージェントID（uploadFileのagentIdに使う） */
  scenarioAgentId?: string
  /** 送信ペイロードの既定値（sendMessageで上書き可） */
  language?: string
  countryCode?: string
  city?: string
  timezoneString?: string
  explicitSearch?: 'AUTO' | 'ON' | 'OFF' | (string & {})
}

export interface SendMessageOptions {
  mode: 'USER_INPUT' | 'DEEP_THINK' | 'AI_READ'
  contents: (
    | { type: 'text'; text: string }
    | { type: 'file'; file: UploadedFile }
  )[]
  language?: string
  countryCode?: string
  city?: string
  timezoneString?: string
  explicitSearch?: 'AUTO' | 'ON' | 'OFF' | (string & {})
  /** キャンセル用。abortすると生成を打ち切り、ソケットを閉じて再接続する
   *  （サーバー側の生成停止APIは未確認のため、停止は保証されない） */
  signal?: AbortSignal
  /** 無受信タイムアウト (ms)。0/未指定で無効（deep-thinkは長くかかるため既定無効） */
  responseTimeoutMs?: number
}

interface Waiter {
  resolve: (msg: ChatResponseStream) => void
  reject: (err: Error) => void
  cancelled: boolean
}

const WS_OPEN = 1
const WS_CLOSING = 2
const WS_CLOSED = 3

export class Thread {
  readonly id: string
  #user: User
  #ws: WebSocket | null = null
  #closed = false
  #queue: ChatResponseStream[] = []
  #waiters: Waiter[] = []
  #disconnectWaiters: Array<() => void> = []
  #disconnectGen = 0
  #connectPromise: Promise<void> | null = null
  #reconnectAttempt = 0
  #sendChain: Promise<void> = Promise.resolve()
  #heartbeat: ReturnType<typeof setInterval> | null = null
  #opts: Required<Omit<ThreadOptions, 'scenarioAgentId'>> & { scenarioAgentId?: string }
  readonly scenarioAgentId?: string
  #usage: UsageStats = {
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    totalTokens: 0,
    messages: 0,
  }
  #lastUsage: LastUsageStats = null

  constructor(id: string, user: User, ws?: WebSocket, opts?: ThreadOptions) {
    this.id = id
    this.#user = user
    this.scenarioAgentId = opts?.scenarioAgentId
    this.#opts = {
      reconnectInitialDelayMs: opts?.reconnectInitialDelayMs ?? 500,
      reconnectMaxDelayMs: opts?.reconnectMaxDelayMs ?? 30_000,
      connectTimeoutMs: opts?.connectTimeoutMs ?? 30_000,
      heartbeatIntervalMs: opts?.heartbeatIntervalMs ?? 30_000,
      maxQueueSize: opts?.maxQueueSize ?? 1000,
      scenarioAgentId: opts?.scenarioAgentId,
      language: opts?.language ?? 'ja',
      countryCode: opts?.countryCode ?? 'JP',
      city: opts?.city ?? 'Nerima',
      timezoneString: opts?.timezoneString ?? 'Asia/Tokyo',
      explicitSearch: opts?.explicitSearch ?? 'AUTO',
    }
    if (ws) this.#attach(ws)
    if (this.#opts.heartbeatIntervalMs > 0) {
      this.#heartbeat = setInterval(() => {
        // いつの間にか切れている (#22) のを検知して再接続を始める
        if (
          !this.#closed &&
          this.#ws &&
          (this.#ws.readyState === WS_CLOSED || this.#ws.readyState === WS_CLOSING) &&
          !this.#connectPromise
        ) {
          void this.#ensureConnected().catch(() => {})
        }
      }, this.#opts.heartbeatIntervalMs)
      ;(this.#heartbeat as { unref?: () => void }).unref?.()
    }
  }

  /** このスレッドでのトークン使用量の累計 (#23) */
  get usage(): UsageStats {
    return { ...this.#usage }
  }

  /** 直近のメッセージのトークン使用量。未報告ならnull */
  get lastUsage(): LastUsageStats | null {
    return this.#lastUsage ? { ...this.#lastUsage } : null
  }

  get closed(): boolean {
    return this.#closed
  }

  /**
   * ソケットにハンドラを付ける。コンストラクタ直後（open前）に付けることで、
   * 接続直後に届いたメッセージを取りこぼさない (#11)。
   * 受信メッセージは内部キューに溜め、消費側が後から取り出す。
   */
  #attach(ws: WebSocket) {
    this.#ws = ws
    ws.onmessage = (e) => {
      let parsed: ChatResponseStream
      try {
        parsed = JSON.parse(e.data as string) as ChatResponseStream
      } catch {
        return // 解析できないフレームは捨てる（ストリーム全体を落とさない）
      }
      const waiter = this.#waiters.find((w) => !w.cancelled)
      if (waiter) {
        this.#waiters.splice(this.#waiters.indexOf(waiter), 1)
        waiter.resolve(parsed)
      } else {
        this.#queue.push(parsed)
        // 消費者がいない間に無制限に溜めない
        while (this.#queue.length > this.#opts.maxQueueSize) this.#queue.shift()
      }
    }
    ws.onerror = () => {
      // ErrorEventをそのまま投げない (#26)。closeが続くので再接続に任せる。
      try {
        ws.close()
      } catch {}
    }
    ws.onclose = () => {
      this.#disconnectGen++
      if (this.#ws === ws) this.#ws = null
      const waiters = this.#disconnectWaiters
      this.#disconnectWaiters = []
      for (const resolve of waiters) resolve()
      if (!this.#closed) {
        // 切れたら自動で再接続を始める。失敗してもバックオフしながら続ける (#22)。
        void this.#ensureConnected().catch(() => {})
      }
    }
  }

  async #openSocket(): Promise<WebSocket> {
    const token = await this.#user.getAccessToken()
    const path = `/ws/v1/chat?deviceId=${encodeURIComponent(this.#user.deviceId)}`
    const url = await getSignedWsUrl(path, token)
    const ws = new WebSocket(url)
    // open前にハンドラを付ける (#11)
    this.#attach(ws)
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup()
        try {
          ws.close()
        } catch {}
        reject(
          new RakutenAIError(
            `WebSocket connection timed out after ${this.#opts.connectTimeoutMs}ms`,
          ),
        )
      }, this.#opts.connectTimeoutMs)
      const cleanup = () => {
        clearTimeout(timer)
        ws.onopen = null
      }
      ws.onopen = () => {
        cleanup()
        resolve()
      }
      const prevOnError = ws.onerror
      ws.onerror = (e) => {
        cleanup()
        reject(normalizeError(e, 'WebSocket connection failed'))
        prevOnError?.call(ws, e)
      }
      const prevOnClose = ws.onclose
      ws.onclose = (e) => {
        cleanup()
        reject(
          new RakutenAIError(
            `WebSocket closed before opening (code ${(e as CloseEvent)?.code ?? 'unknown'})`,
          ),
        )
        prevOnClose?.call(ws, e)
      }
    })
    // open後は通常のハンドラに戻す
    this.#attach(ws)
    return ws
  }

  /** 接続済みであることを保証する。切断中はバックオフ付きで再接続し続ける。 */
  #ensureConnected(): Promise<void> {
    if (this.#closed) {
      return Promise.reject(new RakutenAIError('Thread is closed'))
    }
    if (this.#ws?.readyState === WS_OPEN) return Promise.resolve()
    if (this.#connectPromise) return this.#connectPromise
    this.#connectPromise = (async () => {
      let lastError: unknown = null
      let refreshed = false
      while (!this.#closed) {
        try {
          await this.#openSocket()
          this.#reconnectAttempt = 0
          return
        } catch (err) {
          lastError = err
          if (this.#closed) break
          // トークン失効で接続できない可能性があるため、1回だけ更新して試す (#13)
          if (!refreshed) {
            refreshed = true
            await this.#user.refreshAccessToken().catch(() => {})
          }
          const base = Math.min(
            this.#opts.reconnectMaxDelayMs,
            this.#opts.reconnectInitialDelayMs * 2 ** this.#reconnectAttempt,
          )
          this.#reconnectAttempt++
          // jitter付き指数バックオフ
          await sleep(base / 2 + Math.random() * (base / 2))
        }
      }
      throw normalizeError(lastError ?? new Error('Thread is closed'), 'WebSocket reconnect failed')
    })().finally(() => {
      this.#connectPromise = null
    })
    return this.#connectPromise
  }

  /** 接続を待つ（上限付き）。 */
  async #waitConnected(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        this.#ensureConnected(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () =>
              reject(
                new RakutenAIError(
                  `Timed out waiting for WebSocket reconnection after ${this.#opts.connectTimeoutMs}ms`,
                ),
              ),
            this.#opts.connectTimeoutMs,
          )
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }

  /**
   * 生のWebSocketを返す低レベルAPI。
   * 注意: open直後に届いたメッセージは呼び出し側がハンドラを付ける前に
   * 失われる可能性がある。通常は Thread.connect を使うこと。
   */
  static async connectWS(user: User, opts?: { timeoutMs?: number }): Promise<WebSocket> {
    const timeoutMs = opts?.timeoutMs ?? 30_000
    const token = await user.getAccessToken()
    const path = `/ws/v1/chat?deviceId=${encodeURIComponent(user.deviceId)}`
    const url = await getSignedWsUrl(path, token)
    const ws = new WebSocket(url)
    await new Promise<void>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              try {
                ws.close()
              } catch {}
              reject(new RakutenAIError(`WebSocket connection timed out after ${timeoutMs}ms`))
            }, timeoutMs)
          : null
      const done = (fn: () => void) => {
        if (timer) clearTimeout(timer)
        fn()
      }
      ws.onopen = () => done(resolve)
      ws.onerror = (e) => done(() => reject(normalizeError(e, 'WebSocket connection failed')))
      ws.onclose = (e) =>
        done(() =>
          reject(
            new RakutenAIError(
              `WebSocket closed before opening (code ${(e as CloseEvent)?.code ?? 'unknown'})`,
            ),
          ),
        )
    })
    ws.onerror = null
    ws.onclose = null
    ws.onopen = null
    return ws
  }

  static async connect(id: string, user: User, opts?: ThreadOptions): Promise<Thread> {
    const thread = new Thread(id, user, undefined, opts)
    await thread.#waitConnected()
    return thread
  }

  async uploadFile(
    opts: { file: File; isImage?: boolean } & RequestOptions,
  ): Promise<UploadedFile> {
    return this.#user.uploadFile({
      ...opts,
      threadId: this.id,
      agentId: this.scenarioAgentId,
    })
  }

  /** 現在のソケットを破棄する（再接続は呼び出し側/#ensureConnectedに任せる） */
  #dropSocket() {
    const ws = this.#ws
    this.#ws = null
    this.#disconnectGen++
    if (ws) {
      ws.onmessage = null
      ws.onerror = null
      ws.onclose = null
      try {
        ws.close()
      } catch {}
    }
  }

  #nextMessage(): { promise: Promise<ChatResponseStream>; cancel: () => void } {
    const queued = this.#queue.shift()
    if (queued) return { promise: Promise.resolve(queued), cancel: () => {} }
    if (this.#closed) {
      return {
        promise: Promise.reject(new RakutenAIError('Thread is closed')),
        cancel: () => {},
      }
    }
    let waiter!: Waiter
    const promise = new Promise<ChatResponseStream>((resolve, reject) => {
      waiter = { resolve, reject, cancelled: false }
      this.#waiters.push(waiter)
    })
    return {
      promise,
      cancel: () => {
        waiter.cancelled = true
        const i = this.#waiters.indexOf(waiter)
        if (i >= 0) this.#waiters.splice(i, 1)
      },
    }
  }

  #onDisconnect(sinceGen: number): { promise: Promise<void>; cancel: () => void } {
    let resolve!: () => void
    const promise = new Promise<void>((r) => {
      resolve = r
      // waiter登録前に既に切断していた場合も取りこぼさない
      if (this.#disconnectGen !== sinceGen) r()
      else this.#disconnectWaiters.push(r)
    })
    return {
      promise,
      cancel: () => {
        const i = this.#disconnectWaiters.indexOf(resolve)
        if (i >= 0) this.#disconnectWaiters.splice(i, 1)
      },
    }
  }

  /**
   * メッセージを送り、応答をストリームで受け取る。
   * 同一スレッドへの並行呼び出しは直列化される。
   * 途中でbreak/abortするとソケットを閉じて再接続する（サーバー側の
   * 生成停止は保証されない。残りの応答はreqMessageIdで読み飛ばす）。
   */
  async *sendMessage(message: SendMessageOptions): AsyncGenerator<SendMessageChunk> {
    // 同一スレッドへの並行送信を直列化する（readerの奪い合い防止）
    let release!: () => void
    const prev = this.#sendChain
    this.#sendChain = new Promise<void>((resolve) => {
      release = resolve
    })
    await prev
    try {
      yield* this.#sendMessageLocked(message)
    } finally {
      release()
    }
  }

  async *#sendMessageLocked(message: SendMessageOptions): AsyncGenerator<SendMessageChunk> {
    if (this.#closed) throw new RakutenAIError('Thread is closed')
    if (!message.contents?.length) {
      throw new RakutenAIError('sendMessage: contents must not be empty', {
        code: 'INVALID_ARGUMENT',
      })
    }
    if (message.signal?.aborted) throw abortReason(message.signal)
    const userMessageId = crypto.randomUUID()
    const messageIds: string[] = [userMessageId]
    const payload = JSON.stringify({
      message: {
        type: 'CONVERSATION',
        payload: {
          action: message.mode,
          data: {
            chatRequestType: message.mode,
            role: 'user',
            userId: this.#user.deviceId,
            threadId: this.id,
            messageId: userMessageId,
            language: message.language ?? this.#opts.language,
            platform: 'WEB',
            timestamp: Date.now(),
            contents: message.contents.map((c) => {
              if (c.type === 'text') {
                return { contentType: 'TEXT', textData: { text: c.text } }
              }
              if (c.type === 'file') {
                if (c.file.isImage)
                  return {
                    contentType: 'INPUT_IMAGE',
                    inputImageData: { src: c.file.fileUrl, resourceId: c.file.fileId },
                  }
                return {
                  contentType: 'INPUT_FILE',
                  inputFileData: {
                    src: c.file.fileUrl,
                    resourceId: c.file.fileId,
                    name: c.file.fileName,
                  },
                }
              }
              throw new RakutenAIError('Unsupported content type')
            }),
            retry: false,
            debug: false,
            timezoneString: message.timezoneString ?? this.#opts.timezoneString,
            countryCode: message.countryCode ?? this.#opts.countryCode,
            city: message.city ?? this.#opts.city,
            explicitSearch: message.explicitSearch ?? this.#opts.explicitSearch,
          },
        },
        metadata: { messageId: userMessageId, timestamp: Date.now() },
      },
    } satisfies ChatRequestMessage)

    const sendPayload = async () => {
      await this.#waitConnected()
      const ws = this.#ws
      if (!ws || ws.readyState !== WS_OPEN) {
        throw new RakutenAIError('WebSocket is not open')
      }
      ws.send(payload)
    }

    let seenDisconnectGen = this.#disconnectGen
    let acked = false
    let resent = false
    let completed = false
    try {
      await sendPayload()
      while (true) {
        if (this.#closed) {
          completed = true
          yield { type: 'disconnected' } as const
          return
        }
        if (message.signal?.aborted) throw abortReason(message.signal)
        const next = this.#nextMessage()
        const disconnect = this.#onDisconnect(seenDisconnectGen)
        let timeoutTimer: ReturnType<typeof setTimeout> | undefined
        let onAbort: (() => void) | undefined
        const racers: Array<Promise<{ kind: string; chunk?: any; err?: unknown }>> = [
          next.promise.then(
            (chunk) => ({ kind: 'message', chunk }),
            (err) => ({ kind: 'error', err }),
          ),
          disconnect.promise.then(() => ({ kind: 'disconnected' })),
        ]
        if (message.responseTimeoutMs && message.responseTimeoutMs > 0) {
          racers.push(
            new Promise((resolve) => {
              timeoutTimer = setTimeout(
                () => resolve({ kind: 'timeout' }),
                message.responseTimeoutMs,
              )
            }),
          )
        }
        if (message.signal) {
          racers.push(
            new Promise((resolve) => {
              onAbort = () => resolve({ kind: 'aborted' })
              message.signal!.addEventListener('abort', onAbort, { once: true })
            }),
          )
        }
        const result = await Promise.race(racers)
        if (timeoutTimer) clearTimeout(timeoutTimer)
        if (onAbort) message.signal?.removeEventListener('abort', onAbort)
        disconnect.cancel()
        if (result.kind === 'timeout') {
          next.cancel()
          throw new RakutenAIError(
            `No response from server for ${message.responseTimeoutMs}ms`,
            { code: 'TIMEOUT' },
          )
        }
        if (result.kind === 'aborted') {
          next.cancel()
          throw abortReason(message.signal!)
        }
        if (result.kind === 'disconnected') {
          next.cancel()
          if (this.#closed) {
            completed = true
            yield { type: 'disconnected' } as const
            return
          }
          seenDisconnectGen = this.#disconnectGen
          if (!acked && !resent) {
            // ACK前に切れたら、再接続後に同じmessageIdで1回だけ送り直す (#22/#26)
            resent = true
            seenDisconnectGen = this.#disconnectGen
            await sendPayload()
          }
          // ACK済みなら再接続後の続きを待つ
          continue
        }
        if (result.kind === 'error') {
          if (this.#closed) {
            completed = true
            yield { type: 'disconnected' } as const
            return
          }
          throw normalizeError(result.err)
        }
        const chunk = result.chunk
        const wsMsg = (chunk as ChatResponseStream)?.webSocket as any
        if (!wsMsg || typeof wsMsg.type !== 'string') continue

        if (wsMsg.type === 'ACK') {
          // 無関係なACK（別メッセージ宛）で進まない。識別子が無いACKは従来通り受ける。
          const d = wsMsg.payload?.data ?? {}
          const ids: unknown[] = [
            d.reqMessageId,
            d.id,
            ...(Array.isArray(d.messageIds) ? d.messageIds : []),
          ].filter((v) => typeof v === 'string')
          if (d.threadId && d.threadId !== this.id) continue
          if (ids.length > 0 && !ids.includes(userMessageId)) continue
          if (acked) continue // 重複ACK
          acked = true
          yield { type: 'ack', messageId: userMessageId } as const
        } else if (wsMsg.type === 'CONVERSATION') {
          const action = wsMsg.payload?.action
          const data = wsMsg.payload?.data ?? {}
          // 別スレッド/別リクエスト宛は読み飛ばす（キャンセル済み応答の混入防止）
          if (data.threadId && data.threadId !== this.id) continue
          if (data.reqMessageId && data.reqMessageId !== userMessageId) continue
          if (action !== 'AI_ANSWER' && action !== 'EVENT') {
            yield {
              type: 'unknown',
              contentType: `action:${String(action)}`,
              data: wsMsg.payload ?? {},
            } as const
            continue
          }
          const status = data.chatResponseStatus
          if (status === 'APPEND') {
            if (data.progressEvent) {
              const pe = data.progressEvent
              yield {
                type: 'tool-call-detail',
                data: {
                  name: typeof pe.name === 'string' ? pe.name : '',
                  description: typeof pe.description === 'string' ? pe.description : '',
                  groupId: typeof pe.groupId === 'string' ? pe.groupId : '',
                },
              }
              continue
            }
            // contentsが無い/配列でないペイロードでも落ちない (#20)
            const contents: any[] = Array.isArray(data.contents) ? data.contents : []
            for (const content of contents) {
              if (!content || typeof content.contentType !== 'string') continue
              switch (content.contentType) {
                case 'TEXT': {
                  const text =
                    typeof content.textData?.text === 'string' ? content.textData.text : ''
                  if (action === 'EVENT') {
                    if (text === '思考中...') yield { type: 'reasoning-start' } as const
                    else if (text) yield { type: 'event', text } as const
                    continue
                  }
                  yield { type: 'text-delta', text } as const
                  break
                }
                case 'SUMMARY_TEXT':
                  yield {
                    type: 'reasoning-delta',
                    text:
                      typeof content.textData?.text === 'string'
                        ? content.textData.text
                        : '',
                  } as const
                  break
                case 'OUTPUT_IMAGE': {
                  const gens = Array.isArray(content.outputImageData?.imageGens)
                    ? content.outputImageData.imageGens
                    : []
                  for (const img of gens) {
                    if (!img || typeof img !== 'object') continue
                    const index = typeof img.index === 'number' ? img.index : undefined
                    const total = typeof img.total === 'number' ? img.total : undefined
                    if (typeof img.thumbnail === 'string' && img.thumbnail)
                      yield { type: 'image-thumbnail', url: img.thumbnail, index, total } as const
                    if (typeof img.preview === 'string' && img.preview)
                      yield { type: 'image', url: img.preview, index, total } as const
                  }
                  break
                }
                case 'RESPONSE_METRICS': {
                  const usage = content.responseMetricsData?.usage
                  if (usage && typeof usage === 'object') {
                    const num = (v: unknown) =>
                      typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : 0
                    const normalized = {
                      inputTokens: num(usage.inputTokens),
                      outputTokens: num(usage.outputTokens),
                      cachedInputTokens:
                        usage.cachedInputTokens === undefined
                          ? undefined
                          : num(usage.cachedInputTokens),
                    }
                    this.#lastUsage = normalized
                    this.#usage.inputTokens += normalized.inputTokens
                    this.#usage.outputTokens += normalized.outputTokens
                    this.#usage.cachedInputTokens += normalized.cachedInputTokens ?? 0
                    this.#usage.totalTokens =
                      this.#usage.inputTokens + this.#usage.outputTokens
                    this.#usage.messages++
                    yield { type: 'usage', usage: normalized, totalUsage: this.usage } as const
                  }
                  break
                }
                case 'ANNOTATION':
                  yield {
                    type: 'annotation',
                    data:
                      content && typeof content === 'object' ? content : { value: content },
                  } as const
                  break
                case 'FOLLOWUP_FILTERS':
                  yield {
                    type: 'followup-filters',
                    filters: Array.isArray(content.followupFiltersData?.filters)
                      ? content.followupFiltersData.filters.filter(
                          (f: unknown) => typeof f === 'string',
                        )
                      : [],
                  } as const
                  break
                case 'NEXT_SUGGESTION':
                  yield {
                    type: 'next-suggestion',
                    followups: Array.isArray(content.nextSuggestionData?.followups)
                      ? content.nextSuggestionData.followups.filter(
                          (f: unknown) => typeof f === 'string',
                        )
                      : [],
                  } as const
                  break
                case 'AGENT_STEP':
                  yield {
                    type: 'agent-step',
                    data:
                      content.agentStepData && typeof content.agentStepData === 'object'
                        ? content.agentStepData
                        : {},
                  } as const
                  break
                default:
                  yield {
                    type: 'unknown',
                    contentType: content.contentType,
                    data: content,
                  } as const
              }
            }
          } else if (status === 'TOOL_CALL') {
            yield {
              type: 'tool-call',
              data: Array.isArray(data.contents) ? data.contents : [],
            } as const
          } else if (status === 'DONE') {
            if (data.messageId && !messageIds.includes(data.messageId))
              messageIds.push(data.messageId)
            completed = true
            yield {
              type: 'done',
              messageIds: [...messageIds],
              chatLimitExceeded: data.chatLimitExceeded === true,
              isStopped: data.isStopped === true,
              retry: data.retry === true,
            } as const
            return
          } else {
            yield {
              type: 'unknown',
              contentType: `status:${String(status)}`,
              data,
            } as const
          }
        } else if (wsMsg.type === 'NOTIFICATION') {
          const d = wsMsg.payload?.data
          if (d?.id && d.id !== this.id) continue
          yield { type: 'notification', data: d } as const
        } else if (wsMsg.type === 'ERROR') {
          const error = wsMsg.error ?? {}
          if (error.threadId && error.threadId !== this.id) continue
          const code = String(error.code ?? '')
          const isTokenError =
            code === '4010300' ||
            /token validation|invalid token/i.test(
              typeof error.message === 'string' ? error.message : '',
            )
          if (isTokenError && !acked && !resent) {
            // トークンを更新して再接続し、ACK前なら1回だけ送り直す (#13)
            resent = true
            await this.#user.refreshAccessToken()
            this.#dropSocket()
            seenDisconnectGen = this.#disconnectGen
            await sendPayload()
            continue
          }
          completed = true
          yield {
            type: 'error',
            code,
            message:
              typeof error.message === 'string' && error.message
                ? error.message
                : 'Unknown error',
            trace:
              error.trace && typeof error.trace === 'object'
                ? {
                    id: typeof error.trace.id === 'string' ? error.trace.id : '',
                    url: typeof error.trace.url === 'string' ? error.trace.url : '',
                  }
                : { id: '', url: '' },
            threadId: typeof error.threadId === 'string' ? error.threadId : this.id,
          } as const
          return
        } else {
          yield {
            type: 'unknown',
            contentType: `message:${wsMsg.type}`,
            data: wsMsg,
          } as const
        }
      }
    } finally {
      if (!completed && !this.#closed) {
        // break/abort/タイムアウト等で打ち切られた場合:
        // サーバー側の生成停止APIは未確認のため、ソケットを閉じて
        // 応答の流入を止める（再接続は自動。残りはreqMessageIdで読み飛ばす）。
        this.#dropSocket()
        void this.#ensureConnected().catch(() => {})
      }
    }
  }

  [Symbol.dispose]() {
    this.close()
  }

  close() {
    if (this.#closed) return
    this.#closed = true
    if (this.#heartbeat) {
      clearInterval(this.#heartbeat)
      this.#heartbeat = null
    }
    const waiters = this.#waiters
    this.#waiters = []
    for (const w of waiters) {
      if (!w.cancelled) w.reject(new RakutenAIError('Thread is closed'))
    }
    const disconnectWaiters = this.#disconnectWaiters
    this.#disconnectWaiters = []
    for (const resolve of disconnectWaiters) resolve()
    const ws = this.#ws
    this.#ws = null
    if (ws) {
      ws.onmessage = null
      ws.onerror = null
      ws.onclose = null
      try {
        ws.close()
      } catch {}
    }
  }

  /** メッセージを削除する (#14) */
  async deleteMessages(messageIds: string[], opts?: RequestOptions): Promise<boolean> {
    return this.#user.withAuthRetry((token) =>
      deleteMessages(
        this.#user.deviceId,
        token,
        { threadId: this.id, messageIdList: messageIds },
        this.#user.requestOptions(opts),
      ),
    )
  }

  /** スレッドのメッセージを共有する */
  async createShare(
    messageIds: string[],
    opts?: RequestOptions,
  ): Promise<CreateShareResponse> {
    return this.#user.withAuthRetry((token) =>
      createShare(
        this.#user.deviceId,
        token,
        { threadId: this.id, messageIds },
        this.#user.requestOptions(opts),
      ),
    )
  }

  /**
   * 共有されたスレッドから新しいスレッドを作成する（fork）
   * @param shareId 共有ID
   * @param user ユーザーインスタンス
   * @returns 新しく作成されたThreadインスタンス
   */
  static async fromShared(
    shareId: string,
    user: User,
    opts?: ThreadOptions & RequestOptions,
  ): Promise<Thread> {
    const shareData = await user.withAuthRetry((token) =>
      getShare(user.deviceId, token, shareId, user.requestOptions(opts)),
    )
    const originalTitle = shareData.title || 'Shared Thread'
    const threadData = await user.withAuthRetry((token) =>
      createChatThread(
        user.deviceId,
        token,
        {
          scenarioAgentId: shareData.scenarioAgentId,
          title: `Continue: ${originalTitle}`,
          shareableLinkId: shareId,
          multipleThreadMode: true,
        },
        user.requestOptions(opts),
      ),
    )
    return Thread.connect(threadData.id, user, {
      ...opts,
      scenarioAgentId: shareData.scenarioAgentId,
    })
  }
}
