import { z } from "npm:zod@4.3.6";
import {
  type DataHandle,
  isNotFound,
  type MethodContext,
  type NeatGlobalArgs,
  NeatGlobalArgsSchema,
  neatRequest,
  normalizeSensor,
  paginateEntries,
  parseSensorReading,
  resolveWindow,
  type SensorAbsenceReason,
} from "./_client.ts";

/**
 * `@dougschaefer/neat` model — wraps the Neat Pulse REST API
 * (https://api.pulse.neat.no/v1/) to read Teams-Room device sensor data
 * (people count, temperature, humidity, air quality/CO2, occupancy) and
 * enumerate the org's rooms and devices.
 *
 * Suited to room-presence automation: occupancy and people count confirm
 * whether a room is in use, and the environmental readings add context for
 * room-scene decisions.
 *
 * Credentials resolve from vault — create a vault named `neat` with two
 * keys before running any method:
 *   api-token: ${{ vault.get(neat, api-token) }}
 *   org-id:    ${{ vault.get(neat, org-id) }}
 *
 * The org-id is the seven-character slug from the Neat Pulse portal URL:
 *   https://pulse.neat.no/<org-id>/p/rooms
 *
 * Sensor reads carry `available`, `reason`, and `stale` so a missing reading
 * (404, or hidden by Pulse once a room's devices are all offline) is never
 * read as an empty room. `getDeviceFirmware` / `listFirmwareUpdates` report
 * Neat OS patch posture, and `listAuditLogs` / `listDeviceLogs` page through
 * the audit and device-activity logs for a time window. Every method is
 * read-only.
 *
 * Neat Pulse Plus or Pro plan required for API access.
 */
/**
 * Normalized sensor fields shared by the device and room sensor resources —
 * see `normalizeSensor` in `_client.ts` for the mapping from Pulse's
 * `SensorData` names.
 */
const sensorFields = {
  available: z.boolean().describe(
    "false when Pulse returned no reading (404 or empty). Treat as unknown, never as an empty room.",
  ),
  reason: z.enum(["no-sensor-data", "all-devices-offline", "no-devices"])
    .nullable().describe("Why the reading is absent; null when available"),
  stale: z.boolean().describe(
    "true when a reading exists but is older than staleAfterSeconds",
  ),
  ageSeconds: z.number().nullable().describe("Age of the reading in seconds"),
  peopleCount: z.number().nullable(),
  temperature: z.number().nullable(),
  humidity: z.number().nullable(),
  co2: z.number().nullable(),
  tvoc: z.number().nullable(),
  vocIndex: z.number().nullable(),
  illumination: z.number().nullable(),
  ambientNoise: z.number().nullable(),
  occupancy: z.boolean().nullable(),
  shutterClosed: z.boolean().nullable(),
  timestamp: z.string().nullable(),
};

/**
 * Work out why a room has no sensor reading by reading its enrolled devices:
 * none enrolled, all disconnected (Pulse hides room data once every device
 * has been offline for over ten minutes), or simply no sensor data.
 */
async function roomAbsenceReason(
  g: NeatGlobalArgs,
  roomId: number,
): Promise<SensorAbsenceReason> {
  try {
    const { data } = await neatRequest(g, "GET", `rooms/${roomId}`);
    return absenceFromEndpoints(
      ((data ?? {}) as { endpoints?: unknown }).endpoints,
    );
  } catch (err) {
    if (isNotFound(err)) return "no-devices";
    throw err;
  }
}

/** Absence reason from a room's `endpoints` array (see roomAbsenceReason). */
function absenceFromEndpoints(eps: unknown): SensorAbsenceReason {
  const list = Array.isArray(eps) ? eps as Record<string, unknown>[] : [];
  if (list.length === 0) return "no-devices";
  if (list.every((e) => e.connected === false)) return "all-devices-offline";
  return "no-sensor-data";
}

/**
 * Instance names, one helper per resource. Every spec gets its own prefix so
 * two specs never share a storage path and the same object always lands
 * under one name.
 */
