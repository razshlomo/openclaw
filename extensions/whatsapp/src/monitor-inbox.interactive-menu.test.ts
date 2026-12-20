// WhatsApp monitor inbox: list and button menus reach the agent as text.
import { describe, expect, it, vi } from "vitest";
import {
  inboundMessage,
  installStreamsInboundMessageHooks,
  nextMessageId,
} from "./monitor-inbox.streams-inbound-messages.test-support.js";
import {
  mockLoadConfig,
  startInboxMonitor,
  waitForInboundWorkDrained,
  type InboxOnMessage,
} from "./monitor-inbox.test-harness.js";

function menuUpsert(
  id: string,
  message: Record<string, unknown>,
  chat: { remoteJid: string; participant?: string } = { remoteJid: "999@s.whatsapp.net" },
) {
  return {
    type: "notify",
    messages: [
      {
        key: { id, fromMe: false, ...chat },
        message,
        messageTimestamp: 1_700_000_000,
        pushName: "Business bot",
      },
    ],
  };
}

const LIST_MARKER = "[רשימת בחירה — אי אפשר לבחור מכאן]";
const BUTTONS_MARKER = "[כפתורים — אי אפשר ללחוץ מכאן]";

const listMenu = {
  ephemeralMessage: {
    message: {
      listMessage: {
        description: "Choose a topic",
        buttonText: "Menu",
        sections: [{ rows: [{ title: "Renew", rowId: "renew" }, { title: "Agent" }] }],
      },
    },
  },
};
const listBody = ["Choose a topic", "Menu", LIST_MARKER, "1. Renew", "2. Agent"].join("\n");

describe("web monitor inbox list and button menus", () => {
  installStreamsInboundMessageHooks();

  it.each([
    ["plain text message (control)", { conversation: "hi" }, "hi"],
    ["list message", listMenu, listBody],
    [
      "native-flow buttons",
      {
        interactiveMessage: {
          body: { text: "Renew now?" },
          nativeFlowMessage: {
            buttons: [
              { name: "quick_reply", buttonParamsJson: '{"display_text":"Yes","id":"y"}' },
              { name: "quick_reply", buttonParamsJson: "{broken" },
            ],
          },
        },
      },
      ["Renew now?", BUTTONS_MARKER, "1. Yes", "2. (כפתור בלי תווית)"].join("\n"),
    ],
    ["empty menu", { interactiveMessage: {} }, "[הודעה אינטראקטיבית בלי טקסט קריא]"],
  ])("delivers a %s instead of dropping it", async (_name, message, body) => {
    const onMessage = vi.fn(async () => {});
    const { listener, sock } = await startInboxMonitor(onMessage as InboxOnMessage);
    sock.ev.emit("messages.upsert", menuUpsert(nextMessageId("menu"), message));
    await waitForInboundWorkDrained();
    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(inboundMessage(onMessage).payload.body).toBe(body);
    await listener.close();
  });

  it("delivers a menu sent in a group", async () => {
    const onMessage = vi.fn(async () => {});
    const { listener, sock } = await startInboxMonitor(onMessage as InboxOnMessage);
    sock.ev.emit(
      "messages.upsert",
      menuUpsert(nextMessageId("group-menu"), listMenu, {
        remoteJid: "424242@g.us",
        participant: "888@s.whatsapp.net",
      }),
    );
    await waitForInboundWorkDrained();
    expect(onMessage).toHaveBeenCalledTimes(1);
    const inbound = inboundMessage(onMessage);
    expect(inbound.payload.body).toBe(listBody);
    expect(inbound.admission.conversation).toMatchObject({ kind: "group", id: "424242@g.us" });
    await listener.close();
  });

  it("keeps a menu from a sender outside the allowlist blocked", async () => {
    mockLoadConfig.mockReturnValue({
      channels: { whatsapp: { dmPolicy: "allowlist", allowFrom: ["+111"] } },
    });
    const onMessage = vi.fn(async () => {});
    const { listener, sock } = await startInboxMonitor(onMessage as InboxOnMessage);
    sock.ev.emit("messages.upsert", menuUpsert(nextMessageId("blocked-menu"), listMenu));
    await waitForInboundWorkDrained();
    expect(onMessage).not.toHaveBeenCalled();
    expect(sock.sendMessage).not.toHaveBeenCalled();
    await listener.close();
  });
});
