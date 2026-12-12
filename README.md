# rakutenai

Rakuten AI (https://ai.rakuten.co.jp) の非公式クライアントライブラリ。

install

```
pnpm i jsr:@evex/rakutenai
```

## usage

```ts
import { User } from '@evex/rakutenai'

const user = await User.create() // 匿名セッション
const thread = await user.createThread()

for await (const chunk of thread.sendMessage({
  mode: 'USER_INPUT', // 'USER_INPUT' | 'DEEP_THINK' | 'AI_READ'
  contents: [{ type: 'text', text: 'こんにちは！' }],
})) {
  if (chunk.type === 'text-delta') process.stdout.write(chunk.text)
}

console.log(thread.usage) // トークン使用量の累計
thread.close()
```

注意: サーバーは現在トークン使用量を送ってこないため (2026-12-12のライブ確認では
全13回以上の生成で `RESPONSE_METRICS` が0回)、`thread.usage` は常に0、`lastUsage`
は常に `null` のままになる。`usage` chunkも流れてこない。将来サーバーが送るように
なればこの実装がそのまま拾うが、課金・使用量表示には当てにしないこと (#22)。

`sendMessage` がyieldするchunkの種類: `ack` / `text-delta` / `event` / `reasoning-start` /
`reasoning-delta` / `tool-call` / `tool-call-detail` / `image-thumbnail` / `image` /
`annotation` / `followup-filters` / `next-suggestion` / `agent-step` / `unknown` / `usage` /
`notification` / `error` / `disconnected` / `done`

エージェント一覧 (M1):

```ts
const agents = await user.listAgents({ pageNum: 0, pageSize: 20 }) // 全14件
const rakuten = await user.listRakutenAgents() // 楽天系4件
const sections = await user.listAgentSections() // All / Rakuten / Learning / Entertainment
const ids = await user.getScenarioIds() // DEFAULT_AGENT_ID 等16件
const found = await user.searchAgents('楽天')
const favs = await user.listFavorites() // 匿名は空
// 各エージェントに greetingsMessage / quickQuestionsMap / displayNames が入る
const thread = await user.createThread({ scenarioAgentId: ids.RAKUTEN_TRAVEL_AGENT_ID })
```

スレッド一覧（サーバー保存分。匿名は空）:

```ts
const threads = await user.listThreads({ pageSize: 20, pageNum: 0 })
```

WebSocketは切断時に指数バックオフで自動再接続し、ACK前のメッセージは
再接続後に1回だけ送り直す。トークン失効時は自動リフレッシュ
（失敗時は匿名トークン再取得）してリトライする。

オプション例:

```ts
const user = await User.create({ timeoutMs: 10_000 }) // RESTタイムアウト/fetch差し替え可
for await (const chunk of thread.sendMessage({
  mode: 'DEEP_THINK',
  contents: [{ type: 'text', text: '考えて' }],
  language: 'ja', city: 'Nerima', timezoneString: 'Asia/Tokyo', // 既定値
  signal: AbortSignal.timeout(60_000), // キャンセル可
  responseTimeoutMs: 120_000, // 無受信タイムアウト（スレッド既定も120秒、0で無効）
})) { /* ... */ }
await thread.deleteMessages(messageIds)
const share = await thread.createShare(messageIds)
const forked = await Thread.fromShared(share.shareId, user)
```

スレッドのメタデータ (M17):

```ts
console.log(thread.agentName) // '楽天AI'
console.log(thread.greeting) // 新規スレッド時の挨拶文
console.log(thread.quickQuestions) // ['...']
console.log(thread.allowedInputTypes) // ['TEXT_INPUT', 'IMAGE_INPUT']
console.log(thread.data) // スレッド作成時に返った ThreadData 全体
```

再試行 (M10):

```ts
for await (const chunk of thread.retry()) { /* 直近ターンを retry:true で再送し、再生成する */ }
```

注意: `retry()` は直近ターンを同じ messageId で `retry:true` 再送する。新規messageIdだとサーバーが `INTERNAL_ERROR` で拒否する（2026-12-12 ライブ検証で3回再現）。修正後のライブ検証では retry するたびに異なる新規生成が返った。

停止 (M13):

```ts
thread.stop() // 進行中の生成を止める（クライアント側。サーバー側の停止APIは未確認）
```

注意: `stop()` は進行中のターンをabortしてソケットを閉じる従来の経路で、サーバーが生成を止めたかは保証されない。ライブ検証では生成開始3秒後の `stop()` で即 `AbortError` になり、その後同じスレッドで送信できた。

注意:
- 生成の途中キャンセル（break/abort）はソケットを閉じて再接続する。
  サーバー側の生成停止APIは未確認のため、停止は保証されない。
- 匿名セッションでは画像生成はサーバー側で拒否される (2026-12-12のライブ確認:
  「猫のイラストを生成して」に対し「Rakuten IDでサインインすると画像を生成できます」と
  テキストで返答され、`OUTPUT_IMAGE` は届かない)。`image` / `image-thumbnail` chunkは
  ログイン後の利用を想定したもので、現状このライブラリにRakuten IDログイン機能は無い (#23)。
- 生成中にWebSocketが切断されてもサーバーは生成を再開しないため、既定120秒の
  無受信タイムアウト (`ThreadOptions.responseTimeoutMs`、0で無効) でターンを打ち切る。
  タイムアウト後は同じスレッドで次の送信ができる (#12)。
- AI SDK層は複数メッセージ履歴を1通に平坦化して送る（thread使い回し時は
  `providerOptions: { rakutenai: { thread, history: 'last-user-only' } }` 推奨）。
  temperature等の未対応パラメータとtoolsは warnings で返る。

> このライブラリは匿名がデフォルトです。楽天IDログインについては試験的な実装があり、
> マージするかどうかはメンテナーの判断に任せています。詳しくは issue
> 「楽天IDログインについて (試験的実装あり・要相談)」を参照してください。

## development

```
pnpm test       # ユニットテスト (node:test, スタブWS/fetch)
pnpm typecheck
pnpm example    # 実APIへのスモークテスト
```

## resources

### Python port

https://github.com/bukatuyametai/rakutenai_py

### Rust port?

https://github.com/cjsfan/rakutenai.rs
