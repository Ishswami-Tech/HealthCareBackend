/**
 * Where clients open the gateway checkout for a payment intent.
 *
 * Cashfree (and Razorpay) only accept checkouts from domains/apps they have approved. The approved
 * origin is the Ishswami payment bridge (ishswami.in/payments/start); the web portal's own domain
 * and the mobile app package are not. The mobile app reads `checkoutMode` from the intent
 * (`intent.checkoutMode` or `intent.metadata.checkoutMode`): 'bridge' sends the patient to the
 * bridge instead of the native gateway SDK. The web portal always uses the bridge on deployed
 * builds and ignores this field.
 */

/** Value the mobile app understands as "open this order on the payment bridge". */
export const BRIDGE_CHECKOUT_MODE = 'bridge';

/**
 * Providers the bridge page can open from the fields an intent carries (Cashfree: order id +
 * payment session id; Razorpay: order id + `metadata.razorpayKeyId`). PhonePe and the other
 * adapters are not listed: the bridge cannot open them from the mobile payload, so those keep the
 * app's native flow.
 */
const BRIDGE_CHECKOUT_PROVIDERS: ReadonlySet<string> = new Set(['cashfree', 'razorpay']);

/** 'bridge' when the intent's provider must be opened on the payment bridge, otherwise undefined. */
export function resolveCheckoutMode(provider: string | undefined): string | undefined {
  const normalized = (provider ?? '').trim().toLowerCase();
  return BRIDGE_CHECKOUT_PROVIDERS.has(normalized) ? BRIDGE_CHECKOUT_MODE : undefined;
}
