/**
 * Cashfree payment links (POST /pg/links) are paid through an order Cashfree creates itself, so the
 * link id is the reference the backend binds a link payment with. The id carries the local payment
 * row it was created for, so a webhook or callback for the link always finds that row (and its
 * clinic) without searching.
 *
 * Format: `plink_<payment uuid without dashes>_<base36 time>` (at most 50 characters, Cashfree's
 * limit; only letters, digits and underscores).
 */
export const PAYMENT_LINK_ID_PREFIX = 'plink_';

const LINK_ID_PATTERN = /^plink_([0-9a-f]{32})_[0-9a-z]{1,12}$/;

export function isPaymentLinkId(value: unknown): boolean {
  return typeof value === 'string' && LINK_ID_PATTERN.test(value);
}

export function buildPaymentLinkId(paymentRowId: string, now: Date = new Date()): string {
  const compact = paymentRowId.replace(/-/g, '').toLowerCase();
  if (!/^[0-9a-f]{32}$/.test(compact)) {
    throw new Error('A payment link needs a payment record id (UUID)');
  }
  return `${PAYMENT_LINK_ID_PREFIX}${compact}_${now.getTime().toString(36)}`;
}

/** The local payment row id (UUID) a payment link id was created for, or null. */
export function paymentRowIdFromLinkId(linkId: unknown): string | null {
  if (typeof linkId !== 'string') {
    return null;
  }
  const match = LINK_ID_PATTERN.exec(linkId);
  if (!match?.[1]) {
    return null;
  }
  const hex = match[1];
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** Payment metadata key holding every link id created for the payment row. */
export const PAYMENT_LINK_IDS_KEY = 'paymentLinkIds';

export function paymentLinkIdsOf(metadata: unknown): string[] {
  if (!metadata || typeof metadata !== 'object') {
    return [];
  }
  const raw = (metadata as Record<string, unknown>)[PAYMENT_LINK_IDS_KEY];
  return Array.isArray(raw)
    ? raw.filter((value): value is string => typeof value === 'string' && isPaymentLinkId(value))
    : [];
}
