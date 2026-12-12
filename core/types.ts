// 型定義
interface ApiResponse<T> {
  code: string
  message: string
  data: T
  meta?: {
    messageId?: string
    timestamp?: number
  }
}

/** REST呼び出しのオプション。 */
export interface RequestOptions {
  /** 呼び出し側のキャンセル用シグナル */
  signal?: AbortSignal
  /** タイムアウト (ms)。0で無効。default: 30000 (uploadは60000) */
  timeoutMs?: number
  /** 差し替え用fetch（プロキシ/テスト用）。default: globalThis.fetch */
  fetch?: typeof fetch
}

/** APIエラー。HTTPステータスと業務エラーコードを保持する。 */
export class RakutenAIError extends Error {
  readonly code?: string
  readonly status?: number
  constructor(
    message: string,
    opts?: { code?: string; status?: number; cause?: unknown },
  ) {
    super(message, opts?.cause !== undefined ? { cause: opts.cause } : undefined)
    this.name = 'RakutenAIError'
    this.code = opts?.code
    this.status = opts?.status
  }
}

/** トークン無効系のエラーかどうか (#13/#15)。リフレッシュ+リトライの判定に使う。 */
export function isTokenInvalidError(err: unknown): boolean {
  if (err instanceof RakutenAIError) {
    // 業務コード '4010300' / HTTP 401 はトークン無効そのもの。
    // '4000300' も同様 (refreshのライブ実測 A3a: "Invalid access token")。
    if (err.code === '4010300' || err.code === '4000300' || err.status === 401) return true
    // メッセージマッチは401/403のときに限る (#14)。400等の業務エラーが
    // "unauthorized" を含むだけで、非冪等な処理をリフレッシュ+再送すると
    // 二重実行になる (createThread等)。
    if (err.status === 403) {
      return /invalid token|token validation failed|unauthorized/i.test(err.message)
    }
    if (err.status !== undefined) return false
    // ステータス不明の場合のみ従来通りメッセージで判定する。
  }
  const message = err instanceof Error ? err.message : String(err)
  return /invalid token|token validation failed|unauthorized/i.test(message)
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

const truncate = (s: string, max = 300) =>
  s.length > max ? `${s.slice(0, max)}…` : s

function abortError(signal?: AbortSignal): Error {
  const reason = signal?.reason
  if (reason instanceof Error) return reason
  const err = new Error('The operation was aborted')
  err.name = 'AbortError'
  return err
}

/**
 * fetchを実行し、ApiResponse形式を検証してdataを返す。
 * - 非JSON (HTMLエラーページ等) でもJSON.parse例外を漏らさず RakutenAIError にする
 * - code は文字列/数値どちらでも受け付け、'0'/0 以外は業務エラー
 * - dataの形状は validate で検証し、必須フィールド欠落をここで弾く
 * - タイムアウトと呼び出し側AbortSignalの両方に対応
 */
async function apiRequest<T>(
  url: string,
  init: RequestInit,
  opts: RequestOptions | undefined,
  fallbackMessage: string,
  validate: (data: unknown) => T,
): Promise<{ data: T; headers: Headers }> {
  const fetchFn = opts?.fetch ?? globalThis.fetch
  const timeoutMs = opts?.timeoutMs ?? 30_000
  if (opts?.signal?.aborted) throw abortError(opts.signal)

  const controller = new AbortController()
  let timedOut = false
  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true
          controller.abort()
        }, timeoutMs)
      : null
  const onAbort = () => controller.abort()
  opts?.signal?.addEventListener('abort', onAbort, { once: true })

  let response: Response
  let text: string
  try {
    response = await fetchFn(url, { ...init, signal: controller.signal })
    text = await response.text()
  } catch (err) {
    if (timedOut) {
      throw new RakutenAIError(`Request timed out after ${timeoutMs}ms: ${url}`, {
        code: 'TIMEOUT',
        cause: err,
      })
    }
    if (opts?.signal?.aborted || (err instanceof Error && err.name === 'AbortError')) {
      throw abortError(opts?.signal)
    }
    throw new RakutenAIError(
      `Network error: ${err instanceof Error ? err.message : String(err)}`,
      { code: 'NETWORK_ERROR', cause: err },
    )
  } finally {
    if (timer) clearTimeout(timer)
    opts?.signal?.removeEventListener('abort', onAbort)
  }

  let json: unknown = null
  try {
    json = text ? JSON.parse(text) : null
  } catch {
    json = null
  }

  if (!isRecord(json)) {
    // HTMLエラーページ・空ボディ・壊れたJSON
    throw new RakutenAIError(
      response.ok
        ? `${fallbackMessage}: response is not JSON${text ? `: ${truncate(text)}` : ' (empty body)'}`
        : `HTTP Error: ${response.status}${text ? `: ${truncate(text)}` : ''}`,
      { status: response.status, code: 'INVALID_RESPONSE' },
    )
  }

  const code = json.code !== undefined ? String(json.code) : undefined
  const message =
    typeof json.message === 'string'
      ? json.message
      : isRecord(json.error) && typeof json.error.message === 'string'
        ? json.error.message
        : ''
  if (!response.ok || code === undefined || code !== '0') {
    throw new RakutenAIError(
      message || (response.ok ? fallbackMessage : `HTTP Error: ${response.status}`),
      { status: response.status, code },
    )
  }
  if (!('data' in json)) {
    throw new RakutenAIError(`${fallbackMessage}: response has no data field`, {
      status: response.status,
      code: 'INVALID_RESPONSE',
    })
  }
  return { data: validate(json.data), headers: response.headers }
}

