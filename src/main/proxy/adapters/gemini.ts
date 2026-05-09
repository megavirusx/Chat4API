import axios, { AxiosResponse } from 'axios'
import { Account, Provider } from '../../store/types'
import { PassThrough } from 'stream'
import { createBaseChunk } from '../utils/streamToolHandler'

interface GeminiMessage {
  role: 'user' | 'model'
  parts: { text: string }[]
}

interface GeminiChatRequest {
  contents: GeminiMessage[]
  safetySettings?: any[]
  generationConfig?: {
    temperature?: number
    topP?: number
    maxOutputTokens?: number
  }
}

interface GeminiChatResponse {
  candidates?: Array<{
    content?: {
      parts?: Array<{ text?: string }>
      role?: string
    }
    finishReason?: string
    index?: number
  }>
  promptFeedback?: {
    blockReason?: string
    safetyRatings?: any[]
  }
  error?: {
    code?: number
    message?: string
    status?: string
  }
}

export class GeminiAdapter {
  private provider: Provider
  private account: Account
  private apiKey: string

  constructor(provider: Provider, account: Account) {
    this.provider = provider
    this.account = account
    // Support both OAuth token (accessToken) and raw API key (apiKey)
    this.apiKey = account.credentials.accessToken || account.credentials.apiKey || ''
  }

  // Helper to check if token is OAuth token (Bearer format) vs API key
  private isOAuthToken(token: string): boolean {
    return token.startsWith('ya29.') || token.startsWith('eyJ')
  }

  // Helper to transform OpenAI messages to Gemini format
  private transformMessages(messages: any[]): GeminiMessage[] {
    return messages.map(msg => ({
      role: msg.role === 'assistant' ? 'model' : 'user',
      parts: [{ text: msg.content }],
    }))
  }

  async chatCompletion(request: any): Promise<{ response: AxiosResponse }> {
    if (!this.apiKey) {
      throw new Error('Gemini API Key not configured')
    }

    const model = request.model || 'gemini-2.0-flash'
    const url = `${this.provider.apiEndpoint}/v1beta/models/${model}:generateContent`

    const requestBody: GeminiChatRequest = {
      contents: this.transformMessages(request.messages),
    }

    // Add generation config if parameters provided
    if (request.temperature !== undefined || request.max_tokens !== undefined) {
      requestBody.generationConfig = {}
      if (request.temperature !== undefined) {
        requestBody.generationConfig.temperature = request.temperature
      }
      if (request.max_tokens !== undefined) {
        requestBody.generationConfig.maxOutputTokens = request.max_tokens
      }
    }

    // Determine auth method: OAuth token (Bearer) or API key (x-goog-api-key)
    // OAuth tokens from manual login use ya29.* or eyJ* patterns, API keys are simpler
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(this.isOAuthToken(this.apiKey)
        ? { 'Authorization': `Bearer ${this.apiKey}` }  // OAuth token (from manual login)
        : { 'x-goog-api-key': this.apiKey }              // API key (raw API key from aistudio.google.com)
      ),
    }

    // Determine if streaming
    const isStreaming = request.stream === true
    if (isStreaming) {
      requestBody.generationConfig = requestBody.generationConfig || {}
      // For streaming, use streaming endpoint
      const streamUrl = `${url}?alt=sse`

      const response = await axios.post(streamUrl, requestBody, {
        headers,
        responseType: 'stream',
        validateStatus: () => true,
      })

      return { response }
    }

    // Non-streaming request
    const response = await axios.post(url, requestBody, {
      headers,
      validateStatus: () => true,
    })

    // Transform Gemini response to OpenAI format
    if (response.status === 200) {
      const geminiData = response.data as GeminiChatResponse
      const candidate = geminiData.candidates?.[0]
      const content = candidate?.content?.parts?.[0]?.text || ''

      response.data = {
        id: `chatcmpl-${Date.now()}`,
        object: 'chat.completion',
        created: Math.floor(Date.now() / 1000),
        model: model,
        choices: [{
          index: 0,
          message: {
            role: 'assistant',
            content: content,
          },
          finish_reason: candidate?.finishReason === 'STOP' ? 'stop' : 'stop',
        }],
        usage: {
          prompt_tokens: 0,
          completion_tokens: 0,
          total_tokens: 0,
        },
      }
    }

