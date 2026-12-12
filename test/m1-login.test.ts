import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { User } from '../chat.ts'
import {
  generateSignature,
  getSignedHeaders,
  RakutenAIError,
} from '../core/types.ts'

// ---------- fakes ----------

const jsonResponse = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json',
      expires: new Date(Date.now() + 3600_000).toUTCString(),
    },
  })

const agentItem = {
  id: '685b7354b3f6225670d83252',
  name: 'Dating Advisor',
  displayNames: { en: 'Dating Advisor', ja: '恋愛アドバイザー' },
  description: 'A dating advisor.',
  greetingsMessage: { en: 'Hey!', ja: 'こんにちは～' },
  icon: 'https://ai.rakuten.co.jp/api/v1/files/view/profile-icons/datingAdvisor251111.png',
  tags: ['New,Life services'],
  lang: 'en',
  accessType: 'PUBLIC',
  official: true,
  rakuten: false,
  quickQuestionsMap: { ja: ['最近何か悩んでいることがありますか？'], en: [] },
  allowedInputTypes: ['TEXT_INPUT', 'IMAGE_INPUT'],
}

const agentPage = {
  content: [agentItem],
  pageable: {},
  totalPages: 1,
  totalElements: 1,
  last: true,
  sort: {},
  first: true,
  size: 20,
  number: 0,
  numberOfElements: 1,
  empty: false,
}

let fetchCalls: Array<{ url: string; headers: Record<string, string> }> = []
let refreshShouldFail = false

beforeEach(() => {
  fetchCalls = []
  refreshShouldFail = false
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input)
    const headers = Object.fromEntries(
      Object.entries((init?.headers ?? {}) as Record<string, string>),
    )
    fetchCalls.push({ url, headers })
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
        data: { accessToken: 'tok2', refreshToken: 'r2', idToken: '', userType: 'ANON' },
      })
    }
    if (url.includes('/api/v2/auth?')) {
      return jsonResponse({
        code: '0',
        message: '',
        data: {
          accessToken: 'reg-token',
          refreshToken: 'reg-refresh',
          idToken: 'reg-id',
          userType: 'REGISTERED',
        },
      })
    }
    if (url.includes('/api/v2/auth/logout')) {
      return jsonResponse({ code: '0', message: '', data: true })
    }
    if (url.includes('/api/v1/agent/scenario/all')) return jsonResponse({ code: '0', message: '', data: agentPage })
    if (url.includes('/api/v1/agent/scenario/rakuten')) {
      return jsonResponse({
        code: '0',
        message: '',
        data: { ...agentPage, totalElements: 4, content: [{ ...agentItem, id: '69703000f62dac3a723c41b8', name: 'Rakuten Ichiba', rakuten: true }] },
      })
    }
    if (url.includes('/api/v1/agent/scenario/section-scenario-agents')) {
      return jsonResponse({
        code: '0',
        message: '',
        data: {
          ...agentPage,
          totalElements: 4,
          content: [
            {
              sectionId: '68f9f5d85960fe8ae0101f7a',
              sectionName: 'All',
              scenarioAgents: [{ scenarioAgentId: '685b7354b3f6225670d83252' }],
            },
          ],
        },
      })
    }
    if (url.includes('/api/v1/agent/scenario-ids')) {
      return jsonResponse({
        code: '0',
        message: '',
        data: { DEFAULT_AGENT_ID: '6812e64f9dfaf301f7000001', RAKUTEN_MUSIC_AGENT_ID: '6853abd9c2f9ad0fe7811b94' },
      })
    }
    if (url.includes('/api/v1/agent/scenario/search/name')) {
      // ライブ実測: totalElements=1 なのに content は空
      return jsonResponse({
        code: '0',
        message: 'Scenario agents search completed successfully',
        data: { ...agentPage, totalElements: 1, content: [], numberOfElements: 0, empty: true },
      })
    }
    if (url.includes('/api/v1/favorites')) {
      return jsonResponse({
        code: '0',
        message: 'No favorites found',
        data: { ...agentPage, totalElements: 0, content: [], numberOfElements: 0, empty: true },
      })
    }
    if (url.includes('/api/v1/thread/user')) {
      return jsonResponse({
        code: '0',
        message: '',
        data: { ...agentPage, totalElements: 0, content: [], numberOfElements: 0, empty: true },
      })
    }
    throw new Error(`unexpected fetch ${url}`)
  }) as typeof fetch
})

// ---------- 署名バグ修正 ----------

