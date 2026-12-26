export type Fetch = (url: string, init?: RequestInit) => Promise<Response>;

/** fetch with a time limit, and an error that names the service when it can't be reached. */
export const request = async (service: string, fetch: Fetch, url: string, init: RequestInit = {}): Promise<Response> => {
  try {
    return await fetch(url, { ...init, signal: AbortSignal.timeout(20_000) });
  } catch (e) {
    const timedOut = (e as Error).name === 'TimeoutError';
    throw new Error(timedOut ? `${service} took too long to answer.` : `Couldn't reach ${service}. Check your connection or VPN.`);
  }
};
