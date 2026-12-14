import {
  assertEquals,
  assertRejects,
  assertStringIncludes,
  assertThrows,
} from "jsr:@std/assert@1.0.13";
import {
  isNotFound,
  type MethodContext,
  normalizeSensor,
  paginateEntries,
  resolveWindow,
  retryDelayMs,
  retryPolicy,
} from "./_client.ts";
import { instanceName, model } from "./neat.ts";

// Never wait in tests: record the requested backoff instead.
const sleeps: number[] = [];
retryPolicy.sleep = (ms: number) => {
  sleeps.push(ms);
  return Promise.resolve();
};

const NOW = new Date("2026-12-14T12:00:00Z");

Deno.test("normalizeSensor maps Pulse SensorData names", () => {
  const f = normalizeSensor(
    {
      people: 3,
      temp: 21.5,
      voc: 120,
      vocIndex: 90,
      illumination: 200,
      co2: 450,
      humidity: 40,
      timestamp: "2026-12-14T11:58:00.000Z",
      shutterClosed: false,
    },
    { staleAfterSeconds: 600, now: NOW },
  );
  assertEquals(f.available, true);
  assertEquals(f.reason, null);
  assertEquals(f.peopleCount, 3);
  assertEquals(f.occupancy, true);
  assertEquals(f.temperature, 21.5);
  assertEquals(f.tvoc, 120);
  assertEquals(f.stale, false);
  assertEquals(f.ageSeconds, 120);
});

Deno.test("normalizeSensor zero people is unoccupied, not unknown", () => {
  const f = normalizeSensor({ people: 0, timestamp: NOW.toISOString() }, {
    staleAfterSeconds: 600,
    now: NOW,
  });
  assertEquals(f.peopleCount, 0);
  assertEquals(f.occupancy, false);
});

Deno.test("normalizeSensor marks an old reading stale", () => {
  const f = normalizeSensor(
    { people: 1, timestamp: "2026-12-14T11:00:00.000Z" },
    { staleAfterSeconds: 600, now: NOW },
  );
  assertEquals(f.stale, true);
  assertEquals(f.ageSeconds, 3600);
});

Deno.test("normalizeSensor without a reading is unavailable, not empty", () => {
  const f = normalizeSensor(null, {
    reason: "all-devices-offline",
    staleAfterSeconds: 600,
  });
  assertEquals(f.available, false);
  assertEquals(f.reason, "all-devices-offline");
  assertEquals(f.peopleCount, null);
  assertEquals(f.occupancy, null);
  assertEquals(f.stale, false);
});

Deno.test("resolveWindow defaults to the last 24 hours", () => {
  assertEquals(resolveWindow("", "", NOW), {
    from: "2026-12-13T12:00:00Z",
    to: "2026-12-14T12:00:00Z",
  });
});

Deno.test("resolveWindow rejects inverted and invalid windows", () => {
  assertThrows(() =>
    resolveWindow("2026-12-14T00:00:00Z", "2026-12-13T00:00:00Z")
  );
  assertThrows(() => resolveWindow("not-a-date", ""));
});

Deno.test("isNotFound matches only HTTP 404", () => {
  assertEquals(isNotFound(new Error("Neat GET x -> HTTP 404: nope")), true);
  assertEquals(
    isNotFound(new Error("Neat GET x -> HTTP 500: 404 inside")),
    false,
  );
});

type Route = {
  status?: number;
  body: unknown;
  headers?: Record<string, string>;
};

/** Stub fetch by "METHOD path?search" and record requested URLs. */
function stubFetch(handler: (url: URL) => Route): {
  urls: URL[];
  methods: string[];
  auth: (string | null)[];
  restore: () => void;
} {
  const urls: URL[] = [];
  const methods: string[] = [];
  const auth: (string | null)[] = [];
  const orig = globalThis.fetch;
  globalThis.fetch = ((input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    urls.push(url);
    methods.push(init?.method ?? "GET");
    auth.push(new Headers(init?.headers).get("authorization"));
    const r = handler(url);
    return Promise.resolve(
      new Response(JSON.stringify(r.body), {
        status: r.status ?? 200,
        headers: r.headers,
      }),
    );
  }) as typeof fetch;
  return {
    urls,
    methods,
    auth,
    restore: () => (globalThis.fetch = orig),
  };
}

