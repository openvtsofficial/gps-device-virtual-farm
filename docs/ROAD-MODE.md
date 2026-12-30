# Real roads

## Prepare the fleet

1. In **Settings**, choose **Real roads data**. Enter the base coordinates and a radius from 2 to 350 km. A 5 km radius works well for an initial city test.
2. Choose **Save and prepare roads**. The app checks the saved route packs first. When coverage falls short, it requests driving roads around a few locations in the selected area. Progress shows the current transfer and the number of verified routes.
3. Wait for **Ready to transmit**. Press **Start transmission** to connect to your own GT06 receiver. A moving device reports every 10 seconds and a parked device every five minutes. Transmission and reconnects work without the road service.

The radius determines how far locations can be spread from the base. Each vehicle follows a connected return loop drawn from the sampled roads. A large radius may produce separate groups of vehicles around different towns. A loop stays in its own road network. The app never draws a straight line between disconnected networks. A search covers only part of the area and does not guarantee intercity travel.

## What gets downloaded

The app sends a bounded HTTPS request for driving ways, their nodes and car turn restrictions to OpenStreetMap Overpass. The request includes search radii and sample coordinates rounded to three decimal places. The first sample can include the rounded base location. Device IDs, GT06 server details and vehicle positions stay out of the query. Each response is processed in memory by a background worker. No country files, regional extracts, image tiles, routing databases or cached raw responses are needed.

The worker follows shared junction IDs, one-way streets, vehicle access and supported turn restrictions. It excludes ambiguous approaches when it cannot safely interpret a restriction, including via-way rules. Road data may be incomplete. These simulated routes and stationary positions are for testing and do not establish legal navigation or parking.

The first fleet check depends on the number of moving devices and regional weights. Preparation also checks route length, distinct paths, zone coverage, and capacity for stationary positions at least 50 m apart. It can keep extra distinct loops from the same response to give small fleets more variety. It requests more streets only while coverage is insufficient. A failed check never switches to synthetic movement.

## Limits and controls

- A response is limited to 32 MiB after decompression and 75 seconds of active request time. Size, percentage and remaining time apply to the current response. **≈** indicates a rough estimate. Street density varies and the app switches to received bytes if the estimate is exceeded.
- **Pause** and **Resume** hold a transfer in the current session. A server may terminate a long-idle connection. **Stop** keeps verified batches for later. **Cancel** discards unfinished work and leaves the previous selection in place. A new attempt can request unfinished samples again.
- A single preparation searches up to three batches per uncovered region and twelve requests in total. Requests are spaced by at least five seconds. The app limits preparation to 100 requests per day and honors service cooldowns. Retry later if a server is busy. If a location has too few connected streets, adjust the base or radius, or lower the device count.
- For a managed deployment, run a dedicated Overpass interpreter and set `GPS_FARM_OVERPASS_URL` to its HTTPS URL before starting the app. Use a URL without credentials, a query string or a fragment. Public instances are shared and can throttle or reject work. See the [Overpass service guidance](https://dev.overpass-api.de/overpass-doc/en/preface/commons.html).
- Advanced region settings accept up to eight areas with `id`, `centerLatitude`, `centerLongitude`, `radiusKm` and `fleetWeight`. Weights must total 1. Active packs together are limited to 2,000,000 geometry points. The supported device count depends on verified coverage.

## Storage and upgrades

Only verified routes, small job and request records, and vehicle checkpoints persist. A route pack contains geometry with distances and parking anchors, a manifest and attribution. The app checks the integrity of saved routes before use. Checkpoints are written at startup, every 15 seconds, and on clean stop. A device can resume its position with the same seed, packs and moving or parked role.

Existing v1 route packs remain usable. Open **Manage** to inspect saved areas and disk use, restore compatible route packs, or remove legacy downloads and routing files. Legacy cleanup keeps your routes, positions and settings. **Clear all** removes all offline road data and route selections after confirmation. Selecting a different pack or changing the scenario seed starts a new vehicle assignment.

## Verification

Run `npm run verify` for offline tests. Run `npm run qa:real-roads` for the 5 km live Delhi check, or `npm run qa:real-roads -- 50` for a wider search. The check uses isolated storage under `.runtime`, verifies reuse without another download and sends 100 devices to a local loopback receiver. It measures the deviation of decoded GT06 fixes from their saved geometry. Repeated runs reuse verified routes.

Road data and derived routes © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), licensed under ODbL.
