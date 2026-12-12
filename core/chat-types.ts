export type ChatResponseStream = {
  webSocket:
    | {
        type: 'ACK'
        metadata: {
          traceId: string
          timestamp: number
        }
        payload:
          | {
              action: 'MESSAGE_RECEIVED_ACK'
              data: {
                reqMessageId: string
                threadId: string
              }
            }
          | {
              action: 'USER_INPUT_ACK'
              data: {
                id: string
                deviceId: string
                deviceOffset: number
                threadId: string
                action: 'ADD'
                messageIds: string[]
                createAt: number
                updateAt: number
                sequence: number
              }
            }
      }
    | {
        type: 'CONVERSATION'
        metadata: {
          messageId: string
          traceId: string
          timestamp: number
        }
        payload: {
          action: 'AI_ANSWER' | 'EVENT'
          data:
            | {
                chatResponseType: 'AI_ANSWER' | 'EVENT'
                chatResponseStatus: 'APPEND' | 'TOOL_CALL'
                threadId: string
                messageId: string
                reqMessageId: string
                language: string
                contents?: (
                  | {
                      contentType: 'TEXT' | 'SUMMARY_TEXT'
                      textData: {
                        text: string
                      }
                    }
                  | {
                      // #1: 形状未確定のため生データを許容する
                      contentType: 'ANNOTATION'
                      annotationData?: Record<string, unknown>
                      [key: string]: unknown
                    }
                  | {
                      // #21
                      contentType: 'FOLLOWUP_FILTERS'
                      followupFiltersData: { filters: string[] }
                    }
                  | {
                      // ライブテスト (2026-12-12) で実測: フォローアップ提案
                      contentType: 'NEXT_SUGGESTION'
                      nextSuggestionData: { followups: string[] }
                    }
                  | {
                      // #24/#25
                      contentType: 'AGENT_STEP'
                      agentStepData: {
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
                    }
                  | {
                      contentType: 'OUTPUT_IMAGE'
                      outputImageData: {
                        imageGens: {
                          thumbnail: string
                          preview?: string
                          index: number
                          total: number
                          width: number
                          height: number
                        }[]
                      }
                    }
                  | {
                      contentType: 'RESPONSE_METRICS'
                      responseMetricsData: {
                        metrics: {
                          ttft: { llmMs: number; serverMs: number }
                          totalResponseTime: { llmMs: number; serverMs: number }
                        }
                        usage: {
                          inputTokens: number
                          outputTokens: number
                          cachedInputTokens?: number
                        }
                      }
                    }
                )[]
                trace: {
                  id: string
                }
                chatLimitExceeded: boolean
                retry: boolean
                isStopped: boolean
                timestamp: number
              }
            | {
                chatResponseType: 'AI_ANSWER'
                chatResponseStatus: 'APPEND'
                threadId: string
                messageId: string
                reqMessageId: string
                language: string
                contents: {
                  contentType: 'OUTPUT_IMAGE'
                  outputImageData: {
                    imageGens: { // 配列だけど生成は1回1枚? 複数の画像があっても区別不可
                      thumbnail: string // 生成中のプレビューのURL
                      preview?: string // 生成完了した画像のURL
                      index: number // 0から始まる
                      total: number // indexの最大+1 === total
                      width: number
                      height: number
                    }[]
                    // NOTE: APIサーバーは何故か画像を application/octect-stream で返す
                  }
                }[]
                trace: {
                  id: string
                }
                chatLimitExceeded: boolean
                retry: boolean
                isStopped: boolean
                timestamp: number
              }
            | {
                chatResponseType: 'AI_ANSWER'
                chatResponseStatus: 'DONE'
                threadId: string
                messageId: string
                reqMessageId: string
                language: string
                trace: {
                  id: string
                  url: string
                }
                chatLimitExceeded: boolean
                retry: boolean
                isStopped: boolean
                timestamp: number
              }
            | {
                chatResponseType: 'EVENT'
                chatResponseStatus: 'APPEND'
                threadId: string
                messageId: string
                reqMessageId: string
                language: string
                trace: { id: string }
                progressEvent: {
                  name: 'web-search.start' | ({} & string)
                  description: string
                  groupId: 'web-search' | ({} & string)
                }
                chatLimitExceeded: boolean
                retry: boolean
                isStopped: boolean
                timestamp: number
              }
        }
      }
    | {
        type: 'NOTIFICATION'
        payload: {
          action: 'THREAD_DATA'
          data: {
            id: string
            scenarioAgentId: string
            scenarioAgentName: {
              en: 'Rakuten AI'
            }
            scenarioAgentDescription: string
            scenarioAgentDisplayDescriptions: {
              en: string
              zh: string
              ja: string
            }
            scenarioAgentIcon: string
            scenarioAgentCreatedBy: 'Official'
            title: 'Chat with Rakuten AI'
            pin: false
            lastOperationTime: number
            createdAt: number
            updatedAt: number
            allowedInputTypes: ['TEXT_INPUT', 'IMAGE_INPUT', 'VOICE_INPUT']
            quickQuestionsMap: {
              ko: []
              ja: []
              en: []
              zh: []
            }
            threadMode: 'USER_INPUT'
          }
        }
      }
  | {
      type: 'ERROR',
      metadata: {
        messageId: string
        traceId: string
        timestamp: number
      },
      error: {
        code: string // like number
        message: string
        trace: {
          id: string
          url: string // https://console.cloud.google.com/traces/explorer
        },
        threadId: string
      }
    }
}

export type ChatRequestMessage = {
  message: {
    type: 'CONVERSATION'
    payload: {
      action: 'USER_INPUT' | 'DEEP_THINK' | 'AI_READ'
      data: {
        chatRequestType: 'USER_INPUT' | 'DEEP_THINK' | 'AI_READ'
        role: 'user'
        userId: string
        threadId: string
        messageId: string
        language: string
        platform: 'WEB'
        timestamp: number
        contents: (
          | { contentType: 'TEXT'; textData: { text: string } }
          | {
              contentType: 'INPUT_FILE'
              inputFileData: {
                src: string
                resourceId: string
                name: string
              }
            }
          | {
              contentType: 'INPUT_IMAGE'
              inputImageData: {
                src: string
                resourceId: string
              }
          }
        )[]
        retry: boolean
        debug: false
        timezoneString: string
        countryCode: string
        city: string
        explicitSearch: string
      }
    }
    metadata: {
      messageId: string
      timestamp: number
    }
  }
}
