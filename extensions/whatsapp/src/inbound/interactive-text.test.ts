import { proto } from "baileys";
import { describe, expect, it } from "vitest";
import { extractText, hasInboundUserContent } from "./extract.js";

// The agent sees these exact lines; spelled out so a change to them shows up here.
const LIST = "[רשימת בחירה — בוחרים בטלפון של רז]";
const BUTTONS = "[כפתורים]";

function flow(
  name: string,
  params: unknown,
): proto.Message.InteractiveMessage.NativeFlowMessage.INativeFlowButton {
  return { name, buttonParamsJson: typeof params === "string" ? params : JSON.stringify(params) };
}

function interactive(
  buttons: proto.Message.InteractiveMessage.NativeFlowMessage.INativeFlowButton[],
  body = "Pick a plan",
): proto.IMessage {
  return {
    interactiveMessage: {
      header: { title: "Hot" },
      body: { text: body },
      footer: { text: "Support team" },
      nativeFlowMessage: { buttons, messageVersion: 1 },
    },
  };
}

function rows(count: number, title = (index: number) => `Option ${index}`) {
  return Array.from({ length: count }, (_, index) => ({
    title: title(index + 1),
    rowId: `row-${index + 1}`,
    id: `row-${index + 1}`,
  }));
}

// What the durable inbound queue stores and replays: a real protobuf decode.
function decoded(message: proto.IMessage): proto.IMessage {
  return proto.Message.decode(proto.Message.encode(message).finish());
}

const listMessage: proto.IMessage = {
  listMessage: {
    title: "חברת הוט",
    description: "במה נוכל לעזור?",
    footerText: "צוות השירות",
    buttonText: "לבחירה",
    listType: proto.Message.ListMessage.ListType.SINGLE_SELECT,
    sections: [
      {
        title: "שירות",
        rows: [
          { title: "חידוש מנוי", description: "הארכת החבילה", rowId: "renew" },
          { title: "תקלה", rowId: "fault" },
        ],
      },
      { rows: [{ title: "נציג", rowId: "agent" }] },
    ],
  },
};
const listText = [
  "חברת הוט",
  "במה נוכל לעזור?",
  "צוות השירות",
  "לבחירה",
  LIST,
  "שירות",
  "1. חידוש מנוי — הארכת החבילה",
  "2. תקלה",
  "3. נציג",
].join("\n");

