import type { proto } from "baileys";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

// Business bots send menus as list, button, template, or native-flow messages.
// The agent cannot tap them: it reads them as text, and the phone owner picks.
const WHATSAPP_SELECTION_LIST_MARKER = "[רשימת בחירה — בוחרים בטלפון של רז]";
const WHATSAPP_BUTTONS_MARKER = "[כפתורים]";

const MAX_OPTIONS = 30;
const MAX_LABEL_CHARS = 120;
const MAX_OPTIONS_BLOCK_CHARS = 2000;
const MAX_BODY_CHARS = 2000;

// C0/C1 controls (line breaks are handled per field) and bidi embeddings,
// overrides and isolates. Marks (LRM/RLM) stay: Hebrew bots use them legitimately.
function isStrippedCodePoint(code: number): boolean {
  return (
    (code <= 0x1f && code !== 0x09 && code !== 0x0a) ||
    (code >= 0x7f && code <= 0x9f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

function stripUnsafeChars(value: string): string {
  return Array.from(value)
    .filter((char) => !isStrippedCodePoint(char.codePointAt(0) ?? 0))
    .join("");
}

type OptionGroupKind = "list" | "buttons";
type OptionLine = { kind: "header"; text: string } | { kind: "option"; text: string };
type OptionGroup = { kind: OptionGroupKind; lines: OptionLine[] };
type InteractiveParts = { body: string[]; groups: OptionGroup[] };

function truncateChars(value: string, max: number): string {
  const chars = Array.from(value);
  return chars.length > max
    ? `${chars
        .slice(0, max - 1)
        .join("")
        .trimEnd()}…`
    : value;
}

function cleanLabel(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const cleaned = stripUnsafeChars(value.replace(/[\r\n\t]+/gu, " "))
    .replace(/\s{2,}/gu, " ")
    .trim();
  return cleaned ? truncateChars(cleaned, MAX_LABEL_CHARS) : undefined;
}

function cleanBody(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const cleaned = stripUnsafeChars(value.replace(/\r\n?/gu, "\n")).trim();
  return cleaned || undefined;
}

function optionText(title: unknown, description?: unknown): string | undefined {
  const label = cleanLabel(title);
  const detail = cleanLabel(description);
  if (label && detail && detail !== label) {
    return `${label} — ${detail}`;
  }
  return label ?? detail;
}

function parseParams(json: unknown): Record<string, unknown> | undefined {
  if (typeof json !== "string" || !json.trim()) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(json);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function sectionLines(sections: unknown): OptionLine[] {
  const lines: OptionLine[] = [];
  if (!Array.isArray(sections)) {
    return lines;
  }
  for (const section of sections) {
    if (!isRecord(section)) {
      continue;
    }
    const rows = Array.isArray(section.rows) ? section.rows : [];
    const options = rows
      .filter(isRecord)
      .map((row) => optionText(row.title, row.description))
      .filter((text): text is string => Boolean(text));
    if (!options.length) {
      continue;
    }
    const header = cleanLabel(section.title);
    if (header) {
      lines.push({ kind: "header", text: header });
    }
    lines.push(...options.map((text) => ({ kind: "option" as const, text })));
  }
  return lines;
}

// single_select becomes its own list group; every other flow becomes a button label.
function addNativeFlowButton(
  name: unknown,
  paramsJson: unknown,
  parts: InteractiveParts,
  buttons: OptionLine[],
): void {
  const params = parseParams(paramsJson);
  if (!params) {
    return;
  }
  if (name === "single_select") {
    const lines = sectionLines(params.sections);
    if (lines.length) {
      const opener = cleanLabel(params.title);
      if (opener) {
        parts.body.push(opener);
      }
      parts.groups.push({ kind: "list", lines });
    }
    return;
  }
  // quick_reply, cta_url, cta_call, cta_copy and other flows: only the visible label.
  // URLs, phone numbers and copy codes are never read.
  const label = cleanLabel(params.display_text);
  if (label) {
    buttons.push({ kind: "option", text: label });
  }
}

function pushButtons(parts: InteractiveParts, buttons: OptionLine[]): void {
  if (buttons.length) {
    parts.groups.push({ kind: "buttons", lines: buttons });
  }
}

function pushBody(parts: InteractiveParts, ...values: unknown[]): void {
  for (const value of values) {
    const text = cleanBody(value);
    if (text) {
      parts.body.push(text);
    }
  }
}

function collectList(list: proto.Message.IListMessage, parts: InteractiveParts): void {
  pushBody(parts, list.title, list.description, list.footerText, list.buttonText);
  const lines = sectionLines(list.sections);
  if (lines.length) {
    parts.groups.push({ kind: "list", lines });
  }
}

function collectInteractive(
  interactive: proto.Message.IInteractiveMessage,
  parts: InteractiveParts,
): void {
  pushBody(
    parts,
    interactive.header?.title,
    interactive.header?.subtitle,
    interactive.body?.text,
    interactive.footer?.text,
  );
  const buttons: OptionLine[] = [];
  const flowButtons = interactive.nativeFlowMessage?.buttons;
  if (Array.isArray(flowButtons)) {
    for (const button of flowButtons) {
      addNativeFlowButton(button?.name, button?.buttonParamsJson, parts, buttons);
    }
  }
  pushButtons(parts, buttons);
}

function collectButtons(message: proto.Message.IButtonsMessage, parts: InteractiveParts): void {
  pushBody(parts, message.text, message.contentText, message.footerText);
  const buttons: OptionLine[] = [];
  for (const button of Array.isArray(message.buttons) ? message.buttons : []) {
    if (button?.nativeFlowInfo?.name) {
      addNativeFlowButton(
        button.nativeFlowInfo.name,
        button.nativeFlowInfo.paramsJson,
        parts,
        buttons,
      );
      continue;
    }
    const label = cleanLabel(button?.buttonText?.displayText);
    if (label) {
      buttons.push({ kind: "option", text: label });
    }
  }
  pushButtons(parts, buttons);
}

function highlyStructuredText(
  hsm: proto.Message.IHighlyStructuredMessage | null | undefined,
): string | undefined {
  // Unhydrated templates name a server-side template; only the hydrated copy has text.
  const hydrated = hsm?.hydratedHsm?.hydratedTemplate ?? hsm?.hydratedHsm?.hydratedFourRowTemplate;
  return hydrated?.hydratedContentText ?? undefined;
}

function collectTemplate(template: proto.Message.ITemplateMessage, parts: InteractiveParts): void {
  const hydrated = template.hydratedFourRowTemplate ?? template.hydratedTemplate;
  if (hydrated) {
    pushBody(
      parts,
      hydrated.hydratedTitleText,
      hydrated.hydratedContentText,
      hydrated.hydratedFooterText,
    );
    const buttons: OptionLine[] = [];
    for (const button of Array.isArray(hydrated.hydratedButtons) ? hydrated.hydratedButtons : []) {
      const label = cleanLabel(
        button?.quickReplyButton?.displayText ??
          button?.urlButton?.displayText ??
          button?.callButton?.displayText,
      );
      if (label) {
        buttons.push({ kind: "option", text: label });
      }
    }
    pushButtons(parts, buttons);
    return;
  }
  const fourRow = template.fourRowTemplate;
  if (fourRow) {
    pushBody(
      parts,
      highlyStructuredText(fourRow.highlyStructuredMessage),
      highlyStructuredText(fourRow.content),
      highlyStructuredText(fourRow.footer),
    );
    const buttons: OptionLine[] = [];
    for (const button of Array.isArray(fourRow.buttons) ? fourRow.buttons : []) {
      const label = cleanLabel(
        highlyStructuredText(
          button?.quickReplyButton?.displayText ??
            button?.urlButton?.displayText ??
            button?.callButton?.displayText,
        ),
      );
      if (label) {
        buttons.push({ kind: "option", text: label });
      }
    }
    pushButtons(parts, buttons);
    return;
  }
  if (template.interactiveMessageTemplate) {
    collectInteractive(template.interactiveMessageTemplate, parts);
  }
}

function renderOptions(groups: OptionGroup[]): string[] {
  const out: string[] = [];
  let used = 0;
  let number = 0;
  let omitted = 0;
  const fits = (line: string) => used + line.length + 1 <= MAX_OPTIONS_BLOCK_CHARS;
  for (const group of groups) {
    const marker = group.kind === "list" ? WHATSAPP_SELECTION_LIST_MARKER : WHATSAPP_BUTTONS_MARKER;
    const groupOptions = group.lines.filter((line) => line.kind === "option").length;
    if (omitted || number >= MAX_OPTIONS || !fits(marker)) {
      omitted += groupOptions;
      continue;
    }
    out.push(marker);
    used += marker.length + 1;
    for (const line of group.lines) {
      if (line.kind === "header") {
        if (!omitted && fits(line.text)) {
          out.push(line.text);
          used += line.text.length + 1;
        }
        continue;
      }
      const rendered = `${number + 1}. ${line.text}`;
      if (omitted || number >= MAX_OPTIONS || !fits(rendered)) {
        omitted += 1;
        continue;
      }
      number += 1;
      out.push(rendered);
      used += rendered.length + 1;
    }
  }
  if (omitted) {
    out.push(`… ועוד ${omitted} אפשרויות שלא הוצגו`);
  }
  return out;
}

function findInteractive(message: proto.IMessage): InteractiveParts | undefined {
  const parts: InteractiveParts = { body: [], groups: [] };
  if (message.listMessage) {
    collectList(message.listMessage, parts);
  } else if (message.interactiveMessage) {
    collectInteractive(message.interactiveMessage, parts);
  } else if (message.buttonsMessage) {
    collectButtons(message.buttonsMessage, parts);
  } else if (message.templateMessage) {
    collectTemplate(message.templateMessage, parts);
  } else {
    return undefined;
  }
  return parts;
}

/** True when the message is a list, buttons, template, or native-flow menu. */
export function isWhatsAppInteractiveMessage(message: proto.IMessage): boolean {
  return Boolean(
    message.listMessage ||
    message.interactiveMessage ||
    message.buttonsMessage ||
    message.templateMessage,
  );
}

/**
 * Renders a list, buttons, template, or native-flow message as text with numbered options.
 * Returns undefined for any other message, and for a menu with nothing readable.
 */
export function extractWhatsAppInteractiveText(message: proto.IMessage): string | undefined {
  const parts = findInteractive(message);
  if (!parts) {
    return undefined;
  }
  const body = truncateChars(parts.body.join("\n"), MAX_BODY_CHARS);
  const options = renderOptions(parts.groups);
  return [body, ...options].filter(Boolean).join("\n") || undefined;
}

/** The marker alone, for a menu whose text and options are all empty. */
export function whatsAppInteractiveMarker(message: proto.IMessage): string | undefined {
  if (message.listMessage) {
    return WHATSAPP_SELECTION_LIST_MARKER;
  }
  return isWhatsAppInteractiveMessage(message) ? WHATSAPP_BUTTONS_MARKER : undefined;
}