const G = {
  apiToken: "test",
  orgId: "ORGTEST",
  baseUrl: "https://pulse.example.com/v1",
  timeoutMs: 5000,
};

function fakeContext(): {
  ctx: MethodContext;
  written: { spec: string; name: string; data: Record<string, unknown> }[];
  logs: string[];
} {
  const logs: string[] = [];
  const written: {
    spec: string;
    name: string;
    data: Record<string, unknown>;
  }[] = [];
  return {
    written,
    logs,
    ctx: {
      globalArgs: G,
      logger: {
        info: (m) => void logs.push(m),
        warning: (m) => void logs.push(m),
      },
      writeResource: (spec, name, data) => {
        written.push({ spec, name, data });
        return Promise.resolve({ name, specName: spec });
      },
    },
  };
}

Deno.test("paginateEntries follows nextPageToken and stops at maxPages", async () => {
  const f = stubFetch((url) => {
    const t = url.searchParams.get("pageToken");
    if (!t) return { body: { entries: [1, 2], nextPageToken: "p2" } };
    if (t === "p2") return { body: { entries: [3], nextPageToken: "p3" } };
    return { body: { entries: [4] } };
  });
  try {
    const all = await paginateEntries(G, "audit/logs", { from: "a" }, 10);
    assertEquals(all.entries, [1, 2, 3, 4]);
    assertEquals(all.nextPageToken, null);
    const capped = await paginateEntries(G, "audit/logs", { from: "a" }, 2);
    assertEquals(capped.entries, [1, 2, 3]);
    assertEquals(capped.nextPageToken, "p3");
  } finally {
    f.restore();
  }
});

Deno.test("listDeviceLogs sends repeated deviceId params", async () => {
  const f = stubFetch(() => ({ body: { entries: [] } }));
  try {
    const { ctx, written } = fakeContext();
    await model.methods.listDeviceLogs.execute({
      from: "2026-12-01T00:00:00Z",
      to: "2026-12-02T00:00:00Z",
      pageSize: 50,
      maxPages: 1,
      deviceIds: [
        "00000000-0000-0000-0000-000000000001",
        "00000000-0000-0000-0000-000000000002",
      ],
    }, ctx);
    assertEquals(f.urls[0].pathname, "/v1/orgs/ORGTEST/endpoints/logs");
    assertEquals(f.urls[0].searchParams.getAll("deviceId").length, 2);
    assertEquals(written[0].data.truncated, false);
  } finally {
    f.restore();
  }
});

Deno.test("getRoomSensorReadings 404 with all devices offline", async () => {
  const f = stubFetch((url) =>
    url.pathname.endsWith("/sensor")
      ? { status: 404, body: { error: "not found" } }
      : {
        body: {
          id: 7,
          endpoints: [{ connected: false }, { connected: false }],
        },
      }
  );
  try {
    const { ctx, written } = fakeContext();
    await model.methods.getRoomSensorReadings.execute(
      { roomId: 7, staleAfterSeconds: 600 },
      ctx,
    );
    assertEquals(written[0].data.available, false);
    assertEquals(written[0].data.reason, "all-devices-offline");
    assertEquals(written[0].data.peopleCount, null);
  } finally {
    f.restore();
  }
});

Deno.test("getRoomSensorReadings surfaces non-404 errors", async () => {
  const f = stubFetch(() => ({ status: 500, body: { error: "boom" } }));
  try {
    const { ctx } = fakeContext();
    let threw = false;
    try {
      await model.methods.getRoomSensorReadings.execute(
        { roomId: 7, staleAfterSeconds: 600 },
        ctx,
      );
    } catch {
      threw = true;
    }
    assertEquals(threw, true);
  } finally {
    f.restore();
  }
});

