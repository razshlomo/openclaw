import "./test-helpers.js";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { resolveOAuthDir } from "./auth-store.runtime.js";
import {
  createScriptedWebListenerFactory,
  installWebAutoReplyTestHomeHooks,
  installWebAutoReplyUnitTestHooks,
  resetLoadConfigMock,
  setLoadConfigMock,
  startWebAutoReplyMonitor,
} from "./auto-reply.test-harness.js";
import { monitorWebChannel } from "./auto-reply/monitor.js";
import { enqueueCredsSave } from "./creds-persistence.js";

installWebAutoReplyTestHomeHooks();
installWebAutoReplyUnitTestHooks();

it("waits out a stuck credential save only once when stopping", async () => {
  vi.useFakeTimers();
  const stuckSave = Promise.withResolvers<void>();
  try {
    const accountId = "stuck-save";
    const authDir = path.join(resolveOAuthDir(), "whatsapp", accountId);
    setLoadConfigMock({ channels: { whatsapp: { accounts: { [accountId]: { authDir } } } } });
    const scripted = createScriptedWebListenerFactory();
    const statusSink = vi.fn();
    const monitor = startWebAutoReplyMonitor({
      monitorWebChannelFn: monitorWebChannel as never,
      listenerFactory: scripted.listenerFactory,
      sleep: vi.fn(async () => {}),
      accountId,
      statusSink,
    });
    await vi.waitFor(() =>
      expect(statusSink).toHaveBeenCalledWith(expect.objectContaining({ connected: true })),
    );
    enqueueCredsSave(authDir, () => stuckSave.promise, vi.fn());

    const onFailure = vi.fn();
    const stopped = monitor.run.catch(onFailure);
    monitor.controller.abort();
    scripted.resolveClose(0, { status: 499, isLoggedOut: false, error: "aborted" });
    await vi.advanceTimersByTimeAsync(74_000);
    expect(onFailure).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2_000);
    // Releasing the owner lease is real file I/O, so poll without another long fake wait.
    await vi.waitFor(() =>
      expect(onFailure).toHaveBeenCalledWith(
        expect.objectContaining({
          message: expect.stringContaining("credential persistence did not drain"),
        }),
      ),
    );
    await stopped;
  } finally {
    stuckSave.resolve();
    resetLoadConfigMock();
    vi.useRealTimers();
  }
});
