// Turns an encrypted WhatsApp poll vote into a stored tally row, and in a direct
// chat on the agent's own poll into a message for the agent.
import { proto, type WAMessage } from "baileys";
import { redactIdentifier } from "openclaw/plugin-sdk/logging-core";
import { logVerbose } from "openclaw/plugin-sdk/runtime-env";
import type { WhatsAppSelfIdentity } from "../identity.js";
import { decodeWhatsAppPollVote } from "../poll-vote-decode.js";
import {
  describeWhatsAppPollVoteBytes,
  saveWhatsAppPollVoteFailure,
} from "../poll-vote-failure-capture.js";
import {
  deleteWhatsAppPoll,
  isTransientWhatsAppPollStoreError,
  normalizeWhatsAppPollJids,
  normalizeWhatsAppPollMessageId,
  readPluginStateErrorCode,
  readWhatsAppPollRecord,
  warnWhatsAppPollState,
  type WhatsAppPollRecord,
} from "../poll-vote-store.js";
import {
  applyWhatsAppPollVote,
  normalizeWhatsAppPollVoteTimestampMs,
  type WhatsAppPollVoteApplyResult,
} from "../poll-vote-tally-store.js";
import { isJidGroup, normalizeMessageContent } from "./runtime-api.js";

export type WhatsAppPollVoteResolution =
  | { kind: "not-a-vote" }
  | { kind: "completed" }
  | { kind: "deliver"; message: WAMessage };

export type WhatsAppPollVoteDeps = {
  accountId: string;
  /**
   * The linked phone: owns the polls the vote may land on; its PN/LID JIDs are the
   * voter of a fromMe vote and a creator candidate otherwise.
   */
  self: WhatsAppSelfIdentity | null | undefined;
  resolveInboundJid?: (jid: string) => Promise<string | null | undefined>;
};

export type WhatsAppPollVoteMeta = { pollMessageId: string };

type WAMessageKeyWithAlt = NonNullable<WAMessage["key"]> & {
  remoteJidAlt?: string | null;
  participantAlt?: string | null;
};

// Marks derived vote messages so access control never answers them with a pairing prompt.
const pollVoteMeta = new WeakMap<object, WhatsAppPollVoteMeta>();

export function getWhatsAppPollVoteMeta(msg: object): WhatsAppPollVoteMeta | undefined {
  return pollVoteMeta.get(msg);
}

async function resolveVoterE164(
  voterJids: readonly string[],
  resolveInboundJid: WhatsAppPollVoteDeps["resolveInboundJid"],
): Promise<string | undefined> {
  for (const jid of voterJids) {
    try {
      const resolved = await resolveInboundJid?.(jid);
      if (resolved && /^\+\d+$/.test(resolved)) {
        return resolved;
      }
    } catch {
      // A missing mapping only costs the number in the results block.
    }
  }
  return undefined;
}

/** Logs carry only the JID kind: a hash of a phone-number JID is reversible. */
function pollJidKind(jid: string): "lid" | "pn" | "other" {
  if (jid.endsWith("@lid")) {
    return "lid";
  }
  return jid.endsWith("@s.whatsapp.net") ? "pn" : "other";
}

/** Saves the raw vote privately; the returned log fields hold only JID kinds and sizes. */
async function captureDecryptFailure(params: {
  msg: WAMessage;
  update: proto.Message.IPollUpdateMessage;
  accountId: string;
  pollMessageId: string;
  creatorJids: string[];
  voterJids: string[];
}): Promise<Record<string, unknown>> {
  const encPayload = describeWhatsAppPollVoteBytes(params.update.vote?.encPayload);
  const encIv = describeWhatsAppPollVoteBytes(params.update.vote?.encIv);
  let captured = false;
  let captureError: string | undefined;
  try {
    captured = Boolean(
      await saveWhatsAppPollVoteFailure({
        v: 1,
        capturedAt: Date.now(),
        accountId: params.accountId,
        pollMessageId: params.pollMessageId,
        key: params.msg.key ?? null,
        update: { ...params.update, vote: undefined },
        encPayload,
        encIv,
        messageTimestamp: params.msg.messageTimestamp ?? null,
        creatorJids: params.creatorJids,
        voterJids: params.voterJids,
      }),
    );
  } catch (error) {
    // SAFETY: only the optional `code` is read, through optional chaining.
    captureError = (error as NodeJS.ErrnoException | undefined)?.code ?? "unknown";
  }
  return {
    // Replaces the hashed chat in the log line; the saved file has the JIDs themselves.
    chat: pollJidKind(params.msg.key?.remoteJid ?? ""),
    creators: params.creatorJids.map(pollJidKind),
    voters: params.voterJids.map(pollJidKind),
    encPayloadType: encPayload.type,
    encPayloadLength: encPayload.length,
    encIvType: encIv.type,
    encIvLength: encIv.length,
    captured,
    ...(captureError ? { captureError } : {}),
  };
}

