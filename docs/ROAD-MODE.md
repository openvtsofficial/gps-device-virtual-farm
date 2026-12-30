# Real-road simulation

## From coordinates to live positions

1. Stop transmission and open **Settings**. Choose **Real roads data**. Enter the base latitude, longitude and road radius. The form suggests **5 km** for new installations and older synthetic profiles with the unused 50 km default. Existing road profiles retain their radius.
2. Choose **Save and prepare roads**. Confirm the change of movement mode or location. The app checks for matching verified routes first. If necessary, it downloads map data, builds a local driving graph and checks routes for your current vehicle count. You can pause from the main screen.
3. Look for **Ready to transmit**. Press **Start transmission** and follow the registered IMEIs on your tracking platform. The app sends a GT06 location every 10 seconds for moving devices and every 5 minutes for parked devices. It downloads no map data during transmission or reconnects.
4. After stopping you can choose **Add more routes (optional)**. A new pack or scenario seed assigns fresh road positions. Returning to a saved region can restore its verified packs and checkpoints.

The Windows x64 build includes Osmium and Valhalla. Other platforms can play existing verified route packs. The default synthetic mode works without road preparation.

## Choosing the download size

| Saved radius | First download for an uncached area |
| --- | --- |
| 2–10 km | One limited Overpass request for nearby OpenStreetMap driving roads per region. |
| Over 10 km, or full regional map selected | One or more [Geofabrik extracts](https://download.geofabrik.de/technical.html). A regional download may take several GB. |

The compact request sends an outward-rounded bounding box around the base coordinates with a 10% buffer of at least 500 m. It requests road ways, referenced nodes and turn restrictions. The box reveals the approximate area. It excludes tracker IDs, server settings and device counts. Osmium converts the result to a compact local PBF. XML is limited to 128 MiB after decompression, with a 90-second request deadline. The app rejects truncated responses and server error remarks, and removes temporary files. New local routes in these small regions must stay inside the configured radius.

Overpass can be busy. Retry later, decrease the radius, or explicitly choose **Use a full regional map** in Settings. A failed compact request never automatically starts a multi-GB download. For frequent builds or a managed deployment, set the environment variable `GPS_FARM_OVERPASS_URL` to your own HTTPS Overpass interpreter endpoint before launching the app. Use a URL without credentials, query or fragment. See the [Overpass service guidance](https://dev.overpass-api.de/overpass-doc/en/preface/commons.html).

For regional builds, the app searches the Geofabrik index for a covering extract or a smaller set of adjacent extracts. It verifies the source checksums, clips locally, and merges only matching snapshots. Sources are limited to 8 GiB each. If snapshots differ the app may need a larger parent extract. Regional routes may follow roads up to 10 km outside the radius to complete a trip.

The map cache and route packs live in the app's user-data directory. The app verifies cached PBF files with SHA-256 before rebuilding a graph, and verifies route manifests and geometry before playback. Previously built graphs and route packs can be reused offline. They reflect the date of the downloaded map.

## Download progress and controls

The three stages cover map download, graph building and route verification. Download progress, speed and remaining time refer to the current file. The elapsed timer excludes pauses. When Overpass omits the uncompressed size, **≈** marks an estimate based on the search area. A 5 km sample in Delhi was about 10 MiB of XML. Density varies, so the app switches to received bytes if the estimate is exceeded. Compressed maps and built graphs occupy different amounts of disk space.

- **Pause** and **Resume** hold the current download or route checks in this session. A route check may finish its current operation. Pause is unavailable while waiting for response headers or running native graph tools. A server can close a long-idle connection.
- **Stop** ends the job and keeps completed files and verified routes. For a regional file with a known length and a dated source or strong ETag, the app can save the partial file. **Resume preparation** checks its contents and requests the remaining bytes. If the server supplies a new copy, the app starts the file over. Compact Overpass requests generate fresh data after Stop.
- **Cancel** ends the job and discards the active partial file. Completed maps and previously verified routes remain on disk. **Stop & check routes** checks the saved pack against the current fleet.

## Offline storage

Open **Manage** on the real roads panel or **Offline road data** in Settings. The totals include all areas and older route generations. The area list shows recent maps and the largest sampled route pack per area. Use **Manage** to refresh the on-disk snapshot during a transfer.

Cleanup requires an idle simulator and a separate confirmation. **Clear downloads** removes source files and incomplete transfers. **Clear maps** also removes built road graphs. Both keep verified routes and vehicle positions. **Clear all** removes all of those files, route selections and saved road positions. Simulator settings and unrelated files are preserved. The next road run needs new preparation.

## Fleet coverage and recovery

- The initial build tries closed driving tours near the center and in surrounding zones. The first route-count check scales with moving vehicles and region weights. Readiness also depends on route length, spatial overlap, zone coverage and enough stationary positions at least 50 m apart. For 100 devices the default check starts at three distinct loops and must support 25 moving and 75 parked devices.
- Leave the diversity check enabled for continuous movement. Relaxing it permits fewer distinct routes and trips that eventually park. Hard moving and parking capacity checks still apply. If capacity is insufficient, add routes, adjust the region or reduce the fleet size. A road preparation error never switches a vehicle to synthetic movement.
- A JSON array can define up to eight regions instead of the base coordinates. Each entry needs `id`, `centerLatitude`, `centerLongitude`, `radiusKm` and `fleetWeight`. Weights must total 1.
- The optional expansion aims for 2,000 routes with at least 40% city routes. Regions over 10 km also enable a 15% target for regional routes at least 25 km long. A radius of at least 50 km enables a 5% target for trips at least 80 km long. Sparse coverage or the 2,000,000-point memory budget can prevent completion.
- Progress includes the stage, saved routes and attempt budget. The app saves batches on stop, after up to 100 accepted routes, or after about 30 seconds of accepted work. It remembers rejected proposals for the current graph. Local transient failures get up to two retries. Compact areas use smaller attempt budgets. After three consecutive search rounds with no new routes, adjust the area or use a different road graph.
- Valhalla checks car routes locally. The app verifies waypoint snap distance, connected legs, return paths and road classes. It slows near bends to reduce shortcuts when a receiver draws straight lines between fixes. Distances and access reflect mapped roads. Simulated stationary points do not establish legal parking.
- An IMEI keeps its route and distance cursor. Disconnects freeze progress. Checkpoints are saved every 15 seconds and on clean stop. A crash may replay positions from the last saved checkpoint. Resizing the fleet on the same packs preserves assignments for IMEIs that keep their moving or parked role. New and reassigned vehicles receive fresh positions.

## Verify a Windows build

Run `npm run verify` for the offline test suite. Run `npm run qa:real-roads` for a live 5 km Delhi map check using an isolated cache under `.runtime/qa-real-roads`. It builds routes, reopens the graph offline, connects 100 virtual devices to a local loopback receiver and checks decoded GT06 positions against the saved routes. A repeat run reuses that cache.

Map data and derived route packs: © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright), under ODbL. Native routing tools: [Valhalla](https://github.com/valhalla/valhalla), MIT license; [Osmium Tool](https://github.com/osmcode/osmium-tool), GPL-3.0-only. The installer includes the tools' license texts and Osmium source archive, recipe, and dependency notices under `resources/road-clipper`.
