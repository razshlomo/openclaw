// WhatsApp monitor inbox: list and button menus reach the agent as text.
import { describe, expect, it, vi } from "vitest";
import {
  inboundMessage,
  installStreamsInboundMessageHooks,
  nextMessageId,
} from "./monitor-inbox.streams-inbound-messages.test-support.js";
import {
  startInboxMonitor,
  waitForInboundWorkDrained,
  type InboxOnMessage,
} from "./monitor-inbox.test-harness.js";

function menuUpsert(id: string, message: Record<string, unknown>) {
  return {
    type: "notify",
    messages: [
      {
        key: { id, fromMe: false, remoteJid: "999@s.whatsapp.net" },
        message,
        messageTimestamp: 1_700_000_000,
        pushName: "Business bot",
      },
    ],
  };
}

const LIST_MARKER = "[רשימת בחירה — בוחרים בטלפון של רז]";
const BUTTONS_MARKER = "[כפתורים]";

describe("web monitor inbox list and button menus", () => {
  installStreamsInboundMessageHooks();

  it.each([
    ["plain text message (control)", { conversation: "hi" }, "hi"],
    [
      "list message",
      {
        ephemeralMessage: {
          message: {
            listMessage: {
              description: "Choose a topic",
              buttonText: "Menu",
              sections: [{ rows: [{ title: "Renew", rowId: "renew" }, { title: "Agent" }] }],
            },
          },
        },
      },
      ["Choose a topic", "Menu", LIST_MARKER, "1. Renew", "2. Agent"].join("\n"),
    ],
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
      ["Renew now?", BUTTONS_MARKER, "1. Yes"].join("\n"),
    ],
  ])("delivers a %s instead of dropping it", async (_name, message, body) => {
    const onMessage = vi.fn(async () => {});
    const { listener, sock } = await startInboxMonitor(onMessage as InboxOnMessage);
    sock.ev.emit("messages.upsert", menuUpsert(nextMessageId("menu"), message));
    await waitForInboundWorkDrained();
    expect(onMessage).toHaveBeenCalledTimes(1);
    expect(inboundMessage(onMessage).payload.body).toBe(body);
    await listener.close();
  });
});
