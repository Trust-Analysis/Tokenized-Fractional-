import type { AssetInput } from './asset-input.js';
import { warnOnIncompatibleCombination, type CompatibilityReport } from './compatibility.js';

export interface Asset extends Partial<Pick<AssetInput, 'title' | 'location' | 'description' | 'assetType'>> {
  contractId: string;
  imageUrl?: string;
  totalValuation?: number | string;
  [key: string]: unknown;
}

export interface Pagination {
  total: number;
  page: number;
  limit: number;
  totalPages: number;
}

export interface AssetList {
  data: Asset[];
  pagination: Pagination;
}

export interface AssetQuery {
  assetType?: string;
  location?: string;
  search?: string;
  page?: number;
  limit?: number;
}

export interface PriceHistoryQuery {
  from?: string;
  to?: string;
  resolution?: 'raw' | 'hour' | 'day';
  limit?: number;
  offset?: number;
}

export interface PriceHistoryPoint {
  timestamp: string;
  price: number;
  volume: number;
  transactions: number;
}

export interface PriceHistory {
  contractId: string;
  data: PriceHistoryPoint[];
  pagination: {
    total: number;
    limit: number;
    offset: number;
    hasNext: boolean;
  };
}

export interface RwaApiClientOptions {
  baseUrl: string;
  apiKey?: string;
  fetch?: typeof fetch;
  headers?: HeadersInit;
}

export interface ApiErrorOptions {
  headers?: HeadersInit;
  requestId?: string;
  retryAfter?: number;
}

function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (/^\d+$/.test(trimmed)) return Number(trimmed);
  const retryAt = Date.parse(trimmed);
  if (Number.isNaN(retryAt)) return undefined;
  return Math.max(0, Math.ceil((retryAt - Date.now()) / 1000));
}

export class ApiError extends Error {
  readonly status: number;
  readonly body: unknown;
  /** Response headers from the failed request (empty when none were supplied). */
  readonly headers: Headers;
  /** Value of the `X-Request-ID` response header, for support correlation. */
  readonly requestId?: string;
  /** `Retry-After` in seconds, parsed from either seconds or an HTTP date. */
  readonly retryAfter?: number;

  constructor(status: number, body: unknown, options: ApiErrorOptions = {}) {
    const message = typeof body === 'object' && body !== null && 'error' in body
      ? String((body as { error: unknown }).error)
      : `API request failed with status ${status}`;
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.body = body;
    this.headers = new Headers(options.headers);
    this.requestId = options.requestId ?? this.headers.get('x-request-id') ?? undefined;
    this.retryAfter = options.retryAfter ?? parseRetryAfter(this.headers.get('retry-after'));
  }
}

export class RwaApiClient {
  private readonly baseUrl: string;
  private readonly apiKey?: string;
  private readonly requestFetch: typeof fetch;
  private readonly defaultHeaders: HeadersInit;

  constructor(options: RwaApiClientOptions) {
    if (!options.baseUrl) throw new Error('RwaApiClient requires a baseUrl');
    this.baseUrl = options.baseUrl.replace(/\/$/, '').replace(/\/api\/(?:v1|v1\/$)/, '');
    this.apiKey = options.apiKey;
    this.requestFetch = options.fetch ?? globalThis.fetch;
    this.defaultHeaders = options.headers ?? {};
  }

  async listAssets(query: AssetQuery = {}): Promise<AssetList> {
    return this.get<AssetList>('/rwa', query);
  }

  async searchAssets(query: AssetQuery & { search: string }): Promise<AssetList> {
    return this.get<AssetList>('/rwa/search', query);
  }

  async getPriceHistory(contractId: string, query: PriceHistoryQuery = {}): Promise<PriceHistory> {
    return this.get<PriceHistory>(`/rwa/${encodeURIComponent(contractId)}/price-history`, query);
  }

  async getHealth(): Promise<Record<string, unknown>> {
    return this.get<Record<string, unknown>>('/api-monitor/health');
  }

  private async get<T>(path: string, query: object = {}): Promise<T> {
    const url = new URL(`/api/v1${path}`, `${this.baseUrl}/`);
    Object.entries(query).forEach(([key, value]) => {
      if (value !== undefined && value !== null && value !== '') url.searchParams.set(key, String(value));
    });

    const response = await this.requestFetch(url, {
      headers: {
        Accept: 'application/json',
        ...this.defaultHeaders,
        ...(this.apiKey ? { 'x-api-key': this.apiKey } : {}),
      },
    });
    let body: unknown = null;
    if (typeof response.text === 'function') {
      const rawText = await response.text();
      if (rawText.length > 0) {
        try {
          body = JSON.parse(rawText);
        } catch {
          // Keep the raw text (HTML, plain text from nginx, etc.) instead of null.
          body = rawText;
        }
      }
    } else {
      // Minimal Response-shaped mocks used by older integrations only expose json().
      body = await response.json().catch(() => null);
    }
    if (!response.ok) {
      throw new ApiError(response.status, body, { headers: response.headers });
    }
    return body as T;
  }

  /**
   * Deployed REST API version, read from `GET /api-docs.json`
   * (`info.version` of the backend OpenAPI spec). Returns null when the
   * deployment does not expose the spec.
   */
  async getApiVersion(): Promise<string | null> {
    try {
      const url = new URL('/api-docs.json', `${this.baseUrl}/`);
      const response = await this.requestFetch(url, {
        headers: {
          Accept: 'application/json',
          ...this.defaultHeaders,
          ...(this.apiKey ? { 'x-api-key': this.apiKey } : {}),
        },
      });
      if (!response.ok) return null;
      const body = (await response.json()) as { info?: { version?: unknown } };
      return typeof body?.info?.version === 'string' ? body.info.version : null;
    } catch {
      return null;
    }
  }

  /**
   * Check the deployed REST API version against the SDK compatibility
   * matrix (Issue #888) and warn on a known-incompatible combination.
   * Never throws; versions that cannot be determined are skipped.
   */
  async checkCompatibility(
    warn: (message: string) => void = console.warn,
  ): Promise<CompatibilityReport> {
    const apiVersion = await this.getApiVersion();
    return warnOnIncompatibleCombination({ apiVersion }, warn);
  }
}