function buildDerivedVoteMessage(
  msg: WAMessage,
  pollMessageId: string,
  record: WhatsAppPollRecord,
  selected: string[],
  selfJids: readonly (string | null | undefined)[],
): WAMessage {
  const text = selected.length > 0 ? `Poll vote: ${selected.join(", ")}` : "Poll vote removed";
  const quotedMessage: proto.IMessage = {
    pollCreationMessageV3: {
      name: record.question,
      options: record.options.map((optionName) => ({ optionName })),
      selectableOptionsCount: record.selectableCount,
    },
  };
  const derived: WAMessage = {
    ...msg,
    message: {
      extendedTextMessage: {
        text,
        contextInfo: {
          stanzaId: pollMessageId,
          participant: normalizeWhatsAppPollJids([...selfJids, ...record.creatorJids])[0],
          quotedMessage,
        },
      },
    },
  };
  pollVoteMeta.set(derived, { pollMessageId });
  return derived;
}

/**
 * Votes never wake the agent in a group, on someone else's poll, or when the
 * vote is our own; those end as "completed" once counted. Only a direct-chat
 * vote on a poll the agent sent is delivered, as a message quoting the poll,
 * and only when it is not older than the voter's stored row. A store that
 * cannot take the vote still delivers it.
 * Transient store failures propagate so durable ingress replays the vote.
 */
export async function resolveWhatsAppPollVote(
  msg: WAMessage,
  deps: WhatsAppPollVoteDeps,
): Promise<WhatsAppPollVoteResolution> {
  const update = normalizeMessageContent(msg.message)?.pollUpdateMessage;
  if (!update) {
    return { kind: "not-a-vote" };
  }
  const creationKey = update.pollCreationMessageKey ?? undefined;
  const pollMessageId = normalizeWhatsAppPollMessageId(creationKey?.id);
  if (!pollMessageId) {
    return { kind: "completed" };
  }
  const account = { accountId: deps.accountId, self: deps.self };
  const selfJids = [deps.self?.jid, deps.self?.lid];
  const record = await readWhatsAppPollRecord(account, pollMessageId);
  if (!record) {
    logVerbose("whatsapp poll vote for an unknown poll; ignored");
    return { kind: "completed" };
  }
  // SAFETY: Baileys sets the *Alt fields at runtime without typing them; every field read is optional.
  const key = (msg.key ?? {}) as WAMessageKeyWithAlt;
  const group = Boolean(key.remoteJid && isJidGroup(key.remoteJid));
  const fromMe = Boolean(key.fromMe);
  const voterJids = normalizeWhatsAppPollJids(
    fromMe
      ? [key.participant, key.participantAlt, ...selfJids]
      : group
        ? [key.participant, key.participantAlt]
        : [key.remoteJid, key.remoteJidAlt],
  );
  const voterE164 = await resolveVoterE164(voterJids, deps.resolveInboundJid);
  // In a direct chat the chat is the voter, so its recorded JIDs and number are voter candidates too.
  const decryptVoterJids =
    group || fromMe
      ? voterJids
      : normalizeWhatsAppPollJids([
          ...voterJids,
          ...record.chatJids,
          voterE164 ? `${voterE164.slice(1)}@s.whatsapp.net` : undefined,
        ]);
  const decoded = await decodeWhatsAppPollVote({
    record,
    vote: update.vote,
    pollMessageId,
    creatorJids: [
      creationKey?.participant,
      // SAFETY: Baileys sets the *Alt fields at runtime without typing them; every field read is optional.
      (creationKey as WAMessageKeyWithAlt | undefined)?.participantAlt,
      ...selfJids,
    ],
    voterJids: decryptVoterJids,
    chat: {
      remoteJid: key.remoteJid,
      remoteJidAlt: key.remoteJidAlt,
      resolveInboundJid: deps.resolveInboundJid,
    },
  });
  if (!decoded.ok) {
    const diagnostics =
      decoded.reason === "decrypt-failed"
        ? await captureDecryptFailure({
            msg,
            update,
            accountId: deps.accountId,
            pollMessageId,
            creatorJids: decoded.creatorJids,
            voterJids: decoded.voterJids,
          })
        : {};
    warnWhatsAppPollState("whatsapp poll vote rejected", {
      reason: decoded.reason,
      origin: record.origin,
      pollMessageId,
      chat: redactIdentifier(key.remoteJid ?? ""),
      attempts: decoded.attempts,
      ...diagnostics,
    });
    return { kind: "completed" };
  }
  const deliver = !group && !fromMe && record.origin === "sent";
  let applied: WhatsAppPollVoteApplyResult = "skipped";
  try {
    applied = await applyWhatsAppPollVote({
      record,
      account,
      pollMessageId,
      voter: {
        jids: voterJids,
        name: msg.pushName ?? undefined,
        e164: voterE164,
      },
      selected: decoded.selected,
      votedAtMs: normalizeWhatsAppPollVoteTimestampMs(
        update.senderTimestampMs,
        msg.messageTimestamp,
      ),
      errors: "throw",
    });
  } catch (error) {
    // A vote that wakes nobody must not hold the chat lane on a failing write.
    if (isTransientWhatsAppPollStoreError(error, deliver ? "write" : "read")) {
      throw error;
    }
    warnWhatsAppPollState("whatsapp poll store tally write failed", {
      code: readPluginStateErrorCode(error) ?? "unknown",
    });
  }
  // A stale vote was superseded before it arrived; the agent already saw the newer one.
  if (!deliver || applied === "stale") {
    return { kind: "completed" };
  }
  return {
    kind: "deliver",
    message: buildDerivedVoteMessage(msg, pollMessageId, record, decoded.selected, selfJids),
  };
}

