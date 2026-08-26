/**
 * The Cloudflare Worker: static assets, plus one same-origin API route.
 *
 * ---------------------------------------------------------------------------
 * WHY THE BROWSER NO LONGER CALLS APPS SCRIPT DIRECTLY
 * ---------------------------------------------------------------------------
 * An Apps Script Web App answers `/exec` with a 302 to
 * `script.googleusercontent.com`. Server to server that is unremarkable — the
 * first hop even carries `access-control-allow-origin: *`. From a browser it is
 * a cross-origin POST that must survive a redirect to a SECOND origin, and the
 * whole chain has to satisfy CORS at every hop. That is the part that fails,
 * and it fails as an opaque network error the page can only report as "could
 * not reach the server".
 *
 * A Worker sits on the same origin as the page, so the browser's request is
 * same-origin and CORS never enters into it. The redirect is followed here,
 * server-side, where it is ordinary.
 *
 * ---------------------------------------------------------------------------
 * THE CONTRACT IS UNCHANGED
 * ---------------------------------------------------------------------------
 * The body is forwarded VERBATIM and the reply is returned VERBATIM. This
 * proxy does not parse, validate, reshape or authorise anything: the envelope
 * the browser sends is the envelope Apps Script receives, and the envelope Apps
 * Script returns is the envelope the browser reads. Every action keeps working
 * — including `auth.login` — because nothing here knows what an action is.
 *
 * The session token stays inside that body, as it always has. This proxy adds
 * no credentials of its own and holds no secret: `GAS_ENDPOINT` is a URL, and
 * DEPLOYMENT.md §2.3 explains at length why that URL is not a secret.
 */

/** Only what this Worker uses. Avoids a dependency on the full Workers types. */
export interface ProxyEnv {
  /**
   * The Apps Script Web App `/exec` URL.
   *
   * A Worker VARIABLE, not a `VITE_` build variable: it is read here at request
   * time, so changing it takes effect without rebuilding the frontend. That is
   * the point — it stops the endpoint being baked into a bundle on a CDN where
   * nobody can see which value shipped.
   */
  GAS_ENDPOINT?: string | undefined;
  /** The static-asset binding declared in wrangler.jsonc. */
  ASSETS: { fetch: (request: Request) => Promise<Response> };
}

/** The one same-origin route the SPA calls. */
export const API_PATH = '/api/gas';

/**
 * Names which leg of the chain produced the response.
 *
 * ---------------------------------------------------------------------------
 * WHY A HEADER AND NOT JUST THE ENVELOPE
 * ---------------------------------------------------------------------------
 * The client maps an error CODE to a fixed user-facing sentence, so a proxy
 * failure and a browser-side failure can render identically. They did: this
 * proxy answered an unreachable upstream with `NETWORK_ERROR`, whose message is
 * the same "Could not reach the server" the client shows when its own fetch
 * throws. Three different faults, one indistinguishable screen — and no way to
 * tell whether the request even reached the Worker.
 *
 * The header is visible on the response itself, so ONE look at the network tab
 * says where it broke:
 *
 *   (absent)          the Worker never ran — the browser is not calling
 *                     /api/gas, or the deployed Worker has no such route
 *   upstream-ok       Apps Script answered; any error is the backend's own
 *   upstream-failed   the Worker could not reach Apps Script
 *   upstream-timeout  Apps Script did not answer in time
 *   upstream-empty    Apps Script answered with no body
 *   config-missing    GAS_ENDPOINT is not set on the Worker
 *   method-not-allowed
 */
export const PROXY_STAGE_HEADER = 'x-gas-proxy';

/**
 * Apps Script executions are capped at six minutes; the client gives up at 60s.
 * This sits between the two so the Worker is never the thing that hangs.
 */
export const UPSTREAM_TIMEOUT_MS = 70_000;

/**
 * Reply with the same envelope shape the backend uses, so the client's existing
 * error handling applies unchanged.
 *
 * `requestId` is echoed from the caller's own body when it can be read, because
 * the UI shows it to the user as a reference. A proxy-level failure that lost
 * it would be the one error nobody could trace.
 */
