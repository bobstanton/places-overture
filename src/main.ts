import { App, Plugin } from 'obsidian';
import { declareVaultQueryProviderBlockLanguages, registerVaultQueryTableProviders } from 'vaultquery/api';
import type { IPlaceExtensionSettings, IPlacesExtensionHostSettings } from 'places-shared/settings';
import {
  PLACES_EXTENSION_API_VERSION, registerPlaceExtensionLifecycle,
  type ExtensionSettingsGroup, type IPlacesHostServices, type IPlacePluginExtension, type IPlacePluginExtensionExports,
} from 'places-shared/obsidian/services';
import { apiKeySettingItem, baseUrlSettingItem, countrySettingItem, settingsPageStatus } from 'places-shared/obsidian/ui';
import { configureRequestLogging } from 'places-shared/utils';
import { OvertureApiService } from './OvertureApiService';
import { OVERTURE_BASE_URL } from './OvertureClient';
import { HIGHLIGHT_KEYS, LANGUAGE } from './OvertureDefinition';
import { createOvertureProvider } from './OvertureProvider';
import { PROVIDER_ICON } from './provider-icon';

const DEFAULT_SETTINGS: IPlaceExtensionSettings = {
  baseUrl: OVERTURE_BASE_URL, country: 'us', includeInSearchesWithoutArea: 'false',
};

export default class OverturePlugin extends Plugin implements IPlacePluginExtension {
  readonly settingsDefaults = DEFAULT_SETTINGS;
  private host?: IPlacesHostServices;
  private hostSettings!: IPlacesExtensionHostSettings;

  override onload(): void {
    declareVaultQueryProviderBlockLanguages(this.app, [LANGUAGE]);
    registerPlaceExtensionLifecycle(this, PROVIDER_ICON);
  }

  getPlaceExports(_app: App, settings: IPlaceExtensionSettings, hostSettings: IPlacesExtensionHostSettings, host?: IPlacesHostServices): IPlacePluginExtensionExports {
    const registerProvider = host && !this.host;

    this.hostSettings = hostSettings;
    if (host) this.host = host;
    if (registerProvider) {
      const registration = registerVaultQueryTableProviders(this.app, {
        pluginId: this.manifest.id,
        providers: [createOvertureProvider(this.app, () => ({
          units: this.hostSettings.units,
          exclusions: this.host?.placeSearchExclusions ?? [],
        }))],
      });

      this.register(() => { void registration.then(ready => ready.dispose()); });
    }

    configureRequestLogging(hostSettings.developerMode);
    const settingsGroup = this.settingsGroup(settings);

    return {
      apiVersion: PLACES_EXTENSION_API_VERSION,
      highlightConfigs: [{ blockType: LANGUAGE, validKeys: HIGHLIGHT_KEYS }],
      providers: settings.apiKey?.trim()
        ? [{ name: 'overture', geocoding: { service: new OvertureApiService(settings), icon: PROVIDER_ICON } }]
        : undefined,
      settingsGroup,
    };
  }

  private settingsGroup(settings: IPlaceExtensionSettings): ExtensionSettingsGroup {
    return {
      heading: 'Overture Maps',
      ...settingsPageStatus(() => Boolean(settings.apiKey?.trim())),
      reloadOn: Object.keys(DEFAULT_SETTINGS).concat('apiKey'),
      getValue: key => key === 'includeInSearchesWithoutArea' ? settings[key] === 'true' : settings[key],
      items: [
        apiKeySettingItem('Overture Maps'),
        {
          name: 'Include in searches without a map area',
          control: { type: 'toggle', key: 'includeInSearchesWithoutArea' },
        },
        countrySettingItem({ single: true }),
        baseUrlSettingItem(OVERTURE_BASE_URL),
      ],
    };
  }
}
