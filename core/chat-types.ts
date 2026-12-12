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
                      // ライブテスト (2026-12-12, audit2c D2b) で実測:
                      // annotationData.annotations[] は {url, title, startIndex,
                      // endIndex, type, snippet, iconUrl, defaultIconUrl, domainName}。
                      // startIndex/endIndexは実測では常に-1 (本文中の出典位置は入らない)。
                      contentType: 'ANNOTATION'
                      annotationData?: {
                        annotations?: Array<{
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
                        }>
                      }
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
              en: string
              [key: string]: string
            }
            scenarioAgentDescription: string
            scenarioAgentDisplayDescriptions: {
              en: string
              zh: string
              ja: string
            }
            scenarioAgentIcon: string
            scenarioAgentCreatedBy: string
            title: string
            pin: boolean
            lastOperationTime: number
            createdAt: number
            updatedAt: number
            allowedInputTypes: Array<'TEXT_INPUT' | 'IMAGE_INPUT' | 'VOICE_INPUT'>
            quickQuestionsMap: {
              ko: unknown[]
              ja: unknown[]
              en: unknown[]
              zh: unknown[]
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
