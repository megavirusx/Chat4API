# Gemini OAuth Setup - Remote Browser Mode

Chat4API uses **Remote Browser Mode** for Gemini OAuth (same approach as CLIProxyAI).

## How It Works

```
1. Click "Login with Google" in Chat4API
   ↓
2. Browser opens to Google login page
   ↓
3. Log in with your Google account
   ↓
4. Google redirects to: localhost:8085/oauth2callback?code=XXX&state=gem-...
   ↓
5. ⚠️ COPY the full URL from your browser address bar
   ↓
6. PASTE the URL back into Chat4API
   ↓
7. ✅ Tokens exchanged automatically!
```

**No local server needed!** This works even on machines where localhost callback servers fail.

## Step-by-Step Instructions

### 1. Click "Login with Google"

In Chat4API → Providers → Gemini, click the **"Login with Google"** button.

### 2. Browser Opens

Your default browser will open to Google's OAuth login page.

### 3. Log In

Sign in with your Google account that has access to Gemini API.

### 4. Grant Permissions

Click **"Allow"** to grant permissions:
- Cloud Platform access (for Gemini API)
- Email address
- Profile info

### 5. Copy the Redirect URL

After granting permissions, Google will redirect you to a URL like:

```
http://localhost:8085/oauth2callback?code=4/0AX4XfWh...&scope=...&state=gem-1234...
```

**This page will show an error** (localhost:8085 doesn't exist) - that's normal!

**Copy the ENTIRE URL from your browser's address bar.**

### 6. Paste URL Back into Chat4API

In Chat4API, you'll see a prompt: **"Paste the redirect URL here"**.

Paste the URL you copied and click **"Complete Login"**.

### 7. Success! 🎉

Your account is now authenticated. User info (email, name) will be displayed.

## Why This Approach?

| Traditional OAuth | Remote Browser Mode (Chat4API) |
|-------------------|-------------------------------|
| Local callback server on localhost | No local server needed |
| Fails if port is blocked | Works regardless of firewall |
| Requires server running during login | User copies URL manually |
| Automatic callback | Manual but reliable |

This is the **same approach used by CLIProxyAI** - proven to work reliably.

## Troubleshooting

### "No authorization code found in URL"
- Make sure you copied the **full URL** from the address bar
- The URL must contain `code=...` parameter
- Don't copy from page content - copy from the **address bar**

### "Token exchange failed"
- The authorization code expires quickly (~10 minutes)
- Complete the login promptly after copying the URL
- Try again if code expired

### "Token is invalid or expired"
- Access tokens expire after 1 hour
- Use "Refresh Token" button to get a new one
- Or re-login with Google

### "Access denied" or "Unauthorized client"
- This client ID may need to be registered with Google
- Contact app developer for updated client_id

## Token Details

After successful login, these tokens are stored:

| Token | Purpose | Lifetime |
|-------|---------|----------|
| `access_token` | Used for Gemini API calls | ~1 hour |
| `refresh_token` | Used to get new access_token | Long-lived |

Tokens are stored encrypted via Electron safeStorage.

## OAuth Configuration

The app uses the following OAuth configuration:

- **Client ID**: loaded from `.env` as `MAIN_VITE_GOOGLE_OAUTH_CLIENT_ID` (see `.env.example`)
- **Redirect URI**: `http://localhost:8085/oauth2callback`
- **Scopes**:
  - `https://www.googleapis.com/auth/cloud-platform`
  - `https://www.googleapis.com/auth/userinfo.email`
  - `https://www.googleapis.com/auth/userinfo.profile`

## Security Notes

- 🔒 Tokens stored encrypted (Electron safeStorage)
- 🔒 No plaintext passwords
- 🔒 State validation prevents CSRF attacks
- 🔒 Access tokens auto-refresh before expiry
- ⚠️ Don't share your redirect URL - it contains authorization code

## Manual API Key (Alternative)

If OAuth doesn't work, you can still use a manual API key:

1. Go to https://aistudio.google.com/app/apikey
2. Create a new API key
3. In Chat4API → Gemini → select **"Manual API Key"**
4. Paste your API key

## Architecture

```
┌─────────────────────────────────────────────────────────┐
│                    Chat4API App                         │
│                                                         │
│  1. Generate OAuth URL with state=gem-{timestamp}       │
│  2. Open URL in browser (shell.openExternal)            │
│  3. Show "Paste redirect URL" prompt to user            │
│  4. Parse pasted URL → extract code                     │
│  5. POST to oauth2.googleapis.com/token → get tokens    │
│  6. Validate tokens via Gemini API                      │
│  7. Get user info from Google userinfo endpoint         │
│  8. Store tokens encrypted in electron-store            │
│  9. Use access_token as Bearer for Gemini API calls     │
│  10. Auto-refresh when token is about to expire         │
└─────────────────────────────────────────────────────────┘
```

## References

- [Google OAuth 2.0 Documentation](https://developers.google.com/identity/protocols/oauth2)
- [Gemini API Documentation](https://ai.google.dev/gemini-api/docs)
- [CLIProxyAI (reference implementation)](https://github.com/user/repo)
