import type {
  LanguageModelV2CallOptions,
  LanguageModelV2CallWarning,
  LanguageModelV2DataContent,
  LanguageModelV2,
  LanguageModelV2FinishReason,
  LanguageModelV2StreamPart,
  LanguageModelV2Usage,
} from '@ai-sdk/provider'
import {
  RakutenAIError,
  type SendMessageOptions,
  type Thread,
  User,
  type UploadedFile,
} from './chat.ts'

export type RakutenAIModelId = 'ai-read' | 'deep-think' | 'normal'

export interface RakutenAIProviderOptions {
  user?: User
  thread?: Thread
  /**
   * 複数メッセージのプロンプトの扱い。
   * - 'flatten' (default): 履歴を1通のテキスト+ファイル列に平坦化して送る。
   *   threadを使い回している場合、サーバー側履歴と重複する可能性がある。
   * - 'last-user-only': 最後のuserメッセージだけ送る（thread使い回し向け）
   * - 'error': 複数メッセージをエラーにする
   */
  history?: 'flatten' | 'last-user-only' | 'error'
  /** URL/base64ファイルの上限バイト数。default: 20MiB */
  maxFileBytes?: number
  language?: string
  countryCode?: string
  city?: string
  timezoneString?: string
  explicitSearch?: string
}

const MODES = {
  normal: 'USER_INPUT',
  'ai-read': 'AI_READ',
  'deep-think': 'DEEP_THINK',
} as const satisfies Record<RakutenAIModelId, SendMessageOptions['mode']>

type Content = SendMessageOptions['contents'][number]

function collectWarnings(options: LanguageModelV2CallOptions): LanguageModelV2CallWarning[] {
  const warnings: LanguageModelV2CallWarning[] = []
  const unsupported = [
    'maxOutputTokens',
    'temperature',
    'stopSequences',
    'topP',
    'topK',
    'presencePenalty',
    'frequencyPenalty',
    'seed',
    'headers',
  ] as const
  for (const setting of unsupported) {
    if (options[setting] !== undefined) {
      warnings.push({
        type: 'unsupported-setting',
        setting,
        details: 'Rakuten AI does not expose this parameter; it is ignored.',
      })
    }
  }
  if (options.responseFormat?.type === 'json') {
    warnings.push({
      type: 'unsupported-setting',
      setting: 'responseFormat',
      details: 'JSON response format is not supported; plain text is returned.',
    })
  }
  for (const tool of options.tools ?? []) {
    warnings.push({
      type: 'unsupported-tool',
      tool,
      details: 'Rakuten AI does not support client-side tool calling; the tool is ignored.',
    })
  }
  if (options.toolChoice && options.toolChoice.type !== 'auto') {
    warnings.push({
      type: 'unsupported-setting',
      setting: 'toolChoice',
      details: 'Tool choice is not supported.',
    })
  }
  return warnings
}

function decodeBase64(data: string, maxBytes: number): Uint8Array {
  const b64 = data.replace(/\s/g, '')
  let binary: string
  try {
    binary = atob(b64)
  } catch {
    throw new RakutenAIError('File data is not valid base64', { code: 'INVALID_ARGUMENT' })
  }
  if (binary.length > maxBytes) {
    throw new RakutenAIError(`File exceeds maxFileBytes (${maxBytes})`, {
      code: 'INVALID_ARGUMENT',
    })
  }
  const bytes = new Uint8Array(binary.length)
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i)
  return bytes
}

