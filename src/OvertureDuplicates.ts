import { DistanceCalculator } from 'places-shared/worker-safe';
import type { projectPlace } from './OvertureRows';

type Row = NonNullable<ReturnType<typeof projectPlace>>;
type Candidate = {
  index: number;
  bytes: number;
  id: string;
  confidence: number;
  latitude: number;
  longitude: number;
  category: string | null;
  topCategory: string | null;
  phone: string;
  website: string | null;
  status: string | null;
  address: string;
  city: string | null;
  region: string | null;
  country: string | null;
};

const streetTypes = new Map([
  ['street', 'st'], ['road', 'rd'], ['avenue', 'ave'], ['drive', 'dr'], ['boulevard', 'blvd'],
  ['lane', 'ln'], ['highway', 'hwy'], ['route', 'rt'], ['court', 'ct'], ['place', 'pl'],
]);

const numberedStreet = /^\d+[a-z]?\s+[^,\s]/i;

function exactAddress(place: Candidate): string {
  const address = place.address.toLowerCase();

  return place.country === 'US' ? address.replace(/, (\d{5})-\d{4}, us$/, ', $1, us') : address;
}

function streetKey(address: string): string | undefined {
  const street = address.split(',', 1)[0].toLowerCase().replace(/\./g, '').trim();

  if (!numberedStreet.test(street)) return undefined;
  return street.split(/\s+/).map(word => streetTypes.get(word) ?? word).join(' ');
}

export interface DuplicateCounts {
  exactContact: number;
  nearbyAddress: number;
  nearbyStreetAndPhone: number;
}

function matchReason(a: Candidate, b: Candidate, radiusKm: number): keyof DuplicateCounts | undefined {
  if (a.phone && a.phone === b.phone && numberedStreet.test(a.address) && exactAddress(a) === exactAddress(b)) return 'exactContact';

  if (Math.abs(a.latitude - b.latitude) * 110 > radiusKm) return;
  if (a.topCategory !== b.topCategory) return;
  if (a.country !== b.country || a.region !== b.region) return;
  const bothPhones = Boolean(a.phone && b.phone);

  const sameAddress = a.address === b.address || a.address.toLowerCase() === b.address.toLowerCase();
  const conflictingPhones = bothPhones && a.phone !== b.phone;

  if (a.category !== b.category || conflictingPhones) {
    if (!sameAddress || !a.topCategory || !streetKey(a.address)) return;
    if (a.website && b.website && a.website !== b.website) return;
    if (conflictingPhones && !(b.status === 'open' && !a.status && b.confidence > a.confidence)) return;
  } else if (!sameAddress) {
    if (!bothPhones || !a.city || !b.city || a.city.toLowerCase() !== b.city.toLowerCase()) return;
    const street = streetKey(a.address);

    if (!street || street !== streetKey(b.address)) return;
  } else if (!bothPhones && !(a.website && a.website === b.website) && !streetKey(a.address)) {
    return;
  }

  if (DistanceCalculator.haversineDistance(a.latitude, a.longitude, b.latitude, b.longitude) <= radiusKm) {
    return sameAddress ? 'nearbyAddress' : 'nearbyStreetAndPhone';
  }
}

export class OvertureDuplicates {
  private readonly names = new Map<string, Candidate | Candidate[]>();
  private index = 0;
  private ungroupedBytes = 0;

  constructor(private readonly radiusKm: number) {}

  add(row: Row, bytes: number): number {
    const [id, name, , latitude, longitude, category, , , topCategory, , address, city, region, country, postal, website, phone, confidence, status] = row;
    const index = this.index++;
    const key = name.trim().toLowerCase();
    const comma = address?.indexOf(',');
    const first = address?.slice(0, comma === -1 ? undefined : comma);

    if (!key || !address || !first || first === city || first === region || first === country || first === postal) {
      this.ungroupedBytes += bytes;
      return this.ungroupedBytes;
    }

    const item: Candidate = {
      index, bytes, id, latitude, longitude, category, topCategory, confidence: confidence ?? -1,
      phone: phone?.trim() ?? '', website, status, address, city, region, country,
    };
    const existing = this.names.get(key);

    if (!existing) {
      this.names.set(key, item);
    } else if (Array.isArray(existing)) {
      existing.push(item);
    } else {
      this.names.set(key, [existing, item]);
    }
    return this.ungroupedBytes;
  }

  finish() {
    const removed: number[] = [];
    const reasons: DuplicateCounts = { exactContact: 0, nearbyAddress: 0, nearbyStreetAndPhone: 0 };
    let bytes = this.ungroupedBytes;

    for (const group of this.names.values()) {
      if (!Array.isArray(group)) {
        bytes += group.bytes;
        continue;
      }
      group.sort((a, b) => Number(Boolean(b.phone)) - Number(Boolean(a.phone)) || b.confidence - a.confidence || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
      const kept: Candidate[] = [];

      for (const item of group) {
        let reason: keyof DuplicateCounts | undefined;

        for (const other of kept) {
          reason = matchReason(item, other, this.radiusKm);
          if (reason) break;
        }
        if (reason) {
          reasons[reason]++;
          removed.push(item.index);
        } else {
          kept.push(item);
          bytes += item.bytes;
        }
      }
    }
    return { removed, bytes, reasons };
  }
}