Deno.test("getBulkSensorSnapshot parses the published data envelope", async () => {
  const f = stubFetch(() => ({
    body: {
      data: [
        {
          id: "dev-a",
          endpointData: {
            data: [{ people: 2, temp: 20, timestamp: "1765713600" }],
            shutterClosed: false,
          },
        },
        { id: "dev-b", endpointData: { data: [] } },
      ],
    },
  }));
  try {
    const { ctx, written } = fakeContext();
    await model.methods.getBulkSensorSnapshot.execute(
      { staleAfterSeconds: 600 },
      ctx,
    );
    assertEquals(written[0].name, "org");
    assertEquals(written[0].spec, "bulkSensorSnapshot");
    assertEquals(written[0].data.count, 2);
    assertEquals(written[0].data.availableCount, 1);
    const devices = written[0].data.devices as Record<string, unknown>[];
    assertEquals(devices[0].deviceId, "dev-a");
    assertEquals(devices[0].peopleCount, 2);
    assertEquals(devices[1].available, false);
  } finally {
    f.restore();
  }
});

Deno.test("listFirmwareUpdates flags devices behind latest", async () => {
  const f = stubFetch(() => ({
    body: {
      updates: [
        { endpointId: "a", currentVersion: "1", latestVersion: "2" },
        { endpointId: "b", currentVersion: "2", latestVersion: "2" },
      ],
    },
  }));
  try {
    const { ctx, written } = fakeContext();
    await model.methods.listFirmwareUpdates.execute(
      { updatableOnly: true },
      ctx,
    );
    assertEquals(f.urls[0].searchParams.get("updatableOnly"), "true");
    assertEquals(written[0].data.updateAvailableCount, 1);
  } finally {
    f.restore();
  }
});

const DEV = "00000000-0000-0000-0000-0000000000aa";

Deno.test("instance names never collide across specs", () => {
  const names = [
    instanceName.roomList(),
    instanceName.room(12),
    instanceName.roomSensorReading(12),
    instanceName.deviceList(),
    instanceName.device(DEV),
    instanceName.sensorReading(DEV),
    instanceName.firmwareStatus(DEV),
    instanceName.bulkSensorSnapshot(),
    instanceName.firmwareUpdateList(true),
    instanceName.firmwareUpdateList(false),
    instanceName.auditLog(),
    instanceName.deviceLog(),
  ];
  assertEquals(new Set(names).size, names.length);
});

Deno.test("listRooms makes one GET and writes rooms", async () => {
  const f = stubFetch(() => ({
    body: { rooms: [{ id: 1, name: "Room A" }, { id: 2, name: "Room B" }] },
  }));
  try {
    const { ctx, written, logs } = fakeContext();
    const r = await model.methods.listRooms.execute({}, ctx);
    assertEquals(f.urls.length, 1);
    assertEquals(f.methods[0], "GET");
    assertEquals(f.urls[0].pathname, "/v1/orgs/ORGTEST/rooms");
    assertEquals(f.auth[0], "Bearer test");
    assertEquals(written[0].spec, "roomList");
    assertEquals(written[0].name, "rooms");
    assertEquals(written[0].data.count, 2);
    assertEquals(r.dataHandles.length, 1);
    assertStringIncludes(logs[0], "listing rooms");
  } finally {
    f.restore();
  }
});

Deno.test("listRooms tolerates a body without rooms", async () => {
  const f = stubFetch(() => ({ body: {} }));
  try {
    const { ctx, written } = fakeContext();
    await model.methods.listRooms.execute({}, ctx);
    assertEquals(written[0].data.count, 0);
  } finally {
    f.restore();
  }
});

Deno.test("getRoom writes details and a normalized room sensor", async () => {
  const f = stubFetch((url) =>
    url.pathname.endsWith("/sensor")
      ? {
        body: {
          roomData: {
            data: [{ people: 4, temp: 22, timestamp: 1765713600 }],
          },
        },
      }
      : {
        body: {
          id: 12,
          name: "Room A",
          locationId: 3,
          profileId: null,
          endpoints: [{ id: DEV, connected: true }],
        },
      }
  );
  try {
    const { ctx, written } = fakeContext();
    await model.methods.getRoom.execute({ roomId: 12 }, ctx);
    assertEquals(f.urls.map((u) => u.pathname), [
      "/v1/orgs/ORGTEST/rooms/12",
      "/v1/orgs/ORGTEST/rooms/12/sensor",
    ]);
    assertEquals(written[0].spec, "room");
    assertEquals(written[0].name, "room-12");
    assertEquals(written[0].data.locationId, 3);
    assertEquals(written[0].data.profileId, null);
    const sensor = written[0].data.sensor as Record<string, unknown>;
    assertEquals(sensor.available, true);
    assertEquals(sensor.peopleCount, 4);
  } finally {
    f.restore();
  }
});

