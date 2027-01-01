# Places - Overture Maps

Search provider for [Places](https://community.obsidian.md/plugins/places) using [Overture Maps](https://overturemaps.org/).

This is not a stand-alone plugin, to use, install along side [Places](https://community.obsidian.md/plugins/places).

See the [sandbox](https://sandbox.places.md/) for interactive examples, configuration options, and usage details.

## Network requests

| Area       | Request                                                        |
| ---------- | -------------------------------------------------------------- |
| POI search | Sends the search term and area or coordinates with the API key |
| Downloads  | Fetches release details and place data for the selected area   |

Searches use `api.overturemapsapi.com` or the configured server. Downloads use `stac.overturemaps.org` and `overturemaps-us-west-2.s3.us-west-2.amazonaws.com` and can reveal the approximate area.

## Background tasks

VaultQuery schedules refreshes for configured Overture Maps tables.

## Dependencies

| Library                                                      | Purpose                                       |
| ------------------------------------------------------------ | --------------------------------------------- |
| [hyparquet](https://github.com/hyparam/hyparquet)            | Reads GeoParquet files                        |
| [places-shared](https://github.com/bobstanton/places-shared) | Search filters, coordinates and decompression |
| [VaultQuery](https://github.com/bobstanton/vaultquery)       | Optional local place tables                   |
