import { formatKmInSystem, km, type UnitsSystem } from 'places-shared/units';
import type { App } from 'obsidian';
import { PlacesBoundingBox, parseCoordinate, type Coordinate } from 'places-shared/geo';
import { type CachePolicy, CodeBlockReader, parseBooleanOptional, parseCacheSetting, parseDistanceStringAsKilometers } from 'places-shared/settings';
import { getLocationStringFromFrontmatter } from 'places-shared/obsidian/utils';
import { normalizePropertyName, resolveNoteTextValues } from 'places-shared/utils';
import type { ProviderDefinitionBlockContext, ProviderRefreshDefinition } from 'vaultquery/provider-types';

export const LANGUAGE = 'places-overture-vaultquery';
export const DEFAULT_DUPLICATE_RADIUS = '0.5mi';
export const KEY_DETAILS = {
  id: 'Table name after overture_. Hyphens become underscores.',
  bbox: 'West, south, east, north (longitude first)',
  location: 'Search center as coordinates or a linked note. Requires radius.',
  radius: 'Distance from location in mi or km.',
  categories: 'Include categories and their subcategories',
  excludeCategories: 'Exclude categories, their descendants and alternate matches. Exclusions take priority.',
  minConfidence: 'Minimum score from 0 to 1. Omits places without a score.',
  includeSources: 'Keep raw source records as JSON. Attribution is always included.',
  excludeClosed: 'Skip permanently closed places.',
  removeDuplicates: 'Merge matches by contact details or nearby addresses. Prefer a phone number, then higher confidence.',
  duplicateRadius: 'Maximum distance for approximate matches',
  maxDownloadMiB: 'Limit data downloaded per refresh, before filtering.',
  maxSnapshotMiB: 'Limit filtered results before SQL runs.',
  cache: 'How long to reuse downloaded places',
  loadMode: 'When to load the table',
};
const KEYS = Object.keys(KEY_DETAILS);
export const HIGHLIGHT_KEYS = [...KEYS, 'storage', 'storageName'];

export type Bounds = [west: number, south: number, east: number, north: number];
export type Area = { bbox: Bounds; center?: Coordinate; radiusKm?: number };
export type OvertureRequest = Area & {
  maxDownloadBytes?: number;
  maxSnapshotBytes?: number;
  searchExclusions?: readonly string[];
  categories: string[];
  excludeCategories: string[];
  minConfidence?: number;
  excludeClosed: boolean;
  removeDuplicates: boolean;
  duplicateRadiusKm: number;
  includeSources: boolean;
  cachePolicy: CachePolicy;
};

function byteLimit(block: CodeBlockReader, key: string): number | undefined {
  if (!Object.keys(block.values).some(name => normalizePropertyName(name) === normalizePropertyName(key))) return undefined;
  const value = block.raw(key);
  const bytes = typeof value === 'number' || typeof value === 'string' ? Math.floor(Number(value) * 1024 * 1024) : NaN;

  if (!Number.isSafeInteger(bytes) || bytes < 1) throw new Error(`${key} must be a positive size in MiB. Omit it for no limit.`);

  return bytes;
}

