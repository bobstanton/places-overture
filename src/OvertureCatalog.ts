import { FixedIntervalRateLimiter, runWithServerPolicy } from 'places-shared/services';
import { isRecord, loggedRequestUrl, stableSignature } from 'places-shared/utils';
import type { OvertureRequest } from './OvertureDefinition';
import { intersects, isBounds } from './OvertureRows';

const CATALOG = 'https://stac.overturemaps.org';
const POLICY = { id: CATALOG, label: 'Overture catalog', timeoutMs: 30000, pauseMs: 60000 };
const RELEASE_CHECK_MS = 60 * 60 * 1000;

export interface PlaceFile {
  url: string;
  byteLength: number;
}

export class OvertureCatalog {
  private readonly spacing = new FixedIntervalRateLimiter(100);
  private readonly documents = new Map<string, Promise<Record<string, unknown>>>();
  private release = '';
  private checkAt = 0;

  private async fetchDocument(url: string): Promise<Record<string, unknown>> {
    const response = await runWithServerPolicy(POLICY, async () => {
      await this.spacing.wait();

      return loggedRequestUrl({ url, throw: false });
    });

    if (response.status === 429) throw new Error('Overture catalog rate limited (HTTP 429). Wait at least a minute before retrying.');
    if (response.status !== 200) throw new Error(`Overture catalog returned HTTP ${response.status}.`);
    const data = response.json;

    if (!isRecord(data)) throw new Error('Invalid Overture catalog.');

    return data;
  }

  private read(url: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    signal?.throwIfAborted();
    if (!url.startsWith(CATALOG + '/')) throw new Error('Unexpected Overture catalog URL.');
    const cached = this.documents.get(url);

    if (cached) return cached;
    const pending = this.fetchDocument(url).catch(error => {
      this.documents.delete(url);
      throw error;
    });

    this.documents.set(url, pending);

    return pending;
  }

  async resolve(request: OvertureRequest, previousRevision?: string, signal?: AbortSignal, forceRefresh = false) {
    const root = CATALOG + '/catalog.json';

    if (forceRefresh || Date.now() >= this.checkAt) {
      this.documents.delete(root);
      this.checkAt = Date.now() + RELEASE_CHECK_MS;
    }
    const { latest } = await this.read(root, signal);

    if (typeof latest !== 'string' || !/^\d{4}-\d{2}-\d{2}\.\d+$/.test(latest)) throw new Error('Missing Overture release identifier.');
    if (this.release !== latest) {
      for (const key of this.documents.keys()) if (key !== root) this.documents.delete(key);
      this.release = latest;
    }
    const revision = 'places-v0:' + latest + ':' + stableSignature(request);

    if (!forceRefresh && revision === previousRevision) return { revision };
    const collection = await this.read(`${CATALOG}/${latest}/places/place/collection.json`, signal);
    const links = Array.isArray(collection.links) ? collection.links.filter(isRecord).filter(link => link.rel === 'item') : [];
    const files: PlaceFile[] = [];
    const refreshId = forceRefresh ? String(Date.now()) : undefined;

    if (!links.length) throw new Error('Overture did not list any Places files.');
    for (const link of links) {
      const item = await this.read(String(link.href), signal);

      if (!isBounds(item.bbox)) throw new Error('Invalid Overture file bounds.');
      if (!intersects(request.bbox, item.bbox)) continue;
      const asset = isRecord(item.assets) && Object.values(item.assets).find(value =>
        isRecord(value) && typeof value.href === 'string' && value.href.startsWith('https://overturemaps-us-west-2.s3.us-west-2.amazonaws.com/release/'));

      if (!isRecord(asset) || typeof asset.href !== 'string' || typeof asset['file:size'] !== 'number' || !Number.isSafeInteger(asset['file:size']) || asset['file:size'] <= 0) {
        throw new Error('Invalid Overture Places file metadata.');
      }

      const url = new URL(asset.href);

      if (refreshId) url.searchParams.set('placesRefresh', refreshId);
      files.push({ url: url.href, byteLength: asset['file:size'] });
    }

    return { revision, release: latest, files };
  }
}
