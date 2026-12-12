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

`sendMessage` がyieldするchunkの種類: `ack` / `text-delta` / `event` / `reasoning-start` /
`reasoning-delta` / `tool-call` / `tool-call-detail` / `image-thumbnail` / `image` /
`annotation` / `followup-filters` / `agent-step` / `unknown` / `usage` /
`notification` / `error` / `disconnected` / `done`

ファイル・画像の添付:

```ts
const file = await thread.uploadFile({ file: new File(['hello'], 'hello.txt') })
for await (const chunk of thread.sendMessage({
  mode: 'USER_INPUT',
  contents: [
    { type: 'text', text: 'このファイルを読んで' },
    { type: 'file', file },
  ],
})) { /* ... */ }
```

Vercel AI SDK のプロバイダとしても使える（`streamText` / `generateText` 両対応）:

```ts
import { rakutenAI } from '@evex/rakutenai'
import { streamText } from 'ai'

const result = streamText({ model: rakutenAI('normal'), prompt: 'こんにちは！' })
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
  responseTimeoutMs: 120_000, // 無受信タイムアウト（既定は無効）
})) { /* ... */ }
await thread.deleteMessages(messageIds)
const share = await thread.createShare(messageIds)
const forked = await Thread.fromShared(share.shareId, user)
```

注意:
- 生成の途中キャンセル（break/abort）はソケットを閉じて再接続する。
  サーバー側の生成停止APIは未確認のため、停止は保証されない。
- AI SDK層は複数メッセージ履歴を1通に平坦化して送る（thread使い回し時は
  `providerOptions: { rakutenai: { thread, history: 'last-user-only' } }` 推奨）。
  temperature等の未対応パラメータとtoolsは warnings で返る。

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
