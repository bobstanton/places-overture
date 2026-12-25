import type { Place } from 'places-shared/place';
import { PlacesBoundingBox, isValidCoordinate } from 'places-shared/geo';
import { asRecord, nonBlankText } from 'places-shared/services';

export interface OvertureFeature {
  id?: string;
  geometry?: { type?: string; coordinates?: unknown } | null;
  bbox?: unknown;
  properties?: Record<string, unknown> | null;
}

export function overtureFeatures(value: unknown): OvertureFeature[] {
  const rows: unknown = Array.isArray(value) ? value : asRecord(value).features;

  if (!Array.isArray(rows)) throw new Error('Overture Maps returned an invalid search response.');

  return rows.filter((row): row is OvertureFeature => row !== null && typeof row === 'object');
}

export function featureName(feature: OvertureFeature): string {
  const properties = feature.properties ?? {};

  const name = nonBlankText(asRecord(properties.names).primary)
    ?? nonBlankText(properties.primary_name) ?? nonBlankText(properties.ext_name) ?? '';

  return name.replace(/&(?:amp(?:;|(?=\s|$))|#0*38;|#x0*26;)/gi, '&');
}

export function divisionBounds(feature: OvertureFeature): PlacesBoundingBox | null {
  const bbox = asRecord(feature.bbox);
  const values = [bbox.xmin, bbox.ymin, bbox.xmax, bbox.ymax];

  if (!values.every((value): value is number => typeof value === 'number' && Number.isFinite(value))) return null;
  const [west, south, east, north] = values;

  if (south < -90 || north > 90 || south > north || west < -180 || east > 180 || west > east) return null;

  return new PlacesBoundingBox(south, west, north, east);
}

export function overturePlace(feature: OvertureFeature, kind: 'place' | 'address' | 'division'): Place | null {
  const properties = feature.properties ?? {};
  let latitude: number;
  let longitude: number;

  if (kind === 'division') {
    const bounds = divisionBounds(feature);

    if (!bounds) return null;
    [longitude, latitude] = bounds.getLngLatCenter();
  } else {
    const point = feature.geometry?.coordinates;

    if (feature.geometry?.type !== 'Point' || !Array.isArray(point)
      || typeof point[0] !== 'number' || typeof point[1] !== 'number') return null;
    longitude = point[0];
    latitude = point[1];
  }

  if (!isValidCoordinate({ latitude, longitude })) return null;
  const address = kind === 'place' && Array.isArray(properties.addresses)
    ? asRecord(properties.addresses[0]) : properties;
  const levels = textValues(address.address_levels);
  const city = nonBlankText(address.locality) ?? nonBlankText(address.postal_city) ?? levels[1] ?? '';
  const country = nonBlankText(address.country) ?? '';
  const region = nonBlankText(address.region) ?? levels[0] ?? '';
  const subdivision = /^([a-z]{2})-([a-z0-9]{1,3})$/i.exec(region);
  const state = subdivision && subdivision[1].toUpperCase() === country.toUpperCase() ? subdivision[2] : region;
  const postalCode = nonBlankText(address.postcode) ?? '';
  const street = kind === 'address'
    ? [nonBlankText(address.number), nonBlankText(address.street), nonBlankText(address.unit)].filter(Boolean).join(' ')
    : nonBlankText(address.freeform) ?? '';
  const taxonomy = asRecord(properties.taxonomy);
  const { tags, categoryIds } = overtureTags(properties, taxonomy, kind);
  const sources = Array.isArray(properties.sources) ? properties.sources.map(source => {
    const entry = asRecord(source);
    const dataset = nonBlankText(entry.dataset);
    const license = nonBlankText(entry.license);

    return dataset ? `${dataset}${license ? ` (${license})` : ''}` : '';
  }).filter(Boolean) : [];

  return {
    name: featureName(feature) || street,
    latitude, longitude, city, state, country, postalCode,
    address: [...new Set([street, city, state, postalCode, country].filter(Boolean))].join(', '),
    website: textValues(properties.websites).find(value => /^https?:\/\//i.test(value)) ?? '',
    tags, categoryIds,
    categoryHierarchy: textValues(taxonomy.hierarchy),
    source: 'overture',
    attribution: ['Overture Maps Foundation', ...new Set(sources)].join('; '),
  };
}

function overtureTags(properties: Record<string, unknown>, taxonomy: Record<string, unknown>, kind: 'place' | 'address' | 'division') {
  const tags = new Set<string>();
  const categoryIds: string[] = [];

  for (const value of [
    taxonomy.primary, properties.basic_category, asRecord(properties.categories).primary,
    ...textValues(taxonomy.alternates), kind === 'address' ? 'address' : properties.subtype,
  ]) {
    const id = nonBlankText(value);

    if (!id) continue;
    const tag = id.replace(/_/g, '-');

    tags.add(tag);
    if (tag !== id && !categoryIds.includes(id)) categoryIds.push(id);
  }

  return { tags: [...tags], categoryIds: categoryIds.length ? categoryIds : undefined };
}

function textValues(value: unknown): string[] {
  return Array.isArray(value) ? value.map(nonBlankText).filter((text): text is string => Boolean(text)) : [];
}
