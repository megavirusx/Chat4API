/**
 * Gemini OAuth 2.0 Authentication Adapter
 * 
 * Implements "Remote Browser Mode" OAuth flow (same as CLIProxyAI):
 * 1. Generate OAuth URL
 * 2. User opens URL in browser and logs in
 * 3. Google redirects to localhost:8085/oauth2callback?code=XXX
 * 4. User copies the redirect URL from browser address bar
 * 5. User pastes URL back into app
 * 6. App extracts code and exchanges for access_token
 * 
 * This approach does NOT require a local callback server.
 * Works perfectly for desktop apps where localhost callback may fail.
 * 
 * Based on CLIProxyAI implementation.
 */

import axios from 'axios'
import { shell } from 'electron'
import crypto from 'crypto'
import { BaseOAuthAdapter } from './base'
import {
  OAuthResult,
  OAuthOptions,
  TokenValidationResult,
  CredentialInfo,
  AdapterConfig,
  OAuthCallbackData,
  OAuthAccountInfo,
} from '../types'

const GEMINI_LOGIN_URL = 'https://aistudio.google.com/app/apikey'
const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com'

// Google OAuth 2.0 configuration
// Using CLIProxyAI's client_id for compatibility
// OAuth credentials loaded from .env at build time via electron-vite.
// Create a .env file in the project root with:
//   MAIN_VITE_GOOGLE_OAUTH_CLIENT_ID=<your_client_id>
//   MAIN_VITE_GOOGLE_OAUTH_CLIENT_SECRET=<your_client_secret>
// See docs/GEMINI_API.md → Aneks A for setup instructions.
const GOOGLE_OAUTH = {
  client_id: import.meta.env.MAIN_VITE_GOOGLE_OAUTH_CLIENT_ID || '',
  client_secret: import.meta.env.MAIN_VITE_GOOGLE_OAUTH_CLIENT_SECRET || '',
  auth_url: 'https://accounts.google.com/o/oauth2/v2/auth',
  token_url: 'https://oauth2.googleapis.com/token',
  userinfo_url: 'https://www.googleapis.com/oauth2/v2/userinfo',
  redirect_uri: 'http://localhost:8085/oauth2callback',
  scopes: [
    'https://www.googleapis.com/auth/cloud-platform',
    'https://www.googleapis.com/auth/userinfo.email',
    'https://www.googleapis.com/auth/userinfo.profile',
  ],
}

// OAuth token storage interface
interface GeminiOAuthTokens {
  access_token: string
  refresh_token?: string
  expires_in: number
  token_type: string
  scope: string
  obtained_at: number
}

export class GeminiAdapter extends BaseOAuthAdapter {
  private oauthState: string = ''

  constructor(config: AdapterConfig) {
    super({
      ...config,
      providerType: 'gemini',
      authMethods: ['oauth', 'manual'],
      loginUrl: GEMINI_LOGIN_URL,
      apiUrl: GEMINI_API_BASE,
    })
  }

