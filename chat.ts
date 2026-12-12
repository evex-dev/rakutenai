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
  listAllAgents,
  listRakutenAgents,
  listAgentSections,
  getScenarioIds,
  searchAgentsByName,
  listFavorites,
  listUserThreads,
  type AgentPage,
  type AgentSection,
  type PageParams,
  type ScenarioAgent,
  type ScenarioIds,
  type ThreadData,
} from './core/types.ts'

export type { AgentPage, AgentSection, PageParams, ScenarioAgent, ScenarioIds }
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

/**
 * explicitSearchの正規化。'ON' はサーバーが 4000101 で拒否するため
 * 'AUTO' に寄せる (ライブ検証 D1/D2a)。JS呼び出し側が文字列で渡した場合も拾う。
 */
export function normalizeExplicitSearch(value: string | undefined): string {
  return value === 'ON' ? 'AUTO' : (value ?? 'AUTO')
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

  private constructor(
    deviceId: string,
    tokens: AuthTokens,
    opts?: UserOptions,
  ) {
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
          // 注意: このフォールバックは匿名専用の前提。Rakuten IDログインが
          // 追加されたら、ログイン済みセッションを匿名に格下げしないこと。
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
          title: opts?.title || '新しいスレッド',
          sourceLanguage: opts?.sourceLanguage,
          targetLanguage: opts?.targetLanguage,
        },
        this.requestOptions(opts),
      ),
    )
    return Thread.connect(thread.id, this, { ...opts, scenarioAgentId, data: thread })
  }

  /**
   * ファイルをアップロードする。
   *
   * 注意: `threadId` を省略すると、どのスレッドにも属さないランダムなUUIDが
   * threadIdとして使われる (#20)。アップロード自体は成功し、返される
   * `fileId` は後のメッセージで参照できるが、そのスレッドとの紐付けは
   * 意味を持たない。スレッドに紐付けたい場合は `Thread.uploadFile()` を使うこと。
   */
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

  // ---------- エージェント一覧 (M1) ----------

  /** 全シナリオエージェント一覧。匿名でも取得できる。 */
  async listAgents(
    params?: PageParams & RequestOptions,
  ): Promise<AgentPage<ScenarioAgent>> {
    return this.withAuthRetry((token) =>
      listAllAgents(this.deviceId, token, params, this.requestOptions(params)),
    )
  }

  /** 楽天系シナリオエージェント一覧（Music / Japan Living Assistant / Travel / Ichiba）。 */
  async listRakutenAgents(
    params?: PageParams & RequestOptions,
  ): Promise<AgentPage<ScenarioAgent>> {
    return this.withAuthRetry((token) =>
      listRakutenAgents(this.deviceId, token, params, this.requestOptions(params)),
    )
  }

  /** セクション別エージェント一覧（All / Rakuten / Learning / Entertainment）。 */
  async listAgentSections(
    params?: PageParams & RequestOptions,
  ): Promise<AgentPage<AgentSection>> {
    return this.withAuthRetry((token) =>
      listAgentSections(this.deviceId, token, params, this.requestOptions(params)),
    )
  }

  /** 既知のエージェントID一覧（DEFAULT_AGENT_ID 等）。 */
  async getScenarioIds(opts?: RequestOptions): Promise<ScenarioIds> {
    return this.withAuthRetry((token) =>
      getScenarioIds(this.deviceId, token, this.requestOptions(opts)),
    )
  }

  /**
   * 名前でエージェントを検索する。
   * 注意：ライブ実測では `query=楽天` が totalElements=1 を返しながら content は
   * 空だった。サーバー側のページング挙動は未解明。
   */
  async searchAgents(
    query: string,
    params?: PageParams & RequestOptions,
  ): Promise<AgentPage<ScenarioAgent>> {
    return this.withAuthRetry((token) =>
      searchAgentsByName(this.deviceId, token, query, params, this.requestOptions(params)),
    )
  }

  /** お気に入りエージェント一覧。匿名は空。 */
  async listFavorites(
    params?: PageParams & RequestOptions,
  ): Promise<AgentPage<ScenarioAgent>> {
    return this.withAuthRetry((token) =>
      listFavorites(this.deviceId, token, params, this.requestOptions(params)),
    )
  }

  // ---------- スレッド一覧 / 履歴 ----------

  /** サーバーに保存された自分のスレッド一覧。匿名は空。ログイン後に履歴が入る。 */
  async listThreads(
    params?: (PageParams & { type?: string }) & RequestOptions,
  ): Promise<AgentPage<ThreadData>> {
    return this.withAuthRetry((token) =>
      listUserThreads(this.deviceId, token, params, this.requestOptions(params)),
    )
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

/**
 * 検索結果の出典注釈。ライブ実測 (2026-12-12, audit2c D2b: TBS NEWS DIGの3件)。
 * `startIndex` / `endIndex` は実測では常に -1 で、本文中の出典アンカー位置は
 * 入っていない。`snippet` は記事一覧ページの抜粋文。
 */
export interface AnnotationItem {
  url: string
  title: string
  startIndex: number
  endIndex: number
  type: string
  snippet?: string
  iconUrl?: string
  defaultIconUrl?: string
  domainName?: string
  [key: string]: unknown
}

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
  /** contentType: 'ANNOTATION'。ライブ実測の形状で型付き (audit2c D2b) */
  | { type: 'annotation'; annotations: AnnotationItem[] }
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
  /**
   * スレッド作成時に返った ThreadData 全体 (M17)。User.createThread /
   * fromShared が自動で入れる。Thread.connect 直では null のことがある。
   */
  data?: ThreadData
  /** 紐付くシナリオエージェントID（uploadFileのagentIdに使う） */
  scenarioAgentId?: string
  /** 送信ペイロードの既定値（sendMessageで上書き可） */
  language?: string
  countryCode?: string
  city?: string
  timezoneString?: string
  /**
   * 明示検索。'ON' はサーバーに拒否される (4000101 Invalid request format、
   * ライブ検証 D1/D2aで2回再現) ため型から外し、実行時も 'AUTO' に寄せる。
   * 'OFF' は未検証だが拒否は観測されていないため残す。
   */
  explicitSearch?: 'AUTO' | 'OFF' | (string & {})
  /**
   * 無受信タイムアウト (ms)。sendMessageのresponseTimeoutMsが無ければこちらを使う。
   * default: 120000。0で無効。
   * 既定無効だったため、生成中の切断後にサーバーが再開しないと
   * generatorが永久に終わらずsendChainも握ったままになった (#12, ライブ検証I2)。
   * deep-thinkやファイル添付でも通常は数十秒以内に応答があるため120秒とした。
   */
  responseTimeoutMs?: number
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
  /** 'ON' はサーバーに拒否されるため型から外した (ThreadOptions参照)。 */
  explicitSearch?: 'AUTO' | 'OFF' | (string & {})
  /** キャンセル用。abortすると生成を打ち切り、ソケットを閉じて再接続する
   *  （サーバー側の生成停止APIは未確認のため、停止は保証されない）。
   *  呼び出し側でsignalを持たない場合は `Thread.stop()` で同じ停止ができる (M13)。 */
  signal?: AbortSignal
  /**
   * 無受信タイムアウト (ms)。未指定ならスレッド既定値 (ThreadOptions.responseTimeoutMs、
   * default 120000) を使う。0で無効。
   */
  responseTimeoutMs?: number
}

