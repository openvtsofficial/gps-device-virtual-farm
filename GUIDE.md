# GPS Device Farm setup and operating guide

GPS Device Farm is a minimal Electron desktop application that creates realistic virtual **GT06 GPS trackers** for authorized load testing. Every virtual tracker owns an independent TCP socket, sends a GT06 login packet, waits for the server acknowledgement, then sends heartbeat and location packets like a physical device.

The desktop interface accepts up to 50,000 virtual devices. Actual capacity depends on the test machine, available ports, network and target server. The operating-system examples below use 20,000 devices. Stay within your authorized test scope and platform license.

## What is included

- Clean Electron desktop interface with native-style window controls
- Destination host/IP and GT06 TCP port settings
- Sequential IMEIs beginning at `358988888800001`
- Exactly 25% moving devices (rounded up) and 75% parked devices
- Moving location packet every 10 seconds
- Parked location packet every 5 minutes
- Heartbeat packet every 60 seconds
- Persistent TCP connections, login ACK handling and reconnect backoff
- TCP keepalive, `TCP_NODELAY`, connect timeout and login retry handling
- Coherent synthetic loop routes; positions continue from the previous point
- Opt-in real-road playback from validated, checksummed local route packs
- Parked devices at least 50 metres apart on verified city roads, including after checkpoint resume
- Deterministic route allocation, coverage preflight and durable road-position checkpoints
- Fixed positions for parked devices
- Live connection, packet, bandwidth and error metrics
- Collapsible/maximizable terminal panel with bounded UI logs
- Rotating JSON-lines log file
- IMEI export in CSV or JSON format
- JSON settings persistence; no database server is required
- Windows Chromium caches stored separately from settings and route data
- Isolated worker thread so network load cannot freeze the interface
- Automated unit and local TCP integration tests

## Quick start for development

Use Node.js 22.12 or newer with npm. CI runs Node.js 24.

```bash
npm install
npm start
```

Run the complete verification suite:

```bash
npm run verify
```

## Real-road mode (opt-in)

Synthetic mode remains the default. On Windows x64, use **Settings → Real roads data** and set the base latitude, longitude and road radius. A 5 km radius is a good starting point for city tests. If you previously saved a larger radius, it stays in effect until you change it. Choose **Save and prepare roads**. Preparation starts automatically when the saved routes cannot support your fleet. Choose **Start transmission** once the app reports **Ready to transmit**.

For 2–10 km the app requests nearby OpenStreetMap roads from Overpass using rounded map bounds. Above 10 km, or if you explicitly select a full regional map, it uses Geofabrik extracts that may take several GB. The first map download requires internet. Use **Pause** and **Resume** during transfers. Open **Offline road data → Manage** to check disk space or clear downloads, maps or all saved road data. The app builds routes locally and reuses matching data on later runs. The default diversity check requires separate closed tours and stationary positions at least 50 m apart. You can add more routes after the first successful build. Changing route packs or the scenario seed starts a new vehicle assignment.

The worker sends GT06 positions along the saved road geometry without contacting a map service. Checkpoints save progress every 15 seconds and on clean stop. See [road preparation, recovery and coverage limits](docs/ROAD-MODE.md). Map data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright).

## Building Installers

### Windows Installer

The most reliable way to produce the Windows installer is to run this on Windows:

```powershell
npm install
npm run verify
npm run dist:win
```

The installer is created in `release/` as:
- `GPS-Device-Farm-Setup-1.3.0.exe` - NSIS installer

To create an unpacked portable Windows build instead:

```powershell
npm run pack:win
```

For a supplied portable ZIP, extract the entire folder first and then open `GPS Device Farm.exe`. Do not move the `.exe` away from its accompanying DLL and `resources` files.

**Note:** Development builds are not certificate-signed. Windows SmartScreen may show "Publisher: Unknown". A commercial code-signing certificate should be configured before public distribution.

### macOS Archive

To build the macOS x64 archive, run on macOS:

```bash
npm install
npm run dist:mac
```

The x64 ZIP archive is created in `release/` as `GPS-Device-Farm-Setup-1.3.0.zip`.

**Note:** For distribution outside the App Store, you need an Apple Developer ID certificate to sign the app. Without signing, users will see Gatekeeper warnings.

### Linux Installers

To build Linux installers, run on Linux or use Docker:

```bash
npm install
npm run dist:linux
```

