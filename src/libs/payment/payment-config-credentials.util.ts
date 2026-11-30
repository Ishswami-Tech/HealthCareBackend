/**
 * Clinic payment-config credentials: what each gateway needs to be usable, how an admin update is
 * merged with what is stored, and what the sanitized config response may expose.
 *
 * - Each provider lists the credential fields its adapter refuses to initialize without (each field
 *   with the aliases the adapter or the admin form accept). `hasCredentials` is derived from these,
 *   not from "the credentials object has some key" (it always has `environment`).
 * - An update merges per provider: blank incoming values keep the stored value (secrets are never
 *   sent back to the form, so a blank field means "unchanged"), including `environment`.
 * - Omitting `fallback` keeps the clinic's stored fallback list; only an explicit list replaces it.
 * - Switching the primary to a provider that would still miss required fields is rejected.
 *
 * Pure (no DI) so the rules are unit tested directly; the controller only wires them.
 */
import { BadRequestException } from '@nestjs/common';
import { PaymentProvider } from '@core/types/payment.types';
import type { ClinicPaymentConfig, PaymentProviderConfig } from '@core/types/payment.types';

/** One required credential: the canonical name and every accepted alias. */
interface RequiredCredentialField {
  name: string;
  aliases: readonly string[];
}

const field = (name: string, ...aliases: string[]): RequiredCredentialField => ({
  name,
  aliases: [name, ...aliases],
});

/** Fields each adapter requires (see the adapters' `initialize`). */
const REQUIRED_PROVIDER_CREDENTIALS: Readonly<
  Partial<Record<PaymentProvider, readonly RequiredCredentialField[]>>
> = {
  [PaymentProvider.RAZORPAY]: [
    field('keyId', 'key_id', 'razorpayKeyId'),
    field('keySecret', 'key_secret', 'razorpayKeySecret'),
  ],
  [PaymentProvider.CASHFREE]: [
    field('appId', 'app_id', 'apiKey', 'x_client_id', 'cashfreeAppId'),
    field('secretKey', 'secret_key', 'x_client_secret', 'cashfreeSecretKey'),
  ],
  [PaymentProvider.PHONEPE]: [
    field('clientId', 'client_id', 'phonepeClientId'),
    field('clientSecret', 'client_secret', 'phonepeClientSecret'),
  ],
  [PaymentProvider.ZOHO]: [field('accountId', 'account_id'), field('accessToken', 'access_token')],
  [PaymentProvider.EASEBUZZ]: [
    field('merchantKey', 'merchant_key'),
    field('merchantSalt', 'merchant_salt'),
  ],
  [PaymentProvider.PAYTM]: [
    field('merchantId', 'merchant_id'),
    field('merchantKey', 'merchant_key'),
  ],
  [PaymentProvider.PAYU]: [
    field('merchantKey', 'merchant_key'),
    field('merchantSalt', 'merchant_salt'),
  ],
};

/** Admin-form names -> the provider-neutral names the adapters read. */
const CREDENTIAL_ALIASES_TO_NORMALIZE: ReadonlyArray<readonly [string, string]> = [
  ['razorpayKeyId', 'keyId'],
  ['razorpayKeySecret', 'keySecret'],
  ['cashfreeAppId', 'appId'],
  ['cashfreeSecretKey', 'secretKey'],
  ['phonepeClientId', 'clientId'],
  ['phonepeClientSecret', 'clientSecret'],
  ['industryType', 'industryTypeId'],
];

type CredentialRecord = Record<string, unknown>;

