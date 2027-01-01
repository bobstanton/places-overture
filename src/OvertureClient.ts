import type { IPlaceExtensionSettings } from 'places-shared/settings';
import { loggedRequestUrl } from 'places-shared/utils';
import { ProviderRateLimitTracker, asRecord, formatProviderApiError, tryParseProviderErrorJson } from 'places-shared/services';
import { overtureFeatures, type OvertureFeature } from './OvertureResults';

export const OVERTURE_BASE_URL = 'https://api.overturemapsapi.com';
const CACHE_DURATION_MS = 15 * 60 * 1000;

export class OvertureClient {
  private readonly quota = new ProviderRateLimitTracker(60000, "overture");
  private cache = new Map<string, { expiresAt: number; features: OvertureFeature[] }>();
  private pending = new Map<string, Promise<OvertureFeature[]>>();
  private blocked = new Map<string, { until: number; message: string }>();

  constructor(private readonly settings: IPlaceExtensionSettings) {}

  async search(path: '/places' | '/addresses' | '/divisions', parameters: URLSearchParams): Promise<OvertureFeature[]> {
    const root = new URL(this.settings.baseUrl?.trim() || OVERTURE_BASE_URL);

    if (!['https:', 'http:'].includes(root.protocol) || root.username || root.password) {
      throw new Error('Overture Maps base URL must use HTTP or HTTPS without embedded credentials.');
    }

    const apiKey = this.settings.apiKey?.trim();

    if (!apiKey) throw new Error('Overture Maps API key is required.');
    const url = `${root.href.replace(/\/+$/, '')}${path}?${parameters.toString()}`;
    const key = `${apiKey}|${url}`;
    const cached = this.cache.get(key);

    if (cached && cached.expiresAt > Date.now()) return cached.features;
    const pending = this.pending.get(key);

    if (pending) return pending;

    for (const bucket of ['*', path]) {
      const blocked = this.blocked.get(bucket);

      if (blocked && Date.now() < blocked.until) throw new Error(blocked.message);
      this.blocked.delete(bucket);
    }

    const work = this.request(url, apiKey, path);

    this.pending.set(key, work);

    try {
      const features = await work;

      this.cache.delete(key);
      this.cache.set(key, { expiresAt: Date.now() + CACHE_DURATION_MS, features });
      if (this.cache.size > 256) this.cache.delete(this.cache.keys().next().value!);

      return features;
    } finally {
      this.pending.delete(key);
    }
  }

  private async request(url: string, apiKey: string, path: string): Promise<OvertureFeature[]> {
    const response = await loggedRequestUrl({
      url, method: 'GET', headers: { 'x-api-key': apiKey, Accept: 'application/json' }, throw: false,
    });

    const headers = Object.fromEntries(Object.entries(response.headers).map(([key, value]) => [key.toLowerCase(), value]));
    this.quota.recordResponse("Search", response.status, {
      "x-ratelimit-limit": headers["x-quota-limit"],
      "x-ratelimit-remaining": headers["x-quota-remaining"],
      "x-ratelimit-reset": headers["x-quota-reset"],
      "retry-after": headers["retry-after"],
    });

    if (response.status >= 400) {
      const json = tryParseProviderErrorJson(response.text);
      const message = formatProviderApiError({ provider: 'Overture Maps', operation: path === '/addresses' ? 'reverse search' : 'name search', status: response.status, json, text: response.text });

      if (response.status === 429) {
        const retryAfter = headers['retry-after'];
        const seconds = Number(retryAfter);
        const reset = Number(headers['x-quota-reset']);
        const monthly = asRecord(json).error === 'monthly_quota_exceeded';

        const until = monthly && Number.isFinite(reset) && reset > 0
          ? reset * 1000
          : retryAfter && Number.isFinite(seconds) ? Date.now() + Math.max(1, seconds) * 1000
            : retryAfter && Number.isFinite(Date.parse(retryAfter)) ? Date.parse(retryAfter) : Date.now() + 60000;

        this.blocked.set(monthly ? '*' : path, { until, message });
      }

      throw new Error(message);
    }

    return overtureFeatures(response.json);
  }
}