function requireString(data: Record<string, unknown>, field: string, ctx: string): string {
  const v = data[field]
  if (typeof v !== 'string' || v === '') {
    throw new RakutenAIError(`${ctx}: missing or invalid field "${field}"`, {
      code: 'INVALID_RESPONSE',
    })
  }
  return v
}

function requireRecord(data: unknown, ctx: string): Record<string, unknown> {
  if (!isRecord(data)) {
    throw new RakutenAIError(`${ctx}: data is not an object`, { code: 'INVALID_RESPONSE' })
  }
  return data
}

// ---------- エージェント一覧 (M1) ----------

/** シナリオエージェント1件。詳細は一覧レスポンス自体に含まれる。 */
export interface ScenarioAgent {
  id: string
  name: string
  displayNames?: Record<string, string>
  menuNames?: Record<string, string>
  description?: string
  displayDescriptions?: Record<string, string>
  /** 言語コード → あいさつ文 */
  greetingsMessage?: Record<string, string>
  icon?: string
  mobileIcon?: string
  tags?: string[]
  lang?: string
  accessType?: string
  official?: boolean
  createdBy?: string
  createdAt?: number
  updatedBy?: string
  updatedAt?: number
  mobileHomePageScore?: number
  allowedInputTypes?: string[]
  /** 言語コード → 提案質問の配列 */
  quickQuestionsMap?: Record<string, unknown[]>
  rakuten?: boolean
  safetyGuardrailApplied?: boolean
  [key: string]: unknown
}

/** ページング付き一覧レスポンスの共通形。 */
export interface AgentPage<T = ScenarioAgent> {
  content: T[]
  totalElements: number
  totalPages: number
  number: number
  size: number
  numberOfElements: number
  first: boolean
  last: boolean
  empty: boolean
}

/** エージェントのセクション（All / Rakuten / Learning / Entertainment 等）。 */
export interface AgentSection {
  sectionId: string
  sectionName?: string | Record<string, string>
  scenarioAgents: Array<Record<string, unknown> & { scenarioAgentId?: string; id?: string }>
  [key: string]: unknown
}

/** scenario-ids レスポンス。キーは `*_AGENT_ID` 形式。 */
export type ScenarioIds = Record<string, string>

export interface PageParams {
  pageNum?: number
  pageSize?: number
}

function pageParams(params?: PageParams): Record<string, string> {
  return {
    pageNum: String(params?.pageNum ?? 0),
    pageSize: String(params?.pageSize ?? 20),
  }
}

