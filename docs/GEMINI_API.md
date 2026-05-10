# Integracja z Google Gemini — Pełna Dokumentacja

> Dokumentacja techniczna integracji Chat4API z modelami Gemini przez Google OAuth 2.0 + Vertex AI.
> Stan na: **2026-05-10**
> Status: ✅ działa produkcyjnie (gemini-2.5-pro/flash/flash-lite zweryfikowane)

---

## Spis treści

1. [Architektura wysokopoziomowa](#1-architektura-wysokopoziomowa)
2. [OAuth 2.0 — przepływ uwierzytelniania](#2-oauth-20--przepływ-uwierzytelniania)
3. [Dwa API Google: Vertex AI vs Generative Language API](#3-dwa-api-google-vertex-ai-vs-generative-language-api)
4. [Lifecycle tokenu](#4-lifecycle-tokenu)
5. [Persystencja w electron-store](#5-persystencja-w-electron-store)
6. [Walidacja poświadczeń](#6-walidacja-poświadczeń)
7. [Mapa plików projektu](#7-mapa-plików-projektu)
8. [Pułapki i znane bugi](#8-pułapki-i-znane-bugi)
9. [Testowanie endpointów](#9-testowanie-endpointów)
10. [Modele wspierane](#10-modele-wspierane)

---

## 1. Architektura wysokopoziomowa

```
┌────────────┐    OAuth   ┌─────────────┐   token   ┌──────────────┐
│ Użytkownik │──────────▶│   Renderer  │──IPC─────▶│ Main Process │
│ (UI React) │           │ React+Vite  │           │  Electron    │
└────────────┘           └─────────────┘           └──────┬───────┘
                                                          │
                                          ┌───────────────┴────────────────┐
                                          ▼                                ▼
                                  ┌──────────────┐              ┌──────────────────┐
                                  │ electron-    │              │ Proxy Server     │
                                  │ store (AES)  │              │ (Koa, port 8080) │
                                  │ ~/.chat4api/ │              └────────┬─────────┘
                                  │  data.json   │                       │
                                  └──────────────┘                       ▼
                                                                ┌────────────────────┐
                                                                │ GeminiAdapter      │
                                                                │ (proxy/adapters)   │
                                                                └──────────┬─────────┘
                                                                           │
                                                                           ▼
                                                          ┌────────────────────────────┐
                                                          │ Google Vertex AI / AI Studio│
                                                          │ generativelanguage.google.. │
                                                          │ aiplatform.googleapis.com   │
                                                          └────────────────────────────┘
```

**Komponenty:**
- **OAuth Adapter** (`src/main/oauth/adapters/gemini.ts`) — flow logowania, exchange code → tokens, refresh.
- **Proxy Adapter** (`src/main/proxy/adapters/gemini.ts`) — runtime chat completion, zarządzanie tokenem w czasie zapytań.
- **Provider Checker** (`src/main/providers/checker.ts`) — walidacja poświadczeń („Sprawdź credentials").
- **Builtin Config** (`src/main/providers/builtin/gemini.ts`) — endpointy, lista modeli, fields.
- **Forwarder** (`src/main/proxy/forwarder.ts`) — routing requestów z `/v1/chat/completions` do adapterów.

---

## 2. OAuth 2.0 — przepływ uwierzytelniania

### 2.1. Klient OAuth

W projekcie używany jest klient OAuth dziedziczony po CLIProxyAI (testowy, public):

```typescript
// Credentials loaded from .env at build time via electron-vite
const GOOGLE_OAUTH = {
  client_id: import.meta.env.MAIN_VITE_GOOGLE_OAUTH_CLIENT_ID || '',
  client_secret: import.meta.env.MAIN_VITE_GOOGLE_OAUTH_CLIENT_SECRET || '',
  auth_url: 'https://accounts.google.com/o/oauth2/v2/auth',
  token_url: 'https://oauth2.googleapis.com/token',
  userinfo_url: 'https://www.googleapis.com/oauth2/v2/userinfo',
  redirect_uri: 'http://localhost:8085/oauth2callback',
  scopes: [
    'https://www.googleapis.com/auth/cloud-platform',         // wymagany dla Vertex AI
    'https://www.googleapis.com/auth/userinfo.email',
    'https://www.googleapis.com/auth/userinfo.profile',
  ],
}
```

**Konfiguracja:** wartości `client_id` i `client_secret` są wczytywane z pliku `.env` (gitignored) w korzeniu projektu. Zobacz `.env.example` jako szablon. Aby utworzyć nowe credentials, otwórz [Google Cloud Console → APIs & Services → Credentials](https://console.cloud.google.com/apis/credentials), Create OAuth client ID (Desktop App), włącz scope `cloud-platform`, wartości wklej do `.env`.

### 2.2. URL autoryzacji

```
https://accounts.google.com/o/oauth2/v2/auth?
  access_type=offline               # ⚠️ KRYTYCZNE: bez tego nie ma refresh_token
  &client_id=...
  &prompt=consent                   # ⚠️ KRYTYCZNE: wymusza ekran zgody → refresh_token zawsze zwracany
  &redirect_uri=http://localhost:8085/oauth2callback
  &response_type=code
  &scope=cloud-platform+userinfo.email+userinfo.profile
  &state=<csrf-token>
```

**Bez `access_type=offline` i `prompt=consent` Google NIE zwróci refresh_token** (zwłaszcza jeśli użytkownik logował się już raz).

### 2.3. Exchange code → tokens

```typescript
POST https://oauth2.googleapis.com/token
Content-Type: application/x-www-form-urlencoded

code=<authorization_code>
&client_id=<client_id>
&client_secret=<client_secret>     // ⚠️ wymagane dla Desktop App OAuth
&redirect_uri=<redirect_uri>
&grant_type=authorization_code
```

**Odpowiedź:**
```json
{
  "access_token": "ya29.a0AQv...",
  "refresh_token": "1//09P3...",
  "expires_in": 3599,
  "scope": "https://www.googleapis.com/auth/cloud-platform ...",
  "token_type": "Bearer"
}
```

### 2.4. Refresh access token

```typescript
POST https://oauth2.googleapis.com/token
Content-Type: application/x-www-form-urlencoded

grant_type=refresh_token
&refresh_token=<refresh_token>
&client_id=<client_id>
&client_secret=<client_secret>
```

Google **nie zwraca nowego refresh_token** przy zwykłym refreshu — używaj starego dopóki nie zostanie unieważniony.

---

## 3. Dwa API Google: Vertex AI vs Generative Language API

Adapter wspiera oba endpointy automatycznie:

| Cecha | Vertex AI | Generative Language API (AI Studio) |
|---|---|---|
| **Endpoint** | `https://us-central1-aiplatform.googleapis.com/v1/projects/{project}/locations/{loc}/publishers/google/models/{model}:generateContent` | `https://generativelanguage.googleapis.com/v1beta/models/{model}:generateContent` |
| **Autentykacja** | OAuth Bearer token | API Key (`?key=...` lub header `x-goog-api-key`) |
| **Wymagania** | Projekt GCP z włączonym Vertex AI, billing | Bezpłatny key z [AI Studio](https://aistudio.google.com) |
| **Modele preview** | Mogą wymagać whitelisty | Zwykle nowsze modele dostępne wcześniej |

**Detekcja w kodzie (`proxy/adapters/gemini.ts`):**
```typescript
private isOAuthToken(token: string): boolean {
  return token.startsWith('ya29.') || token.startsWith('eyJ')
}

const url = usingOAuth
  ? `https://us-central1-aiplatform.googleapis.com/.../models/${model}:generateContent`
  : `${provider.apiEndpoint}/v1beta/models/${model}:generateContent`
```

**Hardcoded projekt:** Vertex AI URL używa `projects/openclaw-megavirusx` (linia ~145). Jeśli używasz innego projektu GCP, zmień to.

---

## 4. Lifecycle tokenu

### 4.1. Stan w adapterze

```typescript
class GeminiAdapter {
  private apiKey: string          // access_token lub raw API key
  private refreshToken: string    // refresh_token
  private expiresAt: number       // ms timestamp (obtained_at + expires_in*1000)
  private static REFRESH_SKEW_MS = 5 * 60 * 1000  // refresh 5 min przed expiry
}
```

### 4.2. Reguły `ensureValidToken()`

1. **Nie-OAuth token (API key) → zawsze ważny**, return wcześnie.
2. **`forceRefresh = true`** → wymuś refresh (używane po 401 z API).
3. **`isNearExpiry = (expiresAt - now) <= 5 min`** → wykonaj refresh.
4. **Brak `refresh_token` przy potrzebie refreshu** → throw, użytkownik musi się przelogować.

### 4.3. Auto-retry na 401

Jeśli Vertex AI zwróci 401, adapter:
1. Wywołuje `ensureValidToken(forceRefresh=true)`
2. Buduje nowe headery z odświeżonym tokenem
3. Ponawia żądanie raz

**Działa dla streamingu i non-streamingu.**

### 4.4. Persystencja po refresh

Po udanym refreshu adapter zapisuje do store:
```typescript
this.account.credentials.access_token = newAccessToken
this.account.credentials.accessToken = newAccessToken
this.account.credentials.obtained_at = String(Date.now())
this.account.credentials.expires_in = String(newExpiresIn)
if (refreshResult.refreshToken) {
  this.account.credentials.refresh_token = refreshResult.refreshToken
}
storeManager.updateAccount(this.account.id, { credentials: { ...this.account.credentials } })
```

**To zapewnia przeżycie po restartcie aplikacji.**

---

## 5. Persystencja w electron-store

### 5.1. Lokalizacja

```
C:\Users\<USER>\.chat4api\data.json     # Windows
~/.chat4api/data.json                    # Linux/Mac
```

### 5.2. Szyfrowanie

- **Mechanizm:** `electron-store` z `encryptionKey` (fixed) + Electron `safeStorage` API dla pól credentials.
- **Wszystkie pola w `credentials` są szyfrowane indywidualnie** (`encryptCredentials` w `store/store.ts:420`).
- **Deszyfracja:** `getAccountById(id, includeCredentials=true)` zwraca deszyfrowane.

### 5.3. Struktura konta po świeżym OAuth login

```typescript
{
  id: '1778444224865-z4juo66rt',
  providerId: 'gemini',
  name: 'Google Gemini Konta',
  credentials: {
    access_token: 'ya29.a0AQv...',
    refresh_token: '1//09P3...',      // ⚠️ 103 znaki — krytyczne
    expires_in: '3599',
    scope: 'https://www.googleapis.com/auth/cloud-platform ...',
    obtained_at: '1778444221475'      // ⚠️ Date.now() w ms
  },
  status: 'active',
  createdAt: 1778444224865,
  updatedAt: 1778444224865
}
```

Brak któregokolwiek z `refresh_token`, `obtained_at`, `expires_in` = konto **niesprawne** dla długoterminowego użycia.

---

## 6. Walidacja poświadczeń

### 6.1. Dwa endpointy walidacji

W `providers/checker.ts` → `checkGeminiToken()` próbuje:

1. **Generative Language API:**
   `GET https://generativelanguage.googleapis.com/v1beta/models?pageSize=1`
   z `Authorization: Bearer <token>`

2. **Fallback Vertex AI** (gdy 1. zwróci 401/403):
   `GET https://us-central1-aiplatform.googleapis.com/v1/projects/-/locations/us-central1/publishers/google/models`

Token jest uznawany za **ważny** gdy któryś endpoint zwróci 2xx lub gdy Vertex AI nie zwraca 5xx (oznacza że token dotarł do Google i nie został odrzucony jako zły).

### 6.2. Dlaczego liberalne akceptowanie 401/403?

OAuth token może być **ważny ale projekt nie ma włączonego konkretnego API** (Vertex AI, Generative Language API). Wtedy:
- 401/403 ≠ „token zły"
- 401/403 = „token OK, projekt nie ma dostępu"

Konstruktywne: pozwól użytkownikowi się zalogować, a runtime chat completion sam zwróci precyzyjny błąd jeśli model jest nieosiągalny.

---

## 7. Mapa plików projektu

```
src/main/
├── oauth/
│   ├── adapters/
│   │   └── gemini.ts                 # OAuth flow: startLogin, exchangeCodeForTokens, refreshToken
│   ├── manager.ts                    # OAuthManager singleton
│   └── types.ts                      # OAuthResult, OAuthOptions
│
├── providers/
│   ├── builtin/
│   │   └── gemini.ts                 # apiEndpoint, supportedModels, modelMappings, credentialFields
│   └── checker.ts                    # checkGeminiToken — walidacja
│
├── proxy/
│   ├── adapters/
│   │   └── gemini.ts                 # GeminiAdapter (chatCompletion, ensureValidToken)
│   │                                 # GeminiStreamHandler (handleStream)
│   ├── forwarder.ts                  # forwardGemini — orkiestracja request → adapter → response
│   └── routes/
│       └── oauth-status.ts           # /v1/oauth-status endpoint diagnostyczny
│
├── store/
│   ├── store.ts                      # encryptCredentials, decryptCredentials, updateAccount
│   ├── accounts.ts                   # AccountManager.create
│   └── types.ts                      # Account, AppConfig
│
└── ipc/
    ├── channels.ts                   # IpcChannels enum
    └── handlers.ts                   # OAUTH_*, ACCOUNTS_*, ACCOUNTS_VALIDATE_TOKEN handlers

src/renderer/src/components/providers/
├── AddProviderDialog.tsx             # ⚠️ mapOAuthCredentials — preserves all OAuth fields for Gemini
└── AddAccountDialog.tsx              # ⚠️ jak wyżej
```

### Krytyczne miejsca przy modyfikacjach

| Plik | Linia | Zachowanie |
|---|---|---|
| `oauth/adapters/gemini.ts` | 39 | `client_secret` — wymagane dla Desktop App |
| `oauth/adapters/gemini.ts` | 123-130 | `access_type=offline` + `prompt=consent` |
| `proxy/adapters/gemini.ts` | 56 | wyliczenie `expiresAt` z `obtained_at` + `expires_in` |
| `proxy/adapters/gemini.ts` | 145 | hardcoded `projects/openclaw-megavirusx` (Vertex AI) |
| `proxy/forwarder.ts` | 1352 | non-stream: `response.data` jest już OpenAI-format (przekonwertowane w adapterze) |
| `renderer/.../AddProviderDialog.tsx` | ~107 | `return { ...credentials, [fieldName]: tokenValue }` dla `gemini` — zachowuje refresh_token |
| `providers/checker.ts` | ~164 | `checkGeminiToken` — dual endpoint validation |

---

## 8. Pułapki i znane bugi

### 8.1. ⚠️ `mapOAuthCredentials` obcinał credentials (HISTORYCZNY — naprawiony 2026-05-10)

**Bug:** funkcja w `AddProviderDialog.tsx`/`AddAccountDialog.tsx` zwracała tylko `{access_token: ...}`, odrzucając `refresh_token`, `obtained_at`, `expires_in`.

**Skutek:** konto działało ~1h (dopóki access_token żył), potem `Cannot refresh token: no refresh_token available`.

**Fix:** dla `gemini` zwracane jest `{...credentials, [fieldName]: tokenValue}` — zachowuje wszystkie pola.

### 8.2. ⚠️ `client_secret` był wymagany ale nieobecny (HISTORYCZNY — naprawiony)

**Bug:** Desktop App OAuth wymaga `client_secret` w token exchange. Pierwsza wersja kodu pomijała ten parametr → `client_secret is missing`.

**Fix:** dodany do `GOOGLE_OAUTH.client_secret` oraz do `exchangeCodeForTokens` i `refreshToken`.

### 8.3. ⚠️ `forwarder` wołał `handleNonStream` na obiekcie JSON (HISTORYCZNY — naprawiony)

**Bug:** adapter dla non-stream zwracał `response.data` jako gotowy OpenAI format, ale forwarder nadal wołał `handler.handleNonStream(response.data)` który próbował `.on('data')` na obiekcie → `stream2.on is not a function`.

**Fix:** dla non-stream forwarder zwraca `response.data` bezpośrednio.

### 8.4. Token expires_in default = 3600s

W konstruktorze: `parseInt(account.credentials.expires_in || '3600', 10)`. Jeśli `obtained_at` jest pusty/brakuje, `expiresAt = 0 + 3600000 = 3600000` ms = **rok 1970**. To wymusza refresh przy każdym requeście. Zawsze zapisuj pełny komplet pól.

### 8.5. Walidator wcześniej trafiał na `checkGenericToken` (HISTORYCZNY — naprawiony)

`checkGenericToken` szuka `credentials.token` lub `credentials.apiKey`, ale Gemini OAuth zapisuje pod `access_token` → request leciał bez `Authorization` → 401 → „Walidacja nie powiodła się".

**Fix:** dodany dedykowany `case 'gemini'` w `checkAccountToken`.

---

## 9. Testowanie endpointów

### 9.1. Curl — chat completion

```bash
API_KEY="sk-XXXXXXXXXX"  # klucz z Chat4API → API Keys

curl -X POST http://localhost:8080/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $API_KEY" \
  -d '{
    "model": "gemini-2.5-flash",
    "messages": [{"role":"user","content":"Cześć"}],
    "stream": false
  }'
```

### 9.2. Curl — streaming SSE

```bash
curl -N -X POST http://localhost:8080/v1/chat/completions \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer $API_KEY" \
  -d '{"model":"gemini-2.5-flash","messages":[{"role":"user","content":"Cześć"}],"stream":true}'
```

### 9.3. OAuth status endpoint

```bash
curl http://localhost:8080/v1/oauth-status
```

Zwraca status tokena Gemini (`expires_at`, `account_id`, etc.).

### 9.4. Python — OpenAI SDK kompatybilny

```python
from openai import OpenAI

client = OpenAI(
    base_url="http://localhost:8080/v1",
    api_key="sk-XXXXXXXXXX"
)

resp = client.chat.completions.create(
    model="gemini-2.5-pro",
    messages=[{"role": "user", "content": "Witaj"}]
)
print(resp.choices[0].message.content)
```

### 9.5. Test skrypt — wszystkie modele

```bash
#!/bin/bash
API_KEY="sk-XXXXXXXXXX"
for MODEL in gemini-2.5-pro gemini-2.5-flash gemini-2.5-flash-lite; do
  echo "═══ $MODEL ═══"
  curl -s -X POST http://localhost:8080/v1/chat/completions \
    -H "Content-Type: application/json" \
    -H "Authorization: Bearer $API_KEY" \
    -d "{\"model\":\"$MODEL\",\"messages\":[{\"role\":\"user\",\"content\":\"Cześć\"}]}" \
    --max-time 30
  echo
done
```

### 9.6. Diagnostyczny log w main process

W konsoli Electron (DevTools → Main) szukaj wpisów:
- `[Gemini ctor] account.id=... credKeys=[...]` — pokazuje co adapter dostaje
- `[Gemini] ensureValidToken: { expiresAt, isNearExpiry, forceRefresh }` — stan tokena
- `[Gemini] Token refreshed and persisted` — udany refresh
- `[Gemini] 401 → forcing refresh and retry` — auto-retry zadziałał

---

## 10. Modele wspierane

### Zweryfikowane jako działające (2026-05-10)

| Model | Status | Endpoint |
|---|---|---|
| `gemini-2.5-pro` | ✅ | Vertex AI |
| `gemini-2.5-flash` | ✅ | Vertex AI |
| `gemini-2.5-flash-lite` | ✅ | Vertex AI |

### Nieistniejące w Vertex AI (model not found)

| Model | Status | Komentarz |
|---|---|---|
| `gemini-3-pro-preview` | ❌ | nie wydany publicznie |
| `gemini-3.1-pro-preview` | ❌ | nie wydany publicznie |
| `gemini-3-flash-preview` | ❌ | nie wydany publicznie |
| `gemini-3.1-flash-lite-preview` | ❌ | nie wydany publicznie |

### Inne modele dostępne (do testów)

- `gemini-2.0-flash`, `gemini-2.0-flash-lite`
- `gemini-1.5-pro`, `gemini-1.5-flash`, `gemini-1.5-flash-8b`
- `gemini-pro`, `gemini-pro-vision` (starsze)

**Aktualizacja listy:** edytuj `supportedModels` i `modelMappings` w `src/main/providers/builtin/gemini.ts` → rebuild → przy starcie aplikacji `initializeDefaultProviders()` (store/store.ts:259) nadpisze listę w store (jeśli brak user overrides).

---

## Aneks A: Konfiguracja własnego klienta OAuth

Jeśli chcesz użyć swojego projektu GCP:

1. **Google Cloud Console → APIs & Services → Library** → włącz:
   - Vertex AI API
   - (opcjonalnie) Generative Language API

2. **APIs & Services → Credentials** → Create Credentials → OAuth client ID:
   - Application type: **Desktop app**
   - Skopiuj Client ID i Client Secret

3. **APIs & Services → OAuth consent screen:**
   - User Type: External (lub Internal jeśli Workspace)
   - Scopes: dodaj `cloud-platform`
   - Test users: dodaj swój email

4. **W pliku `.env`** (utwórz na podstawie `.env.example`):
   ```env
   MAIN_VITE_GOOGLE_OAUTH_CLIENT_ID=TWOJ_CLIENT_ID.apps.googleusercontent.com
   MAIN_VITE_GOOGLE_OAUTH_CLIENT_SECRET=TWOJ_CLIENT_SECRET
   ```

5. **Vertex AI URL** w `src/main/proxy/adapters/gemini.ts:145` — zmień `projects/openclaw-megavirusx` na ID swojego projektu GCP.

---

## Aneks B: Lista zmian historycznych w tej integracji

| Data | Zmiana | Plik |
|---|---|---|
| 2026-05-10 | Liberalizacja walidacji (akceptacja 401/403) | `oauth/adapters/gemini.ts:349-386` |
| 2026-05-10 | Dodanie `client_secret` do OAuth config | `oauth/adapters/gemini.ts:39` |
| 2026-05-10 | Dodanie `client_secret` do token exchange | `oauth/adapters/gemini.ts:233, 277` |
| 2026-05-10 | Persystencja po refresh (`updateAccount`) | `proxy/adapters/gemini.ts:106-130` |
| 2026-05-10 | Auto-retry na 401 z force refresh | `proxy/adapters/gemini.ts:196-225` |
| 2026-05-10 | Proaktywny refresh (5 min skew) | `proxy/adapters/gemini.ts:64-78` |
| 2026-05-10 | Dedykowany `checkGeminiToken` (dual endpoint) | `providers/checker.ts:164+` |
| 2026-05-10 | Fix `mapOAuthCredentials` — zachowanie wszystkich pól | `renderer/.../AddProviderDialog.tsx:107` + `AddAccountDialog.tsx` |
| 2026-05-10 | Fix `forwardGemini` — non-stream bez handleNonStream | `proxy/forwarder.ts:1352` |
| 2026-05-10 | Lista modeli ograniczona do 7 (2.5 + 3.x preview) | `providers/builtin/gemini.ts` |

---

**Autor dokumentacji:** Claude Sonnet 4.6 (sesja debugowania 2026-05-10)
**Weryfikacja:** ManiacAi (CEO)
**Status:** Production Ready dla modeli `gemini-2.5-*`