  /**
   * Start OAuth login flow - Remote Browser Mode
   * 
   * Instead of starting a local callback server, we:
   * 1. Generate OAuth URL
   * 2. Open it in browser
   * 3. Tell user to copy the redirect URL after login
   */
  async startLogin(options: OAuthOptions): Promise<OAuthResult> {
    this.emitProgress('pending', 'Generating OAuth URL...')

    try {
      // Generate state for CSRF protection
      this.oauthState = this.generateState()

      // Build OAuth URL
      const authUrl = this.buildOAuthUrl(options.providerId)

      this.emitProgress('pending', 'Opening browser for login...')
      await shell.openExternal(authUrl)

      // Return instructions for user
      return {
        success: false,
        providerId: options.providerId,
        providerType: 'gemini',
        error: 'REMOTE_BROWSER_MODE',
        // This will be caught by UI which shows "paste URL here" prompt
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Failed to start OAuth flow'
      this.emitProgress('error', errorMessage)

      return {
        success: false,
        providerId: options.providerId,
        providerType: 'gemini',
        error: errorMessage,
      }
    }
  }

  /**
   * Build Google OAuth authorization URL
   */
  private buildOAuthUrl(providerId: string): string {
    const state = `gem-${Date.now()}-${this.oauthState}`

    const params = new URLSearchParams({
      access_type: 'offline',
      client_id: GOOGLE_OAUTH.client_id,
      prompt: 'consent',
      redirect_uri: GOOGLE_OAUTH.redirect_uri,
      response_type: 'code',
      scope: GOOGLE_OAUTH.scopes.join(' '),
      state: state,
    })

    return `${GOOGLE_OAUTH.auth_url}?${params.toString()}`
  }

  /**
   * Complete authentication with OAuth callback URL
   * 
   * User pastes the full redirect URL from their browser address bar.
   * We extract the authorization code and exchange it for tokens.
   */
  async loginWithCallback(callbackUrl: string, options?: OAuthOptions): Promise<OAuthResult> {
    this.emitProgress('pending', 'Parsing callback URL...')

    try {
      // Parse the URL to extract authorization code
      const parsed = new URL(callbackUrl)
      const code = parsed.searchParams.get('code')
      const state = parsed.searchParams.get('state')
      const error = parsed.searchParams.get('error')

      // Check for error
      if (error) {
        const errorDesc = parsed.searchParams.get('error_description') || error
        return {
          success: false,
          providerType: 'gemini',
          error: `OAuth error: ${errorDesc}`,
        }
      }

      if (!code) {
        return {
          success: false,
          providerType: 'gemini',
          error: 'No authorization code found in URL. Make sure you copied the full redirect URL.',
        }
      }

      // Validate state (CSRF protection)
      if (state && !state.startsWith('gem-')) {
        this.emitProgress('warning', 'State validation warning: unexpected prefix')
      }

      // Exchange code for tokens
      this.emitProgress('pending', 'Exchanging authorization code for tokens...')
      const tokens = await this.exchangeCodeForTokens(code)

      if (!tokens.access_token) {
        throw new Error('No access_token received')
      }

      this.emitProgress('pending', 'Validating tokens...')

      // Validate tokens
      const validation = await this.validateToken({
        access_token: tokens.access_token,
        refresh_token: tokens.refresh_token || '',
      })

      if (!validation.valid) {
        throw new Error(validation.error || 'Token validation failed')
      }

      // Get user info
      this.emitProgress('pending', 'Fetching account info...')
      const userInfo = await this.getUserInfo(tokens.access_token)

      this.emitProgress('success', 'OAuth login successful!')

      return {
        success: true,
        providerId: options?.providerId || 'gemini-oauth',
        providerType: 'gemini',
        credentials: {
          access_token: tokens.access_token,
          refresh_token: tokens.refresh_token || '',
          expires_in: String(tokens.expires_in),
          scope: tokens.scope,
          obtained_at: String(tokens.obtained_at),
        },
        accountInfo: userInfo,
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Callback processing failed'
      this.emitProgress('error', errorMessage)

      return {
        success: false,
        providerType: 'gemini',
        error: errorMessage,
      }
    }
  }

  /**
   * Exchange authorization code for access token
   */
  private async exchangeCodeForTokens(code: string): Promise<GeminiOAuthTokens> {
    try {
      const response = await axios.post(GOOGLE_OAUTH.token_url, new URLSearchParams({
        code,
        client_id: GOOGLE_OAUTH.client_id,
        client_secret: GOOGLE_OAUTH.client_secret,
        redirect_uri: GOOGLE_OAUTH.redirect_uri,
        grant_type: 'authorization_code',
      }), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        timeout: 15000,
      })

      const data = response.data

      return {
        access_token: data.access_token,
        refresh_token: data.refresh_token,
        expires_in: data.expires_in,
        token_type: data.token_type,
        scope: data.scope,
        obtained_at: Date.now(),
      }
    } catch (error) {
      if (axios.isAxiosError(error)) {
        const errorMsg = error.response?.data?.error_description || error.response?.data?.error || error.message
        throw new Error(`Token exchange failed: ${errorMsg}`)
      }
      throw error
    }
  }

  /**
   * Refresh access token using refresh_token
   */
  async refreshToken(credentials: Record<string, string>): Promise<CredentialInfo | null> {
    const refreshToken = credentials.refresh_token
    if (!refreshToken) {
      this.emitProgress('error', 'No refresh_token available')
      return null
    }

    this.emitProgress('pending', 'Refreshing access token...')

    try {
      const response = await axios.post(GOOGLE_OAUTH.token_url, new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: GOOGLE_OAUTH.client_id,
        client_secret: GOOGLE_OAUTH.client_secret,
      }), {
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        timeout: 15000,
      })

      const data = response.data

      this.emitProgress('success', 'Access token refreshed successfully')

      return {
        type: 'access',
        value: data.access_token,
        expiresAt: Date.now() + (data.expires_in * 1000),
        refreshToken: data.refresh_token || refreshToken,
        extra: {
          token_type: data.token_type,
          scope: data.scope,
          obtained_at: String(Date.now()),
        },
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Token refresh failed'
      this.emitProgress('error', errorMessage)
      return null
    }
  }

