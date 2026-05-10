import type { BuiltinProviderConfig } from '../../store/types'

export const geminiProviderConfig: BuiltinProviderConfig = {
  id: 'gemini',
  name: 'Google Gemini',
  type: 'builtin',
  authType: 'oauth',
  apiEndpoint: 'https://generativelanguage.googleapis.com',
  chatPath: '/v1beta/models/%MODEL%:generateContent',
  headers: {
    'Content-Type': 'application/json',
  },
  enabled: true,
  description: 'Google Gemini Pro and Vision Pro models',
  supportedModels: [
    'gemini-2.5-pro',
    'gemini-2.5-flash',
    'gemini-2.5-flash-lite',
  ],
  modelMappings: {
    'gemini-2.5-pro': 'gemini-2.5-pro',
    'gemini-2.5-flash': 'gemini-2.5-flash',
    'gemini-2.5-flash-lite': 'gemini-2.5-flash-lite',
  },
  credentialFields: [
    {
      name: 'apiKey',
      label: 'API Key',
      type: 'password',
      required: false,
      placeholder: 'Enter your Google AI Studio API Key',
      helpText: 'Or use OAuth Login above for automatic token.',
    },
    {
      name: 'access_token',
      label: 'OAuth Access Token',
      type: 'password',
      required: false,
      placeholder: 'Obtained automatically via Google OAuth login',
      helpText: 'Login with Google to get this automatically.',
    },
  ],
  tokenCheckEndpoint: '/v1beta/models?pageSize=1',
  tokenCheckMethod: 'GET',
}

export default geminiProviderConfig
