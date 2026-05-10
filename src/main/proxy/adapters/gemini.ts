import axios, { AxiosResponse } from 'axios'
import { Account, Provider } from '../../store/types'
import { PassThrough } from 'stream'
import { createBaseChunk } from '../utils/streamToolHandler'
import { oauthManager } from '../../oauth/manager'
import { storeManager } from '../../store/store'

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
  private refreshToken: string
  private expiresAt: number

  constructor(provider: Provider, account: Account) {
    this.provider = provider
    this.account = account
    // Support OAuth token (accessToken/access_token) and raw API key (apiKey)
    this.apiKey = account.credentials.accessToken || account.credentials.access_token || account.credentials.apiKey || ''
    this.refreshToken = account.credentials.refresh_token || ''
    this.expiresAt = parseInt(account.credentials.obtained_at || '0', 10) + (parseInt(account.credentials.expires_in || '3600', 10) * 1000)
    console.log('[Gemini ctor] account.id=%s, credKeys=%o, hasRefresh=%s, obtainedAt=%s, expiresIn=%s',
      account.id,
      Object.keys(account.credentials),
      this.refreshToken ? `yes(${this.refreshToken.length}ch)` : 'NO',
      account.credentials.obtained_at,
      account.credentials.expires_in)
  }

  // Helper to check if token is OAuth token (Bearer format) vs API key
  private isOAuthToken(token: string): boolean {
    return token.startsWith('ya29.') || token.startsWith('eyJ')
  }

  // Refresh 5 minutes before actual expiry to avoid race conditions
  private static readonly REFRESH_SKEW_MS = 5 * 60 * 1000

  // Helper to ensure token is valid (refresh if expired or near expiry)
  private async ensureValidToken(forceRefresh = false): Promise<void> {
    const now = Date.now()
    const expiresInMs = this.expiresAt - now
    const isNearExpiry = expiresInMs <= GeminiAdapter.REFRESH_SKEW_MS

    console.log('[Gemini] ensureValidToken:', {
      isOAuth: this.isOAuthToken(this.apiKey),
      expiresAt: this.expiresAt,
      expiresInSec: Math.floor(expiresInMs / 1000),
      isNearExpiry,
      forceRefresh,
    })

    if (!this.isOAuthToken(this.apiKey)) return
    if (!isNearExpiry && !forceRefresh) return

    if (!this.refreshToken) {
      throw new Error('Cannot refresh token: no refresh_token available')
    }

    try {
      const refreshResult = await oauthManager.refreshToken('gemini', 'gemini', {
        refresh_token: this.refreshToken,
      })

      if (!refreshResult || !refreshResult.value) {
        throw new Error('Token refresh failed: no new access_token received')
      }

      this.apiKey = refreshResult.value
      this.expiresAt = refreshResult.expiresAt || (now + 3600 * 1000)

      if (refreshResult.refreshToken) {
        this.refreshToken = refreshResult.refreshToken
        this.account.credentials.refresh_token = refreshResult.refreshToken
      }

      const obtainedAt = refreshResult.extra?.obtained_at || String(now)
      const expiresIn = Math.floor((this.expiresAt - now) / 1000)

      // FIX: persist refreshed credentials to disk so they survive app restart
      this.account.credentials.access_token = this.apiKey
      this.account.credentials.accessToken = this.apiKey
      this.account.credentials.obtained_at = obtainedAt
      this.account.credentials.expires_in = String(expiresIn)

      try {
        storeManager.updateAccount(this.account.id, {
          credentials: { ...this.account.credentials },
        })
        console.log('[Gemini] Token refreshed and persisted', { newExpiresAt: this.expiresAt })
      } catch (persistErr) {
        console.error('[Gemini] Token refreshed but persist failed:', persistErr)
      }
    } catch (error) {
      console.error('[Gemini] Token refresh failed:', error)
      throw new Error(`Token refresh failed: ${error instanceof Error ? error.message : String(error)}`)
    }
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

    // Ensure OAuth token is valid (refresh if expired)
    await this.ensureValidToken()

    const model = request.model || 'gemini-2.0-flash'

    // Use Vertex AI endpoint for OAuth tokens (ya29.xxx), AI Studio for API keys
    const usingOAuth = this.isOAuthToken(this.apiKey)
    const url = usingOAuth
      ? `https://us-central1-aiplatform.googleapis.com/v1/projects/openclaw-megavirusx/locations/us-central1/publishers/google/models/${model}:generateContent`
      : `${this.provider.apiEndpoint}/v1beta/models/${model}:generateContent`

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

    // Helper: rebuild auth headers after refresh
    const buildHeaders = (): Record<string, string> => ({
      'Content-Type': 'application/json',
      ...(this.isOAuthToken(this.apiKey)
        ? { 'Authorization': `Bearer ${this.apiKey}` }
        : { 'x-goog-api-key': this.apiKey }
      ),
    })

    // Determine if streaming
    const isStreaming = request.stream === true
    if (isStreaming) {
      requestBody.generationConfig = requestBody.generationConfig || {}
      const streamUrl = usingOAuth
        ? url.replace(':generateContent', ':streamGenerateContent')
        : `${url}?alt=sse`

      let response = await axios.post(streamUrl, requestBody, {
        headers,
        responseType: 'stream',
        validateStatus: () => true,
      })

      // FIX: auto-refresh and retry once on 401 (OAuth only)
      if (response.status === 401 && usingOAuth) {
        console.log('[Gemini] Stream 401 → forcing refresh and retry')
        await this.ensureValidToken(true)
        response = await axios.post(streamUrl, requestBody, {
          headers: buildHeaders(),
          responseType: 'stream',
          validateStatus: () => true,
        })
      }

      return { response }
    }

    // Non-streaming request
    let response = await axios.post(url, requestBody, {
      headers,
      validateStatus: () => true,
    })

    // FIX: auto-refresh and retry once on 401 (OAuth only)
    if (response.status === 401 && usingOAuth) {
      console.log('[Gemini] 401 → forcing refresh and retry')
      await this.ensureValidToken(true)
      response = await axios.post(url, requestBody, {
        headers: buildHeaders(),
        validateStatus: () => true,
      })
    }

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
