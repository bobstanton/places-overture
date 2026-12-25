import type { TabularDocument } from 'vaultquery/api';
import { DistanceCalculator, type Place } from 'places-shared/worker-safe';
import { isRecord } from 'places-shared/utils';
import type { Bounds, OvertureRequest } from './OvertureDefinition';
import { overturePlace } from './OvertureResults';

const columns: TabularDocument['columns'] = [
  { name: 'gers_id', type: 'TEXT' }, { name: 'name', type: 'TEXT' }, { name: 'location', type: 'TEXT' },
  { name: 'latitude', type: 'REAL' }, { name: 'longitude', type: 'REAL' },
  { name: 'category', type: 'TEXT' }, { name: 'basic_category', type: 'TEXT' }, { name: 'taxonomy', type: 'JSON' },
  { name: 'top_level_category', type: 'TEXT' },
  { name: 'brand', type: 'TEXT' }, { name: 'address', type: 'TEXT' }, { name: 'city', type: 'TEXT' },
  { name: 'region', type: 'TEXT' }, { name: 'country', type: 'TEXT' }, { name: 'postal_code', type: 'TEXT' },
  { name: 'website', type: 'TEXT' }, { name: 'phone', type: 'TEXT' }, { name: 'confidence', type: 'REAL' },
  { name: 'operating_status', type: 'TEXT' }, { name: 'version', type: 'INTEGER' }, { name: 'release', type: 'TEXT' },
  { name: 'attribution', type: 'TEXT' }, { name: 'tags', type: 'JSON' },
];

const columnsWithSources: TabularDocument['columns'] = [...columns, { name: 'sources', type: 'JSON' }];

export function isBounds(value: unknown): value is Bounds {
  return Array.isArray(value) && value.length === 4 && [0, 1, 2, 3].every(index => Number.isFinite(value[index]));
}

export function intersects([west, south, east, north]: Bounds, [x, y, maxX, maxY]: Bounds): boolean {
  return x <= east && maxX >= west && y <= north && maxY >= south;
}

const text = (value: unknown) => typeof value === 'string' ? value : null;

export function projectPlace(row: Record<string, unknown>, request: OvertureRequest, release: string, includes?: (place: Place) => boolean) {
  const { id, geometry, taxonomy, brand, confidence, operating_status: status } = row;

  if (typeof id !== 'string' || !isRecord(geometry) || geometry.type !== 'Point' || !Array.isArray(geometry.coordinates)) {
    throw new Error('Unexpected Overture place identifier or geometry.');
  }

  const [x, y] = geometry.coordinates as unknown[];

  if (typeof x !== 'number' || typeof y !== 'number' || !intersects(request.bbox, [x, y, x, y])) return null;
  if (request.center && request.radiusKm && DistanceCalculator.calculateDistanceBetween(request.center, { latitude: y, longitude: x }) > request.radiusKm) return null;
  if (request.excludeClosed && status === 'permanently_closed') return null;
  if (request.minConfidence !== undefined && (typeof confidence !== 'number' || confidence < request.minConfidence)) return null;

  const tax = isRecord(taxonomy) ? taxonomy : {};
  const hierarchy = Array.isArray(tax.hierarchy) ? tax.hierarchy as unknown[] : [];
  const matches = (category: string) => category === row.basic_category || category === tax.primary || hierarchy.includes(category);

  if (request.categories.length && !request.categories.some(matches)) return null;
  if (request.excludeCategories.some(matches)) return null;
  if (request.excludeCategories.length && Array.isArray(tax.alternates) && tax.alternates.some((value: unknown) =>
    typeof value === 'string' && request.excludeCategories.includes(value.trim().toLowerCase().replace(/-/g, '_')))) return null;

  const place = overturePlace({ id, geometry: { type: 'Point', coordinates: [x, y] }, properties: row }, 'place');

  if (!place || (includes && !includes(place))) return null;

  return [
    id, place.name, `${y}, ${x}`, y, x, text(tax.primary), text(row.basic_category), JSON.stringify(hierarchy), text(hierarchy[0])?.trim() || null,
    isRecord(brand) && isRecord(brand.names) ? text(brand.names.primary) : null,
    place.address ?? null, place.city ?? null, place.state ?? null, place.country ?? null, place.postalCode ?? null,
    place.website || null, Array.isArray(row.phones) ? text(row.phones[0]) : null,
    typeof confidence === 'number' ? confidence : null, text(status), row.version == null ? null : Number(row.version), release,
    place.attribution ?? null, place.tags.length ? JSON.stringify(place.tags) : null, ...(request.includeSources ? [JSON.stringify(row.sources ?? [])] : []),
  ] as const satisfies TabularDocument['rows'][number];
}

export function snapshotDocument(path: string, rows: TabularDocument['rows'], sourceBytes: number, includeSources = false): TabularDocument {
  return {
    path, columns: includeSources ? columnsWithSources : columns, rows, sourceBytes, source: '',
    format: { kind: 'json', root: null, scalarRows: false, unsafeIntegers: false, indent: '', bom: false, newline: '\n', terminalNewline: false },
  };
}
