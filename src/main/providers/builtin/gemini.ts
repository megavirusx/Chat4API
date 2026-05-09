import type { BuiltinProviderConfig } from '../../store/types'

export const geminiProviderConfig: BuiltinProviderConfig = {
  id: 'gemini',
  name: 'Google Gemini',
  type: 'builtin',
  authType: 'token',
  apiEndpoint: 'https://generativelanguage.googleapis.com',
  chatPath: '/v1beta/models/%MODEL%:generateContent',
  headers: {
    'Content-Type': 'application/json',
  },
  enabled: true,
  description: 'Google Gemini Pro and Vision Pro models',
  supportedModels: [
    'gemini-pro',
    'gemini-pro-vision',
  ],
  modelMappings: {
    'gemini-pro': 'gemini-pro',
    'gemini-pro-vision': 'gemini-pro-vision',
  },
  credentialFields: [
    {
      name: 'apiKey',
      label: 'API Key',
      type: 'password',
      required: true,
      placeholder: 'Enter your Google AI Studio API Key',
      helpText: 'Get your API Key from Google AI Studio.',
    },
  ],
  tokenCheckEndpoint: '/v1beta/models?pageSize=1',
  tokenCheckMethod: 'GET',
}

export default geminiProviderConfig