function area(app: App, block: CodeBlockReader, sourcePath: string, units: UnitsSystem): Area {
  if (block.raw('bbox') !== undefined) {
    if (block.raw('location') !== undefined || block.raw('radius') !== undefined) throw new Error('Use either bbox or location with radius.');
    const raw = block.raw('bbox');
    const parts = typeof raw === 'string' ? raw.split(',') : block.textList('bbox');
    const [west, south, east, north] = parts.map(Number);

    if (parts.length !== 4 || parts.some(part => !part.trim() || !Number.isFinite(Number(part)))
      || west < -180 || east > 180 || south < -90 || north > 90 || west >= east || south >= north) {
      throw new Error('Enter bbox as west, south, east, north (longitude first). Split areas that cross the date line.');
    }

    return { bbox: [west, south, east, north] };
  }

  let location = block.coordinateText('location');
  const link = location?.match(/^\[\[([^|#\]]+)(?:[|#].*)?\]\]$/);

  if (link) {
    const file = app.metadataCache.getFirstLinkpathDest(link[1], sourcePath);

    if (!file) throw new Error(`Cannot find the location note ${link[1]}.`);
    location = getLocationStringFromFrontmatter(app, file.path) ?? undefined;
  }

  const center = parseCoordinate(location);
  const radius = parseDistanceStringAsKilometers(block.text('radius'));

  if (!center) throw new Error('Enter bbox or provide a location and radius.');
  if (!radius || !Number.isFinite(radius)) {
    throw new Error(`Enter a positive radius, such as ${formatKmInSystem(km(8), units, 0)}.`);
  }
  const box = new PlacesBoundingBox();

  box.update(center.latitude, center.longitude);
  box.applyPaddingKm(radius);

  return { bbox: [box.minLng, box.minLat, box.maxLng, box.maxLat], center, radiusKm: Number(radius) };
}

export async function parseDefinition(app: App, source: string, context: ProviderDefinitionBlockContext, units: UnitsSystem): Promise<ProviderRefreshDefinition<OvertureRequest>> {
  const block = new CodeBlockReader(source, { colonTextKeys: ['location'] });
  const unknown = Object.keys(block.values).find(key => !KEYS.some(candidate => normalizePropertyName(candidate) === normalizePropertyName(key)));

  if (unknown) throw new Error(`Unknown Overture option "${unknown}".`);
  if (context.resolveNoteText) await resolveNoteTextValues(block.values, KEYS.filter(key => key !== 'id'), context.resolveNoteText);
  const id = block.text('id')?.trim();
  const loadMode = block.text('loadMode') ?? 'lazy';
  const cachePolicy = parseCacheSetting(block.raw('cache'));
  const minConfidence = block.raw('minConfidence') === undefined ? undefined : Number(block.text('minConfidence'));
  const distance = block.raw('duplicateRadius');
  const duplicateRadiusKm = parseDistanceStringAsKilometers(distance === undefined ? DEFAULT_DUPLICATE_RADIUS : distance);

  if (!duplicateRadiusKm || !Number.isFinite(duplicateRadiusKm)) {
    throw new Error('Enter a positive duplicateRadius in mi or km.');
  }

  const flag = (key: string, fallback = false) => {
    const raw = block.raw(key);
    const value = parseBooleanOptional(raw);

    if (raw !== undefined && value === undefined) throw new Error(`${key} must be true or false.`);

    return value ?? fallback;
  };

  if (!id || !/^[a-z0-9_-]+$/i.test(id)) throw new Error('Provide an id using letters, numbers, underscores or hyphens.');
  if (loadMode !== 'lazy' && loadMode !== 'eager') throw new Error('loadMode must be lazy or eager.');
  if (minConfidence !== undefined && !(minConfidence >= 0 && minConfidence <= 1)) throw new Error('minConfidence must be between 0 and 1.');

  if (!cachePolicy.enabled || cachePolicy.expiresAt !== undefined || (cachePolicy.maxAgeMs ?? 1) < 1) {
    throw new Error('Use a positive cache duration or forever for Overture snapshots.');
  }

  const requestedTables = ['overture_' + id.toLowerCase().replace(/-/g, '_')];
  const categories = (key: string) => block.textList(key).map(value => value.trim().replace(/^#/, '').toLowerCase().replace(/-/g, '_')).filter(Boolean);

  return {
    id, loadMode, requestedTables,
    request: {
      ...area(app, block, context.path, units), categories: categories('categories'), excludeCategories: categories('excludeCategories'),
      maxDownloadBytes: byteLimit(block, 'maxDownloadMiB'), maxSnapshotBytes: byteLimit(block, 'maxSnapshotMiB'),
      removeDuplicates: flag('removeDuplicates', true), duplicateRadiusKm,
      minConfidence, excludeClosed: flag('excludeClosed'), includeSources: flag('includeSources'), cachePolicy,
    },
  };
}