export const instanceName = {
  roomList: (): string => "rooms",
  room: (roomId: number): string => `room-${roomId}`,
  roomSensorReading: (roomId: number): string => `room-sensor-${roomId}`,
  deviceList: (): string => "devices",
  device: (deviceId: string): string => `device-${deviceId}`,
  sensorReading: (deviceId: string): string => `sensor-${deviceId}`,
  firmwareStatus: (deviceId: string): string => `firmware-${deviceId}`,
  bulkSensorSnapshot: (): string => "org",
  firmwareUpdateList: (updatableOnly: boolean): string =>
    updatableOnly ? "updatable" : "all",
  auditLog: (): string => "audit-log",
  deviceLog: (): string => "device-log",
};

/** Log one normalized sensor result in a single structured line. */
function logSensor(
  context: MethodContext,
  scope: "device" | "room",
  id: string,
  f: Record<string, unknown>,
): void {
  if (!f.available) {
    context.logger.info(
      "Neat: {scope} {id} has no sensor reading ({reason}) — unknown, not empty",
      { scope, id, reason: f.reason },
    );
    return;
  }
  context.logger.info(
    "Neat: {scope} {id} sensor — people={p} occupancy={o} temp={t}°C co2={c}ppm stale={s}",
    {
      scope,
      id,
      p: f.peopleCount ?? "n/a",
      o: f.occupancy ?? "n/a",
      t: f.temperature ?? "n/a",
      c: f.co2 ?? "n/a",
      s: f.stale,
    },
  );
}

/** Normalize one Pulse `DeviceFirmwareUpdate` record. */
function firmwareRow(
  u: Record<string, unknown>,
  fallbackId: string,
): {
  deviceId: string;
  currentVersion: string | null;
  latestVersion: string | null;
  updateAvailable: boolean;
} {
  const cur = u.currentVersion != null ? String(u.currentVersion) : null;
  const latest = u.latestVersion != null ? String(u.latestVersion) : null;
  return {
    deviceId: String(u.endpointId ?? fallbackId),
    currentVersion: cur,
    latestVersion: latest,
    updateAvailable: Boolean(cur && latest && cur !== latest),
  };
}

/** Shared `staleAfterSeconds` argument for the sensor read methods. */
const staleArg = z.number().int().min(1).default(600).describe(
  "Mark a reading stale when older than this many seconds (default 600, matching Pulse's ten-minute offline window)",
);

/** Shared ISO-8601 time-window arguments for the log methods. */
const windowArgs = {
  from: z.string().default("").describe(
    "Window start, inclusive, RFC3339 (e.g. 2026-12-01T00:00:00Z). Default: 24 hours before `to`.",
  ),
  to: z.string().default("").describe(
    "Window end, exclusive, RFC3339. Default: now.",
  ),
  pageSize: z.number().int().min(1).max(100).default(100).describe(
    "Entries per page (Pulse allows 1-100)",
  ),
  maxPages: z.number().int().min(1).max(500).default(20).describe(
    "Stop after this many pages; truncated is set when more remain",
  ),
};

/**
 * The `@dougschaefer/neat` model definition: global arguments (Pulse API
 * token and org id), the resource specs it writes (rooms, devices, device and
 * room sensor readings, the bulk sensor snapshot, firmware posture, and audit
 * and device logs), and its read-only methods against the Neat Pulse REST API.
 */
