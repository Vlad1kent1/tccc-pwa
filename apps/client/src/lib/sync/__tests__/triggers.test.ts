import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TcccDB } from "@/lib/db";
import { BACKOFF_CAP_MS } from "../backoff";
import type { Connectivity } from "../connectivity";

const probeConnectivity = vi.fn(async (): Promise<Connectivity> => "online");
const pushOutbox = vi.fn();
const pullAll = vi.fn(async (): Promise<void> => undefined);

vi.mock("../connectivity", () => ({ probeConnectivity: () => probeConnectivity() }));
vi.mock("../pipeline", () => ({
  pushOutbox: (...args: unknown[]) => pushOutbox(...args),
  pullAll: () => pullAll(),
}));
vi.mock("../unit-token", () => ({ readUnitToken: async () => "unit-token", UNIT_TOKEN_STORAGE_KEY: "unit-token" }));
vi.mock("../lock", () => ({ withSyncLock: (task: () => Promise<void>) => task() }));

// The engine and the status store keep module state, so each test gets its own copy of them.
let startSyncTriggers: (typeof import("../triggers"))["startSyncTriggers"];
let requestSync: (typeof import("../triggers"))["requestSync"];
let connectivityMode:(typeof import("../status-store"))["connectivityMode"];
let getSyncSnapshot: (typeof import("../status-store"))["getSyncSnapshot"];
let patchSyncStatus: (typeof import("../status-store"))["patchSyncStatus"];

const ONLINE_INTERVAL_MS = 30_000;

/** The counts the engine reads. A real Dexie does not settle under fake timers. */
const db = {
  outbox: {
    where: () => ({ anyOf: () => ({ count: async () => 0 }) }),
    hook: () => ({ unsubscribe: () => undefined }),
  },
  conflicts: { where: () => ({ equals: () => ({ count: async () => 0 }) }) },
} as unknown as TcccDB;

let page: EventTarget;
let device: { onLine: boolean };
let stop: () => void;

async function settle(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
}

function dropNetwork(): void {
  device.onLine = false;
  page.dispatchEvent(new Event("offline"));
}

function restoreNetwork(): void {
  device.onLine = true;
  page.dispatchEvent(new Event("online"));
}