Deno.test("getRoom with no sensor data writes available:false, not null", async () => {
  const f = stubFetch((url) =>
    url.pathname.endsWith("/sensor")
      ? { status: 404, body: { error: "not found" } }
      : { body: { id: 12, name: "Room A", endpoints: [] } }
  );
  try {
    const { ctx, written } = fakeContext();
    await model.methods.getRoom.execute({ roomId: 12 }, ctx);
    const sensor = written[0].data.sensor as Record<string, unknown>;
    assertEquals(sensor.available, false);
    assertEquals(sensor.reason, "no-devices");
    assertEquals(sensor.peopleCount, null);
  } finally {
    f.restore();
  }
});

Deno.test("getRoom propagates a room 404 without writing", async () => {
  const f = stubFetch(() => ({ status: 404, body: { error: "no room" } }));
  try {
    const { ctx, written } = fakeContext();
    await assertRejects(
      () => model.methods.getRoom.execute({ roomId: 99 }, ctx),
      Error,
      "HTTP 404: no room",
    );
    assertEquals(written.length, 0);
  } finally {
    f.restore();
  }
});

Deno.test("listDevices makes one GET and writes devices", async () => {
  const f = stubFetch(() => ({
    body: { endpoints: [{ id: DEV, serial: "SN-TEST-0001" }] },
  }));
  try {
    const { ctx, written } = fakeContext();
    await model.methods.listDevices.execute({}, ctx);
    assertEquals(f.urls.length, 1);
    assertEquals(f.urls[0].pathname, "/v1/orgs/ORGTEST/endpoints");
    assertEquals(written[0].spec, "deviceList");
    assertEquals(written[0].name, "devices");
    assertEquals(written[0].data.count, 1);
  } finally {
    f.restore();
  }
});

Deno.test("getDevice writes the parsed device under device-<id>", async () => {
  const f = stubFetch(() => ({
    body: {
      id: DEV,
      serial: "SN-TEST-0001",
      model: "Neat Bar",
      roomId: 12,
      connected: true,
    },
  }));
  try {
    const { ctx, written } = fakeContext();
    await model.methods.getDevice.execute({ deviceId: DEV }, ctx);
    assertEquals(f.urls[0].pathname, `/v1/orgs/ORGTEST/endpoints/${DEV}`);
    assertEquals(written[0].spec, "device");
    assertEquals(written[0].name, `device-${DEV}`);
    assertEquals(written[0].data.serial, "SN-TEST-0001");
    assertEquals(written[0].data.roomId, 12);
    assertEquals(written[0].data.connected, true);
  } finally {
    f.restore();
  }
});

Deno.test("getDevice surfaces a 401 with method, path and status", async () => {
  const f = stubFetch(() => ({ status: 401, body: { message: "bad token" } }));
  try {
    const { ctx, written } = fakeContext();
    await assertRejects(
      () => model.methods.getDevice.execute({ deviceId: DEV }, ctx),
      Error,
      `Neat GET endpoints/${DEV} -> HTTP 401: bad token`,
    );
    assertEquals(f.urls.length, 1); // 4xx other than 429 is not retried
    assertEquals(written.length, 0);
  } finally {
    f.restore();
  }
});

Deno.test("getDeviceSensorReadings parses endpointData", async () => {
  const ts = Math.floor(Date.now() / 1000);
  const f = stubFetch(() => ({
    body: {
      endpointData: {
        data: [{ people: 0, co2: 500, timestamp: ts }],
        shutterClosed: true,
      },
    },
  }));
  try {
    const { ctx, written } = fakeContext();
    await model.methods.getDeviceSensorReadings.execute(
      { deviceId: DEV, staleAfterSeconds: 600 },
      ctx,
    );
    assertEquals(
      f.urls[0].pathname,
      `/v1/orgs/ORGTEST/endpoints/${DEV}/sensor`,
    );
    assertEquals(written[0].spec, "sensorReading");
    assertEquals(written[0].name, `sensor-${DEV}`);
    assertEquals(written[0].data.available, true);
    assertEquals(written[0].data.occupancy, false);
    assertEquals(written[0].data.co2, 500);
    assertEquals(written[0].data.shutterClosed, true);
    assertEquals(written[0].data.stale, false);
  } finally {
    f.restore();
  }
});