function isFilled(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isEncryptedBlob(credentials: CredentialRecord): boolean {
  return isFilled(credentials['encrypted']);
}

/** Required credential fields (canonical names) that are absent or blank. */
export function getMissingRequiredCredentials(
  provider: PaymentProvider,
  credentials: CredentialRecord | undefined | null
): string[] {
  const required = REQUIRED_PROVIDER_CREDENTIALS[provider];
  if (!required) return [];
  const values = credentials || {};
  return required
    .filter(requirement => !requirement.aliases.some(alias => isFilled(values[alias])))
    .map(requirement => requirement.name);
}

/**
 * Whether the provider has everything it needs to be initialized. An encrypted blob is trusted
 * (it cannot be inspected here). For a provider without a known requirement list, any non-empty
 * value other than `environment` counts.
 */
export function hasProviderCredentials(
  provider: PaymentProvider | undefined,
  credentials: CredentialRecord | undefined | null
): boolean {
  if (!provider || !credentials) return false;
  if (isEncryptedBlob(credentials)) return true;
  if (!REQUIRED_PROVIDER_CREDENTIALS[provider]) {
    return Object.entries(credentials).some(
      ([key, value]) => key !== 'environment' && isFilled(value)
    );
  }
  return getMissingRequiredCredentials(provider, credentials).length === 0;
}

/** The stored, non-secret gateway environment (e.g. `sandbox` / `production`), if any. */
export function getProviderEnvironment(
  credentials: CredentialRecord | undefined | null
): string | undefined {
  const environment = credentials?.['environment'];
  return isFilled(environment) ? environment.trim() : undefined;
}

/**
 * Stored credentials overlaid with the non-blank incoming values. A blank / missing incoming value
 * (including `environment`) keeps the stored one. Admin-form names are copied to the names the
 * adapters read.
 */
export function mergeProviderCredentials(
  existing: CredentialRecord | undefined | null,
  incoming: CredentialRecord | undefined | null
): Record<string, string> {
  const merged: Record<string, string> = {};
  for (const [key, value] of Object.entries(existing || {})) {
    if (typeof value === 'string') merged[key] = value;
  }
  for (const [key, value] of Object.entries(incoming || {})) {
    if (isFilled(value)) merged[key] = key === 'environment' ? value.trim() : value;
  }
  for (const [from, to] of CREDENTIAL_ALIASES_TO_NORMALIZE) {
    if (isFilled(merged[from])) merged[to] = merged[from];
  }
  return merged;
}

/** The incoming provider entry of an update request. */
export interface IncomingProviderConfig {
  provider: PaymentProvider;
  enabled: boolean;
  credentials: Record<string, string>;
  priority?: number;
}

export interface IncomingPaymentSettings {
  primary: IncomingProviderConfig;
  fallback?: IncomingProviderConfig[];
}

type StoredPayment = ClinicPaymentConfig['payment'];

const isEnvironmentEntry = (entry: PaymentProviderConfig | undefined): boolean =>
  entry?.source === 'environment';

/** Credentials the clinic itself stored for `provider` (server-environment entries excluded). */
function storedCredentialsFor(
  provider: PaymentProvider,
  entries: ReadonlyArray<PaymentProviderConfig | undefined>
): CredentialRecord | undefined {
  const match = entries.find(entry => entry?.provider === provider && !isEnvironmentEntry(entry));
  return match?.credentials as CredentialRecord | undefined;
}

/**
 * Server-environment credentials for `provider`. Never persisted into the clinic config, but
 * PaymentConfigService overlays them onto the clinic's entry for the same provider at read time,
 * so they count when deciding whether a switched primary is usable.
 */
function environmentCredentialsFor(
  provider: PaymentProvider,
  entries: ReadonlyArray<PaymentProviderConfig | undefined>
): CredentialRecord {
  const match = entries.find(entry => entry?.provider === provider && isEnvironmentEntry(entry));
  return (match?.credentials as CredentialRecord | undefined) || {};
}

/**
 * Merges an admin update into the stored primary/fallback providers.
 *
 * @throws BadRequestException when the primary switches to a provider that would still be missing
 *   required credentials (saving it would leave the clinic with an unusable gateway).
 */
export function buildUpdatedPaymentProviders(
  stored: StoredPayment,
  incoming: IncomingPaymentSettings
): { primary: PaymentProviderConfig; fallback: PaymentProviderConfig[] } {
  const storedPrimary = stored.primary;
  const storedFallback = stored.fallback || [];
  const primaryProvider = incoming.primary.provider;
  const providerChanged = storedPrimary?.provider !== primaryProvider;

  // Same provider: its stored credentials. Switching: reuse what the clinic already stored for
  // that provider as a fallback, never another provider's credentials.
  const storedPrimaryCredentials = providerChanged
    ? storedCredentialsFor(primaryProvider, storedFallback)
    : (storedPrimary?.credentials as CredentialRecord | undefined);

  const primary: PaymentProviderConfig = {
    ...incoming.primary,
    credentials: mergeProviderCredentials(storedPrimaryCredentials, incoming.primary.credentials),
  };

  const effectivePrimaryCredentials: CredentialRecord = {
    ...environmentCredentialsFor(primaryProvider, storedFallback),
    ...(primary.credentials as CredentialRecord),
  };
  if (providerChanged && !hasProviderCredentials(primaryProvider, effectivePrimaryCredentials)) {
    const missing = getMissingRequiredCredentials(primaryProvider, effectivePrimaryCredentials);
    throw new BadRequestException(
      `Cannot switch the primary payment provider to ${primaryProvider}: missing required credentials (${missing.join(', ') || 'credentials'}).`
    );
  }

  // No `fallback` in the request keeps the clinic's own stored fallbacks (server-environment
  // entries are appended at read time and are not the clinic's to persist).
  const fallback: PaymentProviderConfig[] =
    incoming.fallback === undefined
      ? storedFallback.filter(entry => !isEnvironmentEntry(entry))
      : incoming.fallback.map(entry => ({
          ...entry,
          credentials: mergeProviderCredentials(
            storedCredentialsFor(entry.provider, [...storedFallback, storedPrimary]),
            entry.credentials
          ),
        }));

  return { primary, fallback };
}