function validateAgentPage(data: unknown, ctx: string): AgentPage {
  const rec = requireRecord(data, ctx)
  if (!Array.isArray(rec.content)) {
    throw new RakutenAIError(`${ctx}: content is not an array`, { code: 'INVALID_RESPONSE' })
  }
  const agents = rec.content.map((c) => {
    const item = requireRecord(c, ctx)
    // id は `id` または `scenarioAgentId`。欠けたら後段で掴む前に落とす
    const id =
      typeof item.id === 'string' && item.id
        ? item.id
        : typeof item.scenarioAgentId === 'string' && item.scenarioAgentId
          ? item.scenarioAgentId
          : null
    if (!id) {
      throw new RakutenAIError(`${ctx}: agent item has no id`, { code: 'INVALID_RESPONSE' })
    }
    return { ...item, id } as unknown as ScenarioAgent
  })
  return {
    content: agents,
    totalElements: typeof rec.totalElements === 'number' ? rec.totalElements : agents.length,
    totalPages: typeof rec.totalPages === 'number' ? rec.totalPages : 0,
    number: typeof rec.number === 'number' ? rec.number : 0,
    size: typeof rec.size === 'number' ? rec.size : agents.length,
    numberOfElements:
      typeof rec.numberOfElements === 'number' ? rec.numberOfElements : agents.length,
    first: rec.first === true,
    last: rec.last === true,
    empty: rec.empty === true || agents.length === 0,
  }
}

/** 全シナリオエージェント一覧。匿名でも取得できる。 */
export async function listAllAgents(
  deviceId: string,
  token: string,
  params?: PageParams,
  opts?: RequestOptions,
): Promise<AgentPage> {
  const { data } = await signedQueryGet(
    deviceId,
    token,
    '/api/v1/agent/scenario/all',
    pageParams(params),
    opts,
    'Failed to list agents',
    (d) => validateAgentPage(d, 'listAllAgents'),
  )
  return data
}

/** 楽天系シナリオエージェント一覧（Music / Japan Living Assistant / Travel / Ichiba）。 */
export async function listRakutenAgents(
  deviceId: string,
  token: string,
  params?: PageParams,
  opts?: RequestOptions,
): Promise<AgentPage> {
  const { data } = await signedQueryGet(
    deviceId,
    token,
    '/api/v1/agent/scenario/rakuten',
    pageParams(params),
    opts,
    'Failed to list Rakuten agents',
    (d) => validateAgentPage(d, 'listRakutenAgents'),
  )
  return data
}

/** セクション別エージェント一覧（All / Rakuten / Learning / Entertainment）。 */
export async function listAgentSections(
  deviceId: string,
  token: string,
  params?: PageParams,
  opts?: RequestOptions,
): Promise<AgentPage<AgentSection>> {
  const { data } = await signedQueryGet(
    deviceId,
    token,
    '/api/v1/agent/scenario/section-scenario-agents',
    pageParams(params),
    opts,
    'Failed to list agent sections',
    (d) => {
      const rec = requireRecord(d, 'listAgentSections')
      if (!Array.isArray(rec.content)) {
        throw new RakutenAIError('listAgentSections: content is not an array', {
          code: 'INVALID_RESPONSE',
        })
      }
      const sections = rec.content.map((c) => {
        const item = requireRecord(c, 'listAgentSections')
        if (typeof item.sectionId !== 'string' || !item.sectionId) {
          throw new RakutenAIError('listAgentSections: section has no sectionId', {
            code: 'INVALID_RESPONSE',
          })
        }
        if (!Array.isArray(item.scenarioAgents)) {
          throw new RakutenAIError('listAgentSections: scenarioAgents is not an array', {
            code: 'INVALID_RESPONSE',
          })
        }
        return item as unknown as AgentSection
      })
      return {
        content: sections,
        totalElements:
          typeof rec.totalElements === 'number' ? rec.totalElements : sections.length,
        totalPages: typeof rec.totalPages === 'number' ? rec.totalPages : 0,
        number: typeof rec.number === 'number' ? rec.number : 0,
        size: typeof rec.size === 'number' ? rec.size : sections.length,
        numberOfElements:
          typeof rec.numberOfElements === 'number' ? rec.numberOfElements : sections.length,
        first: rec.first === true,
        last: rec.last === true,
        empty: rec.empty === true || sections.length === 0,
      }
    },
  )
  return data
}

/** 既知のエージェントID一覧（DEFAULT_AGENT_ID 等）。 */
export async function getScenarioIds(
  deviceId: string,
  token: string,
  opts?: RequestOptions,
): Promise<ScenarioIds> {
  const { data } = await signedQueryGet(
    deviceId,
    token,
    '/api/v1/agent/scenario-ids',
    {},
    opts,
    'Failed to get scenario ids',
    (d) => {
      const rec = requireRecord(d, 'getScenarioIds')
      for (const [k, v] of Object.entries(rec)) {
        if (typeof v !== 'string') {
          throw new RakutenAIError(`getScenarioIds: value of "${k}" is not a string`, {
            code: 'INVALID_RESPONSE',
          })
        }
      }
      return rec as ScenarioIds
    },
  )
  return data
}

