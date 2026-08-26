/**
 * The same-origin API proxy.
 *
 * These drive `handleApiRequest` against a stubbed upstream. What is worth
 * asserting is not that a fetch happened — it is that the ENVELOPE SURVIVES
 * UNCHANGED in both directions, and that the failure modes produce something
 * the existing client already knows how to display.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import { API_PATH, PROXY_STAGE_HEADER, handleApiRequest, type ProxyEnv } from './proxy';

const ENDPOINT = 'https://script.google.com/macros/s/AKfycbTESTONLYdeployment/exec';

const LOGIN_BODY = JSON.stringify({
  action: 'auth.login',
  requestId: 'TEST_ONLY-request-id',
  payload: { email: 'someone@example.invalid', password: 'TEST_ONLY-secret' },
});

function env(overrides: Partial<ProxyEnv> = {}): ProxyEnv {
  return {
    GAS_ENDPOINT: ENDPOINT,
    ASSETS: { fetch: () => Promise.resolve(new Response('asset')) },
    ...overrides,
  };
}

function post(body = LOGIN_BODY): Request {
  return new Request(`https://example.invalid${API_PATH}`, {
    method: 'POST',
    headers: { 'Content-Type': 'text/plain;charset=utf-8' },
    body,
  });
}

/** Capture what the Worker sent upstream, and decide what comes back. */
function stubUpstream(responder: () => Response | Promise<Response>) {
  const calls: Array<{ url: string; init: RequestInit }> = [];

  vi.stubGlobal(
    'fetch',
    vi.fn((url: string, init: RequestInit) => {
      calls.push({ url, init });
      return Promise.resolve(responder());
    }),
  );

  return calls;
}

function ok(data: unknown, requestId = 'TEST_ONLY-request-id'): Response {
  return new Response(JSON.stringify({ ok: true, requestId, data }), { status: 200 });
}

afterEach(() => {
  vi.unstubAllGlobals();
});

/* -------------------------------------------------------------------------- */

describe('forwarding to Apps Script', () => {
  it('sends the body VERBATIM, so every action keeps working', async () => {
    const calls = stubUpstream(() => ok({ token: 'TEST_ONLY', user: {} }));

    await handleApiRequest(post(), env());

    expect(calls[0]?.url).toBe(ENDPOINT);
    expect(calls[0]?.init.method).toBe('POST');
    /*
     * Byte-for-byte. The proxy deliberately knows nothing about actions — if it
     * reshaped the envelope, every action would have to be taught to it, and
     * `auth.login` would be the first to break.
     */
    expect(calls[0]?.init.body).toBe(LOGIN_BODY);
  });

  it('keeps the text/plain content type Apps Script requires', async () => {
    const calls = stubUpstream(() => ok({}));

    await handleApiRequest(post(), env());

    // application/json would trigger a preflight Apps Script cannot answer.
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(headers['Content-Type']).toBe('text/plain;charset=utf-8');
  });

  it('follows the redirect server-side — the reason this proxy exists', async () => {
    const calls = stubUpstream(() => ok({}));

    await handleApiRequest(post(), env());

    // Apps Script 302s to script.googleusercontent.com. Followed here, that is
    // ordinary; followed in the browser it is a cross-origin hop that fails.
    expect(calls[0]?.init.redirect).toBe('follow');
  });

  it('returns the backend envelope unchanged, as same-origin JSON', async () => {
    stubUpstream(() => ok({ token: 'TEST_ONLY-token', user: { email: 'a@b.invalid' } }));

    const response = await handleApiRequest(post(), env());
    const body = (await response.json()) as { ok: boolean; data: { token: string } };

    expect(response.status).toBe(200);
    expect(response.headers.get('Content-Type')).toContain('application/json');
    expect(body.ok).toBe(true);
    expect(body.data.token).toBe('TEST_ONLY-token');
  });

  it('passes a backend FAILURE envelope through as 200', async () => {
    stubUpstream(
      () =>
        new Response(
          JSON.stringify({
            ok: false,
            requestId: 'TEST_ONLY-request-id',
            error: { code: 'AUTH_INVALID', message: 'Invalid email or password.' },
          }),
          { status: 200 },
        ),
    );

    const response = await handleApiRequest(post(), env());
    const body = (await response.json()) as { ok: boolean; error: { code: string } };

    /*
     * A wrong password is a normal reply, not a transport failure. Apps Script
     * cannot set a status code, so the outcome lives in the envelope — and the
     * client reads it there. Passing a status through would make the UI report
     * a network problem for a mistyped password.
     */
    expect(response.status).toBe(200);
    expect(body.error.code).toBe('AUTH_INVALID');
  });

  it('never sends credentials of its own', async () => {
    const calls = stubUpstream(() => ok({}));

    await handleApiRequest(post(), env());

    // The session token travels inside the body, as it always has. The proxy
    // adds no cookie, no Authorization header, and no identity.
    const headers = calls[0]?.init.headers as Record<string, string>;
    expect(Object.keys(headers)).toEqual(['Content-Type']);
    expect(calls[0]?.init.credentials).toBeUndefined();
  });
});