Deno.test("getDeviceSensorReadings 404 is unavailable, not an error", async () => {
  const f = stubFetch(() => ({ status: 404, body: { error: "none" } }));
  try {
    const { ctx, written } = fakeContext();
    await model.methods.getDeviceSensorReadings.execute(
      { deviceId: DEV, staleAfterSeconds: 600 },
      ctx,
    );
    assertEquals(written[0].data.available, false);
    assertEquals(written[0].data.reason, "no-sensor-data");
  } finally {
    f.restore();
  }
});

Deno.test("getRoomSensorReadings writes room-sensor-<id>", async () => {
  const f = stubFetch(() => ({
    body: { roomData: { data: [{ people: 1, timestamp: 1765713600 }] } },
  }));
  try {
    const { ctx, written } = fakeContext();
    await model.methods.getRoomSensorReadings.execute(
      { roomId: 12, staleAfterSeconds: 600 },
      ctx,
    );
    assertEquals(f.urls.length, 1);
    assertEquals(written[0].spec, "roomSensorReading");
    assertEquals(written[0].name, "room-sensor-12");
    assertEquals(written[0].data.peopleCount, 1);
  } finally {
    f.restore();
  }
});

Deno.test("getDeviceFirmware writes firmware-<id> with updateAvailable", async () => {
  const f = stubFetch(() => ({
    body: {
      update: { endpointId: DEV, currentVersion: "1.0", latestVersion: "1.1" },
    },
  }));
  try {
    const { ctx, written, logs } = fakeContext();
    await model.methods.getDeviceFirmware.execute({ deviceId: DEV }, ctx);
    assertEquals(f.methods[0], "GET");
    assertEquals(
      f.urls[0].pathname,
      `/v1/orgs/ORGTEST/endpoints/${DEV}/firmware`,
    );
    assertEquals(written[0].spec, "firmwareStatus");
    assertEquals(written[0].name, `firmware-${DEV}`);
    assertEquals(written[0].data.updateAvailable, true);
    assertStringIncludes(logs[0], "reading firmware status");
  } finally {
    f.restore();
  }
});

Deno.test("getDeviceFirmware with no update body is not behind", async () => {
  const f = stubFetch(() => ({ body: {} }));
  try {
    const { ctx, written } = fakeContext();
    await model.methods.getDeviceFirmware.execute({ deviceId: DEV }, ctx);
    assertEquals(written[0].data.deviceId, DEV);
    assertEquals(written[0].data.updateAvailable, false);
  } finally {
    f.restore();
  }
});

Deno.test("listAuditLogs sends the window and paging params", async () => {
  const f = stubFetch((url) =>
    url.searchParams.get("pageToken")
      ? { body: { entries: [{ id: 3 }] } }
      : { body: { entries: [{ id: 1 }, { id: 2 }], nextPageToken: "p2" } }
  );
  try {
    const { ctx, written } = fakeContext();
    await model.methods.listAuditLogs.execute({
      from: "2026-12-01T00:00:00Z",
      to: "2026-12-02T00:00:00Z",
      pageSize: 25,
      maxPages: 5,
    }, ctx);
    assertEquals(f.urls[0].pathname, "/v1/orgs/ORGTEST/audit/logs");
    assertEquals(f.urls[0].searchParams.get("from"), "2026-12-01T00:00:00Z");
    assertEquals(f.urls[0].searchParams.get("to"), "2026-12-02T00:00:00Z");
    assertEquals(f.urls[0].searchParams.get("pageSize"), "25");
    assertEquals(f.urls[1].searchParams.get("pageToken"), "p2");
    assertEquals(written[0].spec, "auditLog");
    assertEquals(written[0].name, "audit-log");
    assertEquals(written[0].data.count, 3);
    assertEquals(written[0].data.truncated, false);
    assertEquals(written[0].data.error, null);
  } finally {
    f.restore();
  }
});

