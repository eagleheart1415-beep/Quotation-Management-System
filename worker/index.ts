/**
 * The Worker entry point.
 *
 * ---------------------------------------------------------------------------
 * WHY THIS FILE HOLDS NOTHING BUT THE HANDLER
 * ---------------------------------------------------------------------------
 * workerd requires every NAMED export of the entry module to be a function or
 * an ExportedHandler. A plain `export const API_PATH = '/api/gas'` here makes
 * the runtime refuse to start:
 *
 *   Uncaught TypeError: Incorrect type for map entry 'API_PATH':
 *   the provided value is not of type 'function or ExportedHandler'.
 *
 * That is a deploy-time failure, not a compile-time one — it typechecks, it
 * bundles, and then the Worker will not boot. So the constants and the proxy
 * itself live in `./proxy`, and this file exports the handler and nothing else.
 */

import { API_PATH, handleApiRequest, type ProxyEnv } from './proxy';

export default {
  async fetch(request: Request, env: ProxyEnv): Promise<Response> {
    const url = new URL(request.url);

    if (url.pathname === API_PATH) {
      return handleApiRequest(request, env);
    }

    // Everything else is the SPA. `not_found_handling` in wrangler.jsonc turns
    // an unmatched path into index.html with a 200, so React Router keeps it.
    return env.ASSETS.fetch(request);
  },
};