/**
 * A poll deleted for everyone takes its stored question, voters and secret
 * with it, in the chat it was recorded for. Only a deletion by the creator or
 * the linked phone is honored: a group admin can delete another member's poll
 * in WhatsApp, but that poll stays stored here until it expires. True once the
 * poll is gone; false for anything else, which then continues as before.
 * Transient store failures propagate so durable ingress replays the deletion.
 */
export async function resolveWhatsAppPollRevoke(
  msg: WAMessage,
  deps: WhatsAppPollVoteDeps,
): Promise<boolean> {
  const protocol = normalizeMessageContent(msg.message)?.protocolMessage;
  const revokedId = protocol?.key?.id;
  if (protocol?.type !== proto.Message.ProtocolMessage.Type.REVOKE || !revokedId) {
    return false;
  }
  const pollMessageId = normalizeWhatsAppPollMessageId(revokedId);
  const account = { accountId: deps.accountId, self: deps.self };
  const record = pollMessageId ? await readWhatsAppPollRecord(account, pollMessageId) : undefined;
  if (!pollMessageId || !record) {
    return false;
  }
  // SAFETY: Baileys sets the *Alt fields at runtime without typing them; every field read is optional.
  const key = (msg.key ?? {}) as WAMessageKeyWithAlt;
  const chatJids = normalizeWhatsAppPollJids([key.remoteJid, key.remoteJidAlt]);
  if (!record.chatJids.some((jid) => chatJids.includes(jid))) {
    return false;
  }
  const group = Boolean(key.remoteJid && isJidGroup(key.remoteJid));
  const revokerJids = normalizeWhatsAppPollJids(
    group ? [key.participant, key.participantAlt] : [key.remoteJid, key.remoteJidAlt],
  );
  const byCreator =
    Boolean(key.fromMe) ||
    (record.origin === "received" &&
      (revokerJids.some((jid) => record.creatorJids.includes(jid)) ||
        (record.creatorE164 !== undefined &&
          (await resolveVoterE164(revokerJids, deps.resolveInboundJid)) === record.creatorE164)));
  if (!byCreator) {
    logVerbose("whatsapp poll deletion by someone other than its creator; ignored");
    return false;
  }
  await deleteWhatsAppPoll({ account, pollMessageId, record });
  return true;
}
