# Virtual GPS Device Farm · GT06 GPS Tracker Simulator

**Test your GPS tracking software before you install a single tracker.** This desktop GPS device simulator from Open VTS creates a fleet of moving and parked vehicles. Each tracker has its own IMEI, opens a TCP connection and waits for your server to acknowledge its GT06 login.

**[Download for Windows, macOS or Linux](https://github.com/openvtsofficial/gps-device-virtual-farm/releases/latest)** · [Run from source](GUIDE.md#quick-start-for-development) · [Download Open VTS free](https://openvts.io/download)

![GPS Device Farm transmitting to a local GT06 receiver with 40 trackers online, 10 moving, 30 parked and no reconnects](docs/images/gt06-live-test.png)

*In this local test, the receiver acknowledged all 40 logins. After roughly ten seconds it had received 50 location reports and 40 heartbeats. Use this example to check packet flow. Production capacity depends on your server and network.*

## Get your first vehicles on the map

Use a test server you own or have explicit permission to test. Start with **four virtual devices** so you can follow one moving vehicle and check that three parked vehicles stay in place.

1. Open [Transmission settings](docs/images/gt06-settings.png). Set the destination host and **GT06 TCP port** from your server configuration. Use the device listener port even if you normally access the web dashboard on port 443.
2. Select **Export IMEIs** and register those device IDs on the tracking platform. Assign each device to a test vehicle your account can see.
3. Choose **Start transmission**. Check that **TCP connected** and **Online** both reach four.
4. Open the live map. Follow the moving vehicle through several updates, then replay the route. Select **Stop** when you finish.

**Need a server?** [Open VTS](https://openvts.io/product/vehicle-tracking-software) is self-hosted GPS software for live tracking, route history, geofences, alerts and fleet reports. [Download it free for up to 50 vehicles](https://openvts.io/download) or follow the [Windows and Linux installation guide](https://openvts.io/resources/blog/how-to-install-gps-tracking-server). You provide the infrastructure. The simulator can also send data to other servers that accept its [GT06 packet format](src/simulator/gt06.js).

## GPS server load testing with 40 virtual trackers

A parked delivery van can keep its connection open all afternoon while a moving van sends a new position every ten seconds. That difference matters when you estimate how many updates your server must process.

For a 40-device run, the [default settings](src/simulator/constants.js) produce the following steady traffic after login.

| Traffic | Reporting interval | Messages in five minutes |
| --- | --- | ---: |
| 10 moving trackers | One position every 10 seconds | 300 |
| 30 parked trackers | One position every 5 minutes | 30 |
| All 40 trackers | One heartbeat every minute | 200 |
| **Expected total** | **106 messages per minute on average** | **530** |

This estimate excludes initial packets, reconnects and server replies. Timers can line up, so the instantaneous rate will vary. Repeat the run at increasing fleet sizes within your server's licensed capacity. Compare login success, reconnects and the delay between a reported position and its appearance on the map.

### Why is a connected tracker missing from the map?

| What you see | What to check next |
| --- | --- |
| TCP connected, zero online | Confirm the listener accepts GT06 and acknowledges the exported IMEIs. |
| Online, no vehicle marker | Check the device assignment, account permissions and support for GT06 location packet `0x12`. |
| Markers fall behind as the fleet grows | Compare the receiver's timestamps with database writes and map updates to locate the delay. |

### Can simulated vehicles follow real roads?

Choose **Settings → Real roads data**, enter the base coordinates and try a **5 km** radius. Choose **Save and prepare roads**. The app requests just the driving roads needed to prepare loops in your chosen area. It keeps verified routes and discards the road service response. When the app shows **Ready to transmit**, start transmission and follow the vehicles on your tracking platform. Later runs reuse local routes. See [real-road setup and coverage limits](docs/ROAD-MODE.md). Map data © [OpenStreetMap contributors](https://www.openstreetmap.org/copyright).

## Take the same fleet into a customer demo

- **Show the mobile experience.** Connect the [Open VTS mobile app](https://github.com/openvtsofficial/openvts-application) to your server and compare one vehicle's last GPS update on the phone and web map.
- **Present your own brand.** Use the [white-label GPS tracking app builder](https://github.com/openvtsofficial/openvts-app-builder) to set your name, logo and server address.
- **Add live video.** The farm generates GT06 traffic. [Virtual Dashcam](https://github.com/openvtsofficial/virtual-dashcam) adds a separate Android camera feed for a JT808 and JT1078 test.

[**Get Virtual GPS Device Farm**](https://openvts.io/free-tools/virtual-gps-device-farm) · [Operating limits and troubleshooting](GUIDE.md) · [GPS Command Generator for physical trackers](https://openvts.io/free-tools/generate-device-commands)
