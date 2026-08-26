/**
 * Frontend environment configuration.
 *
 * Everything here ships in the browser bundle and is therefore PUBLIC.
 * No secret may ever be read through this module — see IMPLEMENTATION_PLAN.md §22.1.
 *
 * Validated at module load so a misconfigured deployment fails immediately with
 * an actionable message, rather than producing `undefined` inside a fetch URL.
 */

import { z } from 'zod';
import { isValidSaudiVatNumber } from '@shared/validation-rules';

/**
 * The company's VAT registration number.
 *
 * Configuration, not content: it is declared here so that changing it is a
 * deployment change, and so that no component, no module under `shared/` and no
 * term template ever contains the literal. `VITE_COMPANY_VAT_NUMBER` overrides
 * it per environment.
 *
 * The backend holds the same value as the `COMPANY_VAT_NUMBER` Script Property
 * and is authoritative for generated documents; this copy exists so the term
 * preview can resolve `{{company.vatNumber}}` without a round trip.
 * `config.test.ts` asserts the two never drift apart.
 */
const DEFAULT_COMPANY_VAT_NUMBER = '313098686600003';

/**
 * The same-origin route the Cloudflare Worker proxies to Apps Script.
 *
 * This is the DEFAULT, and in a hosted deployment it should stay the default:
 * the browser calls its own origin, the Worker follows the Apps Script redirect
 * server-side, and CORS never enters into it. See `worker/index.ts`.
 *
 * Kept in step with `API_PATH` there — `env.test.ts` asserts the two agree.
 */
export const SAME_ORIGIN_API_PATH = '/api/gas';

/** A path, not a URL: same origin as the page, so no CORS and no redirect hop. */
function isSameOriginPath(value: string): boolean {
  return value.startsWith('/') && !value.startsWith('//');
}

const envSchema = z.object({
  /*
   * Either a same-origin path (the default, and what a deployment should use)
   * or a full Apps Script `/exec` URL for calling the backend directly.
   *
   * Direct mode is retained because it is how the Apps Script deployment gets
   * exercised without a Worker in front of it — `npm run dev` against a real
   * backend, and any environment where the proxy is not deployed. It is not the
   * production path: a browser POST to `/exec` is a cross-origin request that
   * must then survive a 302 to script.googleusercontent.com, and that is the
   * thing that fails.
   *
   * The character check stays for both. `new URL()` strips ordinary trailing
   * whitespace, so a stray space or newline is harmless — but a ZERO WIDTH
   * SPACE (U+200B) or NON-BREAKING SPACE (U+00A0) survives into the path as
   * `%E2%80%8B` and earns a 404 carrying no CORS headers, about a URL that is
   * character-for-character correct to the eye. Both are routinely picked up
   * copying a URL out of a rendered page and pasting it into a dashboard.
   */
  VITE_GAS_ENDPOINT: z
    .string()
    .trim()
    .default(SAME_ORIGIN_API_PATH)
    .refine(
      (value) => !/[^\x21-\x7e]/.test(value),
      'VITE_GAS_ENDPOINT contains an invisible or non-ASCII character (often a zero-width or non-breaking space picked up when copying the URL). Delete the value and paste it again.',
    )
    .refine(
      (value) => isSameOriginPath(value) || value.startsWith('https://'),
      'VITE_GAS_ENDPOINT must be a same-origin path such as /api/gas, or a full https URL',
    )
    .refine(
      (value) => isSameOriginPath(value) || value.endsWith('/exec'),
      'A direct VITE_GAS_ENDPOINT must end in /exec. A /dev URL is the always-latest test URL and requires a Google sign-in the SPA cannot complete.',
    ),
  VITE_APP_ENV: z.enum(['development', 'production']).default('development'),
  VITE_COMPANY_VAT_NUMBER: z
    .string()
    .trim()
    .refine(isValidSaudiVatNumber, 'VITE_COMPANY_VAT_NUMBER must be 15 digits, starting and ending with 3')
    .default(DEFAULT_COMPANY_VAT_NUMBER),
});