/**
 * 名前でエージェントを検索する。
 * 注意（ライブ実測 2026-12-12）: `query=楽天` は totalElements=1 を返すが
 * content は空だった。サーバー側のページング挙動が未解明のため、返却は
 * ページオブジェクトのままにし、content が空でもエラーにしない。
 */
export async function searchAgentsByName(
  deviceId: string,
  token: string,
  query: string,
  params?: PageParams,
  opts?: RequestOptions,
): Promise<AgentPage> {
  if (!query) {
    throw new RakutenAIError('searchAgentsByName: query must not be empty', {
      code: 'INVALID_ARGUMENT',
    })
  }
  const { data } = await signedQueryGet(
    deviceId,
    token,
    '/api/v1/agent/scenario/search/name',
    { query, ...pageParams(params) },
    opts,
    'Failed to search agents',
    (d) => validateAgentPage(d, 'searchAgentsByName'),
  )
  return data
}

/** お気に入りエージェント一覧。匿名は空（"No favorites found"）。 */
export async function listFavorites(
  deviceId: string,
  token: string,
  params?: PageParams,
  opts?: RequestOptions,
): Promise<AgentPage> {
  const { data } = await signedQueryGet(
    deviceId,
    token,
    '/api/v1/favorites',
    pageParams(params),
    opts,
    'Failed to list favorites',
    (d) => validateAgentPage(d, 'listFavorites'),
  )
  return data
}

// ---------- スレッド一覧 / 履歴 ----------

/** サーバーに保存された自分のスレッド一覧。匿名は空（totalElements: 0）。 */
export async function listUserThreads(
  deviceId: string,
  token: string,
  params?: PageParams & { type?: string },
  opts?: RequestOptions,
): Promise<AgentPage<ThreadData>> {
  const query: Record<string, string> = pageParams(params)
  if (params?.type) query.type = params.type
  const { data } = await signedQueryGet(
    deviceId,
    token,
    '/api/v1/thread/user',
    query,
    opts,
    'Failed to list threads',
    (d) => {
      const rec = requireRecord(d, 'listUserThreads')
      if (!Array.isArray(rec.content)) {
        throw new RakutenAIError('listUserThreads: content is not an array', {
          code: 'INVALID_RESPONSE',
        })
      }
      const threads = rec.content.map((c) => {
        const item = requireRecord(c, 'listUserThreads')
        const id =
          typeof item.id === 'string' && item.id
            ? item.id
            : typeof item.threadId === 'string' && item.threadId
              ? item.threadId
              : null
        if (!id) {
          throw new RakutenAIError('listUserThreads: thread has no id', {
            code: 'INVALID_RESPONSE',
          })
        }
        return { ...item, id, threadId: (item.threadId as string) ?? id } as unknown as ThreadData
      })
      return {
        content: threads,
        totalElements:
          typeof rec.totalElements === 'number' ? rec.totalElements : threads.length,
        totalPages: typeof rec.totalPages === 'number' ? rec.totalPages : 0,
        number: typeof rec.number === 'number' ? rec.number : 0,
        size: typeof rec.size === 'number' ? rec.size : threads.length,
        numberOfElements:
          typeof rec.numberOfElements === 'number' ? rec.numberOfElements : threads.length,
        first: rec.first === true,
        last: rec.last === true,
        empty: rec.empty === true || threads.length === 0,
      }
    },
  )
  return data
}

export interface AuthTokens {
  accessToken: string
  refreshToken: string
  idToken: string
  userType: string
  expiresAt: number
}

function parseAuthTokens(data: unknown, headers: Headers, ctx: string): AuthTokens {
  const d = requireRecord(data, ctx)
  const accessToken = requireString(d, 'accessToken', ctx)
  const refreshToken = requireString(d, 'refreshToken', ctx)
  // expiresヘッダが壊れている/過去でも NaN を掴まない
  const expiresStr = headers.get('expires')
  const parsed = expiresStr ? new Date(expiresStr).getTime() : NaN
  const expiresAt =
    Number.isFinite(parsed) && parsed > Date.now() ? parsed : Date.now() + 3600_000
  return {
    accessToken,
    refreshToken,
    idToken: typeof d.idToken === 'string' ? d.idToken : '',
    userType: typeof d.userType === 'string' ? d.userType : '',
    expiresAt,
  }
}

