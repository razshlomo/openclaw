import type { proto } from "baileys";
import { isRecord } from "openclaw/plugin-sdk/string-coerce-runtime";

// Business bots send menus as list, button, template, or native-flow messages.
// The agent cannot tap them, so it reads them as text. The marker lines say what
// the other party sent; they are formatting from that party, not a trust signal.
const WHATSAPP_SELECTION_LIST_MARKER = "[רשימת בחירה — אי אפשר לבחור מכאן]";
const WHATSAPP_BUTTONS_MARKER = "[כפתורים — אי אפשר ללחוץ מכאן]";
// A list, buttons, template, or native-flow message with no body, options, or buttons.
const WHATSAPP_EMPTY_INTERACTIVE_PLACEHOLDER = "[הודעה אינטראקטיבית בלי טקסט קריא]";
const UNLABELED_BUTTON = "(כפתור בלי תווית)";
const UNLABELED_ROW = "(אפשרות בלי תווית)";

const MAX_OPTIONS = 30;
const MAX_LABEL_CHARS = 120;
const MAX_CARD_CHARS = 240;
const MAX_CARDS = 10;
const MAX_OPTIONS_BLOCK_CHARS = 2000;
const MAX_BODY_CHARS = 2000;
// Strings are cut to this multiple of their cap before any cleanup runs.
const PRE_CLEAN_FACTOR = 4;
// Larger buttonParamsJson is not parsed; the button still shows, unlabeled.
const MAX_PARAMS_JSON_CHARS = 256 * 1024;

// C0/C1 controls (line breaks and tabs are handled per field) and Unicode tags.
function isStrippedCodePoint(code: number): boolean {
  return (
    (code <= 0x1f && code !== 0x09 && code !== 0x0a) ||
    (code >= 0x7f && code <= 0x9f) ||
    (code >= 0xe0000 && code <= 0xe007f)
  );
}

// Format characters (zero-width, BOM, bidi embeddings, overrides and isolates,
// ALM, word joiner, tags). LRM/RLM stay: Hebrew bots use them legitimately.
const FORMAT_CHARS = /\p{Cf}/gu;

function stripUnsafeChars(value: string): string {
  return Array.from(
    value.replace(FORMAT_CHARS, (char) => (char === "\u200e" || char === "\u200f" ? char : "")),
  )
    .filter((char) => !isStrippedCodePoint(char.codePointAt(0) ?? 0))
    .join("");
}

// Bounds the work: no cleanup runs on more than a few times the visible cap.
function preCut(value: string, cap: number): string {
  const limit = cap * PRE_CLEAN_FACTOR;
  if (value.length <= limit) {
    return value;
  }
  const cut = value.slice(0, limit);
  const last = cut.charCodeAt(cut.length - 1);
  // Do not leave half of a surrogate pair at the end.
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

type OptionGroupKind = "list" | "buttons";
type OptionLine = { kind: "header"; text: string } | { kind: "option"; text: string };
type OptionGroup = { kind: OptionGroupKind; lines: OptionLine[] };
type InteractiveParts = {
  body: string[];
  groups: OptionGroup[];
  /** Options collected so far; collection stops at MAX_OPTIONS. */
  optionCount: number;
  /** Options seen after the limit, counted but not read. */
  omitted: number;
};

function truncateChars(value: string, max: number): string {
  const chars = Array.from(value);
  return chars.length > max
    ? `${chars
        .slice(0, max - 1)
        .join("")
        .trimEnd()}…`
    : value;
}

function cleanLabel(value: unknown, max = MAX_LABEL_CHARS): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const cleaned = stripUnsafeChars(preCut(value, max).replace(/[\r\n\t\u0085\u2028\u2029]+/gu, " "))
    .replace(/\s{2,}/gu, " ")
    .trim();
  return cleaned ? truncateChars(cleaned, max) : undefined;
}