Deno.test("listAuditLogs rejects an inverted window before any request", async () => {
  const f = stubFetch(() => ({ body: {} }));
  try {
    const { ctx } = fakeContext();
    await assertRejects(
      () =>
        model.methods.listAuditLogs.execute({
          from: "2026-12-02T00:00:00Z",
          to: "2026-12-01T00:00:00Z",
          pageSize: 100,
          maxPages: 1,
        }, ctx),
      Error,
      "from < to",
    );
    assertEquals(f.urls.length, 0);
  } finally {
    f.restore();
  }
});

Deno.test("429 with Retry-After is retried and honours the header", async () => {
  sleeps.length = 0;
  let calls = 0;
  const f = stubFetch(() =>
    ++calls === 1
      ? {
        status: 429,
        body: { error: "slow" },
        headers: { "Retry-After": "2" },
      }
      : { body: { rooms: [] } }
  );
  try {
    const { ctx, written } = fakeContext();
    await model.methods.listRooms.execute({}, ctx);
    assertEquals(f.urls.length, 2);
    assertEquals(sleeps, [2000]);
    assertEquals(written.length, 1);
  } finally {
    f.restore();
  }
});

Deno.test("5xx is retried with exponential backoff, then fails", async () => {
  sleeps.length = 0;
  const f = stubFetch(() => ({ status: 503, body: { error: "down" } }));
  try {
    const { ctx, written } = fakeContext();
    await assertRejects(
      () => model.methods.listDevices.execute({}, ctx),
      Error,
      "HTTP 503: down",
    );
    assertEquals(f.urls.length, retryPolicy.maxRetries + 1);
    assertEquals(sleeps, [1000, 2000, 4000]);
    assertEquals(written.length, 0);
  } finally {
    f.restore();
  }
});

Deno.test("retryDelayMs caps Retry-After and parses HTTP dates", () => {
  assertEquals(retryDelayMs("3600", 0), retryPolicy.maxDelayMs);
  const now = Date.parse("2026-12-14T12:00:00Z");
  assertEquals(retryDelayMs("Mon, 14 Dec 2026 12:00:05 GMT", 0, now), 5000);
  assertEquals(retryDelayMs(null, 2), 4000);
});

Deno.test("a timeout is a descriptive error, not a bare AbortError", async () => {
  const orig = globalThis.fetch;
  globalThis.fetch =
    ((_input: string | URL | Request, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener(
          "abort",
          () =>
            reject(new DOMException("signal has been aborted", "AbortError")),
        );
      })) as typeof fetch;
  try {
    const ctx = fakeContext().ctx;
    ctx.globalArgs = { ...G, timeoutMs: 10 };
    await assertRejects(
      () => model.methods.getDevice.execute({ deviceId: DEV }, ctx),
      Error,
      `Neat GET endpoints/${DEV} timed out after 10 ms`,
    );
  } finally {
    globalThis.fetch = orig;
  }
});

Deno.test("paginateEntries keeps fetched pages when a later page fails", async () => {
  sleeps.length = 0;
  const f = stubFetch((url) =>
    url.searchParams.get("pageToken") === "p2"
      ? { status: 429, body: { error: "throttled" } }
      : { body: { entries: [1, 2], nextPageToken: "p2" } }
  );
  try {
    const { ctx, written } = fakeContext();
    await model.methods.listDeviceLogs.execute({
      from: "2026-12-01T00:00:00Z",
      to: "2026-12-02T00:00:00Z",
      pageSize: 100,
      maxPages: 10,
      deviceIds: [],
    }, ctx);
    assertEquals(written[0].name, "device-log");
    assertEquals(written[0].data.entries, [1, 2]);
    assertEquals(written[0].data.truncated, true);
    assertStringIncludes(String(written[0].data.error), "HTTP 429");
    // first page once, then the failing page plus its retries
    assertEquals(f.urls.length, 1 + retryPolicy.maxRetries + 1);
  } finally {
    f.restore();
  }
});

Deno.test("paginateEntries throws when the first page fails", async () => {
  const f = stubFetch(() => ({ status: 400, body: { error: "bad window" } }));
  try {
    await assertRejects(
      () => paginateEntries(G, "audit/logs", { from: "a" }, 5),
      Error,
      "HTTP 400: bad window",
    );
  } finally {
    f.restore();
  }
});