function envelope(
  requestId: string,
  code: string,
  message: string,
  stage: string,
  status = 200,
): Response {
  return new Response(JSON.stringify({ ok: false, requestId, error: { code, message } }), {
    status,
    headers: {
      'Content-Type': 'application/json;charset=utf-8',
      'Cache-Control': 'no-store',
      // See PROXY_STAGE_HEADER.
      [PROXY_STAGE_HEADER]: stage,
    },
  });
}

/** Best effort: a malformed body still gets an envelope, just without the id. */
function readRequestId(raw: string): string {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed === 'object' && parsed !== null) {
      const id = (parsed as Record<string, unknown>)['requestId'];
      if (typeof id === 'string' && id.length > 0) return id;
    }
  } catch {
    // Falls through to the placeholder below.
  }
  return 'unknown';
}

/**
 * Forward one API call to Apps Script.
 *
 * Exported separately from `fetch` so it can be tested against a stubbed
 * upstream, without a Workers runtime.
 */
export async function handleApiRequest(request: Request, env: ProxyEnv): Promise<Response> {
  if (request.method !== 'POST') {
    // The backend speaks one verb. Answering anything else here keeps a stray
    // GET — a browser prefetch, someone pasting the URL — out of the upstream.
    return envelope(
      'unknown',
      'VALIDATION_FAILED',
      'This endpoint accepts POST only.',
      'method-not-allowed',
      405,
    );
  }

  const raw = await request.text();
  const requestId = readRequestId(raw);

  const endpoint = env.GAS_ENDPOINT?.trim();
  if (endpoint === undefined || endpoint.length === 0) {
    return envelope(
      requestId,
      'CONFIG_MISSING',
      'GAS_ENDPOINT is not set on the Worker.',
      'config-missing',
    );
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => {
    controller.abort();
  }, UPSTREAM_TIMEOUT_MS);

  try {
    const upstream = await fetch(endpoint, {
      method: 'POST',
      // Unchanged from what the browser used to send. Apps Script reads
      // `e.postData.contents`, and `text/plain` is what keeps this a request it
      // will accept without a preflight it cannot answer.
      headers: { 'Content-Type': 'text/plain;charset=utf-8' },
      body: raw,
      // The 302 to script.googleusercontent.com, followed here rather than in
      // the browser. This is the entire reason this Worker exists.
      redirect: 'follow',
      signal: controller.signal,
    });

    const text = await upstream.text();

    /*
     * Always 200 to the browser when the upstream produced a body.
     *
     * Apps Script cannot set a status code — it carries the outcome inside the
     * envelope, and `ok: false` is a normal, expected reply. Passing a Google
     * status through would make the client treat a perfectly good error
     * envelope as a transport failure and show the wrong message.
     *
     * An EMPTY body is different: there is no envelope to read, so the status
     * is the only information there is, and it is passed through.
     */
    if (text.trim().length === 0) {
      return envelope(
        requestId,
        'BAD_RESPONSE',
        `Apps Script answered ${String(upstream.status)} with an empty body.`,
        'upstream-empty',
        upstream.status,
      );
    }

    return new Response(text, {
      status: 200,
      headers: {
        'Content-Type': 'application/json;charset=utf-8',
        'Cache-Control': 'no-store',
        [PROXY_STAGE_HEADER]: 'upstream-ok',
        // The status BEFORE this proxy normalised it to 200, so a Google-side
        // problem is still legible from the response alone.
        'x-gas-upstream-status': String(upstream.status),
      },
    });
  } catch (cause) {
    const aborted = cause instanceof Error && cause.name === 'AbortError';
    /*
     * The real reason, in the envelope MESSAGE.
     *
     * The client renders the code, not this text, so the screen is unchanged —
     * but the network tab now carries what actually went wrong instead of a
     * sentence indistinguishable from a browser-side failure.
     */
    const reason = cause instanceof Error ? cause.message : String(cause);
    return envelope(
      requestId,
      aborted ? 'TIMEOUT' : 'NETWORK_ERROR',
      aborted
        ? `Apps Script did not answer within ${String(UPSTREAM_TIMEOUT_MS)}ms.`
        : `The Worker could not reach Apps Script: ${reason}`,
      aborted ? 'upstream-timeout' : 'upstream-failed',
    );
  } finally {
    clearTimeout(timeout);
  }
}