This creates in `release/`:
- `GPS-Device-Farm-Setup-1.3.0.deb` - Debian/Ubuntu package
- `GPS-Device-Farm-Setup-1.3.0.AppImage` - Universal Linux AppImage

**Installation:**
- **DEB (Ubuntu/Debian):** `sudo dpkg -i GPS-Device-Farm-Setup-1.3.0.deb`
- **AppImage:** Make it executable: `chmod +x GPS-Device-Farm-Setup-1.3.0.AppImage` then run it

### Build All Platforms

To build for all platforms at once (requires appropriate OS or CI/CD):

```bash
npm run dist:all
```

This creates Windows (NSIS), macOS (ZIP), and Linux (DEB + AppImage) installers.

## Using the application

1. Open **Settings** and enter the authorized GPS listener host/IP and GT06 port.
2. Choose the number of devices on the main screen.
3. Select **Export IMEIs** if those devices must be registered in the GPS platform first.
4. Register/import the exported IMEIs in the target GPS software.
5. Select **Start transmission**.
6. Watch **Online** rather than only **TCP connected**. A device becomes Online only after a valid GT06 login ACK is received.
7. Select **Stop** to close all virtual device sockets gracefully.

Only run load tests against infrastructure you own or are explicitly authorized to test.

## Simulation behavior

| Behavior | Value |
|---|---:|
| Protocol | GT06 over TCP |
| First IMEI | `358988888800001` |
| Moving population | `ceil(total × 25%)` |
| Moving location interval | 10 seconds |
| Parked location interval | 5 minutes |
| Heartbeat interval | 60 seconds |
| Login acknowledgement timeout | 5 seconds |
| Login attempts per connection | 3 |
| Reconnect delay | Exponential, jittered, 1–30 seconds |
| Default connection ramp | 250 connections/second |

The GT06 packet format follows the supplied OpenVTS sender reference: short `0x7878` frames, BCD IMEI login, CRC-16/ITU, classic `0x12` location packets and `0x13` heartbeat packets.

## Important 20,000-device operating-system limits

Twenty thousand persistent virtual devices means twenty thousand real outbound TCP sockets. Application code cannot bypass the client operating system's open-file and ephemeral-port limits.

### Windows

Run the following in an elevated terminal to inspect the current dynamic TCP range:

```powershell
netsh int ipv4 show dynamicport tcp
```

The default Windows dynamic range may be smaller than 20,000 ports. On a dedicated load-test machine, an administrator can enlarge it after reviewing local policy:

```powershell
netsh int ipv4 set dynamicport tcp start=10000 num=55535
```

Restarting a very large test immediately can also encounter sockets in `TIME_WAIT`. Allow the operating system time to release them.

### Linux

Inspect and raise the open-file limit before a large test:

```bash
ulimit -n
ulimit -n 65535
```

Also verify `net.ipv4.ip_local_port_range` provides enough client ports.

### Target server

The target GPS listener must independently support the requested number of sockets, login packets and sustained packet rate. Start with 100 devices, then ramp through 1,000, 5,000, 10,000 and 20,000 while watching listener CPU, memory, event-loop delay, Redis/database queues and socket errors.

## Data storage

SQLite is intentionally not used because this application has no relational-data requirement. Settings are stored in a small JSON file and logs are JSON Lines (`.jsonl`). This keeps installation minimal and avoids database locks during high-load simulation.

On Windows, application data is stored under the Electron user-data directory, normally:

```text
%APPDATA%\GPS Device Farm\
```

## Architecture

```text
Electron renderer (UI)
        │ secure IPC
Electron main process ── JSON settings + rotating JSONL logs
        │ worker messages
Simulation worker
        ├── one shared min-heap scheduler
        ├── N independent GT06 state machines
        └── N persistent TCP sockets
```

No per-device interval is created. A single scheduler services only devices whose next action is due, which keeps timer and CPU overhead predictable at large device counts.

## Troubleshooting

- **TCP Connected increases but Online remains zero:** the listener is not acknowledging the GT06 login, the IMEIs are not registered, or the selected port is not GT06.
- **`ECONNREFUSED`:** the host/port is unreachable or the listener is not running.
- **Connections stop around a fixed number:** inspect client ephemeral ports, open-file limits and listener socket limits.
- **High UI log volume:** keep log detail at Summary for large tests. Detailed per-device output is intentionally sampled.
- **Position not visible:** confirm the target decoder accepts classic GT06 `0x12` location frames and that the exported IMEIs were registered.