export const model = {
  type: "@dougschaefer/neat",
  version: "2026.12.14.2",
  globalArguments: NeatGlobalArgsSchema,
  upgrades: [
    {
      toVersion: "2026.12.14.1",
      description:
        "globalArguments unchanged, so no definition rewrite is needed. " +
        "Resource data changes meaning: peopleCount, temperature, tvoc and " +
        "occupancy were always null before and are now populated (occupancy is " +
        "derived as peopleCount > 0); readings gain " +
        "available/reason/stale/ageSeconds; getBulkSensorSnapshot writes " +
        "instance org instead of latest; every other instance name gains a per-" +
        "spec prefix (rooms, room-<id>, room-sensor-<id>, devices, device-<id>," +
        " sensor-<id>, firmware-<id>, audit-log, device-log) because specs " +
        "previously overwrote each other under shared names; getRoom's sensor " +
        "is an object with available=false instead of null when there is no " +
        "reading; and the log specs gain an error field. Recheck consumers that" +
        " treated null as an empty room or read the old instance names. See the" +
        " README section Upgrading from 2026.06.18.1.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
    {
      toVersion: "2026.12.14.2",
      description:
        "Documentation and license metadata only. No change to globalArguments, methods or resource data.",
      upgradeAttributes: (old: Record<string, unknown>) => old,
    },
  ],
  resources: {
    roomList: {
      description:
        "List of all rooms in the Neat Pulse org — ids, names, location assignments, and enrolled device counts. Pulse returns the whole list in one unpaged response.",
      schema: z.object({
        rooms: z.array(z.unknown()),
        count: z.number(),
        capturedAt: z.iso.datetime(),
      }),
      lifetime: "1h",
      garbageCollection: 5,
    },
    room: {
      description:
        "Full details for one room: name, location, profile, enrolled devices, and latest aggregated sensor reading (available=false when Pulse has none)",
      schema: z.object({
        id: z.number(),
        name: z.string(),
        locationId: z.number().nullable(),
        profileId: z.number().nullable(),
        endpoints: z.array(z.unknown()),
        sensor: z.object(sensorFields),
        capturedAt: z.iso.datetime(),
      }),
      lifetime: "15m",
      garbageCollection: 20,
    },
    deviceList: {
      description:
        "List of all Neat devices (endpoints) in the org — ids, serials, models, rooms, connection status. Pulse returns the whole list in one unpaged response.",
      schema: z.object({
        devices: z.array(z.unknown()),
        count: z.number(),
        capturedAt: z.iso.datetime(),
      }),
      lifetime: "1h",
      garbageCollection: 5,
    },
    device: {
      description:
        "Full details for one Neat device: model, serial, firmware, connection status, room assignment, network config",
      schema: z.object({
        id: z.string(),
        serial: z.string(),
        model: z.string(),
        roomId: z.number().nullable(),
        connected: z.boolean(),
        raw: z.unknown(),
        capturedAt: z.iso.datetime(),
      }),
      lifetime: "15m",
      garbageCollection: 20,
    },
    sensorReading: {
      description:
        "Most recent sensor reading for one device: people count, temperature, humidity, CO2/air quality, occupancy, and shutter state",
      schema: z.object({
        deviceId: z.string(),
        ...sensorFields,
        raw: z.unknown(),
        capturedAt: z.iso.datetime(),
      }),
      lifetime: "1m",
      garbageCollection: 50,
    },
    roomSensorReading: {
      description:
        "Most recent aggregated sensor reading for one room (combined from all enrolled devices): people count, temperature, humidity, CO2, occupancy",
      schema: z.object({
        roomId: z.number(),
        ...sensorFields,
        raw: z.unknown(),
        capturedAt: z.iso.datetime(),
      }),
      lifetime: "1m",
      garbageCollection: 50,
    },
    bulkSensorSnapshot: {
      description:
        "Most recent sensor readings for ALL devices in the org in a single call — use for org-wide occupancy dashboards",
      schema: z.object({
        readings: z.array(z.unknown()),
        devices: z.array(z.object({ deviceId: z.string(), ...sensorFields })),
        count: z.number(),
        availableCount: z.number(),
        capturedAt: z.iso.datetime(),
      }),
      lifetime: "1m",
      garbageCollection: 5,
    },
    firmwareStatus: {
      description:
        "Current and latest available Neat OS version for one device",
      schema: z.object({
        deviceId: z.string(),
        currentVersion: z.string().nullable(),
        latestVersion: z.string().nullable(),
        updateAvailable: z.boolean(),
        raw: z.unknown(),
        capturedAt: z.iso.datetime(),
      }),
      lifetime: "1d",
      garbageCollection: 10,
    },
    firmwareUpdateList: {
      description:
        "Org-wide Neat OS version posture: each device's current and latest available version",
      schema: z.object({
        updatableOnly: z.boolean(),
        updates: z.array(z.object({
          deviceId: z.string(),
          currentVersion: z.string().nullable(),
          latestVersion: z.string().nullable(),
          updateAvailable: z.boolean(),
        })),
        count: z.number(),
        updateAvailableCount: z.number(),
        capturedAt: z.iso.datetime(),
      }),
      lifetime: "7d",
      garbageCollection: 10,
    },
    auditLog: {
      description:
        "Pulse audit log entries (who did what, when) for one time window, newest first",
      schema: z.object({
        from: z.string(),
        to: z.string(),
        entries: z.array(z.unknown()),
        count: z.number(),
        pages: z.number(),
        truncated: z.boolean(),
        error: z.string().nullable().describe(
          "Set when a later page failed after retries; the entries fetched before it are kept and truncated is true",
        ),
        capturedAt: z.iso.datetime(),
      }),
      lifetime: "90d",
      garbageCollection: 30,
    },
    deviceLog: {
      description:
        "Device-reported activity (firmware upgrades, config changes) for one time window, newest first",
      schema: z.object({
        from: z.string(),
        to: z.string(),
        deviceIds: z.array(z.string()),
        entries: z.array(z.unknown()),
        count: z.number(),
        pages: z.number(),
        truncated: z.boolean(),
        error: z.string().nullable().describe(
          "Set when a later page failed after retries; the entries fetched before it are kept and truncated is true",
        ),
        capturedAt: z.iso.datetime(),
      }),
      lifetime: "90d",
      garbageCollection: 30,
    },
  },
  methods: {
    listRooms: {
      description:
        "GET /v1/orgs/{orgId}/rooms — list all rooms in the Neat Pulse org. " +
        "Returns each room's id, name, locationId, profileId, and enrolled endpoint stubs. " +
        "Room ids are integers; pass one to `getRoom` or `getRoomSensorReadings`. " +
        "Pulse does not page this endpoint; the whole list comes back in one response.",
      arguments: z.object({}),
      execute: async (
        _args: Record<never, never>,
        context: MethodContext,
      ): Promise<{ dataHandles: DataHandle[] }> => {
        context.logger.info("Neat: listing rooms for org {org}", {
          org: context.globalArgs.orgId,
        });
        const { data } = await neatRequest(
          context.globalArgs,
          "GET",
          "rooms",
        );
        const d = (data ?? {}) as Record<string, unknown>;
        const rooms = Array.isArray(d.rooms) ? d.rooms : [];
        const handle = await context.writeResource(
          "roomList",
          instanceName.roomList(),
          {
            rooms,
            count: rooms.length,
            capturedAt: new Date().toISOString(),
          },
        );
        context.logger.info("Neat: found {n} room(s)", { n: rooms.length });
        return { dataHandles: [handle] };
      },
    },

    getRoom: {
      description:
        "GET /v1/orgs/{orgId}/rooms/{id} — get full details for one room by its integer id. " +
        "Includes enrolled devices and the latest aggregated sensor reading. " +
        "The sensor reading is the room-level aggregate (combined from all devices); when Pulse has " +
        "none it is written with available=false and a reason, never as null.",
      arguments: z.object({
        roomId: z.number().int().describe(
          "Integer room ID from listRooms",
        ),
      }),
      execute: async (
        args: { roomId: number },
        context: MethodContext,
      ): Promise<{ dataHandles: DataHandle[] }> => {
        context.logger.info("Neat: getting room {id}", { id: args.roomId });
        // Fetch room details
        const { data: roomData } = await neatRequest(
          context.globalArgs,
          "GET",
          `rooms/${args.roomId}`,
        );
        const room = (roomData ?? {}) as Record<string, unknown>;

        // Fetch room sensor (404 = no sensor data, written as available=false)
        let sensor: Record<string, unknown> | null = null;
        try {
          const { data: sensorData } = await neatRequest(
            context.globalArgs,
            "GET",
            `rooms/${args.roomId}/sensor`,
          );
          const s = (sensorData ?? {}) as Record<string, unknown>;
          sensor = parseSensorReading(s.roomData ?? sensorData);
        } catch (err) {
          if (!isNotFound(err)) throw err;
          context.logger.info("Neat: no sensor data for room {id}", {
            id: args.roomId,
          });
        }

        const handle = await context.writeResource(
          "room",
          instanceName.room(args.roomId),
          {
            id: Number(room.id ?? args.roomId),
            name: String(room.name ?? ""),
            locationId: room.locationId != null
              ? Number(room.locationId)
              : null,
            profileId: room.profileId != null ? Number(room.profileId) : null,
            endpoints: Array.isArray(room.endpoints) ? room.endpoints : [],
            sensor: normalizeSensor(sensor, {
              reason: sensor ? null : absenceFromEndpoints(room.endpoints),
              staleAfterSeconds: 600,
            }),
            capturedAt: new Date().toISOString(),
          },
        );
        context.logger.info("Neat: room {id} ({name}) retrieved", {
          id: args.roomId,
          name: String(room.name ?? ""),
        });
        return { dataHandles: [handle] };
      },
    },

    listDevices: {
      description:
        "GET /v1/orgs/{orgId}/endpoints — list all Neat devices in the org. " +
        "Returns each device's UUID, serial, model, roomId, and connection status. " +
        "Device ids are UUIDs; pass one to `getDevice` or `getDeviceSensorReadings`. " +
        "Pulse does not page this endpoint; the whole list comes back in one response.",
      arguments: z.object({}),
      execute: async (
        _args: Record<never, never>,
        context: MethodContext,
      ): Promise<{ dataHandles: DataHandle[] }> => {
        context.logger.info("Neat: listing devices for org {org}", {
          org: context.globalArgs.orgId,
        });
        const { data } = await neatRequest(
          context.globalArgs,
          "GET",
          "endpoints",
        );
        const d = (data ?? {}) as Record<string, unknown>;
        const devices = Array.isArray(d.endpoints) ? d.endpoints : [];
        const handle = await context.writeResource(
          "deviceList",
          instanceName.deviceList(),
          {
            devices,
            count: devices.length,
            capturedAt: new Date().toISOString(),
          },
        );
        context.logger.info("Neat: found {n} device(s)", { n: devices.length });
        return { dataHandles: [handle] };
      },
    },

    getDevice: {
      description:
        "GET /v1/orgs/{orgId}/endpoints/{id} — get full details for one Neat device by its UUID. " +
        "Returns model, serial number, firmware version, connection/call status, network config, " +
        "room assignment, and primary mode (teams, zoom, mtrnative, etc.).",
      arguments: z.object({
        deviceId: z.string().describe(
          "UUID of the Neat device from listDevices",
        ),
      }),
      execute: async (
        args: { deviceId: string },
        context: MethodContext,
      ): Promise<{ dataHandles: DataHandle[] }> => {
        context.logger.info("Neat: getting device {id}", { id: args.deviceId });
        const { data } = await neatRequest(
          context.globalArgs,
          "GET",
          `endpoints/${encodeURIComponent(args.deviceId)}`,
        );
        const d = (data ?? {}) as Record<string, unknown>;
        const handle = await context.writeResource(
          "device",
          instanceName.device(args.deviceId),
          {
            id: String(d.id ?? args.deviceId),
            serial: String(d.serial ?? ""),
            model: String(d.model ?? ""),
            roomId: d.roomId != null ? Number(d.roomId) : null,
            connected: Boolean(d.connected),
            raw: d,
            capturedAt: new Date().toISOString(),
          },
        );
        context.logger.info("Neat: device {id} ({model}) retrieved", {
          id: args.deviceId,
          model: String(d.model ?? ""),
        });
        return { dataHandles: [handle] };
      },
    },

    getDeviceSensorReadings: {
      description:
        "GET /v1/orgs/{orgId}/endpoints/{id}/sensor — read the most recent sensor snapshot " +
        "for one Neat device: peopleCount, temperature (°C), humidity (%), co2 (ppm), tvoc, " +
        "vocIndex, illumination, occupancy (derived: peopleCount > 0), shutterClosed, and timestamp. " +
        "available=false (with a reason) when Pulse returns no reading — a 404 or an empty " +
        "payload — which must be read as unknown, not as an empty room. stale=true when the " +
        "reading is older than staleAfterSeconds.",
      arguments: z.object({
        deviceId: z.string().describe(
          "UUID of the Neat device from listDevices",
        ),
        staleAfterSeconds: staleArg,
      }),
      execute: async (
        args: { deviceId: string; staleAfterSeconds: number },
        context: MethodContext,
      ): Promise<{ dataHandles: DataHandle[] }> => {
        context.logger.info("Neat: reading sensor for device {id}", {
          id: args.deviceId,
        });
        let reading: Record<string, unknown> | null = null;
        try {
          const { data } = await neatRequest(
            context.globalArgs,
            "GET",
            `endpoints/${encodeURIComponent(args.deviceId)}/sensor`,
          );
          const d = (data ?? {}) as Record<string, unknown>;
          // The API returns { endpointData: { data: [...], shutterClosed } }
          reading = parseSensorReading(d.endpointData ?? data);
        } catch (err) {
          if (!isNotFound(err)) throw err;
        }
        const fields = normalizeSensor(reading, {
          staleAfterSeconds: args.staleAfterSeconds,
        });
        const handle = await context.writeResource(
          "sensorReading",
          instanceName.sensorReading(args.deviceId),
          {
            deviceId: args.deviceId,
            ...fields,
            raw: reading,
            capturedAt: new Date().toISOString(),
          },
        );
        logSensor(context, "device", args.deviceId, fields);
        return { dataHandles: [handle] };
      },
    },

    getRoomSensorReadings: {
      description:
        "GET /v1/orgs/{orgId}/rooms/{id}/sensor — read the most recent aggregated sensor snapshot " +
        "for one room (combined from all enrolled Neat devices), with the same fields as " +
        "getDeviceSensorReadings. Since Pulse 2-23 the room reading is hidden once every device " +
        "in the room has been offline for over ten minutes; when no reading comes back the method " +
        "reads the room's devices and sets reason to all-devices-offline, no-devices, or " +
        "no-sensor-data, with available=false. Prefer this over the device read for room-presence decisions.",
      arguments: z.object({
        roomId: z.number().int().describe(
          "Integer room ID from listRooms",
        ),
        staleAfterSeconds: staleArg,
      }),
      execute: async (
        args: { roomId: number; staleAfterSeconds: number },
        context: MethodContext,
      ): Promise<{ dataHandles: DataHandle[] }> => {
        const g = context.globalArgs;
        context.logger.info("Neat: reading sensor for room {id}", {
          id: args.roomId,
        });
        let reading: Record<string, unknown> | null = null;
        try {
          const { data } = await neatRequest(
            g,
            "GET",
            `rooms/${args.roomId}/sensor`,
          );
          const d = (data ?? {}) as Record<string, unknown>;
          // The API returns { roomData: { data: [...], shutterClosed } }
          reading = parseSensorReading(d.roomData ?? data);
        } catch (err) {
          if (!isNotFound(err)) throw err;
        }
        let reason: SensorAbsenceReason = null;
        if (!reading) {
          reason = await roomAbsenceReason(g, args.roomId);
        }
        const fields = normalizeSensor(reading, {
          reason,
          staleAfterSeconds: args.staleAfterSeconds,
        });
        const handle = await context.writeResource(
          "roomSensorReading",
          instanceName.roomSensorReading(args.roomId),
          {
            roomId: args.roomId,
            ...fields,
            raw: reading,
            capturedAt: new Date().toISOString(),
          },
        );
        logSensor(context, "room", String(args.roomId), fields);
        return { dataHandles: [handle] };
      },
    },

    getBulkSensorSnapshot: {
      description:
        "GET /v1/orgs/{orgId}/endpoints/sensor — fetch the most recent sensor reading for " +
        "every device in the org in a single API call. Writes the raw rows plus a normalized " +
        "per-device list (deviceId, available, stale, peopleCount, occupancy, ...). Devices " +
        "Pulse omits or returns without data are simply absent or available=false — not empty " +
        "rooms. A 404 is written as an empty snapshot.",
      arguments: z.object({
        staleAfterSeconds: staleArg,
      }),
      execute: async (
        args: { staleAfterSeconds: number },
        context: MethodContext,
      ): Promise<{ dataHandles: DataHandle[] }> => {
        context.logger.info(
          "Neat: fetching bulk sensor snapshot for org {org}",
          { org: context.globalArgs.orgId },
        );
        let data: unknown = null;
        try {
          ({ data } = await neatRequest(
            context.globalArgs,
            "GET",
            "endpoints/sensor",
          ));
        } catch (err) {
          if (!isNotFound(err)) throw err;
        }
        const d = (data ?? {}) as Record<string, unknown>;
        // Published schema: { data: [{ id, endpointData: { data, shutterClosed } }] }.
        // Older payloads used { endpoints: [...] } or a bare array.
        const rawReadings: unknown[] = Array.isArray(d.data)
          ? d.data
          : Array.isArray(d.endpoints)
          ? d.endpoints
          : Array.isArray(data)
          ? data as unknown[]
          : [];
        const devices = rawReadings.map((row) => {
          const r = (row ?? {}) as Record<string, unknown>;
          const reading = parseSensorReading(r.endpointData ?? r);
          return {
            deviceId: String(r.id ?? ""),
            ...normalizeSensor(reading, {
              staleAfterSeconds: args.staleAfterSeconds,
            }),
          };
        });
        const availableCount =
          devices.filter((x) =>
            (x as Record<string, unknown>).available === true
          )
            .length;
        const handle = await context.writeResource(
          "bulkSensorSnapshot",
          instanceName.bulkSensorSnapshot(),
          {
            readings: rawReadings,
            devices,
            count: rawReadings.length,
            availableCount,
            capturedAt: new Date().toISOString(),
          },
        );
        context.logger.info(
          "Neat: bulk sensor snapshot — {n} device row(s), {a} with a reading",
          { n: rawReadings.length, a: availableCount },
        );
        return { dataHandles: [handle] };
      },
    },

    getDeviceFirmware: {
      description:
        "GET /v1/orgs/{orgId}/endpoints/{id}/firmware (firmwareUpdatesGet) — current and latest " +
        "available Neat OS version for one device, with an updateAvailable flag. Read-only; the " +
        "update call (PUT on the same path) is deliberately not wrapped.",
      arguments: z.object({
        deviceId: z.string().describe(
          "UUID of the Neat device from listDevices",
        ),
      }),
      execute: async (
        args: { deviceId: string },
        context: MethodContext,
      ): Promise<{ dataHandles: DataHandle[] }> => {
        context.logger.info("Neat: reading firmware status for device {id}", {
          id: args.deviceId,
        });
        const { data } = await neatRequest(
          context.globalArgs,
          "GET",
          `endpoints/${encodeURIComponent(args.deviceId)}/firmware`,
        );
        const u = ((data ?? {}) as { update?: Record<string, unknown> })
          .update ?? {};
        const row = firmwareRow(u, args.deviceId);
        const handle = await context.writeResource(
          "firmwareStatus",
          instanceName.firmwareStatus(args.deviceId),
          { ...row, raw: data, capturedAt: new Date().toISOString() },
        );
        context.logger.info(
          "Neat: device {id} firmware {cur} (latest {latest})",
          {
            id: args.deviceId,
            cur: row.currentVersion ?? "?",
            latest: row.latestVersion ?? "?",
          },
        );
        return { dataHandles: [handle] };
      },
    },

    listFirmwareUpdates: {
      description:
        "GET /v1/orgs/{orgId}/endpoints/firmware (firmwareUpdatesList) — every device's current " +
        "and latest available Neat OS version in one call, for fleet patch posture. " +
        "updatableOnly=true asks Pulse for only the devices with an update available.",
      arguments: z.object({
        updatableOnly: z.boolean().default(false).describe(
          "Only return devices with an available update",
        ),
      }),
      execute: async (
        args: { updatableOnly: boolean },
        context: MethodContext,
      ): Promise<{ dataHandles: DataHandle[] }> => {
        context.logger.info(
          "Neat: listing firmware posture for org {org} (updatableOnly={u})",
          { org: context.globalArgs.orgId, u: args.updatableOnly },
        );
        const { data } = await neatRequest(
          context.globalArgs,
          "GET",
          "endpoints/firmware",
          { query: { updatableOnly: args.updatableOnly ? "true" : undefined } },
        );
        const raw = ((data ?? {}) as { updates?: unknown }).updates;
        const updates = (Array.isArray(raw) ? raw : []).map((u) =>
          firmwareRow((u ?? {}) as Record<string, unknown>, "")
        );
        const behind = updates.filter((u) => u.updateAvailable).length;
        const handle = await context.writeResource(
          "firmwareUpdateList",
          instanceName.firmwareUpdateList(args.updatableOnly),
          {
            updatableOnly: args.updatableOnly,
            updates,
            count: updates.length,
            updateAvailableCount: behind,
            capturedAt: new Date().toISOString(),
          },
        );
        context.logger.info(
          "Neat: {n} device(s) listed, {b} with a firmware update available",
          { n: updates.length, b: behind },
        );
        return { dataHandles: [handle] };
      },
    },

    listAuditLogs: {
      description:
        "GET /v1/orgs/{orgId}/audit/logs (auditLogs) — Pulse audit log entries (who changed what, " +
        "when) for a time window, newest first. from is inclusive and to exclusive; both default " +
        "to the last 24 hours. Follows pageToken up to maxPages and sets truncated when more remain.",
      arguments: z.object(windowArgs),
      execute: async (
        args: { from: string; to: string; pageSize: number; maxPages: number },
        context: MethodContext,
      ): Promise<{ dataHandles: DataHandle[] }> => {
        context.logger.info(
          "Neat: reading audit logs from={from} to={to} maxPages={p}",
          {
            from: args.from || "(24h ago)",
            to: args.to || "(now)",
            p: args.maxPages,
          },
        );
        const w = resolveWindow(args.from, args.to);
        const r = await paginateEntries(
          context.globalArgs,
          "audit/logs",
          { from: w.from, to: w.to, pageSize: String(args.pageSize) },
          args.maxPages,
        );
        const handle = await context.writeResource(
          "auditLog",
          instanceName.auditLog(),
          {
            from: w.from,
            to: w.to,
            entries: r.entries,
            count: r.entries.length,
            pages: r.pages,
            truncated: r.nextPageToken != null,
            error: r.error,
            capturedAt: new Date().toISOString(),
          },
        );
        context.logger.info(
          "Neat: {n} audit entr(ies) {from}..{to} over {p} page(s){t}",
          {
            n: r.entries.length,
            from: w.from,
            to: w.to,
            p: r.pages,
            t: r.error
              ? ` — truncated: ${r.error}`
              : r.nextPageToken
              ? " — truncated at maxPages"
              : "",
          },
        );
        return { dataHandles: [handle] };
      },
    },

    listDeviceLogs: {
      description:
        "GET /v1/orgs/{orgId}/endpoints/logs (deviceLogsList) — activity reported by devices " +
        "(firmware upgrades, config changes) for a time window, newest first, optionally limited " +
        "to up to 50 device UUIDs (ORed). from is inclusive and to exclusive; both default to the " +
        "last 24 hours. Follows pageToken up to maxPages and sets truncated when more remain.",
      arguments: z.object({
        ...windowArgs,
        deviceIds: z.array(z.uuid()).max(50).default([]).describe(
          "Optional device UUIDs to filter on (max 50, ORed)",
        ),
      }),
      execute: async (
        args: {
          from: string;
          to: string;
          pageSize: number;
          maxPages: number;
          deviceIds: string[];
        },
        context: MethodContext,
      ): Promise<{ dataHandles: DataHandle[] }> => {
        context.logger.info(
          "Neat: reading device logs from={from} to={to} devices={n} maxPages={p}",
          {
            from: args.from || "(24h ago)",
            to: args.to || "(now)",
            n: args.deviceIds.length,
            p: args.maxPages,
          },
        );
        const w = resolveWindow(args.from, args.to);
        const r = await paginateEntries(
          context.globalArgs,
          "endpoints/logs",
          {
            from: w.from,
            to: w.to,
            pageSize: String(args.pageSize),
            deviceId: args.deviceIds.length ? args.deviceIds : undefined,
          },
          args.maxPages,
        );
        const handle = await context.writeResource(
          "deviceLog",
          instanceName.deviceLog(),
          {
            from: w.from,
            to: w.to,
            deviceIds: args.deviceIds,
            entries: r.entries,
            count: r.entries.length,
            pages: r.pages,
            truncated: r.nextPageToken != null,
            error: r.error,
            capturedAt: new Date().toISOString(),
          },
        );
        context.logger.info(
          "Neat: {n} device log entr(ies) {from}..{to} over {p} page(s){t}",
          {
            n: r.entries.length,
            from: w.from,
            to: w.to,
            p: r.pages,
            t: r.error
              ? ` — truncated: ${r.error}`
              : r.nextPageToken
              ? " — truncated at maxPages"
              : "",
          },
        );
        return { dataHandles: [handle] };
      },
    },
  },
};
