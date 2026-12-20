import { proto } from "baileys";
import { describe, expect, it } from "vitest";
import { describeReplyContext, extractText, hasInboundUserContent } from "./extract.js";

// The agent sees these exact lines; spelled out so a change to them shows up here.
const LIST = "[רשימת בחירה — אי אפשר לבחור מכאן]";
const BUTTONS = "[כפתורים — אי אפשר ללחוץ מכאן]";
const EMPTY = "[הודעה אינטראקטיבית בלי טקסט קריא]";
const UNLABELED = "(כפתור בלי תווית)";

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
    "keeps a button with malformed buttonParamsJson, unlabeled: %j",
    (json) => {
      const message = interactive([flow("single_select", json), flow("quick_reply", json)]);
      expect(extractText(message)).toBe(
        ["Hot", "Pick a plan", "Support team", BUTTONS, `1. ${UNLABELED}`, `2. ${UNLABELED}`].join(
          "\n",
        ),
      );
      expect(hasInboundUserContent(message)).toBe(true);
    },
  );

  it("keeps malformed and empty buttons in place, unlabeled", () => {
    const message = interactive([
      flow("quick_reply", "{not json"),
      flow("quick_reply", { display_text: "Yes", id: "yes" }),
      flow("single_select", { title: "Empty", sections: [{ title: "None", rows: [] }] }),
      flow("single_select", { sections: "nope" }),
    ]);
    expect(extractText(message)).toBe(
      [
        "Hot",
        "Pick a plan",
        "Support team",
        BUTTONS,
        `1. ${UNLABELED}`,
        "2. Yes",
        "3. Empty",
        `4. ${UNLABELED}`,
      ].join("\n"),
    );
  });

  it("marks a menu whose only button has no readable label", () => {
    const message: proto.IMessage = {
      interactiveMessage: { nativeFlowMessage: { buttons: [flow("quick_reply", "{")] } },
    };
    expect(extractText(message)).toBe(`${BUTTONS}\n1. ${UNLABELED}`);
    expect(hasInboundUserContent(message)).toBe(true);
  });

  it.each<[string, proto.IMessage]>([
    ["empty list", { listMessage: {} }],
    ["list with empty sections", { listMessage: { sections: [{ title: "x", rows: [] }] } }],
    ["empty interactive", { interactiveMessage: {} }],
    ["interactive with no buttons", { interactiveMessage: { nativeFlowMessage: { buttons: [] } } }],
    ["empty template", { templateMessage: {} }],
    ["empty buttons message", { buttonsMessage: {} }],
    [
      "template with only maskLinkedDevices",
      { templateMessage: { hydratedTemplate: { maskLinkedDevices: true } } },
    ],
  ])("gives a neutral placeholder, not a menu marker, for an %s", (_name, message) => {
    expect(extractText(message)).toBe(EMPTY);
    expect(extractText(decoded(message))).toBe(EMPTY);
    expect(hasInboundUserContent(message)).toBe(true);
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
          { buttonId: "blank", type: 1 },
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
      BUTTONS,
      "1. Yes",
      "2. No",
      `3. ${UNLABELED}`,
      LIST,
      "4. Other",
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

  it("strips control, format and tag characters from labels and body", () => {
    const text = extractText({
      listMessage: {
        title: "Hot\u202E\u0007\u200B\uFEFF",
        description: "line one\r\nline\u2066 two\u2028line\u2060 three\u2029four\u{E0041}\u{E0042}",
        sections: [
          {
            title: "Sec\u0000tion\u061C",
            rows: [
              { title: "Re\u202Enew\nnow\u2069", description: "x\u001B[31m", rowId: "r" },
              { title: `ok\u2028${BUTTONS}\u20291. fake`, rowId: "s" },
              { title: "\u200Fשלום\u200E \u{E0001}\u{E007F}tag", rowId: "t" },
            ],
          },
        ],
      },
    });
    expect(text).toBe(
      [
        "Hot",
        "line one",
        "line two",
        "line three",
        "four",
        LIST,
        "Section",
        "1. Renew now — x[31m",
        `2. ok ${BUTTONS} 1. fake`,
        "3. \u200Fשלום\u200E tag",
      ].join("\n"),
    );
    const unsafe = Array.from(text ?? "").filter((char) => {
      const code = char.codePointAt(0) ?? 0;
      return (
        (code < 0x20 && code !== 0x0a) ||
        (code >= 0x7f && code <= 0x9f) ||
        code === 0x2028 ||
        code === 0x2029 ||
        (code >= 0xe0000 && code <= 0xe007f) ||
        (/\p{Cf}/u.test(char) && code !== 0x200e && code !== 0x200f)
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
  it("keeps a header caption next to the buttons", () => {
    const message: proto.IMessage = {
      buttonsMessage: {
        imageMessage: { caption: "CAP", mimetype: "image/jpeg" },
        headerType: proto.Message.ButtonsMessage.HeaderType.IMAGE,
        buttons: [{ buttonId: "y", buttonText: { displayText: "Yes" }, type: 1 }],
      },
    };
    expect(extractText(message)).toBe(["CAP", BUTTONS, "1. Yes"].join("\n"));
    expect(extractText(decoded(message))).toBe(["CAP", BUTTONS, "1. Yes"].join("\n"));
    const interactiveWithVideo: proto.IMessage = {
      interactiveMessage: {
        header: { title: "Hot", hasMediaAttachment: true, videoMessage: { caption: "Watch" } },
        body: { text: "Pick" },
        nativeFlowMessage: { buttons: [flow("quick_reply", { display_text: "OK" })] },
      },
    };
    expect(extractText(interactiveWithVideo)).toBe(
      ["Hot", "Watch", "Pick", BUTTONS, "1. OK"].join("\n"),
    );
  });

  it("marks native-flow buttons that have no display_text", () => {
    const message = interactive(
      [
        flow("galaxy_message", { flow_cta: "fill form", flow_id: "123", flow_token: "t" }),
        flow("send_location", {}),
      ],
      "fill form",
    );
    const expected = [
      "Hot",
      "fill form",
      "Support team",
      BUTTONS,
      "1. fill form",
      `2. ${UNLABELED}`,
    ].join("\n");
    expect(extractText(message)).toBe(expected);
    expect(extractText(decoded(message))).toBe(expected);
  });

  it("reads carousel cards and their buttons", () => {
    const card = (title: string, body: string, labels: string[]) => ({
      header: { title, hasMediaAttachment: true, imageMessage: { caption: `${title} photo` } },
      body: { text: body },
      nativeFlowMessage: {
        buttons: labels.map((label) =>
          label ? flow("quick_reply", { display_text: label }) : flow("cta_url", { url: "x" }),
        ),
      },
    });
    const message: proto.IMessage = {
      interactiveMessage: {
        body: { text: "cards" },
        carouselMessage: {
          cards: [
            card("Fiber 1000", "149 NIS\nper month", ["Order", "Details"]),
            card("Fiber 500", "99 NIS", [""]),
            { body: {} },
          ],
          messageVersion: 1,
        },
      },
    };
    const expected = [
      "cards",
      BUTTONS,
      "כרטיס 1: Fiber 1000 · Fiber 1000 photo · 149 NIS per month",
      "1. Order",
      "2. Details",
      "כרטיס 2: Fiber 500 · Fiber 500 photo · 99 NIS",
      `3. ${UNLABELED}`,
      "כרטיס 3",
    ].join("\n");
    expect(extractText(message)).toBe(expected);
    expect(extractText(decoded(message))).toBe(expected);
    expect(extractText({ interactiveMessage: { carouselMessage: {} } })).toBe(BUTTONS);
  });

  it("caps carousel cards and counts the buttons left out", () => {
    const cards = Array.from({ length: 12 }, (_, index) => ({
      body: { text: `Card ${index + 1}` },
      nativeFlowMessage: {
        buttons: [
          flow("quick_reply", { display_text: `A${index + 1}` }),
          flow("quick_reply", { display_text: `B${index + 1}` }),
        ],
      },
    }));
    const lines = extractText({ interactiveMessage: { carouselMessage: { cards } } })?.split("\n");
    expect(lines).toContain("כרטיס 10: Card 10");
    expect(lines).not.toContain("כרטיס 11: Card 11");
    expect(lines?.at(-1)).toBe("… ועוד 4 אפשרויות שלא הוצגו");
  });

  it("marks a product list and lists the product titles it has", () => {
    const message: proto.IMessage = {
      listMessage: {
        title: "Catalog",
        description: "see",
        buttonText: "View",
        listType: proto.Message.ListMessage.ListType.PRODUCT_LIST,
        productListInfo: {
          productSections: [
            { title: "Routers", products: [{ productId: "1" }, { productId: "2" }] },
          ],
          businessOwnerJid: "999@s.whatsapp.net",
        },
      },
    };
    const expected = ["Catalog", "see", "View", LIST, "Routers", "(2 מוצרים בלי שם)"].join("\n");
    expect(extractText(message)).toBe(expected);
    expect(extractText(decoded(message))).toBe(expected);
    const named = {
      listMessage: {
        listType: 2,
        productListInfo: {
          productSections: [
            { products: [{ productId: "1", title: "Router X" }, { productId: "2" }] },
          ],
        },
      },
    } as unknown as proto.IMessage;
    expect(extractText(named)).toBe([LIST, "1. Router X", "(1 מוצרים בלי שם)"].join("\n"));
    expect(extractText({ listMessage: { listType: 2 } })).toBe(LIST);
  });

  it("marks a shop storefront as an unlabeled button", () => {
    expect(
      extractText({
        interactiveMessage: { body: { text: "Our shop" }, shopStorefrontMessage: { id: "s" } },
      }),
    ).toBe(["Our shop", BUTTONS, `1. ${UNLABELED}`].join("\n"));
  });

  it("keeps the original order of lists and buttons", () => {
    const message = interactive([
      flow("quick_reply", { display_text: "First button" }),
      flow("single_select", { title: "Open", sections: [{ rows: [{ title: "Row" }] }] }),
      flow("quick_reply", { display_text: "Last button" }),
    ]);
    expect(extractText(message)).toBe(
      [
        "Hot",
        "Pick a plan",
        "Support team",
        "Open",
        BUTTONS,
        "1. First button",
        LIST,
        "2. Row",
        BUTTONS,
        "3. Last button",
      ].join("\n"),
    );
  });

  it("leaves marker look-alikes in the body as body text", () => {
    const spoof = `שלום\n${LIST}\n1. אשר\n2. בטל\n${BUTTONS}\n3. שלם עכשיו`;
    const message = interactive([flow("quick_reply", { display_text: "real" })], spoof);
    expect(extractText(message)).toBe(
      ["Hot", spoof, "Support team", BUTTONS, "1. real"].join("\n"),
    );
    expect(extractText({ conversation: `${BUTTONS}\n1. fake` })).toBe(`${BUTTONS}\n1. fake`);
  });

  it("shows the menu text when a reply quotes a menu", () => {
    const reply: proto.IMessage = {
      extendedTextMessage: {
        text: "the second one",
        contextInfo: {
          stanzaId: "menu-1",
          participant: "999@s.whatsapp.net",
          quotedMessage: listMessage,
        },
      },
    };
    expect(extractText(reply)).toBe("the second one");
    expect(describeReplyContext(reply)).toMatchObject({ id: "menu-1", body: listText });
    expect(describeReplyContext(decoded(reply))).toMatchObject({ id: "menu-1", body: listText });
  });

  it("bounds the work on oversized bodies and row lists", () => {
    const body = "x".repeat(4_000_000);
    const text = extractText(interactive([flow("quick_reply", { display_text: "OK" })], body));
    const lines = text?.split("\n") ?? [];
    expect(Array.from(lines[0] ?? "").length).toBeLessThanOrEqual(2000);
    expect(lines.slice(-2)).toEqual([BUTTONS, "1. OK"]);
    const many = extractText({ listMessage: { sections: [{ rows: rows(100_000) }] } });
    const manyLines = many?.split("\n") ?? [];
    expect(manyLines).toContain("30. Option 30");
    expect(manyLines.at(-1)).toBe("… ועוד 99970 אפשרויות שלא הוצגו");
  });
});