test('署名: クエリパラメータが署名対象に入る（固定時刻・nonceでHMACを独立計算して照合）', async () => {
  const params = { pageNum: '0', pageSize: '20' }
  const headers = await getSignedHeaders('GET', '/api/v1/agent/scenario/all', params, {
    timestamp: '1700000000',
    nonce: 'fixed-nonce',
  })
  // Webアプリの署名式: METHOD + path + ソート済み k=v + timestamp + nonce
  const raw = 'GET/api/v1/agent/scenario/allpageNum=0pageSize=201700000000fixed-nonce'
  const expected = createHmac(
    'sha256',
    '4f0465bfea7761a510dda451ff86a935bf0c8ed6fb37f80441509c64328788c8',
  )
    .update(raw)
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=/g, '')
  assert.equal(headers['X-Signature'], expected)
  assert.equal(headers['X-Timestamp'], '1700000000')
  assert.equal(headers['X-Nonce'], 'fixed-nonce')
  // 署名ヘルパー自体が期待通り動くことも確認
  assert.equal(
    await generateSignature(raw, '4f0465bfea7761a510dda451ff86a935bf0c8ed6fb37f80441509c64328788c8'),
    expected,
  )
})

test('署名: パラメータ有りと無しで署名が変わる', async () => {
  const withParams = await getSignedHeaders('GET', '/api/v1/agent/scenario/all', { pageNum: '0' }, { timestamp: '1', nonce: 'n' })
  const without = await getSignedHeaders('GET', '/api/v1/agent/scenario/all', {}, { timestamp: '1', nonce: 'n' })
  assert.notEqual(withParams['X-Signature'], without['X-Signature'])
})

// ---------- M1 エージェント一覧 ----------

test('M1: listAgents が匿名で一覧を返し、greeting/quickQuestions が入る', async () => {
  const user = await User.create()
  const page = await user.listAgents({ pageNum: 0, pageSize: 20 })
  assert.equal(page.totalElements, 1)
  const agent = page.content[0]!
  assert.equal(agent.id, '685b7354b3f6225670d83252')
  assert.equal(agent.name, 'Dating Advisor')
  assert.equal(agent.displayNames?.ja, '恋愛アドバイザー')
  assert.equal(agent.greetingsMessage?.ja, 'こんにちは～')
  assert.deepEqual(agent.quickQuestionsMap?.ja, ['最近何か悩んでいることがありますか？'])
  // クエリ文字列がURLに入っていること（署名バグ修正の呼び出し側）
  const call = fetchCalls.find((c) => c.url.includes('/agent/scenario/all'))!
  assert.ok(call.url.includes('pageNum=0') && call.url.includes('pageSize=20'))
  assert.ok(call.headers['X-Signature'])
})

test('M1: listRakutenAgents / listAgentSections / getScenarioIds', async () => {
  const user = await User.create()
  const rak = await user.listRakutenAgents()
  assert.equal(rak.totalElements, 4)
  assert.equal(rak.content[0]!.rakuten, true)
  const sections = await user.listAgentSections()
  assert.equal(sections.totalElements, 4)
  const section = sections.content[0]!
  assert.equal(section.sectionId, '68f9f5d85960fe8ae0101f7a')
  assert.equal(section.scenarioAgents[0]!.scenarioAgentId, '685b7354b3f6225670d83252')
  const ids = await user.getScenarioIds()
  assert.equal(ids.DEFAULT_AGENT_ID, '6812e64f9dfaf301f7000001')
  assert.equal(ids.RAKUTEN_MUSIC_AGENT_ID, '6853abd9c2f9ad0fe7811b94')
})

test('M1: searchAgents は空contentでもエラーにしない（ライブ実測の挙動）', async () => {
  const user = await User.create()
  const page = await user.searchAgents('楽天')
  assert.equal(page.totalElements, 1)
  assert.deepEqual(page.content, [])
  await assert.rejects(user.searchAgents(''), (e: unknown) => e instanceof RakutenAIError)
})

test('M1: listFavorites は匿名で空', async () => {
  const user = await User.create()
  const page = await user.listFavorites()
  assert.equal(page.totalElements, 0)
  assert.deepEqual(page.content, [])
})

test('履歴: listThreads は匿名で空ページを返す', async () => {
  const user = await User.create()
  const page = await user.listThreads({ pageSize: 5, pageNum: 0 })
  assert.equal(page.totalElements, 0)
  assert.deepEqual(page.content, [])
})

// ---------- ログイン ----------