// スレッド作成リクエストの型
export interface CreateThreadRequest {
  scenarioAgentId: string // 使用するAIエージェントのID
  title?: string // スレッドのタイトル（任意）
  sourceLanguage?: string // ソース言語 (例: "ja")
  targetLanguage?: string // ターゲット言語 (例: "en")
  shareableLinkId?: string // 共有リンクからforkする場合のID
  multipleThreadMode?: boolean // 複数スレッドモード
}

// スレッド情報の型
export interface ThreadData {
  id: string
  threadId: string
  userId?: string
  scenarioAgentId: string
  scenarioAgentVersion?: string
  scenarioAgentName?: {
    en: string
    ja: string
    zh: string
  }
  scenarioAgentDescription?: string
  scenarioAgentDisplayDescriptions?: {
    en: string
    ja: string
    zh: string
  }
  scenarioAgentGreetingsMessage?: Record<string, any>
  scenarioAgentIcon?: string
  scenarioAgentMobileIcon?: string
  scenarioAgentCreatedBy?: string
  title: string
  subtitle?: string
  pin?: boolean
  lastOperationTime?: number
  createdAt: number
  updatedAt: number
  allowedInputTypes?: Array<'TEXT_INPUT' | 'IMAGE_INPUT' | 'VOICE_INPUT'>
  quickQuestions?: any[]
  quickQuestionsMap?: {
    ko: any[]
    ja: any[]
    en: any[]
    zh: any[]
  }
  threadMode?: string
  lastMessage?: string
  isOfficial?: boolean
  threadPolicy?: string
  scenarioAgentThreadIcon?: string
}

export const generateDeviceID = (): string => {
  // Math.randomではなく暗号論的乱数を使う
  const bytes = new Uint8Array(6)
  crypto.getRandomValues(bytes)
  const suffix = Array.from(bytes, (b) => b.toString(36).padStart(2, '0')).join('')
  return `${crypto.randomUUID()}-${suffix}`
}

const BASE_URL = 'https://ai.rakuten.co.jp' // Br.apiBasePath
const SECRET_KEY =
  '4f0465bfea7761a510dda451ff86a935bf0c8ed6fb37f80441509c64328788c8' // Zye()

export function generateNonce(): string {
  return crypto.randomUUID()
}

/** HMAC-SHA256 署名生成 (Yye相当) */
export async function generateSignature(
  message: string,
  secret: string,
): Promise<string> {
  const encoder = new TextEncoder()
  const keyData = encoder.encode(secret)
  const messageData = encoder.encode(message)

  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    keyData,
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )

  const signatureBuffer = await crypto.subtle.sign(
    'HMAC',
    cryptoKey,
    messageData,
  )
  const signatureArray = Array.from(new Uint8Array(signatureBuffer))

  // Base64URL エンコード
  return btoa(String.fromCharCode(...signatureArray))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '')
}

/**
 * 署名対象のパラメータ文字列。キー順（同キーは値順）でソートして `k=v` を連結する。
 * 値はデコード済みの生値を使う（Webアプリの実装に合わせる。URLエンコードしない）。
 * 重複キーも落とさない。
 */
function signedParamString(entries: Array<[string, string]>): string {
  return [...entries]
    .sort(([ka, va], [kb, vb]) => (ka < kb ? -1 : ka > kb ? 1 : va < vb ? -1 : va > vb ? 1 : 0))
    .map(([key, value]) => `${key}=${value}`)
    .join('')
}

/** 署名用ヘッダーの組み立て (pNe相当) */
export async function getSignedHeaders(
  method: string,
  urlPath: string,
  params: Record<string, string> = {},
  overrides?: { timestamp?: string; nonce?: string },
) {
  const timestamp = overrides?.timestamp ?? Math.floor(Date.now() / 1000).toString()
  const nonce = overrides?.nonce ?? generateNonce()
  const rawString = `${method.toUpperCase()}${urlPath}${signedParamString(Object.entries(params))}${timestamp}${nonce}`
  const signature = await generateSignature(rawString, SECRET_KEY)

  return {
    'X-Timestamp': timestamp,
    'X-Nonce': nonce,
    'X-Signature': signature,
  }
}

