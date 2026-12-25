import type { BoundedSearchOptions, PartialPlacesResultsCallback } from 'places-shared/services';
import type { Place } from 'places-shared/place';
import { DistanceCalculator, PlacesBoundingBox, isValidCoordinate, parseCoordinate, type Coordinate } from 'places-shared/geo';
import { km } from "places-shared/units";
import type { IPlaceExtensionSettings } from 'places-shared/settings';
import { parseNearQuery, type IPlacesService } from 'places-shared/services';
import { OvertureClient } from './OvertureClient';
import { divisionBounds, featureName, overturePlace, type OvertureFeature } from './OvertureResults';

interface SearchArea {
  center: Coordinate;
  bounds?: PlacesBoundingBox;
}

export class OvertureApiService implements IPlacesService {
  private readonly client: OvertureClient;

  constructor(private readonly settings: IPlaceExtensionSettings) {
    this.client = new OvertureClient(settings);
  }

  get supportsUnboundedSearch(): boolean {
    return this.settings.includeInSearchesWithoutArea === 'true';
  }

  async lookupPlace(query: string): Promise<Place[]> {
    const text = query.trim();

    if (!this.supportsUnboundedSearch || text.length < 3) return [];
    const parsed = parseNearQuery(text);

    if (parsed) {
      const area = await this.resolveArea(parsed.location);

      if (parsed.mode === 'near') area?.bounds?.applyPaddingKm(km(0.5));

      return area ? this.searchPlaces(parsed.poi, area, parsed.mode === 'in') : [];
    }

    if (this.country) return this.searchPlaces(text);

    return this.toPlaces(await this.searchDivisions(text), 'division');
  }

  async lookupPlaceInBounds(query: string, bounds: PlacesBoundingBox, _onPartialResults?: PartialPlacesResultsCallback, options?: BoundedSearchOptions): Promise<Place[]> {
    const text = query.trim();

    if (text.length < 3 || !this.validBounds(bounds)) return [];
    const parsed = options?.literalName ? null : parseNearQuery(text);

    if (parsed) {
      const area = await this.resolveArea(parsed.location);

      if (!area) return [];
      if (parsed.mode === 'near') area.bounds?.applyPaddingKm(km(0.5));

      return (await this.searchPlaces(parsed.poi, area, parsed.mode === 'in'))
        .filter(place => bounds.containsCoordinate(place));
    }

    const [longitude, latitude] = bounds.getLngLatCenter();

    return this.searchPlaces(text, { center: { latitude, longitude }, bounds }, true);
  }

  async lookupPlaceByCoordinates(coordinate: Coordinate): Promise<Place[]> {
    if (!isValidCoordinate(coordinate)) return [];
    const parameters = new URLSearchParams({
      lat: String(coordinate.latitude), lng: String(coordinate.longitude), radius: '1000',
    });
    const results = this.toPlaces(await this.client.search('/addresses', parameters), 'address');

    return results.map(place => ({ place, distanceKm: DistanceCalculator.calculateDistanceBetween(coordinate, place) }))
      .filter(result => result.distanceKm <= 1)
      .sort((a, b) => a.distanceKm - b.distanceKm)
      .map(result => result.place);
  }

  private async searchPlaces(query: string, area?: SearchArea, strict = false): Promise<Place[]> {
    const name = query.trim();

    if (name.length < 2) return [];
    const parameters = new URLSearchParams();

    parameters.set('name_prefix', name);
    if (this.country) parameters.set('country', this.country);
    let radius = 5000;

    if (area) {
      if (area.bounds) radius = this.boundsRadius(area.bounds, area.center);
      parameters.set('lat', String(area.center.latitude));
      parameters.set('lng', String(area.center.longitude));
      parameters.set('radius', String(radius));
    }

    const places = this.toPlaces(await this.client.search('/places', parameters), 'place');

    return places.filter(place => (!area || DistanceCalculator.calculateDistanceBetween(area.center, place) * 1000 <= radius)
      && (!strict || !area?.bounds || area.bounds.containsCoordinate(place)));
  }

  private async resolveArea(location: string): Promise<SearchArea | null> {
    const coordinate = parseCoordinate(location);

    if (coordinate) return { center: coordinate };
    const divisions = await this.searchDivisions(location);
    const normalized = location.trim().toLocaleLowerCase();
    const queryWords = normalized.split(/[^\p{L}\p{N}]+/u).join(' ');
    const score = (feature: OvertureFeature): number => {
      const name = featureName(feature).toLocaleLowerCase();
      const city = name.replace(/^city of /, '');
      const words = name.split(/[^\p{L}\p{N}]+/u).join(' ');

      return (name === normalized ? 20 : city === normalized ? 15 : ` ${words} `.includes(` ${queryWords} `) ? 5 : 0)
        + (feature.properties?.subtype === 'locality' ? 1 : 0);
    };
    const ranked = divisions.map(division => ({ division, score: score(division) })).sort((a, b) => b.score - a.score);

    for (const { division } of ranked) {
      const bounds = divisionBounds(division);

      if (!bounds) continue;
      const [longitude, latitude] = bounds.getLngLatCenter();

      return { center: { latitude, longitude }, bounds };
    }

    return null;
  }

  private async searchDivisions(name: string): Promise<OvertureFeature[]> {
    const parameters = new URLSearchParams({ name: name.trim(), include_geometry: 'false' });

    if (this.country) parameters.set('country', this.country);

    return this.client.search('/divisions', parameters);
  }

  private get country(): string {
    const country = this.settings.country.trim().toUpperCase();

    if (country && !/^[A-Z]{2}$/.test(country)) throw new Error('Overture Maps country must be a two-letter country code.');

    return country;
  }

  private boundsRadius(bounds: PlacesBoundingBox, center: Coordinate): number {
    const [[west, south], [east, north]] = bounds.getLngLatBounds();
    const radius = Math.max(...[south, north].flatMap(latitude => [west, east].map(longitude =>
      DistanceCalculator.calculateDistanceBetween(center, { latitude, longitude }) * 1000)));

    return Math.max(1, Math.min(25000, Math.ceil(radius)));
  }

  private toPlaces(features: OvertureFeature[], kind: 'place' | 'address' | 'division'): Place[] {
    const ids = new Set<string>();

    return features.flatMap(feature => {
      if (feature.id && ids.has(feature.id)) return [];
      const place = overturePlace(feature, kind);

      if (!place || !place.name) return [];
      if (feature.id) ids.add(feature.id);

      return [place];
    });
  }

  private validBounds(bounds: PlacesBoundingBox): boolean {
    return [bounds.minLat, bounds.minLng, bounds.maxLat, bounds.maxLng].every(Number.isFinite)
      && bounds.minLat >= -90 && bounds.maxLat <= 90 && bounds.minLat <= bounds.maxLat;
  }
}
