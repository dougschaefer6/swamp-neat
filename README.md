# @dougschaefer/neat

A swamp extension model that wraps the
[Neat Pulse REST API](https://api.pulse.neat.no/v1/) to read Teams-Room device
sensor data and enumerate the org's rooms and devices.

## What it does

The model is read-only against Pulse. Its eleven methods fall into three groups:
room and device inventory, sensor readings (per device, per room, or the whole
org in one call), and firmware posture and logs.

- **listRooms**: enumerate all rooms in the Neat Pulse org (ids, names,
  locations)
- **getRoom**: full room details including enrolled devices and latest
  aggregated sensor reading
- **listDevices**: enumerate all Neat devices (endpoints) with serial, model,
  room, connection status
- **getDevice**: full device details including firmware, network config,
  primary mode
- **getDeviceSensorReadings**: most recent sensor snapshot for one device:
  people count, temperature (°C), humidity (%), CO2 (ppm), TVOC, ambient noise
  (dB), occupancy, shutter state
- **getRoomSensorReadings**: aggregated room-level sensor snapshot (combined
  from all enrolled devices), and the preferred signal for room-presence
  decisions
- **getBulkSensorSnapshot**: all device sensor readings in a single call
  (org-wide occupancy dashboard)
- **getDeviceFirmware**: current and latest available Neat OS version for one
  device
- **listFirmwareUpdates**: org-wide Neat OS version posture, flagging devices
  behind the latest release
- **listAuditLogs**: Pulse audit log entries for a time window
- **listDeviceLogs**: device activity logs for a time window, optionally for
  specific devices

## Prerequisites

API access is a paid Pulse feature, and the model needs two values from the
Pulse portal before it can make its first call:

- Neat Pulse Plus or Pro plan (API access not available on Free)
- API token generated in Neat Pulse Settings → Integrations → API Keys
- Organization ID (seven-character slug from
  `https://pulse.neat.no/<orgId>/p/rooms`)

## Vault setup

Both values belong in a vault rather than in the model definition, so create one
and store the token and org ID in it:

```sh
swamp vault create local_encryption neat
swamp vault put neat api-token   # prompts for the value
swamp vault put neat org-id      # prompts for the value
```

## Instance setup

The instance reads both global arguments from the vault by expression:

```sh
swamp model create @dougschaefer/neat neat-pulse \
  --arg apiToken='${{ vault.get(neat, api-token) }}' \
  --arg orgId='${{ vault.get(neat, org-id) }}'
```

## Usage in a presence workflow

In a workflow that needs to know whether a room is occupied, wire
`getRoomSensorReadings` (or `getDeviceSensorReadings`) as the room-presence
signal:

```yaml
- name: neat-sensor
  model: neat-pulse
  method: getRoomSensorReadings
  input:
    roomId: 12
```

Each reading is stored under a data name prefixed by its resource, so room
`12`'s sensor reading is `room-sensor-12`, with the model name as the first
argument. Reference it in CEL:

```
data.latest("neat-pulse", "room-sensor-12").attributes.peopleCount
data.latest("neat-pulse", "room-sensor-12").attributes.occupancy
```

## Data names

Every resource has its own prefix, so one method's output never overwrites
another's:

| Method                    | Resource             | Data name              |
| ------------------------- | -------------------- | ---------------------- |
| `listRooms`               | `roomList`           | `rooms`                |
| `getRoom`                 | `room`               | `room-<roomId>`        |
| `getRoomSensorReadings`   | `roomSensorReading`  | `room-sensor-<roomId>` |
| `listDevices`             | `deviceList`         | `devices`              |
| `getDevice`               | `device`             | `device-<deviceId>`    |
| `getDeviceSensorReadings` | `sensorReading`      | `sensor-<deviceId>`    |
| `getDeviceFirmware`       | `firmwareStatus`     | `firmware-<deviceId>`  |
| `getBulkSensorSnapshot`   | `bulkSensorSnapshot` | `org`                  |
| `listFirmwareUpdates`     | `firmwareUpdateList` | `all` or `updatable`   |
| `listAuditLogs`           | `auditLog`           | `audit-log`            |
| `listDeviceLogs`          | `deviceLog`          | `device-log`           |

## Sensor field reference

Pulse's `SensorData` schema names its fields `people`, `temp`, `voc`,
`vocIndex`, `illumination`, `co2`, `humidity`, and `timestamp`. I map them onto
the stable names below. Releases before 2026.12.14.1 read the wrong source
names, so `peopleCount`, `temperature`, `tvoc`, and `occupancy` were always
null.

| Field           | Unit     | Notes                                                                                                                 |
| --------------- | -------- | --------------------------------------------------------------------------------------------------------------------- |
| `available`     | boolean  | false when Pulse returned no reading. Treat it as unknown, never as an empty room                                     |
| `reason`        | string   | Why the reading is absent: `no-sensor-data`, `all-devices-offline`, or `no-devices` (room reads). null when available |
| `stale`         | boolean  | true when the reading is older than `staleAfterSeconds` (default 600)                                                 |
| `ageSeconds`    | seconds  | Age of the reading                                                                                                    |
| `peopleCount`   | integer  | Neat Sense people counter (`people`)                                                                                  |
| `occupancy`     | boolean  | Derived as `peopleCount > 0`. Pulse has no occupancy field                                                            |
| `temperature`   | °C       | `temp`                                                                                                                |
| `humidity`      | % RH     | Relative humidity                                                                                                     |
| `co2`           | ppm      | CO2 concentration                                                                                                     |
| `tvoc`          |          | `voc`                                                                                                                 |
| `vocIndex`      | index    | VOC index                                                                                                             |
| `illumination`  | lux      | Ambient light                                                                                                         |
| `ambientNoise`  | dB       | Not in the published schema; kept only if a payload carries it                                                        |
| `shutterClosed` | boolean  | Privacy shutter state (true = shutter closed)                                                                         |
| `timestamp`     | ISO 8601 | Time of the reading                                                                                                   |

For presence decisions I gate on availability first:

```
data.latest("neat-pulse", "room-sensor-12").attributes.available &&
  !data.latest("neat-pulse", "room-sensor-12").attributes.stale &&
  data.latest("neat-pulse", "room-sensor-12").attributes.peopleCount > 0
```

## Upgrading from 2026.06.18.1

The global arguments did not change, so existing definitions keep working and
the upgrade entry only advances their `typeVersion`. What changed is the data
the methods write, and the upgrade cannot rewrite data that is already stored.
Recheck any workflow or CEL expression that consumes this model's output:

- `peopleCount`, `temperature`, `tvoc` and `occupancy` were always null in
  2026.06.18.1 because the wrong source fields were read. They now carry values.
  Logic that treated null as an empty room will start reacting to real readings.
- `occupancy` is derived as `peopleCount > 0`; Pulse has no occupancy field of
  its own.
- Every reading gains `available`, `reason`, `stale` and `ageSeconds`. Gate on
  `available` and `stale` before trusting a value, as shown above.
- `getBulkSensorSnapshot` writes its `bulkSensorSnapshot` resource under the
  instance name `org` instead of `latest`. Point expressions at
  `data.latest("<model>", "org")`. Older snapshots stay under `latest` until
  garbage collection removes them, so a reader left on the old name sees stale
  data rather than an error.
- Every other data name now carries a per-resource prefix (see Data names
  above). In 2026.06.18.1 `getRoom` and `getRoomSensorReadings` both wrote under
  the bare room id, `getDevice`, `getDeviceSensorReadings` and
  `getDeviceFirmware` all wrote under the bare device id, both list methods
  wrote `list`, and both log methods wrote `window`, so whichever ran last
  answered `data.latest` for all of them. Change `data.latest("<model>", "12")`
  to `data.latest("<model>", "room-sensor-12")` (or `room-12` for the room
  details), a bare device id to `sensor-<id>`, `device-<id>` or `firmware-<id>`,
  `list` to `rooms` or `devices`, and `window` to `audit-log` or `device-log`.
  Records under the old names age out through each resource's lifetime.
- `getRoom` writes `sensor` as a normalized reading with `available: false` (and
  a `reason`) when the room has no reading, instead of `null`.
- `auditLog` and `deviceLog` gain an `error` field. When a later page still
  fails after retries, the pages already fetched are kept, `truncated` is true,
  and `error` says why.

## API gotchas

Pulse has a handful of behaviors that are easy to misread from the outside, and
the model accounts for each of them as follows.

- The org ID is not discoverable from the API token, so it must come from the
  portal URL.
- Sensor endpoints return HTTP 404 if a device has never reported sensor data. I
  write that as `available: false`, not as an error.
- Since Pulse 2-23, room sensor data is hidden once every device in the room has
  been offline for more than ten minutes. When a room read comes back empty, I
  read the room's devices and set `reason: all-devices-offline` when every one
  is disconnected.
- The audit and device log endpoints require both `from` (inclusive) and `to`
  (exclusive). I default them to the last 24 hours and follow `pageToken` up to
  `maxPages`; `truncated` is true when more pages remain.
- Room sensor is the preferred signal: it aggregates data from all devices in
  the room.
- Device UUIDs are strings; room IDs are integers.
- The room and device list endpoints are not paged: Pulse returns the whole list
  in one response, so `listRooms` and `listDevices` make a single call.
- HTTP 429 and 5xx answers to GET requests are retried up to three times,
  honouring `Retry-After` (capped at 60 seconds) and otherwise backing off from
  one second. A request that exceeds `timeoutMs` fails with an error naming the
  path and the timeout.
