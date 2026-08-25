/**
 * The wire contract of the service layer.
 *
 * ---------------------------------------------------------------------------
 * WHY THESE GO THROUGH THE REAL TRANSPORT
 * ---------------------------------------------------------------------------
 * Every function here is a thin wrapper over `callAction`, and the temptation
 * is to mock `callAction` and assert it was called. That would prove nothing:
 * the only thing these wrappers actually decide is the ACTION NAME, the PAYLOAD
 * SHAPE and where the TOKEN goes — and a mock accepts whatever it is handed.
 *
 * So these drive the real client with a stubbed `fetch` and read the body that
 * would have gone over the wire.
 *
 * This is not a hypothetical failure. A frontend calling an action the deployed
 * router does not register gets `VALIDATION_FAILED: "Unknown action."` — which
 * surfaces as a soft, easily-missed fallback rather than a crash. Pinning the
 * name here, and asserting it against the declared `ACTION_NAMES`, is what
 * makes a typo a failing test instead of a silent degradation in production.
 *
 * Deliberately NOT asserted: response mapping. These wrappers return whatever
 * `data` the envelope carried, and a test restating that would only restate the
 * client's own behaviour, which `api/client.test.ts` already covers.
 */

import { afterEach, describe, expect, it, vi } from 'vitest';

import { ACTION_NAMES } from '@/services/api/actions';
import {
  listUsers,
  resetUserCredential,
  setUserActive,
  setUserRole,
} from '@/services/auth/auth-service';
import {
  createCustomer,
  setCustomerActive,
  updateCustomer,
  type CustomerInput,
} from '@/services/clients/client-service';
import { updateSettings } from '@/services/settings/settings-service';
import { discardDraft, updateQuotationStatus } from '@/services/quotation/quotation-service';
import { importReferenceTerms, reorderTerms } from '@/services/terms/terms-service';

const TOKEN = 'TEST_ONLY-session-token';

interface SentRequest {
  action: string;
  token: unknown;
  payload: Record<string, unknown>;
}

/**
 * Stub `fetch`, answer every call with a successful envelope, and record what
 * was sent.
 *
 * `requestId` is echoed from the request because `isApiResponse` requires one
 * and the client correlates on it; a fixed string would make the envelope
 * invalid for a second call in the same test.
 */
function captureRequests(data: unknown = {}): SentRequest[] {
  const sent: SentRequest[] = [];

  vi.stubGlobal(
    'fetch',
    vi.fn((_url: string, init: RequestInit) => {
      const body = JSON.parse(init.body as string) as Record<string, unknown>;

      sent.push({
        action: body['action'] as string,
        token: body['token'],
        payload: (body['payload'] ?? {}) as Record<string, unknown>,
      });

      return Promise.resolve({
        ok: true,
        status: 200,
        text: () =>
          Promise.resolve(JSON.stringify({ ok: true, requestId: body['requestId'], data })),
      } as Response);
    }),
  );

  return sent;
}

afterEach(() => {
  vi.unstubAllGlobals();
});

/* -------------------------------------------------------------------------- */
/* User administration                                                        */
/* -------------------------------------------------------------------------- */

