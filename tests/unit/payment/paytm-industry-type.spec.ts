/// <reference types="jest" />
/**
 * Paytm industry type: the clinic admin form stores it as `industryType`, the adapter read only
 * `industryTypeId` and silently fell back to 'Retail'.
 */
jest.mock('@infrastructure/http', () => ({ HttpService: class {} }));
jest.mock('@logging', () => ({ LoggingService: class {} }));

import { PaytmBusinessPaymentAdapter } from '@payment/adapters/paytm/paytm-payment.adapter';
import { PaymentProvider } from '@core/types';
import { mergeProviderCredentials } from '@payment/payment-config-credentials.util';

function industryTypeOf(credentials: Record<string, string>): string {
  const adapter = new PaytmBusinessPaymentAdapter(
    { log: jest.fn().mockResolvedValue(undefined) } as never,
    {} as never
  );
  adapter.initialize({
    provider: PaymentProvider.PAYTM,
    enabled: true,
    credentials: { merchantId: 'MID', merchantKey: 'MKEY', ...credentials },
  });
  return (adapter as unknown as { industryTypeId: string }).industryTypeId;
}

describe('PaytmBusinessPaymentAdapter industry type', () => {
  it('accepts the admin-form name industryType', () => {
    expect(industryTypeOf({ industryType: 'Hospital' })).toBe('Hospital');
  });

  it('prefers industryTypeId when both are stored', () => {
    expect(industryTypeOf({ industryTypeId: 'Healthcare', industryType: 'Hospital' })).toBe(
      'Healthcare'
    );
  });

  it("defaults to 'Retail' when neither is stored", () => {
    expect(industryTypeOf({})).toBe('Retail');
  });

  it('copies industryType to industryTypeId when a config is saved', () => {
    expect(mergeProviderCredentials({}, { industryType: 'Hospital' })).toMatchObject({
      industryType: 'Hospital',
      industryTypeId: 'Hospital',
    });
  });
});
