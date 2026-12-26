import { createHash, randomBytes } from 'node:crypto';
import { GOOGLE_SIGN_IN } from '../shared/types.ts';
import { request, type Fetch } from './http.ts';
import type { Secrets } from './secrets.ts';

const SCOPE = 'https://www.googleapis.com/auth/calendar.events.readonly';
export type GoogleAuth = ReturnType<typeof createGoogleAuth>;

/** Sign-in for an installed app: the browser comes back to this server on 127.0.0.1, with PKCE. */
export function createGoogleAuth({ clientId, port, secrets, fetch = globalThis.fetch }: {
  clientId: string; port: number; secrets: Secrets; fetch?: Fetch;
}) {
  const redirectUri = `http://127.0.0.1:${port}/auth/google/callback`;
  let pending: { state: string; verifier: string } | null = null;
  let access: { token: string; expires: number } | null = null;

  async function exchange(params: Record<string, string>): Promise<any> {
    const res = await request('Google', fetch, 'https://oauth2.googleapis.com/token', {
      method: 'POST',
      body: new URLSearchParams({ client_id: clientId, client_secret: secrets.get('google-client-secret') ?? '', ...params }),
    });
    const data: any = await res.json().catch(() => ({}));
    if (res.ok) {
      access = { token: data.access_token, expires: Date.now() + (data.expires_in - 60) * 1000 };
      return data;
    }
    if (data.error === 'invalid_grant') throw new Error(GOOGLE_SIGN_IN);
    if (data.error === 'invalid_client') throw new Error("Google doesn't recognize the client ID or secret. Run yarn setup to check them.");
    throw new Error(`Google: ${data.error_description ?? data.error ?? `answered with an error (${res.status})`}`);
  }

  return {
    /** The Google page to send the browser to. */
    start(): string {
      pending = { state: randomBytes(24).toString('base64url'), verifier: randomBytes(48).toString('base64url') };
      return `https://accounts.google.com/o/oauth2/v2/auth?${new URLSearchParams({
        client_id: clientId, redirect_uri: redirectUri, response_type: 'code', scope: SCOPE, state: pending.state,
        code_challenge: createHash('sha256').update(pending.verifier).digest('base64url'), code_challenge_method: 'S256',
        access_type: 'offline', prompt: 'consent', // without these Google may not send a refresh token
      })}`;
    },
    async finish({ state, code, error }: { state: string; code: string; error: string }) {
      if (!pending || state !== pending.state) throw new Error('this sign-in was not started here, or was started twice.');
      const { verifier } = pending;
      pending = null;
      if (error === 'access_denied') throw new Error('access was not granted.');
      if (error === 'admin_policy_enforced') throw new Error("your company's Google settings don't allow this app.");
      if (error) throw new Error(error);
      const data = await exchange({ grant_type: 'authorization_code', code, code_verifier: verifier, redirect_uri: redirectUri });
      if (!data.refresh_token) throw new Error('Google did not send a lasting sign-in.');
      secrets.set('google-refresh-token', data.refresh_token);
    },
    async accessToken(): Promise<string> {
      if (access && access.expires > Date.now()) return access.token;
      const refresh_token = secrets.get('google-refresh-token');
      if (!refresh_token) throw new Error(GOOGLE_SIGN_IN);
      await exchange({ grant_type: 'refresh_token', refresh_token });
      return access!.token;
    },
    /** Call when Google rejects the access token, so the next attempt gets a new one. */
    reset() { access = null; },
  };
}