/**
 * クエリ付き署名GET。
 * Webアプリの署名はクエリパラメータも署名対象（METHOD + path + ソート済み k=v
 * + timestamp + nonce）だが、従来の呼び出し側は params を渡していなかったため、
 * クエリ付きGETは `4030101 Signature validation failed` で弾かれる。
 * このヘルパーはURLのクエリ文字列と署名対象パラメータを同じ値から作るので、
 * 両者の食い違いが起きない。
 */
async function signedQueryGet<T>(
  deviceId: string,
  token: string | undefined,
  endpoint: string,
  params: Record<string, string>,
  opts: RequestOptions | undefined,
  fallbackMessage: string,
  validate: (data: unknown) => T,
): Promise<{ data: T; headers: Headers }> {
  const qs = new URLSearchParams(params).toString()
  const url = `${BASE_URL}${endpoint}${qs ? `?${qs}` : ''}`
  return apiRequest(
    url,
    {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        ...baseHeaders(deviceId, token),
        ...(await getSignedHeaders('GET', endpoint, params)),
      },
    },
    opts,
    fallbackMessage,
    validate,
  )
}

const baseHeaders = (deviceId: string, token?: string) => ({
  'X-Platform': 'WEB',
  'X-Country-Code': 'JP',
  'Device-ID': deviceId,
  ...(token ? { Authorization: `Bearer ${token}` } : {}),
})

/** 匿名認証トークンの取得 */
export async function fetchAnonymousToken(
  deviceId: string,
  opts?: RequestOptions,
): Promise<AuthTokens> {
  const endpoint = '/api/v2/auth/anonymous'
  const { data, headers } = await apiRequest(
    `${BASE_URL}${endpoint}`,
    {
      method: 'GET',
      headers: {
        'Content-Type': 'application/json',
        ...baseHeaders(deviceId),
        ...(await getSignedHeaders('GET', endpoint)),
      },
    },
    opts,
    'Authentication failed',
    (d) => d,
  )
  return parseAuthTokens(data, headers, 'fetchAnonymousToken')
}

export async function refreshAuthToken(
  deviceId: string,
  accessToken: string,
  refreshToken: string,
  opts?: RequestOptions,
): Promise<AuthTokens> {
  const endpoint = '/api/v2/auth/refresh'
  const { data, headers } = await apiRequest(
    `${BASE_URL}${endpoint}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...baseHeaders(deviceId, accessToken),
        ...(await getSignedHeaders('POST', endpoint)),
      },
      body: JSON.stringify({ refreshToken }),
    },
    opts,
    'Token refresh failed',
    (d) => d,
  )
  return parseAuthTokens(data, headers, 'refreshAuthToken')
}

const WS_BASE_URL = 'wss://companion.ai.rakuten.co.jp' // Br.wsBasePath

/** WebSocket 用の署名生成 (mNe相当) */
export async function getSignedWsUrl(
  path: string,
  accessToken: string,
): Promise<string> {
  const timestamp = Math.floor(Date.now() / 1000).toString()
  const nonce = generateNonce()
  const method = 'GET'

  const wsUrl = new URL(`${WS_BASE_URL}${path}`)
  wsUrl.searchParams.set('accessToken', accessToken)
  wsUrl.searchParams.set('platform', 'WEB')

  // 署名対象: x- で始まるものを除く全パラメータ（重複キー含む）
  const entries: Array<[string, string]> = []
  wsUrl.searchParams.forEach((value, key) => {
    if (!key.toLowerCase().startsWith('x-')) entries.push([key, value])
  })
  const rawString = `${method}${wsUrl.pathname}${signedParamString(entries)}${timestamp}${nonce}`
  const signature = await generateSignature(rawString, SECRET_KEY)

  wsUrl.searchParams.set('x-timestamp', timestamp)
  wsUrl.searchParams.set('x-nonce', nonce)
  wsUrl.searchParams.set('x-signature', signature)

  return wsUrl.toString()
}

/**
 * 新しいチャットスレッドを作成する。
 * 注意: 非冪等。トークン無効エラーでのリトライは、リクエストが処理前に
 * 弾かれている前提でのみ安全（withAuthRetry参照）。タイムアウト等の
 * 結果不明エラーではリトライしないこと。
 */
export async function createChatThread(
  deviceId: string,
  token: string,
  requestData: CreateThreadRequest,
  opts?: RequestOptions,
): Promise<ThreadData> {
  const endpoint = '/api/v1/thread'
  const body: Record<string, unknown> = {
    scenarioAgentId: requestData.scenarioAgentId,
  }
  if (requestData.title) body.title = requestData.title
  if (requestData.sourceLanguage) body.sourceLanguage = requestData.sourceLanguage
  if (requestData.targetLanguage) body.targetLanguage = requestData.targetLanguage
  if (requestData.shareableLinkId) {
    body.shareableLinkId = requestData.shareableLinkId
    body.multipleThreadMode = requestData.multipleThreadMode ?? true
    if (!body.title) body.title = 'Continue: '
  }

  const { data } = await apiRequest(
    `${BASE_URL}${endpoint}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...baseHeaders(deviceId, token),
        ...(await getSignedHeaders('POST', endpoint)),
      },
      body: JSON.stringify(body),
    },
    opts,
    'Failed to create thread',
    (d) => {
      const rec = requireRecord(d, 'createChatThread')
      // id / threadId のどちらかは必須。欠けたら後段で undefined を掴む前に落とす
      const id =
        typeof rec.id === 'string' && rec.id
          ? rec.id
          : typeof rec.threadId === 'string' && rec.threadId
            ? rec.threadId
            : null
      if (!id) {
        throw new RakutenAIError('createChatThread: missing thread id', {
          code: 'INVALID_RESPONSE',
        })
      }
      return { ...rec, id, threadId: (rec.threadId as string) ?? id } as unknown as ThreadData
    },
  )
  return data
}

