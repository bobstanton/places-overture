import { logger } from 'places-shared/utils';
import type { UnitsSystem } from 'places-shared/units';
import type { App } from 'obsidian';
import { providerExpiresAt } from 'places-shared/settings';
import type { VaultQueryTableProvider } from 'vaultquery/provider-types';
import { OvertureCatalog } from './OvertureCatalog';
import { OVERTURE_CATEGORIES } from './OvertureCategories';
import { DEFAULT_DUPLICATE_RADIUS, KEY_DETAILS, LANGUAGE, parseDefinition, type OvertureRequest } from './OvertureDefinition';
import type { Download, DownloadResult, DownloadRows } from './OvertureDownload';
import OvertureWorker from './overture.worker';

const indexes = [
  { name: 'idx_id', columns: ['gers_id'] },
  { name: 'idx_coordinates', columns: ['latitude', 'longitude'] },
  { name: 'idx_category', columns: ['category'] },
  { name: 'idx_basic_category', columns: ['basic_category'] },
  { name: 'idx_top_category', columns: ['top_level_category'] },
  { name: 'idx_name', columns: ['name'], noCase: true },
];

async function runDownload(input: Download, signal?: AbortSignal): Promise<DownloadResult> {
  signal?.throwIfAborted();
  const worker = new OvertureWorker();
  let abort: (() => void) | undefined;

  try {
    return await new Promise<DownloadResult>((resolve, reject) => {
      abort = () => reject(new DOMException('Overture refresh canceled.', 'AbortError'));
      signal?.addEventListener('abort', abort);
      const rows: DownloadRows = [];

      worker.onmessage = ({ data }: MessageEvent<DownloadResult | { rows: DownloadRows }>) => {
        if ('rows' in data) {
          rows.push(...data.rows);

          return;
        }

        if ('document' in data && data.document) {
          rows.push(...data.document.rows);
          if (data.removed?.length) {
            const removed = new Set(data.removed);
            let write = 0;

            for (let i = 0; i < rows.length; i++) {
              if (!removed.has(i)) rows[write++] = rows[i];
            }
            rows.length = write;
          }
          data.document = { ...data.document, rows };
        }
        resolve(data);
      };
      worker.onerror = event => reject(new Error(event.message || 'Overture worker failed.'));
      worker.onmessageerror = () => reject(new Error('Unable to read Overture results.'));
      worker.postMessage(input);
    });
  } finally {
    if (abort) signal?.removeEventListener('abort', abort);
    worker.terminate();
  }
}

const options = (defaultValue: string, ...others: string[]) => [{ label: defaultValue, detail: 'Default' }, ...others.map(label => ({ label }))];

export function createOvertureProvider(app: App, settings: () => { units: UnitsSystem; exclusions: readonly string[] }): VaultQueryTableProvider<OvertureRequest> {
  const catalog = new OvertureCatalog();
  const categories = OVERTURE_CATEGORIES.map(label => ({ label }));

  return {
    id: 'places-overture.places', displayName: 'Overture Maps', tables: [], definitionTables: { format: 'json' }, loadMode: 'lazy',
    definitionBlock: {
      language: LANGUAGE, noteParameters: true,
      async parse(source, context) {
        const { units, exclusions } = settings();
        const definition = await parseDefinition(app, source, context, units);

        definition.request.searchExclusions = exclusions;

        return definition;
      },
      completions: {
        keys: Object.entries(KEY_DETAILS).map(([label, detail]) => ({ label, detail })),
        multiValueKeys: ['categories', 'excludeCategories'],
        values: {
          bbox: [{ label: '-75.7, 41.4, -75.6, 41.5' }], location: [{ label: '"[[Lake Scranton]]"' }],
          categories, excludecategories: categories, loadmode: [{ label: 'lazy', detail: 'Default · Load on first query' }, { label: 'eager', detail: 'Load during indexing' }],
          removeduplicates: options('true', 'false'), duplicateradius: options(DEFAULT_DUPLICATE_RADIUS, '0.25mi', '1mi', '1km'),
          includesources: options('false', 'true'), excludeclosed: options('false', 'true'), cache: options('24h', '7d', 'forever'),
        },
      },
    },
    async refresh(context) {
      const { requestedTables, existingSnapshots, request, signal } = context;
      const forceRefresh = 'forceRefresh' in context && context.forceRefresh === true;
      const table = requestedTables?.[0];

      if (!table) throw new Error('Missing Overture table name.');
      const previous = existingSnapshots?.find(snapshot => snapshot.table === table);
      const current = { ...request, searchExclusions: settings().exclusions };
      const plan = await catalog.resolve(current, previous?.revision, signal, forceRefresh);
      const result: DownloadResult = plan.files ? await runDownload({ table, request: current, ...plan }, signal) : plan;

      if ('error' in result) throw new Error(result.error);
      const now = Date.now();
      const expiresAt = providerExpiresAt(request.cachePolicy, now, 86_400_000);

      if (!expiresAt || expiresAt <= now) throw new Error('Invalid Overture snapshot lifetime.');
      const metadata = { table, revision: result.revision, validatedAt: now, expiresAt };

      if (result.document) {
        if (result.stats) logger.scope('Overture').debug('Snapshot prepared', { table, ...result.stats });
        const snapshot = { ...metadata, indexes, kind: 'table' as const, document: result.document, asOf: now, maxSnapshotBytes: current.maxSnapshotBytes ?? null };

        return { tables: {}, snapshots: [snapshot] };
      }
      if (!previous) throw new Error('Missing Overture snapshot.');

      return { tables: {}, unchangedSnapshots: [{ ...metadata, asOf: previous.asOf }] };
    },
  };
}