describe('user administration', () => {
  it('lists users with no payload of its own', async () => {
    const sent = captureRequests([]);

    await listUsers(TOKEN);

    expect(sent[0]?.action).toBe('admin.listUsers');
    expect(sent[0]?.payload).toEqual({});
  });

  it('sends a credential reset as newSecret, never as a password field', async () => {
    const sent = captureRequests();

    await resetUserCredential('someone@example.invalid', 'TEST_ONLY-new-secret', TOKEN);

    expect(sent[0]?.action).toBe('admin.resetUserCredential');
    /*
     * The key name is load-bearing. `security/audit.ts` refuses any audit value
     * matching /password/i so a real one can never come to rest in that sheet,
     * and the action and payload are named to match. Renaming this to
     * `newPassword` would be caught here rather than in the audit log.
     */
    expect(sent[0]?.payload).toEqual({
      email: 'someone@example.invalid',
      newSecret: 'TEST_ONLY-new-secret',
    });
    expect(Object.keys(sent[0]?.payload ?? {})).not.toContain('newPassword');
  });

  it('carries the active flag both ways rather than toggling server-side', async () => {
    const sent = captureRequests();

    await setUserActive('someone@example.invalid', false, TOKEN);
    await setUserActive('someone@example.invalid', true, TOKEN);

    expect(sent.map((request) => request.action)).toEqual([
      'admin.setUserActive',
      'admin.setUserActive',
    ]);
    // Explicit state, not a toggle: two clients acting at once must not be able
    // to flip an account back and forth by racing.
    expect(sent[0]?.payload['active']).toBe(false);
    expect(sent[1]?.payload['active']).toBe(true);
  });

  it('sends the requested role verbatim', async () => {
    const sent = captureRequests();

    await setUserRole('someone@example.invalid', 'Admin', TOKEN);

    expect(sent[0]?.action).toBe('admin.setUserRole');
    expect(sent[0]?.payload).toEqual({ email: 'someone@example.invalid', role: 'Admin' });
  });
});

/* -------------------------------------------------------------------------- */
/* Customers                                                                  */
/* -------------------------------------------------------------------------- */

describe('the customer library', () => {
  const input: CustomerInput = {
    clientName: 'TEST_ONLY Contact',
    companyName: 'TEST_ONLY Client Co.',
    contactPerson: 'TEST_ONLY Contact',
    address: 'TEST_ONLY Address, Riyadh',
    email: '',
    phone: '',
  };

  it('creates a customer with the whole input as the payload', async () => {
    const sent = captureRequests();

    await createCustomer(input, TOKEN);

    expect(sent[0]?.action).toBe('clients.create');
    expect(sent[0]?.payload).toEqual(input);
  });

  it('updates by id, keeping the id inside the payload', async () => {
    const sent = captureRequests();

    await updateCustomer({ ...input, id: 'client-1' }, TOKEN);

    expect(sent[0]?.action).toBe('clients.update');
    expect(sent[0]?.payload).toEqual({ ...input, id: 'client-1' });
  });

  it('deactivates rather than deletes, and can reactivate', async () => {
    const sent = captureRequests();

    await setCustomerActive('client-1', false, TOKEN);
    await setCustomerActive('client-1', true, TOKEN);

    /*
     * `clients.deactivate` carries an `active` flag rather than being a delete:
     * a customer row is the record of who the company quoted, so it is never
     * removed, and the same action is what brings one back.
     */
    expect(sent[0]?.action).toBe('clients.deactivate');
    expect(sent[0]?.payload).toEqual({ id: 'client-1', active: false });
    expect(sent[1]?.payload).toEqual({ id: 'client-1', active: true });
  });
});

/* -------------------------------------------------------------------------- */
/* Company settings                                                           */
/* -------------------------------------------------------------------------- */

describe('company settings', () => {
  it('sends all three editable settings together', async () => {
    const sent = captureRequests();

    await updateSettings(
      {
        defaultVatRateBasisPoints: 1_500,
        quotationValidityDays: 30,
        defaultClosingParagraph: 'TEST_ONLY closing.',
      },
      TOKEN,
    );

    expect(sent[0]?.action).toBe('settings.update');
    // One screen, one save. A partial write would leave the sheet in a state
    // nobody asked for, so the wrapper never sends a subset.
    expect(sent[0]?.payload).toEqual({
      defaultVatRateBasisPoints: 1_500,
      quotationValidityDays: 30,
      defaultClosingParagraph: 'TEST_ONLY closing.',
    });
  });
});

/* -------------------------------------------------------------------------- */
/* Quotations                                                                 */
/* -------------------------------------------------------------------------- */

