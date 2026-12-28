// Provider IDs are checked against the installed registry, never resolved as module paths.
export type RegistrarId = string;
export type PurchaseMode = 'disabled' | 'manual' | 'live';
export type Capability = 'check' | 'batch' | 'suggest' | 'estimate' | 'quote' | 'resale';
export type AvailabilityStatus = 'available' | 'premium' | 'registered' | 'reserved' |
  'restricted' | 'unavailable' | 'unsupported' | 'unknown' | 'failed';
export type Evidence = 'registry' | 'registrar' | 'rdap' | 'indexed' | 'whois' | 'dns';

export interface ProviderStatus {
  id: RegistrarId;
  name: string;
  upstream: string;
  capabilities: Capability[];
  enabled: boolean;
  configured: boolean;
  missing: string[];
  missingByOperation: Partial<Record<Capability, string[]>>;
  explicitOnly: boolean;
  rateLimits?: { units: 'domains' | 'requests'; limit: number; windowMs: number }[];
  metered: boolean;
  meteredOperations: Capability[];
  batchSize: number;
  supportsEstimatedPricing: boolean;
  supportsExactLookup: boolean;
  supportsLivePurchase: boolean;
  usable: Capability[];
  notes: string[];
}

export interface AvailabilitySignal {
  source: RegistrarId;
  upstream: string;
  status: AvailabilityStatus;
  evidence: Evidence;
  available: boolean | null;
  checkedAt: string;
  note?: string;
}

export interface Price {
  seller?: string;
  currency: string;
  /** First year in major currency units. Never a multi-year total. */
  registrationCost?: number;
  minimumRegistrationYears?: number;
  totalInitialCost?: number;
  reportedAmount?: number;
  renewalTermCost?: number;
  renewalCost?: number;
  transferCost?: number;
  mandatoryFees?: number;
  feesIncluded?: boolean;
  premium?: boolean;
  promotion?: string;
  unit?: string;
  note?: string;
  exact?: boolean;
}

export interface PriceQuote extends Price {
  registrar: RegistrarId;
  registrarName: string;
  upstream: string;
  available?: boolean | null;
  exact: boolean;
  checkedAt: string;
}

export interface Listing {
  domain: string;
  price?: number;
  currency?: string;
  kind?: string;
  url?: string;
  endsAt?: string;
  renewalCost?: number;
  transferCost?: number;
  nextBid?: number;
  minimumOffer?: number;
  regularPrice?: number;
  leaseToOwn?: { months: number; total: number; monthlyPayment: number; finalPayment: number; downPayment: number; firstPayment: number }[];
  upstream?: string;
  asOf?: string;
}

export interface ProviderIssue {
  provider: string;
  operation: Capability;
  reason: string;
  retryAfter?: number;
  httpStatus?: number;
  retryable?: boolean;
}

export interface DomainComparison {
  domain: string;
  sld: string;
  tld: string;
  consensusAvailable: boolean | null;
  status: AvailabilityStatus;
  conflict: boolean;
  availabilitySignals: AvailabilitySignal[];
  quotes: PriceQuote[];
  cheapestQuote: PriceQuote | null;
  livePurchasableVia: RegistrarId[];
  issues: ProviderIssue[];
}

export interface DiscoveryCandidate {
  domain: string;
  sld: string;
  tld: string;
  availability: boolean | null;
  estimatedRegistrationCost?: number;
  estimatedCostSource?: RegistrarId;
  score: number;
  reasons: string[];
}

export interface DomainAssessment {
  domain: string;
  score: number;
  availability: boolean | null;
  brandabilityScore: number;
  fitScore: number;
  tldScore: number;
  costScore: number;
  estimatedRegistrationCost?: number;
  reasons: string[];
}

export interface PurchasePlan {
  domain: string;
  recommendedRegistrar: RegistrarId | null;
  canPurchaseNow: boolean;
  purchaseMode: PurchaseMode;
  cheapestQuote: PriceQuote | null;
  purchaseQuote: PriceQuote | null;
  guardPhrase: string | null;
  expiresAt?: string;
  nextSteps: string[];
  warnings: string[];
}

export interface RegistrationRequest {
  domain: string;
  registrar: RegistrarId;
  guardPhrase: string;
}

export interface RegistrationResult {
  registrar: RegistrarId;
  mode: PurchaseMode;
  liveAttempted: boolean;
  success: boolean;
  requestSummary: Record<string, unknown>;
  response: unknown;
}
