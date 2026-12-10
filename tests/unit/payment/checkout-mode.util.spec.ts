import { describe, expect, it } from '@jest/globals';
import {
  BRIDGE_CHECKOUT_MODE,
  resolveCheckoutMode,
} from '../../../src/libs/payment/checkout-mode.util';

describe('resolveCheckoutMode', () => {
  it('sends Cashfree and Razorpay orders to the payment bridge', () => {
    expect(BRIDGE_CHECKOUT_MODE).toBe('bridge');
    expect(resolveCheckoutMode('cashfree')).toBe('bridge');
    expect(resolveCheckoutMode('razorpay')).toBe('bridge');
    expect(resolveCheckoutMode(' CashFree ')).toBe('bridge');
  });

  it('leaves providers the bridge cannot open from the app payload on their native flow', () => {
    expect(resolveCheckoutMode('phonepe')).toBeUndefined();
    expect(resolveCheckoutMode('zoho')).toBeUndefined();
    expect(resolveCheckoutMode('')).toBeUndefined();
    expect(resolveCheckoutMode(undefined)).toBeUndefined();
  });
});