/** M10: 再試行のために保持する直近ターンの内容 (signal を除く) */
interface StoredTurn {
  mode: SendMessageOptions['mode']
  contents: SendMessageOptions['contents']
  /** 直近ターンのユーザーメッセージID。再試行は同じIDで送る (M10)。 */
  messageId: string
  language?: string
  countryCode?: string
  city?: string
  timezoneString?: string
  explicitSearch?: SendMessageOptions['explicitSearch']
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
  #opts: Required<Omit<ThreadOptions, 'scenarioAgentId' | 'data'>> & {
    scenarioAgentId?: string
    data?: ThreadData
  }
  readonly scenarioAgentId?: string
  #usage: UsageStats = {
    inputTokens: 0,
    outputTokens: 0,
    cachedInputTokens: 0,
    totalTokens: 0,
    messages: 0,
  }
  #lastUsage: LastUsageStats = null
  #droppedFrames = 0
  /** createChatThread が返したスレッド全体のメタデータ (M17)。無ければ null */
  #data: ThreadData | null = null
  /** 直近に送信したターンの内容 (M10 再試行用)。未送信なら null */
  #lastTurn: StoredTurn | null = null
  /** 進行中のターンの停止用 (M13)。ターン外では null */
  #turnAbort: AbortController | null = null

  constructor(id: string, user: User, ws?: WebSocket, opts?: ThreadOptions) {
    this.id = id
    this.#user = user
    this.scenarioAgentId = opts?.scenarioAgentId
    this.#data = opts?.data ?? null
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
      explicitSearch: normalizeExplicitSearch(opts?.explicitSearch),
      responseTimeoutMs: opts?.responseTimeoutMs ?? 120_000,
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

  /** JSON解析に失敗して捨てたWSフレーム数 (#29) */
  get droppedFrames(): number {
    return this.#droppedFrames
  }

  /** スレッド作成時にサーバーが返したメタデータ全体 (M17)。無ければ null */
  get data(): ThreadData | null {
    return this.#data ? { ...this.#data } : null
  }

  /** エージェント名 (ja優先)。メタデータが無ければ null */
  get agentName(): string | null {
    const n = this.#data?.scenarioAgentName
    return n?.ja || n?.en || null
  }

  /** エージェントの説明文 (M17)。メタデータが無ければ null */
  get agentDescription(): string | null {
    return this.#data?.scenarioAgentDescription ?? null
  }

  /** エージェントのアイコンURL (M17)。メタデータが無ければ null */
  get agentIcon(): string | null {
    return this.#data?.scenarioAgentIcon ?? null
  }

  /** 新規スレッド時に表示されるエージェントの挨拶文 (M17)。ja優先、無ければ null */
  get greeting(): string | null {
    const g = this.#data?.scenarioAgentGreetingsMessage
    if (!g || typeof g !== 'object') return null
    const rec = g as Record<string, unknown>
    for (const key of ['ja', 'en', 'zh', 'ko']) {
      const v = rec[key]
      if (typeof v === 'string' && v) return v
    }
    for (const v of Object.values(rec)) {
      if (typeof v === 'string' && v) return v
    }
    return null
  }

  /** クイック質問 (M17)。ja優先、無ければ空配列 */
  get quickQuestions(): unknown[] {
    const map = this.#data?.quickQuestionsMap
    if (map?.ja?.length) return [...map.ja]
    if (this.#data?.quickQuestions?.length) return [...this.#data.quickQuestions]
    return []
  }

  /** このスレッドで使える入力種別 (M17)。メタデータが無ければ空配列 */
  get allowedInputTypes(): Array<'TEXT_INPUT' | 'IMAGE_INPUT' | 'VOICE_INPUT'> {
    return this.#data?.allowedInputTypes ? [...this.#data.allowedInputTypes] : []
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
        // 解析できないフレームは捨てる（ストリーム全体を落とさない）。
        // 捨てた数は数えておく (#29)。系統的な形状変化に気づけるように。
        this.#droppedFrames++
        return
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
    if (this.#closed) throw new RakutenAIError('Thread is closed')
    const token = await this.#user.getAccessToken()
    const path = `/ws/v1/chat?deviceId=${encodeURIComponent(this.#user.deviceId)}`
    const url = await getSignedWsUrl(path, token)
    // await中にclose()された場合はソケットを作らない (#2: 閉じたスレッドのリーク防止)
    if (this.#closed) throw new RakutenAIError('Thread is closed')
    const ws = new WebSocket(url)
    // open前にハンドラを付ける (#11)
    this.#attach(ws)
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        cleanup()
        // タイムアウト後に死んだソケットへ遅れてフレームが来ても、
        // 新しい接続のものとして扱われないよう全ハンドラを外す (#30)。
        ws.onmessage = null
        ws.onerror = null
        ws.onclose = null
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
    if (this.#closed) {
      try {
        ws.close()
      } catch {}
      throw new RakutenAIError('Thread is closed')
    }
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
                  `Timed out waiting for WebSocket connection after ${this.#opts.connectTimeoutMs}ms`,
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
   * また、返されたソケットは全ハンドラが外れているため、open後のエラーは
   * 呼び出し側がハンドラを付けるまで無音で見逃される。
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
    try {
      await thread.#waitConnected()
    } catch (err) {
      // 接続確立前に失敗すると呼び出し側はThreadを受け取れずclose()できないため、
      // ここで閉じて再接続ループとheartbeatを止める (#2)。
      thread.close()
      throw err
    }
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
   * 直近ターンの再送は `retry()`、進行中の生成の停止は `stop()` を使うこと。
   *
   * 注意: 返されるイテレータは必ず最後まで消費するか `.return()` を呼ぶこと。
   * 参照を捨てて放置すると、内部の送信ロックが解放されず後続の sendMessage が
   * 永久に待たされる (`for await...break` は安全。`.return()` が呼ばれるため)。
   * 応答をまとめて受け取りたい場合は `sendMessageCollect()` を使うこと (#3)。
   */
  async *sendMessage(message: SendMessageOptions): AsyncGenerator<SendMessageChunk> {
    yield* this.#sendWithLock(message, false)
  }

  /**
   * 直近のターンを `retry: true` を付けて再送する (M10)。
   * サーバーは新規messageIdでの retry を INTERNAL_ERROR で拒否するため
   * (2026-12-12 ライブ検証で3回再現)、直近ターンの messageId をそのまま
   * 使って再送する。同じターンの再生成として扱われる。未送信なら
   * INVALID_STATE。
   */
  async *retry(opts?: {
    signal?: AbortSignal
    responseTimeoutMs?: number
  }): AsyncGenerator<SendMessageChunk> {
    const last = this.#lastTurn
    if (!last) {
      throw new RakutenAIError('Thread.retry: no previous message to retry', {
        code: 'INVALID_STATE',
      })
    }
    yield* this.#sendWithLock(
      { ...last, signal: opts?.signal, responseTimeoutMs: opts?.responseTimeoutMs },
      true,
      last.messageId,
    )
  }

  /**
   * 進行中の生成を止める (M13)。
   * クライアント側の停止: 進行中のターンをabortし、ソケットを閉じて再接続する
   * （従来のbreak/abortと同じ経路）。サーバー側の生成停止APIは未確認のため、
   * サーバーが生成を止めたかは保証されない。進行中のターンが無ければ
   * 何もせず false を返す。
   */
  stop(): boolean {
    if (!this.#turnAbort) return false
    this.#turnAbort.abort()
    return true
  }

  /** 同一スレッドへの並行送信を直列化する（readerの奪い合い防止） */
  async *#sendWithLock(
    message: SendMessageOptions,
    retry: boolean,
    reuseMessageId?: string,
  ): AsyncGenerator<SendMessageChunk> {
    let release!: () => void
    const prev = this.#sendChain
    this.#sendChain = new Promise<void>((resolve) => {
      release = resolve
    })
    await prev
    try {
      yield* this.#sendMessageLocked(message, retry, reuseMessageId)
    } finally {
      release()
    }
  }

  /**
   * `sendMessage` を最後まで消費して全chunkを配列で返す。
   * イテレータを放置して送信ロックを握りっぱなしにする事故 (#3) を防ぐための
   * 非ジェネレータ版。途中で打ち切りたい場合は `signal` でabortすること。
   */
  async sendMessageCollect(message: SendMessageOptions): Promise<SendMessageChunk[]> {
    const chunks: SendMessageChunk[] = []
    for await (const chunk of this.sendMessage(message)) chunks.push(chunk)
    return chunks
  }

  async *#sendMessageLocked(
    message: SendMessageOptions,
    retry: boolean,
    reuseMessageId?: string,
  ): AsyncGenerator<SendMessageChunk> {
    if (this.#closed) throw new RakutenAIError('Thread is closed')
    if (!Array.isArray(message.contents) || !message.contents.length) {
      throw new RakutenAIError('sendMessage: contents must be a non-empty array', {
        code: 'INVALID_ARGUMENT',
      })
    }
    // 再試行 (M10) は直近ターンの messageId を再利用する。新規IDだと
    // サーバーが INTERNAL_ERROR で拒否する (2026-12-12 ライブ検証)。
    const userMessageId = reuseMessageId ?? crypto.randomUUID()
    // 再試行 (M10) 用に直近ターンを保持する。signal は保持しない。
    this.#lastTurn = {
      mode: message.mode,
      contents: message.contents.map((c) => ({ ...c })),
      messageId: userMessageId,
      language: message.language,
      countryCode: message.countryCode,
      city: message.city,
      timezoneString: message.timezoneString,
      explicitSearch: message.explicitSearch,
      responseTimeoutMs: message.responseTimeoutMs,
    }
    // 停止 (M13) 用の内部AbortController。呼び出し側のsignalはここへ中継する。
    const turnAbort = new AbortController()
    this.#turnAbort = turnAbort
    let forwardAbort: (() => void) | undefined
    if (message.signal) {
      if (message.signal.aborted) {
        this.#turnAbort = null
        throw abortReason(message.signal)
      }
      forwardAbort = () => turnAbort.abort(abortReason(message.signal!))
      message.signal.addEventListener('abort', forwardAbort, { once: true })
    }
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
            retry,
            debug: false,
            timezoneString: message.timezoneString ?? this.#opts.timezoneString,
            countryCode: message.countryCode ?? this.#opts.countryCode,
            city: message.city ?? this.#opts.city,
            explicitSearch: normalizeExplicitSearch(
              message.explicitSearch ?? this.#opts.explicitSearch,
            ),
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
      // wait後にソケットが閉じているとInvalidStateErrorが素で漏れる (#13)。
      // 呼び出し側がRakutenAIErrorでcatchできるよう正規化する。
      try {
        ws.send(payload)
      } catch (err) {
        throw normalizeError(err, 'WebSocket send failed')
      }
    }

    let seenDisconnectGen = this.#disconnectGen
    let acked = false
    let resent = false
    let completed = false
    // 既定の無受信タイムアウト (#12)。ACK済みで切断後にサーバーが再開しなくても
    // ここで打ち切られ、generatorが終わってsendChainが解放される。
    const responseTimeoutMs = message.responseTimeoutMs ?? this.#opts.responseTimeoutMs
    try {
      await sendPayload()
      while (true) {
        if (this.#closed) {
          completed = true
          yield { type: 'disconnected' } as const
          return
        }
        if (turnAbort.signal.aborted) throw abortReason(turnAbort.signal)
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
        if (responseTimeoutMs && responseTimeoutMs > 0) {
          racers.push(
            new Promise((resolve) => {
              timeoutTimer = setTimeout(() => resolve({ kind: 'timeout' }), responseTimeoutMs)
            }),
          )
        }
        racers.push(
          new Promise((resolve) => {
            onAbort = () => resolve({ kind: 'aborted' })
            turnAbort.signal.addEventListener('abort', onAbort, { once: true })
          }),
        )
        const result = await Promise.race(racers)
        if (timeoutTimer) clearTimeout(timeoutTimer)
        if (onAbort) turnAbort.signal.removeEventListener('abort', onAbort)
        disconnect.cancel()
        if (result.kind === 'timeout') {
          next.cancel()
          throw new RakutenAIError(`No response from server for ${responseTimeoutMs}ms`, {
            code: 'TIMEOUT',
          })
        }
        if (result.kind === 'aborted') {
          next.cancel()
          throw abortReason(turnAbort.signal)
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
                    // サーバーの思考中表示は言語で変わる ('思考中...' / 'Thinking...' 等)。
                    // 言語固定のリテラル比較では他ロケールでreasoning-startが出ない (#8)。
                    if (/思考中|考え中|thinking/i.test(text))
                      yield { type: 'reasoning-start' } as const
                    else if (text) yield { type: 'event', text } as const
                    continue
                  }
                  // 空deltaは出さない (#24)。空でもtext-startを誘発してしまうため。
                  if (!text) continue
                  yield { type: 'text-delta', text } as const
                  break
                }
                case 'SUMMARY_TEXT': {
                  const text =
                    typeof content.textData?.text === 'string' ? content.textData.text : ''
                  if (!text) break
                  yield { type: 'reasoning-delta', text } as const
                  break
                }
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
                case 'ANNOTATION': {
                  // annotationData.annotations[] を型付きで渡す (ライブ実測 D2b)。
                  // 形状が壊れている要素は落とし、欠けた数値は -1 (実測値) で補う。
                  const raw = Array.isArray(content.annotationData?.annotations)
                    ? content.annotationData.annotations
                    : []
                  const annotations: AnnotationItem[] = []
                  for (const a of raw) {
                    if (!a || typeof a !== 'object') continue
                    const item = a as Record<string, unknown>
                    if (typeof item.url !== 'string' || typeof item.title !== 'string')
                      continue
                    annotations.push({
                      ...item,
                      url: item.url,
                      title: item.title,
                      startIndex:
                        typeof item.startIndex === 'number' ? item.startIndex : -1,
                      endIndex: typeof item.endIndex === 'number' ? item.endIndex : -1,
                      type: typeof item.type === 'string' ? item.type : '',
                    })
                  }
                  yield { type: 'annotation', annotations } as const
                  break
                }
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
      if (this.#turnAbort === turnAbort) this.#turnAbort = null
      if (forwardAbort) message.signal?.removeEventListener('abort', forwardAbort)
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
      data: threadData,
    })
  }
}