beforeEach(async () => {
  vi.resetModules();
  ({ requestSync, startSyncTriggers } = await import("../triggers"));
  ({ connectivityMode, getSyncSnapshot, patchSyncStatus } = await import("../status-store"));
  vi.useFakeTimers();
  // The longest backoff the jitter can draw.
  vi.spyOn(Math, "random").mockReturnValue(0.999);
  page = new EventTarget();
  device = { onLine: true };
  vi.stubGlobal("window", page);
  vi.stubGlobal("document", Object.assign(new EventTarget(), { visibilityState: "visible" }));
  vi.stubGlobal("navigator", device);
  probeConnectivity.mockReset().mockResolvedValue("online");
  pushOutbox.mockReset().mockResolvedValue("ok");
  pullAll.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  stop();
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// Reloading the page on `online` used to wipe the backoff and the timers (P1-002).
describe("sync triggers on reconnect", () => {
  it("syncs at once even when an earlier failure is still backing off", async () => {
    probeConnectivity.mockResolvedValue("offline");
    stop = startSyncTriggers(db);
    // The server stays unreachable until the backoff has reached its cap and just restarted.
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    const before = probeConnectivity.mock.calls.length;
    while (probeConnectivity.mock.calls.length === before) await vi.advanceTimersByTimeAsync(500);

    dropNetwork();
    probeConnectivity.mockReset().mockResolvedValue("online");
    restoreNetwork();
    await settle();
    expect(pullAll).toHaveBeenCalledTimes(1);
  });

  it("syncs again at once when the attempt in flight during the reconnect fails", async () => {
    let failFirst: () => void = () => undefined;
    pushOutbox.mockReset().mockImplementationOnce(
      (_db: TcccDB, onRetry: (retry: { attempts: number; message: string }) => void) =>
        new Promise<"retry">((resolve) => {
          failFirst = () => {
            // A mutation that already failed often: its own backoff is the longest.
            onRetry({ attempts: 10, message: "network changed" });
            resolve("retry");
          };
        }),
    );
    pushOutbox.mockResolvedValue("ok");
    stop = startSyncTriggers(db);
    await settle();
    expect(pushOutbox).toHaveBeenCalledTimes(1);

    dropNetwork();
    restoreNetwork();
    failFirst();
    await settle();
    expect(pushOutbox).toHaveBeenCalledTimes(2);
    expect(pullAll).toHaveBeenCalledTimes(1);
  });

  it("goes back to the online interval instead of the offline one", async () => {
    stop = startSyncTriggers(db);
    await settle();
    dropNetwork();
    probeConnectivity.mockResolvedValue("offline");
    // A tick while offline arms the five-minute interval.
    await vi.advanceTimersByTimeAsync(ONLINE_INTERVAL_MS + 1_000);

    probeConnectivity.mockResolvedValue("online");
    pullAll.mockClear();
    restoreNetwork();
    await settle();
    expect(pullAll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(ONLINE_INTERVAL_MS + 100);
    expect(pullAll).toHaveBeenCalledTimes(2);
    // One timer chain: several reconnects do not multiply the periodic sync.
    for (let flap = 0; flap < 5; flap += 1) {
      dropNetwork();
      restoreNetwork();
      await settle();
    }
    pullAll.mockClear();
    await vi.advanceTimersByTimeAsync(3 * ONLINE_INTERVAL_MS + 100);
    expect(pullAll).toHaveBeenCalledTimes(3);
  });

  it("uses the online interval from the first sync after start-up", async () => {
    stop = startSyncTriggers(db);
    await settle();
    expect(pullAll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(ONLINE_INTERVAL_MS + 100);
    expect(pullAll).toHaveBeenCalledTimes(2);
  });

  it("uses the online interval when only a retry after the reconnect reaches the server", async () => {
    stop = startSyncTriggers(db);
    await settle();
    dropNetwork();
    probeConnectivity.mockResolvedValue("offline");
    await vi.advanceTimersByTimeAsync(ONLINE_INTERVAL_MS + 1_000);
    // The interface is up before the uplink: the first probe after the online event still fails.
    restoreNetwork();
    await settle();
    probeConnectivity.mockResolvedValue("online");
    pullAll.mockClear();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(pullAll).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(ONLINE_INTERVAL_MS + 100);
    expect(pullAll).toHaveBeenCalledTimes(2);
  });

  it("keeps one periodic timer when a reconnect arrives during a periodic sync", async () => {
    stop = startSyncTriggers(db);
    await settle();
    let finishPull: () => void = () => undefined;
    pullAll.mockImplementationOnce(() => new Promise<void>((resolve) => (finishPull = resolve)));
    await vi.advanceTimersByTimeAsync(ONLINE_INTERVAL_MS + 100);
    dropNetwork();
    restoreNetwork();
    finishPull();
    await settle();
    pullAll.mockClear();
    await vi.advanceTimersByTimeAsync(3 * ONLINE_INTERVAL_MS + 100);
    expect(pullAll).toHaveBeenCalledTimes(3);
  });

  it("does not retry a refused unit token, and does not keep showing offline", async () => {
    stop = startSyncTriggers(db);
    await settle();
    patchSyncStatus({ state: "degraded", authProblem: "rejected" });
    probeConnectivity.mockClear();
    pushOutbox.mockClear();
    pullAll.mockClear();
    dropNetwork();
    expect(connectivityMode(getSyncSnapshot())).toBe("offline");
    restoreNetwork();
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(probeConnectivity).not.toHaveBeenCalled();
    expect(pushOutbox).not.toHaveBeenCalled();
    expect(pullAll).not.toHaveBeenCalled();
    expect(getSyncSnapshot().authProblem).toBe("rejected");
    expect(connectivityMode(getSyncSnapshot())).toBe("degraded");
  });

  it("keeps showing offline when a manual sync with a refused token does not reach the server", async () => {
    stop = startSyncTriggers(db);
    await settle();
    patchSyncStatus({ state: "degraded", authProblem: "rejected" });
    probeConnectivity.mockResolvedValue("offline");
    await requestSync(db);
    expect(connectivityMode(getSyncSnapshot())).toBe("offline");
    // The scheduled retry is paused by the token: it has learned nothing new.
    await vi.advanceTimersByTimeAsync(10_000);
    expect(connectivityMode(getSyncSnapshot())).toBe("offline");
  });

  it("leaves no second timer behind once the offline interval has passed", async () => {
    // A cold start arms the offline interval, and the first sync replaces it.
    stop = startSyncTriggers(db);
    await settle();
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    pullAll.mockClear();
    await vi.advanceTimersByTimeAsync(3 * ONLINE_INTERVAL_MS + 100);
    expect(pullAll).toHaveBeenCalledTimes(3);
  });

  it("leaves no second timer behind when a periodic tick itself finds the server again", async () => {
    // The browser is offline at start-up, and comes back without an `online` event.
    device.onLine = false;
    probeConnectivity.mockResolvedValue("offline");
    stop = startSyncTriggers(db);
    await settle();
    device.onLine = true;
    probeConnectivity.mockResolvedValue("online");
    // The five-minute tick syncs: both the status change and the end of the tick arm a timer.
    await vi.advanceTimersByTimeAsync(5 * 60_000 + 100);
    expect(pullAll).toHaveBeenCalledTimes(1);
    pullAll.mockClear();
    await vi.advanceTimersByTimeAsync(3 * ONLINE_INTERVAL_MS + 100);
    expect(pullAll).toHaveBeenCalledTimes(3);
  });

  it("makes one attempt per reconnect while a flapping link reaches no server", async () => {
    probeConnectivity.mockResolvedValue("offline");
    stop = startSyncTriggers(db);
    await settle();
    probeConnectivity.mockClear();
    for (let flap = 0; flap < 5; flap += 1) {
      dropNetwork();
      restoreNetwork();
      await settle();
    }
    expect(probeConnectivity).toHaveBeenCalledTimes(5);
  });

  it("keeps backing off while the server stays down after a reconnect", async () => {
    probeConnectivity.mockResolvedValue("offline");
    stop = startSyncTriggers(db);
    await settle();
    dropNetwork();
    restoreNetwork();
    await settle();
    probeConnectivity.mockClear();
    await vi.advanceTimersByTimeAsync(2 * BACKOFF_CAP_MS);
    // 2 s, 4 s, 8 s, …: far fewer than one attempt per second.
    expect(probeConnectivity.mock.calls.length).toBeGreaterThan(2);
    expect(probeConnectivity.mock.calls.length).toBeLessThan(10);
  });
});