describe('failure modes the client already understands', () => {
  it('reports an unreachable backend as NETWORK_ERROR, echoing the requestId', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new Error('upstream down'))),
    );

    const response = await handleApiRequest(post(), env());
    const body = (await response.json()) as { requestId: string; error: { code: string } };

    expect(body.error.code).toBe('NETWORK_ERROR');
    // The reference the UI shows the user. Losing it would make this the one
    // failure nobody could trace back to a request.
    expect(body.requestId).toBe('TEST_ONLY-request-id');
  });

  it('reports a missing endpoint as CONFIG_MISSING rather than a network fault', async () => {
    stubUpstream(() => ok({}));

    const response = await handleApiRequest(post(), env({ GAS_ENDPOINT: '' }));
    const body = (await response.json()) as { error: { code: string } };

    expect(body.error.code).toBe('CONFIG_MISSING');
  });

  it('refuses a non-POST without troubling the upstream', async () => {
    const calls = stubUpstream(() => ok({}));

    const response = await handleApiRequest(
      new Request(`https://example.invalid${API_PATH}`, { method: 'GET' }),
      env(),
    );

    expect(response.status).toBe(405);
    expect(calls).toHaveLength(0);
  });

  it('still produces an envelope when the request body is not JSON', async () => {
    stubUpstream(() => ok({}));

    const response = await handleApiRequest(post('not json at all'), env());

    // Forwarded anyway — the backend is the validator, not this proxy.
    expect(response.status).toBe(200);
  });

  it('treats an empty upstream body as BAD_RESPONSE', async () => {
    stubUpstream(() => new Response('', { status: 500 }));

    const response = await handleApiRequest(post(), env());
    const body = (await response.json()) as { error: { code: string } };

    expect(body.error.code).toBe('BAD_RESPONSE');
  });
});

/* -------------------------------------------------------------------------- */

describe('the route constant', () => {
  it('is the literal every other copy is pinned to', () => {
    /*
     * The Worker routes on it, the frontend calls it, and verify-build accepts
     * a bundle carrying it. None of the three can import from the others —
     * different runtimes, different tsconfig projects — so each pins the same
     * literal in its own test. Changing one without the others fails a test.
     *
     * Peers: src/config/env.test.ts, scripts/verify-build.test.ts.
     */
    expect(API_PATH).toBe('/api/gas');
  });
});

/* -------------------------------------------------------------------------- */

describe('every response says which leg produced it', () => {
  it('marks a successful upstream, and preserves its pre-normalised status', async () => {
    stubUpstream(() => ok({ status: 'ok' }));

    const response = await handleApiRequest(post(), env());

    expect(response.headers.get(PROXY_STAGE_HEADER)).toBe('upstream-ok');
    expect(response.headers.get('x-gas-upstream-status')).toBe('200');
  });

  it('marks an unreachable upstream, and carries the REAL reason', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() => Promise.reject(new Error('TEST_ONLY dns failure'))),
    );

    const response = await handleApiRequest(post(), env());
    const body = (await response.json()) as { error: { code: string; message: string } };

    expect(response.headers.get(PROXY_STAGE_HEADER)).toBe('upstream-failed');
    /*
     * The code stays NETWORK_ERROR so the UI is unchanged, but the message is
     * no longer the same sentence the client shows for its OWN fetch failing.
     * That collision made a proxy fault and a browser fault look identical.
     */
    expect(body.error.code).toBe('NETWORK_ERROR');
    expect(body.error.message).toContain('TEST_ONLY dns failure');
    expect(body.error.message).not.toBe('Could not reach the server. Check your connection and try again.');
  });

  it('marks a missing GAS_ENDPOINT distinctly from a network fault', async () => {
    stubUpstream(() => ok({}));

    const response = await handleApiRequest(post(), env({ GAS_ENDPOINT: '' }));

    expect(response.headers.get(PROXY_STAGE_HEADER)).toBe('config-missing');
  });

  it('marks an empty upstream body', async () => {
    stubUpstream(() => new Response('', { status: 500 }));

    const response = await handleApiRequest(post(), env());

    expect(response.headers.get(PROXY_STAGE_HEADER)).toBe('upstream-empty');
  });

  it('marks a refused method', async () => {
    const response = await handleApiRequest(
      new Request(`https://example.invalid${API_PATH}`, { method: 'GET' }),
      env(),
    );

    expect(response.headers.get(PROXY_STAGE_HEADER)).toBe('method-not-allowed');
  });
});