export const rakutenAI = (modelId: RakutenAIModelId): LanguageModelV2 => {
  if (!(modelId in MODES)) {
    throw new RakutenAIError(`Unknown Rakuten AI model id: ${String(modelId)}`, {
      code: 'INVALID_ARGUMENT',
    })
  }
  const cachedUploads = new WeakMap<
    Exclude<LanguageModelV2DataContent, string>,
    UploadedFile
  >()

  async function prepare(options: LanguageModelV2CallOptions) {
    const providerOptions = options.providerOptions?.rakutenai as
      | RakutenAIProviderOptions
      | undefined
    const warnings = collectWarnings(options)
    if (
      options.toolChoice &&
      (options.toolChoice.type === 'required' || options.toolChoice.type === 'tool')
    ) {
      throw new RakutenAIError(
        'Rakuten AI does not support tool calling, but toolChoice requires a tool call',
        { code: 'UNSUPPORTED' },
      )
    }
    if (!options.prompt.length) {
      throw new RakutenAIError('Prompt is empty', { code: 'INVALID_ARGUMENT' })
    }
    const history = providerOptions?.history ?? 'flatten'
    if (history === 'error' && options.prompt.length !== 1) {
      throw new RakutenAIError(
        'RakutenAI only supports a single prompt message (providerOptions.history="error")',
        { code: 'UNSUPPORTED' },
      )
    }
    const maxFileBytes = providerOptions?.maxFileBytes ?? 20 * 1024 * 1024

    const ownThread = !providerOptions?.thread
    // threadが渡されている場合はUserを作らない（余計な匿名セッションを張らない）
    const thread =
      providerOptions?.thread ??
      (await (providerOptions?.user ?? (await User.create({ signal: options.abortSignal })))
        .createThread({ signal: options.abortSignal }))

    const uploadData = async (
      data: LanguageModelV2DataContent,
      mediaType: string,
      filename?: string,
    ): Promise<Content> => {
      if (typeof data !== 'string') {
        const cached = cachedUploads.get(data)
        if (cached) return { type: 'file', file: cached }
      }
      let bytes: Uint8Array
      let type = mediaType
      let name = filename ?? 'unknown'
      if (data instanceof URL) {
        if (data.protocol !== 'http:' && data.protocol !== 'https:') {
          throw new RakutenAIError(`Unsupported file URL protocol: ${data.protocol}`, {
            code: 'INVALID_ARGUMENT',
          })
        }
        const res = await fetch(data, { signal: options.abortSignal })
        if (!res.ok) {
          throw new RakutenAIError(`Failed to download file: HTTP ${res.status}`, {
            status: res.status,
          })
        }
        const buf = new Uint8Array(await res.arrayBuffer())
        if (buf.length > maxFileBytes) {
          throw new RakutenAIError(`File exceeds maxFileBytes (${maxFileBytes})`, {
            code: 'INVALID_ARGUMENT',
          })
        }
        bytes = buf
        if (!type || type.includes('*')) {
          type = res.headers.get('content-type')?.split(';')[0] ?? 'application/octet-stream'
        }
        if (!filename) {
          name = decodeURIComponent(data.pathname.split('/').pop() || 'download')
        }
      } else if (typeof data === 'string') {
        if (data.startsWith('data:')) {
          const comma = data.indexOf(',')
          if (comma < 0) {
            throw new RakutenAIError('Invalid data URL file', { code: 'INVALID_ARGUMENT' })
          }
          const meta = data.slice(5, comma)
          if (!type || type.includes('*')) type = meta.split(';')[0] || type
          bytes = meta.includes(';base64')
            ? decodeBase64(data.slice(comma + 1), maxFileBytes)
            : new TextEncoder().encode(decodeURIComponent(data.slice(comma + 1)))
        } else {
          bytes = decodeBase64(data, maxFileBytes)
        }
      } else {
        bytes = data
        if (bytes.length > maxFileBytes) {
          throw new RakutenAIError(`File exceeds maxFileBytes (${maxFileBytes})`, {
            code: 'INVALID_ARGUMENT',
          })
        }
      }
      const upload = await thread.uploadFile({
        file: new File([bytes as BlobPart], name, { type }),
        isImage: type.startsWith('image/'),
        signal: options.abortSignal,
      })
      if (typeof data !== 'string') cachedUploads.set(data, upload)
      return { type: 'file', file: upload }
    }

    const messages =
      history === 'last-user-only'
        ? options.prompt.filter((m) => m.role === 'user').slice(-1)
        : options.prompt
    if (!messages.length || messages[messages.length - 1]?.role !== 'user') {
      throw new RakutenAIError('Prompt must end with a user message', {
        code: 'INVALID_ARGUMENT',
      })
    }
    if (options.prompt.length > 1 && history === 'flatten') {
      warnings.push({
        type: 'other',
        message:
          'Conversation history was flattened into a single message. ' +
          'If you reuse a thread, history may be duplicated server-side; ' +
          'use providerOptions.history="last-user-only" in that case.',
      })
    }

    const contents: Content[] = []
    const pushText = (text: string) => {
      if (text) contents.push({ type: 'text', text })
    }
    for (const message of messages) {
      const single = messages.length === 1
      if (message.role === 'system') {
        pushText(single ? message.content : `[system]\n${message.content}`)
        continue
      }
      const label = single ? '' : `[${message.role}]\n`
      let labelled = false
      for (const part of message.content) {
        if (part.type === 'text' || part.type === 'reasoning') {
          pushText((labelled ? '' : label) + part.text)
          labelled = true
        } else if (part.type === 'file') {
          if (label && !labelled) pushText(label.trimEnd())
          labelled = true
          contents.push(await uploadData(part.data, part.mediaType, part.filename))
        } else if (part.type === 'tool-call') {
          pushText(
            `${labelled ? '' : label}[tool-call ${part.toolName}] ${JSON.stringify(part.input)}`,
          )
          labelled = true
        } else if (part.type === 'tool-result') {
          const out =
            part.output.type === 'text' || part.output.type === 'error-text'
              ? part.output.value
              : JSON.stringify(part.output.value)
          pushText(`${labelled ? '' : label}[tool-result ${part.toolName}] ${out}`)
          labelled = true
        }
      }
    }
    if (!contents.length) {
      throw new RakutenAIError('Prompt has no usable content', { code: 'INVALID_ARGUMENT' })
    }
    return { providerOptions, warnings, thread, ownThread, contents }
  }

  const model: LanguageModelV2 = {
    provider: 'rakutenai',
    modelId,
    specificationVersion: 'v2',
    supportedUrls: {},
    async doGenerate(options) {
      const { stream } = await model.doStream(options)
      let text = ''
      let reasoning = ''
      let finishReason: LanguageModelV2FinishReason = 'stop'
      let usage: LanguageModelV2Usage = {
        inputTokens: undefined,
        outputTokens: undefined,
        totalTokens: undefined,
      }
      let warnings: LanguageModelV2CallWarning[] = []
      for await (const part of stream as AsyncIterable<LanguageModelV2StreamPart>) {
        if (part.type === 'stream-start') warnings = part.warnings
        else if (part.type === 'text-delta') text += part.delta
        else if (part.type === 'reasoning-delta') reasoning += part.delta
        else if (part.type === 'finish') {
          finishReason = part.finishReason
          usage = part.usage
        } else if (part.type === 'error') {
          throw part.error instanceof Error ? part.error : new Error(String(part.error))
        }
      }
      return {
        content: [
          ...(reasoning ? [{ type: 'reasoning' as const, text: reasoning }] : []),
          ...(text ? [{ type: 'text' as const, text }] : []),
        ],
        finishReason,
        usage,
        warnings,
      }
    },
    async doStream(options) {
      const { providerOptions, warnings, thread, ownThread, contents } =
        await prepare(options)
      const abort = new AbortController()
      const onAbort = () => abort.abort(options.abortSignal?.reason)
      if (options.abortSignal?.aborted) abort.abort(options.abortSignal.reason)
      else options.abortSignal?.addEventListener('abort', onAbort, { once: true })

      const response = thread.sendMessage({
        mode: MODES[modelId],
        contents,
        signal: abort.signal,
        language: providerOptions?.language,
        countryCode: providerOptions?.countryCode,
        city: providerOptions?.city,
        timezoneString: providerOptions?.timezoneString,
        explicitSearch: providerOptions?.explicitSearch,
      })

      let usage: LanguageModelV2Usage = {
        inputTokens: undefined,
        outputTokens: undefined,
        totalTokens: undefined,
        cachedInputTokens: undefined,
      }
      return {
        stream: new ReadableStream<LanguageModelV2StreamPart>({
          async start(controller) {
            let isTextStarted = false
            let isReasoningStarted = false
            let isFinished = false
            const endReasoning = () => {
              if (isReasoningStarted) {
                controller.enqueue({ type: 'reasoning-end', id: 'reasoning-0' })
                isReasoningStarted = false
              }
            }
            const finish = (finishReason: LanguageModelV2FinishReason) => {
              if (isFinished) return
              isFinished = true
              endReasoning()
              if (isTextStarted) {
                controller.enqueue({ type: 'text-end', id: 'text-0' })
                isTextStarted = false
              }
              controller.enqueue({ type: 'finish', finishReason, usage })
            }
            controller.enqueue({ type: 'stream-start', warnings })
            try {
              for await (const chunk of response) {
                if (options.includeRawChunks) {
                  controller.enqueue({ type: 'raw', rawValue: chunk })
                }
                if (chunk.type === 'reasoning-start') {
                  if (!isReasoningStarted) {
                    controller.enqueue({ type: 'reasoning-start', id: 'reasoning-0' })
                    isReasoningStarted = true
                  }
                } else if (chunk.type === 'reasoning-delta') {
                  if (!isReasoningStarted) {
                    controller.enqueue({ type: 'reasoning-start', id: 'reasoning-0' })
                    isReasoningStarted = true
                  }
                  controller.enqueue({
                    type: 'reasoning-delta',
                    delta: chunk.text,
                    id: 'reasoning-0',
                  })
                } else if (chunk.type === 'text-delta') {
                  endReasoning()
                  if (!isTextStarted) {
                    controller.enqueue({ type: 'text-start', id: 'text-0' })
                    isTextStarted = true
                  }
                  controller.enqueue({ type: 'text-delta', delta: chunk.text, id: 'text-0' })
                } else if (chunk.type === 'usage') {
                  usage = {
                    inputTokens: chunk.usage.inputTokens,
                    outputTokens: chunk.usage.outputTokens,
                    totalTokens: chunk.usage.inputTokens + chunk.usage.outputTokens,
                    cachedInputTokens: chunk.usage.cachedInputTokens,
                  }
                } else if (chunk.type === 'error') {
                  controller.enqueue({
                    type: 'error',
                    error: new RakutenAIError(chunk.message, { code: chunk.code }),
                  })
                  finish('error')
                  break
                } else if (chunk.type === 'done') {
                  controller.enqueue({
                    type: 'response-metadata',
                    id: chunk.messageIds[chunk.messageIds.length - 1],
                    modelId,
                    timestamp: new Date(),
                  })
                  finish(chunk.chatLimitExceeded ? 'length' : 'stop')
                }
                // ack / event / notification / tool-call / image / annotation /
                // followup-filters / agent-step / next-suggestion / unknown はAI SDK層では表面化しない
                // （画像生成結果はURLのみで、file part化には再ダウンロードが要るため）
              }
              // DONEが来ずにストリームが終わってもfinishを保証する
              finish('stop')
              controller.close()
            } catch (err) {
              controller.error(err)
            } finally {
              options.abortSignal?.removeEventListener('abort', onAbort)
              // 呼び出し側が渡したthreadは閉じない
              if (ownThread) thread.close()
            }
          },
          async cancel(reason) {
            abort.abort(reason)
            if (ownThread) thread.close()
          },
        }),
      }
    },
  }
  return model
}