function cleanBody(value: unknown): string | undefined {
  if (typeof value !== "string") {
    return undefined;
  }
  const cleaned = stripUnsafeChars(
    preCut(value, MAX_BODY_CHARS).replace(/\r\n?|[\u0085\u2028\u2029]/gu, "\n"),
  ).trim();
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
  if (typeof json !== "string" || !json.trim() || json.length > MAX_PARAMS_JSON_CHARS) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(json);
    return isRecord(parsed) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

function isFull(parts: InteractiveParts): boolean {
  return parts.optionCount >= MAX_OPTIONS;
}

function addOption(parts: InteractiveParts, lines: OptionLine[], text: string): void {
  lines.push({ kind: "option", text });
  parts.optionCount += 1;
}

// Keeps the proto type, unlike isRecord: null and non-objects are skipped.
function isPresent<T>(value: T | null | undefined): value is T {
  return value !== null && typeof value === "object";
}

function countRecords(value: unknown): number {
  return Array.isArray(value) ? value.filter(isRecord).length : 0;
}

// Rows of list sections, numbered later. A row with no readable text still counts.
function sectionLines(sections: unknown, parts: InteractiveParts): OptionLine[] {
  const lines: OptionLine[] = [];
  if (!Array.isArray(sections)) {
    return lines;
  }
  for (const section of sections) {
    if (!isRecord(section)) {
      continue;
    }
    if (isFull(parts)) {
      parts.omitted += countRecords(section.rows);
      continue;
    }
    const options: OptionLine[] = [];
    for (const row of Array.isArray(section.rows) ? section.rows : []) {
      if (!isRecord(row)) {
        continue;
      }
      if (isFull(parts)) {
        parts.omitted += 1;
        continue;
      }
      addOption(parts, options, optionText(row.title, row.description) ?? UNLABELED_ROW);
    }
    if (!options.length) {
      continue;
    }
    const header = cleanLabel(section.title);
    if (header) {
      lines.push({ kind: "header", text: header });
    }
    lines.push(...options);
  }
  return lines;
}

// Groups keep the order the buttons have in the message: consecutive buttons
// share one group, and a single_select list opens its own group between them.
class GroupBuilder {
  private buttons: OptionLine[] = [];

  constructor(private readonly parts: InteractiveParts) {}

  button(label: string | undefined): void {
    if (isFull(this.parts)) {
      this.parts.omitted += 1;
      return;
    }
    addOption(this.parts, this.buttons, label ?? UNLABELED_BUTTON);
  }

  header(text: string): void {
    this.buttons.push({ kind: "header", text });
  }

  list(lines: OptionLine[]): void {
    this.flush();
    this.parts.groups.push({ kind: "list", lines });
  }

  flush(force = false): void {
    if (this.buttons.length || force) {
      this.parts.groups.push({ kind: "buttons", lines: this.buttons });
    }
    this.buttons = [];
  }
}

// The visible label of a native-flow button. URLs, phone numbers and copy codes
// are never read.
function flowButtonLabel(params: Record<string, unknown> | undefined): string | undefined {
  return cleanLabel(params?.display_text) ?? cleanLabel(params?.flow_cta) ?? undefined;
}

// single_select with readable rows becomes its own list group; every other
// native-flow button (quick_reply, cta_*, galaxy_message, send_location, ...)
// is one button, labeled display_text, then flow_cta, then a fixed label.
function addNativeFlowButton(
  name: unknown,
  paramsJson: unknown,
  parts: InteractiveParts,
  builder: GroupBuilder,
): void {
  if (isFull(parts)) {
    parts.omitted += 1;
    return;
  }
  const params = parseParams(paramsJson);
  if (name === "single_select" && params) {
    const lines = sectionLines(params.sections, parts);
    if (lines.length) {
      const opener = cleanLabel(params.title);
      if (opener) {
        parts.body.push(opener);
      }
      builder.list(lines);
      return;
    }
    builder.button(flowButtonLabel(params) ?? cleanLabel(params.title));
    return;
  }
  builder.button(flowButtonLabel(params));
}

function pushBody(parts: InteractiveParts, ...values: unknown[]): void {
  for (const value of values) {
    const text = cleanBody(value);
    if (text) {
      parts.body.push(text);
    }
  }
}

type MediaHeader = {
  imageMessage?: proto.Message.IImageMessage | null;
  videoMessage?: proto.Message.IVideoMessage | null;
  documentMessage?: proto.Message.IDocumentMessage | null;
};

// The caption of an image, video or document header. The media is not downloaded.
function headerCaption(header: MediaHeader | null | undefined): string | undefined {
  const caption =
    header?.imageMessage?.caption ??
    header?.videoMessage?.caption ??
    header?.documentMessage?.caption;
  return typeof caption === "string" ? caption : undefined;
}

function productTitle(value: unknown): string | undefined {
  if (!isRecord(value)) {
    return undefined;
  }
  return cleanLabel(value.title) ?? cleanLabel(value.name);
}

function collectProductList(
  info: proto.Message.ListMessage.IProductListInfo | null | undefined,
  parts: InteractiveParts,
): void {
  const lines: OptionLine[] = [];
  const sections = Array.isArray(info?.productSections) ? info.productSections : [];
  for (const section of sections) {
    if (!isRecord(section)) {
      continue;
    }
    const sectionLinesOut: OptionLine[] = [];
    let unnamed = 0;
    for (const product of Array.isArray(section.products) ? section.products : []) {
      if (!isRecord(product)) {
        continue;
      }
      if (isFull(parts)) {
        parts.omitted += 1;
        continue;
      }
      const title = productTitle(product);
      if (title) {
        addOption(parts, sectionLinesOut, title);
      } else {
        unnamed += 1;
      }
    }
    if (unnamed) {
      sectionLinesOut.push({ kind: "header", text: `(${unnamed} מוצרים בלי שם)` });
    }
    if (!sectionLinesOut.length) {
      continue;
    }
    const header = cleanLabel(section.title);
    if (header) {
      lines.push({ kind: "header", text: header });
    }
    lines.push(...sectionLinesOut);
  }
  // A product list is always marked, even with no readable product.
  parts.groups.push({ kind: "list", lines });
}

function isProductList(list: proto.Message.IListMessage): boolean {
  // ListType.PRODUCT_LIST = 2; the enum is not imported at runtime.
  return Number(list.listType) === 2 || Boolean(list.productListInfo);
}

function collectList(list: proto.Message.IListMessage, parts: InteractiveParts): void {
  pushBody(parts, list.title, list.description, list.footerText, list.buttonText);
  const lines = sectionLines(list.sections, parts);
  if (lines.length) {
    parts.groups.push({ kind: "list", lines });
  }
  if (isProductList(list)) {
    collectProductList(list.productListInfo, parts);
  }
}

function cardText(card: proto.Message.IInteractiveMessage, index: number): string {
  const text = [
    card.header?.title,
    card.header?.subtitle,
    headerCaption(card.header),
    card.body?.text,
    card.footer?.text,
  ]
    .map((value) => cleanLabel(value, MAX_CARD_CHARS))
    .filter((value): value is string => Boolean(value))
    .join(" · ");
  const name = `כרטיס ${index}`;
  return text ? `${name}: ${truncateChars(text, MAX_CARD_CHARS)}` : name;
}

// Each card: one line with its text, then its buttons. One group for the whole
// carousel, always marked, even with no readable card.
function collectCarousel(
  carousel: proto.Message.InteractiveMessage.ICarouselMessage,
  parts: InteractiveParts,
): void {
  const builder = new GroupBuilder(parts);
  const cards = Array.isArray(carousel.cards) ? carousel.cards : [];
  let index = 0;
  for (const card of cards) {
    if (!isPresent(card)) {
      continue;
    }
    const flowButtons = card.nativeFlowMessage?.buttons;
    index += 1;
    if (index > MAX_CARDS || isFull(parts)) {
      parts.omitted += countRecords(flowButtons);
      continue;
    }
    builder.header(cardText(card, index));
    for (const button of Array.isArray(flowButtons) ? flowButtons : []) {
      if (!isPresent(button)) {
        continue;
      }
      if (isFull(parts)) {
        parts.omitted += 1;
        continue;
      }
      const params = parseParams(button.buttonParamsJson);
      builder.button(flowButtonLabel(params) ?? cleanLabel(params?.title));
    }
  }
  builder.flush(true);
}

function collectInteractive(
  interactive: proto.Message.IInteractiveMessage,
  parts: InteractiveParts,
): void {
  pushBody(
    parts,
    interactive.header?.title,
    interactive.header?.subtitle,
    headerCaption(interactive.header),
    interactive.header?.productMessage?.product?.title,
    interactive.body?.text,
    interactive.footer?.text,
  );
  if (interactive.carouselMessage) {
    collectCarousel(interactive.carouselMessage, parts);
    return;
  }
  const builder = new GroupBuilder(parts);
  const flowButtons = interactive.nativeFlowMessage?.buttons;
  if (Array.isArray(flowButtons)) {
    for (const button of flowButtons) {
      if (isPresent(button)) {
        addNativeFlowButton(button.name, button.buttonParamsJson, parts, builder);
      }
    }
  }
  if (interactive.shopStorefrontMessage || interactive.collectionMessage) {
    // A shop or collection shows one "view" button with no label in the message.
    builder.button(undefined);
  }
  builder.flush();
}

function collectButtons(message: proto.Message.IButtonsMessage, parts: InteractiveParts): void {
  pushBody(parts, message.text, headerCaption(message), message.contentText, message.footerText);
  const builder = new GroupBuilder(parts);
  for (const button of Array.isArray(message.buttons) ? message.buttons : []) {
    if (!isPresent(button)) {
      continue;
    }
    if (button.nativeFlowInfo?.name) {
      addNativeFlowButton(
        button.nativeFlowInfo.name,
        button.nativeFlowInfo.paramsJson,
        parts,
        builder,
      );
      continue;
    }
    if (isFull(parts)) {
      parts.omitted += 1;
      continue;
    }
    builder.button(cleanLabel(button.buttonText?.displayText));
  }
  builder.flush();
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
      headerCaption(hydrated),
      hydrated.hydratedContentText,
      hydrated.hydratedFooterText,
    );
    const builder = new GroupBuilder(parts);
    for (const button of Array.isArray(hydrated.hydratedButtons) ? hydrated.hydratedButtons : []) {
      if (!isPresent(button)) {
        continue;
      }
      if (isFull(parts)) {
        parts.omitted += 1;
        continue;
      }
      builder.button(
        cleanLabel(
          button.quickReplyButton?.displayText ??
            button.urlButton?.displayText ??
            button.callButton?.displayText,
        ),
      );
    }
    builder.flush();
    return;
  }
  const fourRow = template.fourRowTemplate;
  if (fourRow) {
    pushBody(
      parts,
      highlyStructuredText(fourRow.highlyStructuredMessage),
      headerCaption(fourRow),
      highlyStructuredText(fourRow.content),
      highlyStructuredText(fourRow.footer),
    );
    const builder = new GroupBuilder(parts);
    for (const button of Array.isArray(fourRow.buttons) ? fourRow.buttons : []) {
      if (!isPresent(button)) {
        continue;
      }
      if (isFull(parts)) {
        parts.omitted += 1;
        continue;
      }
      builder.button(
        cleanLabel(
          highlyStructuredText(
            button.quickReplyButton?.displayText ??
              button.urlButton?.displayText ??
              button.callButton?.displayText,
          ),
        ),
      );
    }
    builder.flush();
    return;
  }
  if (template.interactiveMessageTemplate) {
    collectInteractive(template.interactiveMessageTemplate, parts);
  }
}

function renderOptions(groups: OptionGroup[], omittedBefore: number): string[] {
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
  omitted += omittedBefore;
  if (omitted) {
    out.push(`… ועוד ${omitted} אפשרויות שלא הוצגו`);
  }
  return out;
}

function findInteractive(message: proto.IMessage): InteractiveParts | undefined {
  const parts: InteractiveParts = { body: [], groups: [], optionCount: 0, omitted: 0 };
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
 * Any button, carousel, or product list gets a marker line, even with no readable label.
 * Returns undefined for any other message, and for a menu with nothing readable.
 */
export function extractWhatsAppInteractiveText(message: proto.IMessage): string | undefined {
  const parts = findInteractive(message);
  if (!parts) {
    return undefined;
  }
  const body = truncateChars(parts.body.join("\n"), MAX_BODY_CHARS);
  const options = renderOptions(parts.groups, parts.omitted);
  return [body, ...options].filter(Boolean).join("\n") || undefined;
}

/** A neutral placeholder for a menu with no body, no options and no buttons. */
export function whatsAppInteractivePlaceholder(message: proto.IMessage): string | undefined {
  return isWhatsAppInteractiveMessage(message) ? WHATSAPP_EMPTY_INTERACTIVE_PLACEHOLDER : undefined;
}