export interface UploadFileResponse {
  /** 検証済み: 常に返る */
  originalFilename: string
  fileId: string
  fileUrl: string
  /** 以下はサーバーが省略することがあるため任意 (#9)。未検証のまま必須と
   *  宣言すると、欠落時に string/number 型の undefined を読んでしまう。 */
  objectKey?: string
  openaiFileId?: string
  azureFileId?: string
  bytes?: number
  id?: string
}

export async function uploadFile(
  deviceId: string,
  token: string,
  requestData: {
    file: File
    threadId: string
    isImage?: boolean
    /** 紐付けるエージェントID。default: Rakuten AI本体 */
    agentId?: string
  },
  opts?: RequestOptions,
): Promise<UploadFileResponse> {
  const endpoint = '/api/v1/files/upload'
  const formData = new FormData()
  formData.append('file', requestData.file)
  const jsonFile = new File(
    [
      JSON.stringify({
        type: requestData.isImage ? 'VISION_DATA' : 'USER_DATA',
        agentId: requestData.agentId ?? '6812e64f9dfaf301f7000001',
        threadId: requestData.threadId,
      }),
    ],
    'blob',
    { type: 'application/json' },
  )
  formData.append('request', jsonFile)

  const { data } = await apiRequest(
    `${BASE_URL}${endpoint}`,
    {
      method: 'POST',
      headers: {
        ...baseHeaders(deviceId, token),
        ...(await getSignedHeaders('POST', endpoint)),
      },
      body: formData,
    },
    { timeoutMs: 60_000, ...opts },
    'Failed to upload file',
    (d) => {
      const rec = requireRecord(d, 'uploadFile')
      requireString(rec, 'fileId', 'uploadFile')
      requireString(rec, 'fileUrl', 'uploadFile')
      return {
        ...rec,
        originalFilename:
          typeof rec.originalFilename === 'string'
            ? rec.originalFilename
            : requestData.file.name,
      } as unknown as UploadFileResponse
    },
  )
  return data
}

// 共有関連の型定義
export interface CreateShareRequest {
  threadId: string
  messageIds: string[]
}

export interface CreateShareResponse {
  shareId: string
  shareUrl: string
  title: string
  alreadyExists: boolean
  fullShareUrl: string
}

export interface ShareMessageContent {
  id: string
  role: 'user' | 'ai'
  content: {
    messageId: string
    threadId: string
    timestamp: number
    [key: string]: any
  }
  deleted: boolean
  createdAt: number
  updatedAt: number
  likeStatus: string
  disableRetry: boolean
  readOnly: boolean
}