describe("WhatsApp list and button menus", () => {
  it("reads a list message with numbered rows across sections", () => {
    expect(extractText(listMessage)).toBe(listText);
    expect(extractText(decoded(listMessage))).toBe(listText);
    expect(hasInboundUserContent(listMessage)).toBe(true);
  });

  it("reads native-flow single_select and quick replies with one numbering", () => {
    const message = interactive([
      flow("single_select", {
        title: "Plans",
        sections: [
          {
            title: "Internet",
            highlight_label: "New",
            rows: [
              { header: "", title: "Fiber 1000", description: "149 NIS", id: "fiber" },
              { header: "", title: "Fiber 500", description: "", id: "fiber-500" },
            ],
          },
        ],
      }),
      flow("quick_reply", { display_text: "Talk to an agent", id: "agent" }),
      flow("quick_reply", { display_text: "Later", id: "later" }),
    ]);
    const expected = [
      "Hot",
      "Pick a plan",
      "Support team",
      "Plans",
      LIST,
      "Internet",
      "1. Fiber 1000 — 149 NIS",
      "2. Fiber 500",
      BUTTONS,
      "3. Talk to an agent",
      "4. Later",
    ].join("\n");
    expect(extractText(message)).toBe(expected);
    expect(extractText(decoded(message))).toBe(expected);
    expect(hasInboundUserContent(message)).toBe(true);
  });

  it("reads only the labels of url, call and copy buttons", () => {
    const message = interactive([
      flow("cta_url", { display_text: "Website", url: "https://evil.example/x" }),
      flow("cta_call", { display_text: "Call us", phone_number: "+972500000000" }),
      flow("cta_copy", { display_text: "Copy code", copy_code: "SECRET-1" }),
    ]);
    const text = extractText(message);
    expect(text).toBe(
      [
        "Hot",
        "Pick a plan",
        "Support team",
        BUTTONS,
        "1. Website",
        "2. Call us",
        "3. Copy code",
      ].join("\n"),
    );
    expect(text).not.toMatch(/evil\.example|972500000000|SECRET-1/u);
  });

  it.each(["{", "[]", '"text"', "null", ""])(
    "falls back to the body when buttonParamsJson is malformed: %j",
    (json) => {
      const message = interactive([flow("single_select", json), flow("quick_reply", json)]);
      expect(extractText(message)).toBe("Hot\nPick a plan\nSupport team");
      expect(hasInboundUserContent(message)).toBe(true);
    },
  );

  it("skips a malformed button and keeps the valid ones", () => {
    const message = interactive([
      flow("quick_reply", "{not json"),
      flow("quick_reply", { display_text: "Yes", id: "yes" }),
      flow("single_select", { title: "Empty", sections: [{ title: "None", rows: [] }] }),
      flow("single_select", { sections: "nope" }),
    ]);
    expect(extractText(message)).toBe(
      ["Hot", "Pick a plan", "Support team", BUTTONS, "1. Yes"].join("\n"),
    );
  });

  it("still reports a menu that has nothing readable", () => {
    const message: proto.IMessage = {
      interactiveMessage: { nativeFlowMessage: { buttons: [flow("quick_reply", "{")] } },
    };
    expect(extractText(message)).toBe(BUTTONS);
    expect(hasInboundUserContent(message)).toBe(true);
    expect(extractText({ listMessage: { sections: [] } })).toBe(LIST);
    expect(hasInboundUserContent({ listMessage: {} })).toBe(true);
  });

  it("reads a buttons message, including native-flow buttons inside it", () => {
    const message: proto.IMessage = {
      buttonsMessage: {
        text: "Hot",
        contentText: "Renew your plan?",
        footerText: "Reply below",
        headerType: proto.Message.ButtonsMessage.HeaderType.TEXT,
        buttons: [
          { buttonId: "yes", buttonText: { displayText: "Yes" }, type: 1 },
          { buttonId: "no", buttonText: { displayText: "No" }, type: 1 },
          {
            type: 2,
            nativeFlowInfo: {
              name: "single_select",
              paramsJson: JSON.stringify({
                title: "More",
                sections: [{ rows: [{ title: "Other", id: "other" }] }],
              }),
            },
          },
        ],
      },
    };
    const expected = [
      "Hot",
      "Renew your plan?",
      "Reply below",
      "More",
      LIST,
      "1. Other",
      BUTTONS,
      "2. Yes",
      "3. No",
    ].join("\n");
    expect(extractText(message)).toBe(expected);
    expect(extractText(decoded(message))).toBe(expected);
    expect(hasInboundUserContent(message)).toBe(true);
  });

  it.each(["hydratedTemplate", "hydratedFourRowTemplate"] as const)(
    "reads a %s template with its buttons",
    (field) => {
      const template: proto.Message.TemplateMessage.IHydratedFourRowTemplate = {
        hydratedTitleText: "Hot",
        hydratedContentText: "Your plan ends soon",
        hydratedFooterText: "Hot support",
        hydratedButtons: [
          { index: 0, quickReplyButton: { displayText: "Renew", id: "renew" } },
          { index: 1, urlButton: { displayText: "Details", url: "https://evil.example" } },
          { index: 2, callButton: { displayText: "Call", phoneNumber: "+972500000000" } },
        ],
      };
      const message: proto.IMessage = {
        templateMessage:
          field === "hydratedTemplate"
            ? { hydratedTemplate: template }
            : { hydratedFourRowTemplate: template },
      };
      const expected = [
        "Hot",
        "Your plan ends soon",
        "Hot support",
        BUTTONS,
        "1. Renew",
        "2. Details",
        "3. Call",
      ].join("\n");
      expect(extractText(message)).toBe(expected);
      expect(extractText(decoded(message))).toBe(expected);
      expect(hasInboundUserContent(message)).toBe(true);
    },
  );

  it("reads the hydrated copy of a four-row template", () => {
    const hsm = (text: string): proto.Message.IHighlyStructuredMessage => ({
      namespace: "ns",
      elementName: "el",
      hydratedHsm: { hydratedTemplate: { hydratedContentText: text } },
    });
    const message: proto.IMessage = {
      templateMessage: {
        fourRowTemplate: {
          content: hsm("Your plan ends soon"),
          footer: { namespace: "ns", elementName: "unhydrated" },
          buttons: [{ quickReplyButton: { displayText: hsm("Renew"), id: "renew" } }],
        },
      },
    };
    expect(extractText(message)).toBe(["Your plan ends soon", BUTTONS, "1. Renew"].join("\n"));
  });

  it("reads an interactive message carried as a template", () => {
    const message: proto.IMessage = {
      templateMessage: {
        interactiveMessageTemplate: interactive([flow("quick_reply", { display_text: "OK" })])
          .interactiveMessage,
      },
    };
    expect(extractText(message)).toBe(
      ["Hot", "Pick a plan", "Support team", BUTTONS, "1. OK"].join("\n"),
    );
  });

  it.each<[string, proto.IMessage]>([
    ["ephemeral", { ephemeralMessage: { message: listMessage } }],
    ["view once", { viewOnceMessage: { message: listMessage } }],
    [
      "ephemeral view once v2",
      { ephemeralMessage: { message: { viewOnceMessageV2: { message: listMessage } } } },
    ],
    ["document with caption", { documentWithCaptionMessage: { message: listMessage } }],
    ["future-proof bot wrapper", { botInvokeMessage: { message: listMessage } }],
  ])("reads a list inside a %s wrapper", (_name, message) => {
    expect(extractText(message)).toBe(listText);
    expect(extractText(decoded(message))).toBe(listText);
    expect(hasInboundUserContent(message)).toBe(true);
  });

  it("numbers at most 30 options and says how many were left out", () => {
    const text = extractText({
      listMessage: { title: "Many", sections: [{ title: "All", rows: rows(40) }] },
    });
    const lines = text?.split("\n") ?? [];
    expect(lines.slice(0, 4)).toEqual(["Many", LIST, "All", "1. Option 1"]);
    expect(lines).toContain("30. Option 30");
    expect(lines).not.toContain("31. Option 31");
    expect(lines.at(-1)).toBe("… ועוד 10 אפשרויות שלא הוצגו");
  });

  it("counts later button groups in the 30-option limit", () => {
    const text = extractText(
      interactive([
        flow("single_select", {
          sections: [{ rows: rows(29) }],
        }),
        flow("quick_reply", { display_text: "A" }),
        flow("quick_reply", { display_text: "B" }),
        flow("quick_reply", { display_text: "C" }),
      ]),
    );
    const lines = text?.split("\n") ?? [];
    expect(lines).toContain("29. Option 29");
    expect(lines).toContain("30. A");
    expect(lines).not.toContain("31. B");
    expect(lines.at(-1)).toBe("… ועוד 2 אפשרויות שלא הוצגו");
  });

  it("cuts labels to 120 characters and the options block to about 2000", () => {
    const long = "א".repeat(300);
    const text =
      extractText({
        listMessage: { title: "Long", sections: [{ rows: rows(30, () => long) }] },
      }) ?? "";
    const options = text.split("\n").filter((line) => /^\d+\. /u.test(line));
    for (const line of options) {
      const label = line.replace(/^\d+\. /u, "");
      expect(Array.from(label)).toHaveLength(120);
      expect(label.endsWith("…")).toBe(true);
    }
    expect(options.length).toBeGreaterThan(10);
    expect(options.length).toBeLessThan(30);
    const block = text.slice(text.indexOf(LIST));
    expect(block.length).toBeLessThanOrEqual(2000 + 40);
    expect(text.split("\n").at(-1)).toBe(`… ועוד ${30 - options.length} אפשרויות שלא הוצגו`);
  });

  it("strips control and bidi-override characters from labels and body", () => {
    const text = extractText({
      listMessage: {
        title: "Hot\u202E\u0007",
        description: "line one\r\nline\u2066 two",
        sections: [
          {
            title: "Sec\u0000tion",
            rows: [{ title: "Re\u202Enew\nnow\u2069", description: "x\u001B[31m", rowId: "r" }],
          },
        ],
      },
    });
    expect(text).toBe(
      ["Hot", "line one", "line two", LIST, "Section", "1. Renew now — x[31m"].join("\n"),
    );
    const unsafe = Array.from(text ?? "").filter((char) => {
      const code = char.codePointAt(0) ?? 0;
      return (
        (code < 0x20 && code !== 0x0a) ||
        (code >= 0x7f && code <= 0x9f) ||
        (code >= 0x202a && code <= 0x202e) ||
        (code >= 0x2066 && code <= 0x2069)
      );
    });
    expect(unsafe).toEqual([]);
  });

  it("does not change text, polls, captions or menu responses", () => {
    expect(extractText({ conversation: " hi " })).toBe("hi");
    expect(extractText({ extendedTextMessage: { text: "hello" } })).toBe("hello");
    expect(
      extractText({
        pollCreationMessageV3: { name: "Lunch?", options: [{ optionName: "Pizza" }] },
      }),
    ).toBe("Lunch?\n- Pizza");
    expect(
      extractText({
        listResponseMessage: { title: "Renew", singleSelectReply: { selectedRowId: "renew" } },
      }),
    ).toBe("Renew");
    expect(
      extractText({
        buttonsResponseMessage: { selectedButtonId: "yes", selectedDisplayText: "Yes" },
      }),
    ).toBe("Yes");
    expect(extractText({ templateButtonReplyMessage: { selectedId: "renew" } })).toBe("renew");
    expect(hasInboundUserContent({ senderKeyDistributionMessage: {} })).toBe(false);
    expect(hasInboundUserContent({ protocolMessage: { type: 0 } })).toBe(false);
  });

  it("keeps the header caption of a media template that has no text or buttons", () => {
    expect(
      extractText({
        buttonsMessage: {
          imageMessage: { caption: "Photo caption", mimetype: "image/jpeg" },
          headerType: proto.Message.ButtonsMessage.HeaderType.IMAGE,
        },
      }),
    ).toBe("Photo caption");
  });
});