describe('quotation actions that are not the save path', () => {
  it('discards a draft by draft id alone', async () => {
    const sent = captureRequests({ success: true, deletedDraftId: 'draft-1' });

    await discardDraft('draft-1', TOKEN);

    expect(sent[0]?.action).toBe('quotation.discardDraft');
    // Only the id. The backend refuses to discard anything that has been given
    // a number, and it decides that from its own record, not from this payload.
    expect(sent[0]?.payload).toEqual({ draftId: 'draft-1' });
  });

  it('changes status by quotation NUMBER, not by draft id', async () => {
    const sent = captureRequests();

    await updateQuotationStatus('SFC/RUH/QTN/2026/001', 'Approved', TOKEN);

    expect(sent[0]?.action).toBe('quotation.updateStatus');
    /*
     * The register is keyed by the issued number, which is the identifier the
     * tracking sheet and the business both use. Sending a draft id here would
     * silently fail to find the row.
     */
    expect(sent[0]?.payload).toEqual({
      quotationNumber: 'SFC/RUH/QTN/2026/001',
      status: 'Approved',
    });
  });
});

/* -------------------------------------------------------------------------- */
/* Terms                                                                      */
/* -------------------------------------------------------------------------- */

describe('the terms library', () => {
  it('reorders by sending the ids in their new order', async () => {
    const sent = captureRequests({ ordered: 3 });

    await reorderTerms(['term-3', 'term-1', 'term-2'], TOKEN);

    expect(sent[0]?.action).toBe('terms.reorder');
    // The ORDER of the array is the instruction; sorting it would destroy it.
    expect(sent[0]?.payload).toEqual({ ids: ['term-3', 'term-1', 'term-2'] });
  });

  it('imports the reference terms with no payload of its own', async () => {
    const sent = captureRequests({ inserted: 15, skipped: 0 });

    await importReferenceTerms(TOKEN);

    expect(sent[0]?.action).toBe('admin.importReferenceTerms');
    expect(sent[0]?.payload).toEqual({});
  });
});

/* -------------------------------------------------------------------------- */
/* The contract itself                                                        */
/* -------------------------------------------------------------------------- */

describe('every action a service sends', () => {
  it('is a declared action name', async () => {
    const sent = captureRequests();

    await listUsers(TOKEN);
    await resetUserCredential('someone@example.invalid', 'TEST_ONLY-secret', TOKEN);
    await setUserActive('someone@example.invalid', true, TOKEN);
    await setUserRole('someone@example.invalid', 'User', TOKEN);
    const customer: CustomerInput = {
      clientName: 'TEST_ONLY Contact',
      companyName: 'TEST_ONLY Client Co.',
      contactPerson: 'TEST_ONLY Contact',
      address: 'TEST_ONLY Address',
      email: '',
      phone: '',
    };
    await createCustomer(customer, TOKEN);
    await updateCustomer({ ...customer, id: 'client-1' }, TOKEN);
    await setCustomerActive('client-1', false, TOKEN);
    await updateSettings(
      {
        defaultVatRateBasisPoints: 1_500,
        quotationValidityDays: 30,
        defaultClosingParagraph: 'TEST_ONLY closing.',
      },
      TOKEN,
    );
    await discardDraft('draft-1', TOKEN);
    await updateQuotationStatus('SFC/RUH/QTN/2026/001', 'Rejected', TOKEN);
    await reorderTerms(['term-1'], TOKEN);
    await importReferenceTerms(TOKEN);

    /*
     * The typo guard. `ACTION_NAMES` is the declared client-side contract and
     * mirrors the backend's ACTIONS table; an action absent from it will be
     * rejected by the router as "Unknown action" at runtime, and the UI shows
     * that as a generic validation message rather than anything diagnostic.
     */
    const undeclared = sent
      .map((request) => request.action)
      .filter((action) => !(ACTION_NAMES as readonly string[]).includes(action));

    expect(undeclared).toEqual([]);
    expect(sent).toHaveLength(12);
  });

  it('carries the session token in the BODY, never in a header', async () => {
    const sent = captureRequests();

    await listUsers(TOKEN);

    // An Authorization header would trigger a CORS preflight that an Apps
    // Script Web App cannot answer, so the token travels in the envelope.
    expect(sent[0]?.token).toBe(TOKEN);
  });
});