export interface ShareData {
  messageList: Array<{
    id: string
    threadId: string
    messageList: ShareMessageContent[]
    count: number
    createdAt: number
    updatedAt: number
    readOnly: boolean
  }>
  title: string
  shareId: string
  shareUrl: string
  scenarioAgentId: string
  scenarioAgentIconUrl: string
  scenarioAgentMobileIconUrl: string
  threadMode: string
}

/** 共有リンクを作成する */
export async function createShare(
  deviceId: string,
  token: string,
  requestData: CreateShareRequest,
  opts?: RequestOptions,
): Promise<CreateShareResponse> {
  if (!requestData.messageIds?.length) {
    throw new RakutenAIError('createShare: messageIds must not be empty', {
      code: 'INVALID_ARGUMENT',
    })
  }
  if (!requestData.messageIds.every((id) => typeof id === 'string' && id)) {
    throw new RakutenAIError('createShare: messageIds must be non-empty strings', {
      code: 'INVALID_ARGUMENT',
    })
  }
  const endpoint = '/api/v1/share/create'
  const { data } = await apiRequest(
    `${BASE_URL}${endpoint}`,
    {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...baseHeaders(deviceId, token),
        ...(await getSignedHeaders('POST', endpoint)),
      },
      body: JSON.stringify(requestData),
    },
    opts,
    'Failed to create share',
    (d) => {
      const rec = requireRecord(d, 'createShare')
      requireString(rec, 'shareId', 'createShare')
      return rec as unknown as CreateShareResponse
    },
  )
  return data
}

/** 共有されたスレッドを取得する */
export async function getShare(
  deviceId: string,
  token: string,
  shareId: string,
  opts?: RequestOptions,
): Promise<ShareData> {
  if (!shareId) {
    throw new RakutenAIError('getShare: shareId must not be empty', {
      code: 'INVALID_ARGUMENT',
    })
  }
  // パスに埋め込む値はエンコードし、署名対象もエンコード後のパスに揃える
  const endpoint = `/api/v1/share/${encodeURIComponent(shareId)}`
  const { data } = await apiRequest(
    `${BASE_URL}${endpoint}`,
    {
      method: 'GET',
      headers: {
        ...baseHeaders(deviceId, token),
        ...(await getSignedHeaders('GET', endpoint)),
      },
    },
    opts,
    'Failed to get share',
    (d) => {
      const rec = requireRecord(d, 'getShare')
      requireString(rec, 'scenarioAgentId', 'getShare')
      if (!Array.isArray(rec.messageList)) {
        throw new RakutenAIError('getShare: messageList is not an array', {
          code: 'INVALID_RESPONSE',
        })
      }
      return rec as unknown as ShareData
    },
  )
  return data
}

/**
 * スレッド内のメッセージを削除する (#14)。
 * Webアプリの実装: DELETE /api/v2/thread/messages
 * body: { threadId, messageIdList }
 * 冪等（削除済みを再度消しても結果は同じ）なのでリトライ安全。
 * 空リストはAPIを呼ばず true を返す。
 */
export async function deleteMessages(
  deviceId: string,
  token: string,
  requestData: { threadId: string; messageIdList: string[] },
  opts?: RequestOptions,
): Promise<boolean> {
  if (!requestData.messageIdList?.length) return true
  if (!requestData.messageIdList.every((id) => typeof id === 'string' && id)) {
    throw new RakutenAIError('deleteMessages: messageIdList must be non-empty strings', {
      code: 'INVALID_ARGUMENT',
    })
  }
  const endpoint = '/api/v2/thread/messages'
  const { data } = await apiRequest(
    `${BASE_URL}${endpoint}`,
    {
      method: 'DELETE',
      headers: {
        'Content-Type': 'application/json',
        ...baseHeaders(deviceId, token),
        ...(await getSignedHeaders('DELETE', endpoint)),
      },
      body: JSON.stringify(requestData),
    },
    opts,
    'Failed to delete messages',
    (d) => {
      if (typeof d !== 'boolean') {
        throw new RakutenAIError('deleteMessages: data is not a boolean', {
          code: 'INVALID_RESPONSE',
        })
      }
      return d
    },
  )
  return data
}