    return { response }
  }

  static isGeminiProvider(provider: Provider): boolean {
    return provider.id === 'gemini'
  }
}

export class GeminiStreamHandler {
  private model: string
  private created: number

  constructor(model: string) {
    this.model = model
    this.created = Math.floor(Date.now() / 1000)
  }

  async handleStream(stream: any): Promise<PassThrough> {
    const transStream = new PassThrough()
    let buffer = ''

    stream.on('data', (chunk: Buffer) => {
      buffer += chunk.toString('utf-8')

      // Process complete lines (SSE format)
      const lines = buffer.split('\n')
      buffer = lines.pop() || '' // Keep incomplete line in buffer

      for (const line of lines) {
        if (line.startsWith('data: ')) {
          const dataStr = line.substring(6).trim()

          if (dataStr === '[DONE]') {
            transStream.write(`data: ${JSON.stringify({
              id: this.model,
              object: 'chat.completion.chunk',
              created: this.created,
              model: this.model,
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            })}\n\n`)
            continue
          }

          if (dataStr) {
            try {
              const data = JSON.parse(dataStr) as GeminiChatResponse

              // Handle errors in stream
              if (data.error) {
                const errorMsg = `Error: ${data.error.message || 'Unknown error'}`
                transStream.write(`data: ${JSON.stringify({
                  id: this.model,
                  object: 'chat.completion.chunk',
                  created: this.created,
                  model: this.model,
                  choices: [{ index: 0, delta: { content: errorMsg }, finish_reason: null }],
                })}\n\n`)
                continue
              }

              // Extract text from delta candidates
              const candidate = data.candidates?.[0]
              const textContent = candidate?.content?.parts?.[0]?.text || ''

              if (textContent) {
                transStream.write(`data: ${JSON.stringify({
                  id: this.model,
                  object: 'chat.completion.chunk',
                  created: this.created,
                  model: this.model,
                  choices: [{ index: 0, delta: { content: textContent }, finish_reason: null }],
                })}\n\n`)
              }

              // Handle finish reason
              if (candidate?.finishReason) {
                transStream.write(`data: ${JSON.stringify({
                  id: this.model,
                  object: 'chat.completion.chunk',
                  created: this.created,
                  model: this.model,
                  choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
                })}\n\n`)
              }
            } catch (e) {
              console.error('[Gemini] Stream parse error:', e)
            }
          }
        }
      }
    })

    stream.once('error', (err: Error) => {
      console.error('[Gemini] Stream error:', err.message)
      if (!transStream.closed) {
        transStream.end(`data: [DONE]\n\n`)
      }
    })

    stream.once('close', () => {
      console.log('[Gemini] Stream closed')
      if (!transStream.closed) {
        transStream.end(`data: [DONE]\n\n`)
      }
    })

    return transStream
  }

  async handleNonStream(stream: any): Promise<any> {
    return new Promise((resolve, reject) => {
      let buffer = ''

      stream.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf-8')
      })

      stream.on('end', () => {
        try {
          // Parse SSE format
          const lines = buffer.split('\n')
          let lastData: GeminiChatResponse | null = null

          for (const line of lines) {
            if (line.startsWith('data: ')) {
              const dataStr = line.substring(6).trim()
              if (dataStr && dataStr !== '[DONE]') {
                lastData = JSON.parse(dataStr) as GeminiChatResponse
              }
            }
          }

          // Transform final response to OpenAI format
          const candidate = lastData?.candidates?.[0]
          const content = candidate?.content?.parts?.[0]?.text || ''

          resolve({
            id: `chatcmpl-${Date.now()}`,
            object: 'chat.completion',
            created: this.created,
            model: this.model,
            choices: [{
              index: 0,
              message: {
                role: 'assistant',
                content: content,
              },
              finish_reason: 'stop',
            }],
            usage: {
              prompt_tokens: 0,
              completion_tokens: 0,
              total_tokens: 0,
            },
          })
        } catch (error) {
          reject(error)
        }
      })

      stream.on('error', reject)
    })
  }
}