export interface AppEnv {
  gasEndpoint: string;
  appEnv: 'development' | 'production';
  isProduction: boolean;
  /** Printed on the quotation and resolves `{{company.vatNumber}}`. */
  companyVatNumber: string;
}

export class EnvironmentError extends Error {
  public override readonly name = 'EnvironmentError';
}

function readEnv(): AppEnv {
  // import.meta.env is typed loosely; treat it as unknown and let Zod narrow it.
  const raw = import.meta.env as Record<string, unknown>;

  const configuredVat = raw['VITE_COMPANY_VAT_NUMBER'];

  const configuredEndpoint = raw['VITE_GAS_ENDPOINT'];

  const parsed = envSchema.safeParse({
    /*
     * Empty means "use the default", not "invalid".
     *
     * Zod's `.default()` only fires for `undefined`, and a hosting dashboard
     * hands over an EMPTY STRING for a variable that exists with no value —
     * which is precisely the documented production setting, since production
     * goes through the same-origin proxy. Left unnormalised, the recommended
     * configuration throws at load and the login screen reports a generic
     * "something went wrong".
     */
    VITE_GAS_ENDPOINT:
      typeof configuredEndpoint === 'string' && configuredEndpoint.trim().length > 0
        ? configuredEndpoint
        : undefined,
    VITE_APP_ENV: raw['VITE_APP_ENV'],
    // An unset variable arrives as `undefined` or as the empty string depending
    // on how the build was invoked; both mean "use the default".
    VITE_COMPANY_VAT_NUMBER:
      typeof configuredVat === 'string' && configuredVat.trim().length > 0
        ? configuredVat
        : undefined,
  });

  if (!parsed.success) {
    const details = parsed.error.issues
      .map((issue) => `  - ${issue.path.join('.')}: ${issue.message}`)
      .join('\n');
    throw new EnvironmentError(
      `Invalid frontend environment configuration:\n${details}\n\n` +
        'Copy .env.example to .env.local and set the missing values. ' +
        'See IMPLEMENTATION_PLAN.md §22.',
    );
  }

  const isProduction = parsed.data.VITE_APP_ENV === 'production';
  const configured = parsed.data.VITE_GAS_ENDPOINT;

  /*
   * A PRODUCTION build always goes through the same-origin proxy.
   *
   * A direct `https://script.google.com/.../exec` value is deliberately ignored
   * here rather than honoured. From a browser that endpoint is a cross-origin
   * POST answered with a 302 to a SECOND origin, and it fails as an opaque
   * network error the page can only report as "could not reach the server" —
   * so honouring it would mean shipping the exact bug the Worker exists to fix.
   *
   * It matters that this is decided in CODE and not by configuration. The value
   * is set in a hosting dashboard, inlined by Vite, and then lives only inside a
   * minified chunk on a CDN. A stale entry there was previously enough to route
   * the whole application around the proxy with nothing to show for it, and no
   * way to see that it had happened.
   *
   * Development is left alone: `npm run dev` against a real Apps Script
   * deployment is how the backend gets exercised without a Worker in front of
   * it, and there is no proxy to route through.
   */
  const gasEndpoint =
    isProduction && !isSameOriginPath(configured) ? SAME_ORIGIN_API_PATH : configured;

  return {
    gasEndpoint,
    appEnv: parsed.data.VITE_APP_ENV,
    isProduction,
    companyVatNumber: parsed.data.VITE_COMPANY_VAT_NUMBER,
  };
}

let cached: AppEnv | null = null;

/**
 * Read the validated environment.
 *
 * Lazy rather than eager so that unit tests and Storybook-style rendering can
 * exercise components without a configured endpoint, while any code path that
 * genuinely needs the backend fails loudly.
 */
export function getEnv(): AppEnv {
  cached ??= readEnv();
  return cached;
}

/** Test-only reset so a suite can exercise different environment shapes. */
export function resetEnvCache(): void {
  cached = null;
}