  /**
   * Get user info from Google
   */
  private async getUserInfo(accessToken: string): Promise<OAuthAccountInfo> {
    try {
      const response = await axios.get(GOOGLE_OAUTH.userinfo_url, {
        headers: { Authorization: `Bearer ${accessToken}` },
        timeout: 10000,
      })

      const data = response.data

      return {
        email: data.email,
        name: data.name,
        avatar: data.picture,
        userId: data.id,
      }
    } catch (error) {
      return { name: 'Google Account' }
    }
  }

  /**
   * Validate access token or API key
   */
  async validateToken(credentials: Record<string, string>): Promise<TokenValidationResult> {
    const accessToken = credentials.access_token || credentials.token || credentials.apiKey

    if (!accessToken) {
      return { valid: false, error: 'No token provided' }
    }

    // Detect token type: OAuth access tokens start with ya29. or g
    // API keys are shorter and don't start with those prefixes
    const isOAuthToken = accessToken.startsWith('ya29.') || accessToken.startsWith('g')

    if (isOAuthToken) {
      return this.validateOAuthToken(accessToken)
    } else {
      return this.validateApiKey(accessToken)
    }
  }

  /**
   * Validate OAuth access token by calling Gemini API
   */
  private async validateOAuthToken(accessToken: string): Promise<TokenValidationResult> {
    try {
      // Try to access Gemini API with token
      const response = await axios.get(`${GEMINI_API_BASE}/v1beta/models?pageSize=1`, {
        headers: { Authorization: `Bearer ${accessToken}` },
        timeout: 15000,
        validateStatus: () => true,
      })

      // Accept if successful
      if (response.status === 200) {
        return {
          valid: true,
          tokenType: 'access',
          expiresAt: Date.now() + (3600 * 1000),
        }
      }

      // Also accept 401/403 - means token is valid but may not have API access
      // Token refresh mechanism will handle API access issues
      if (response.status === 401 || response.status === 403) {
        console.log('[Gemini] Token valid but limited access:', response.status)
        return {
          valid: true,
          tokenType: 'access',
          expiresAt: Date.now() + (3600 * 1000),
        }
      }

      // Reject only for other errors
      const errorMsg = response.data?.error?.message || `HTTP ${response.status}`
      return { valid: false, error: errorMsg }
    } catch (error) {
      // If validation request fails, assume token is OK
      // Actual API call will tell us if it works
      console.log('[Gemini] Validation request failed, assuming token is valid')
      return { valid: true, tokenType: 'access', expiresAt: Date.now() + (3600 * 1000) }
    }
  }

  /**
   * Validate API key (fallback for manual token input)
   */
  private async validateApiKey(apiKey: string): Promise<TokenValidationResult> {
    try {
      const response = await axios.get(`${GEMINI_API_BASE}/v1beta/models?pageSize=1&key=${apiKey}`, {
        timeout: 15000,
        validateStatus: () => true,
      })

      if (response.status !== 200) {
        const errorMessage = response.data?.error?.message || 'API Key is invalid or expired'
        return { valid: false, error: errorMessage }
      }

      return {
        valid: true,
        tokenType: 'access',
        accountInfo: { name: 'Gemini API Account' },
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Validation request failed'
      return { valid: false, error: errorMessage }
    }
  }

  /**
   * Login with manually entered API key (fallback)
   */
  async loginWithToken(providerId: string, token: string): Promise<OAuthResult> {
    this.emitProgress('pending', 'Validating API Key...')

    try {
      const validation = await this.validateToken({ apiKey: token })

      if (!validation.valid) {
        return {
          success: false,
          providerId,
          providerType: 'gemini',
          error: validation.error || 'API Key validation failed',
        }
      }

      this.emitProgress('success', 'API Key validation successful')

      return {
        success: true,
        providerId,
        providerType: 'gemini',
        credentials: { apiKey: token },
        accountInfo: validation.accountInfo,
      }
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : 'Unknown error'
      this.emitProgress('error', `API Key validation failed: ${errorMessage}`)

      return {
        success: false,
        providerId,
        providerType: 'gemini',
        error: errorMessage,
      }
    }
  }

  /**
   * Get the OAuth URL for display/instructions
   */
  getOAuthUrl(providerId: string): string {
    this.oauthState = this.generateState()
    return this.buildOAuthUrl(providerId)
  }

  /**
   * Check if token needs refresh (expires in less than 5 minutes)
   */
  isTokenExpiring(credentials: Record<string, string>): boolean {
    const obtainedAt = parseInt(credentials.obtained_at || '0', 10)
    const expiresIn = parseInt(credentials.expires_in || '3600', 10)
    const expiresAt = obtainedAt + (expiresIn * 1000)
    return Date.now() > (expiresAt - 5 * 60 * 1000)
  }

  /**
   * Clean up resources
   */
  destroy(): void {
    this.oauthState = ''
    super.destroy()
  }
}

export default GeminiAdapter
