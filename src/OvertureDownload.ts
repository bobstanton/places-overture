import { attributionProjection } from './OvertureProjection';
import { parquetMetadataAsync, parquetReadObjects, type AsyncBuffer, type RowGroup } from 'hyparquet';
import { parquetPlan, prefetchAsyncBuffer } from 'hyparquet/src/plan.js';
import { initOverlayCompression } from 'places-shared/compression';
import { parsePlaceSearchExclusions } from 'places-shared/services';
import { getOverlayCompressionState } from 'places-shared/utils';
import type { TabularDocument } from 'vaultquery/api';
import type { Bounds, OvertureRequest } from './OvertureDefinition';
import { intersects, isBounds, projectPlace, snapshotDocument } from './OvertureRows';
import { OvertureDuplicates, type DuplicateCounts } from './OvertureDuplicates';
import type { PlaceFile } from './OvertureCatalog';

const BATCH_SIZE = 1024;
const columns = ['id', 'geometry', 'names', 'taxonomy', 'basic_category', 'brand', 'addresses', 'websites',
  'phones', 'confidence', 'operating_status', 'version', 'sources'];

export interface Download {
  table: string;
  request: OvertureRequest;
  release: string;
  files: PlaceFile[];
  revision: string;
}

export type DownloadRows = TabularDocument['rows'][number][];
interface DownloadStats {
  recordsRead: number;
  excluded: number;
  duplicatesRemoved: number;
  reasons?: DuplicateCounts;
  snapshotRows: number;
}

export type DownloadResult = { revision: string; document?: TabularDocument; removed?: number[]; stats?: DownloadStats } | { error: string };

function requestRange(url: string, start: number, end: number, byteLength: number): Promise<ArrayBuffer> {
  const range = `${start}-${end - 1}`;

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();

    xhr.open('GET', url);
    xhr.responseType = 'arraybuffer';
    xhr.timeout = 60_000;
    xhr.setRequestHeader('Range', `bytes=${range}`);
    xhr.onreadystatechange = () => {
      if (xhr.readyState !== XMLHttpRequest.HEADERS_RECEIVED) return;
      if (xhr.status !== 206 || xhr.getResponseHeader('Content-Range') !== `bytes ${range}/${byteLength}`) {
        reject(new Error(`Invalid Overture byte range (HTTP ${xhr.status}).`));
        xhr.abort();
      }
    };
    xhr.onprogress = event => {
      if (event.loaded > end - start) {
        reject(new Error('Oversized Overture download.'));
        xhr.abort();
      }
    };
    xhr.onerror = () => reject(new Error('Overture range request failed.'));
    xhr.ontimeout = () => reject(new Error('Overture range request timed out.'));
    xhr.onabort = () => reject(new DOMException('Overture download canceled.', 'AbortError'));
    xhr.onload = () => {
      const buffer: unknown = xhr.response;

      if (buffer instanceof ArrayBuffer && buffer.byteLength === end - start) resolve(buffer);
      else reject(new Error('Incomplete Overture download.'));
    };
    xhr.send();
  });
}

function groupBounds(group: RowGroup): Bounds {
  const stats = new Map(group.columns.map(({ meta_data: column }) => [column?.path_in_schema.join('.'), column?.statistics]));
  const bounds = [stats.get('bbox.xmin')?.min_value, stats.get('bbox.ymin')?.min_value,
    stats.get('bbox.xmax')?.max_value, stats.get('bbox.ymax')?.max_value];

  if (!isBounds(bounds)) throw new Error('The Overture file lacks geographic statistics for a bounded download.');

  return bounds;
}

export async function download({ table, request, revision, release, files }: Download, sendRows: (rows: DownloadRows) => void): Promise<DownloadResult> {
  await initOverlayCompression();
  const codec = getOverlayCompressionState().codec;

  if (!codec) throw new Error('Unable to initialize Zstd for Overture.');
  const compressors = { ZSTD: (bytes: Uint8Array) => codec.decompress(bytes) };
  const { includes } = parsePlaceSearchExclusions(request.searchExclusions ?? []);
  let rows: DownloadRows = [];
  const encoder = new TextEncoder();
  const duplicates = request.removeDuplicates ? new OvertureDuplicates(request.duplicateRadiusKm) : undefined;
  const checkSize = (bytes: number) => {
    if (request.maxSnapshotBytes !== undefined && bytes > request.maxSnapshotBytes) {
      throw new Error('Overture results exceed maxSnapshotMiB. Narrow the area or categories, or raise the snapshot limit.');
    }
  };
  let sourceBytes = 0;
  let transferred = 0;
  let recordsRead = 0;
  let excluded = 0;

  for (const { url, byteLength } of files) {
    const file: AsyncBuffer = {
      byteLength,
      async slice(start, end = byteLength) {
        transferred += end - start;
        if (request.maxDownloadBytes !== undefined && transferred > request.maxDownloadBytes) {
          throw new Error('Overture download exceeds maxDownloadMiB. Narrow the area or raise the download limit.');
        }
        return requestRange(url, start, end, byteLength);
      },
    };
    const footer = await parquetMetadataAsync(file);
    const metadata = request.includeSources ? footer : attributionProjection(footer);
    const groups: { rowStart: number; rowEnd: number }[] = [];
    let rowStart = 0;

    for (const group of metadata.row_groups) {
      const rowEnd = rowStart + Number(group.num_rows);

      if (intersects(request.bbox, groupBounds(group))) groups.push({ rowStart, rowEnd });
      rowStart = rowEnd;
    }

    const fetchGroup = async (index: number) => {
      const options = { file, metadata, compressors, columns, ...groups[index] };
      const plan = parquetPlan(options);
      const buffer = prefetchAsyncBuffer(file, plan);

      await Promise.all(plan.fetches.map(({ startByte, endByte }) => Promise.resolve(buffer.slice(startByte, endByte))));

      return { ...options, file: buffer };
    };
    let pending = groups.length ? fetchGroup(0) : undefined;

    for (let i = 1; pending; i++) {
      const current = await pending;

      pending = i < groups.length ? fetchGroup(i) : undefined;
      pending?.catch(() => {});
      const batch = await parquetReadObjects(current);

      recordsRead += batch.length;
      for (const record of batch) {
        const row = projectPlace(record, request, release, includes);

        if (!row) {
          excluded++;
          continue;
        }
        const bytes = encoder.encode(JSON.stringify(row)).length + 1;

        sourceBytes = duplicates ? duplicates.add(row, bytes) : sourceBytes + bytes;
        checkSize(sourceBytes);
        rows.push(row);
        if (rows.length === BATCH_SIZE) {
          sendRows(rows);
          rows = [];
        }
      }
    }
  }

  const filtered = duplicates?.finish();

  if (filtered) sourceBytes = filtered.bytes;
  checkSize(sourceBytes);
  const duplicatesRemoved = filtered?.removed.length ?? 0;

  return {
    revision, document: snapshotDocument(table, rows, sourceBytes, request.includeSources), removed: filtered?.removed,
    stats: { recordsRead, excluded, duplicatesRemoved, reasons: filtered?.reasons, snapshotRows: recordsRead - excluded - duplicatesRemoved },
  };
}
