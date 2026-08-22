/**
 * Approval and question cards for the web channel.
 *
 * A card is the one outbound payload this channel used to destroy in transit.
 * `deliver()` rendered `content.text` and returned `undefined` for anything
 * else, which for an `ask_question` payload — no `text`, no files — is
 * indistinguishable from a successful no-op: the approvals primitive saw no
 * throw, kept the `pending_approvals` row, and told the requesting agent it
 * would be notified of a decision nobody had ever been asked to make
 * (tickets/007).
 *
 * What this does is what the Chat SDK bridge already does for Telegram and
 * Slack, in this channel's own vocabulary: render the card, and send the click
 * back through `setupConfig.onAction`. Nothing behind that door changes —
 * authorization, handler dispatch, the reject-with-reason capture and the
 * agent notification are the host's, and they are already correct. The bug was
 * only ever that this adapter never knocked.
 *
 * Two kinds of card ride the same `ask_question` payload and settle through
 * the same path, so they render as one frame with a `kind`:
 *
 *   - `approval` — a guard held a privileged action and wants an admin's
 *     decision (`pending_approvals`).
 *   - `question` — the agent's own `ask_user_question` (`pending_questions`).
 *
 * The frame carries more than the payload does, because the payload alone
 * cannot answer the operator's first question — *who is asking, and about
 * what?* A card is delivered to the approver's DM, which is rarely the
 * conversation the requesting agent is in, so both ids travel:
 * `conversationId` (where it was delivered) and `originConversationId` (where
 * the agent that raised it is talking, when that is a web conversation at
 * all). The client decides which to surface it in; the host has no opinion it
 * could defend.
 *
 * "Reject with reason…" needs no special client support, for the same reason
 * it needs none on Telegram: the host answers that click by sending a prompt
 * into the approver's DM and capturing their next message there. In this
 * channel that prompt is an ordinary agent turn in an ordinary conversation,
 * and an ordinary reply answers it.
 */
import { getAgentGroup } from '../db/agent-groups.js';
import { getDb, hasTable } from '../db/connection.js';
import { getMessagingGroup } from '../db/messaging-groups.js';
import { getPendingApproval, getPendingQuestion, getSession } from '../db/sessions.js';
import { registerApprovalResolvedHandler } from '../modules/approvals/primitive.js';
import type { NormalizedOption, OptionStyle } from './ask-question.js';
import type { PendingApproval, PendingQuestion } from '../types.js';

/** Channel type these cards belong to. */
const CHANNEL = 'web';

/** One button, as the client renders it. */
export interface WebCardOption {
  label: string;
  /** What the button becomes once it is the answer. Omitted when it would
   *  only repeat `label`; the client falls back to `label` either way. */
  selectedLabel?: string;
  value: string;
  style?: OptionStyle;
}

/** The `approval` frame — a card the client must render and can answer. */
export interface WebCardFrame {
  type: 'approval';
  approvalId: string;
  kind: 'approval' | 'question';
  /** The conversation the card was delivered to (the approver's DM, usually). */
  conversationId: string;
  /** The conversation the asking agent is in, when it is a web conversation. */
  originConversationId?: string;
  agentGroupId?: string;
  agentName?: string;
  /** Approvals only — the guarded action being held, e.g. `cli_command`. */
  action?: string;
  title: string;
  question: string;
  options: WebCardOption[];
  createdAt: string;
}

/** The settlement broadcast — this card is answered and must close everywhere. */
export interface WebCardSettled {
  type: 'approval-settled';
  approvalId: string;
  kind: 'approval' | 'question';
  outcome: 'approve' | 'reject' | 'answered';
  value?: string;
  userId?: string;
}

function toOptions(options: NormalizedOption[]): WebCardOption[] {
  return options.map((o) => ({
    label: o.label,
    ...(o.selectedLabel && o.selectedLabel !== o.label ? { selectedLabel: o.selectedLabel } : {}),
    value: o.value,
    ...(o.style ? { style: o.style } : {}),
  }));
}

/** Agent + origin conversation for a card, resolved through its session. */
async function sessionContext(
  sessionId: string | null,
): Promise<Pick<WebCardFrame, 'agentGroupId' | 'agentName' | 'originConversationId'>> {
  if (!sessionId) return {};
  const session = await getSession(sessionId);
  if (!session) return {};
  const agent = await getAgentGroup(session.agent_group_id);
  const mg = session.messaging_group_id ? await getMessagingGroup(session.messaging_group_id) : undefined;
  return {
    agentGroupId: session.agent_group_id,
    ...(agent ? { agentName: agent.name } : {}),
    ...(mg?.channel_type === CHANNEL ? { originConversationId: mg.platform_id } : {}),
  };
}

async function frameFromApproval(row: PendingApproval, conversationId: string): Promise<WebCardFrame> {
  return {
    type: 'approval',
    approvalId: row.approval_id,
    kind: 'approval',
    conversationId,
    ...(await sessionContext(row.session_id)),
    action: row.action,
    title: row.title,
    question: row.question,
    options: toOptions(JSON.parse(row.options_json) as NormalizedOption[]),
    createdAt: row.created_at,
  };
}

/**
 * `pending_questions` stores a title and options and nothing else — the body
 * of an `ask_question` is not a column, so a frame built from the row alone
 * has no question to show (tickets/008). The live payload does carry it, and
 * delivery hands it to us, so it is merged in here when we have it. A card
 * re-offered from `openCardFrames()` after a host restart has no payload left
 * to merge and renders title + buttons, as it did before. Closing that gap
 * means giving the row a `question` column, which is host-side work outside
 * this adapter.
 */
async function frameFromQuestion(row: PendingQuestion, conversationId: string, question = ''): Promise<WebCardFrame> {
  return {
    type: 'approval',
    approvalId: row.question_id,
    kind: 'question',
    conversationId,
    ...(await sessionContext(row.session_id)),
    title: row.title,
    question,
    options: toOptions(row.options),
    createdAt: row.created_at,
  };
}

/**
 * Build the frame for a card being delivered right now.
 *
 * Both backing rows are written before the adapter is called — approvals by
 * `requestApproval`, questions by `deliverMessage` — so the DB is the richer
 * source and the payload is only the fallback. The fallback matters: an
 * `ask_question` that persisted nowhere (no interactive module installed)
 * still has to reach the operator rather than be dropped for lack of a row.
 */
export async function cardFrameForDelivery(
  conversationId: string,
  content: Record<string, unknown>,
): Promise<WebCardFrame | null> {
  const approvalId = typeof content.questionId === 'string' ? content.questionId : '';
  if (!approvalId) return null;

  const db = getDb();
  const approval = (await hasTable(db, 'pending_approvals')) ? await getPendingApproval(approvalId) : undefined;
  if (approval) return frameFromApproval(approval, conversationId);

  const body = typeof content.question === 'string' ? content.question : '';
  const question = (await hasTable(db, 'pending_questions')) ? await getPendingQuestion(approvalId) : undefined;
  if (question) return frameFromQuestion(question, conversationId, body);

  const title = typeof content.title === 'string' ? content.title : '';
  const rawOptions = Array.isArray(content.options) ? (content.options as NormalizedOption[]) : [];
  if (!title || rawOptions.length === 0) return null;
  return {
    type: 'approval',
    approvalId,
    kind: 'question',
    conversationId,
    title,
    question: body,
    options: toOptions(rawOptions),
    createdAt: new Date().toISOString(),
  };
}

// ── The open set ──

/**
 * Cards this adapter delivered that nobody has answered yet.
 *
 * A tab that reconnects — or a second one that opens — must not have to
 * reconstruct the tray from scrollback, so `hello` carries the set. For
 * approvals it lives in memory, because a `pending_approvals` row does not
 * record which channel its card went to: the row names an approver, not an
 * address. A card raised before a host restart is therefore not re-offered
 * here — the row survives, our knowledge of where it was sent does not. The
 * honest fix is for the row to carry its delivery target, which is host-side
 * work this adapter cannot do for itself.
 *
 * `pending_questions` rows DO carry `channel_type`, so agent questions survive
 * a restart and are read straight from the DB.
 */
const deliveredCards = new Map<string, WebCardFrame>();

export function rememberCard(frame: WebCardFrame): void {
  deliveredCards.set(frame.approvalId, frame);
}

/** Is this card still open, and which table holds it? */
export async function lookupCard(approvalId: string): Promise<'approval' | 'question' | null> {
  const db = getDb();
  if ((await hasTable(db, 'pending_approvals')) && (await getPendingApproval(approvalId))) return 'approval';
  if ((await hasTable(db, 'pending_questions')) && (await getPendingQuestion(approvalId))) return 'question';
  return null;
}

/** Open question cards addressed to this channel. Read here rather than in
 *  db/sessions.ts so the whole card surface stays inside the adapter. */
async function pendingQuestionsForChannel(): Promise<PendingQuestion[]> {
  const db = getDb();
  const rows = (await db.all(
    'SELECT * FROM pending_questions WHERE channel_type = ? ORDER BY created_at',
    CHANNEL,
  )) as Array<Omit<PendingQuestion, 'options'> & { options_json: string }>;
  return rows.map(({ options_json, ...rest }) => ({ ...rest, options: JSON.parse(options_json) }));
}

/**
 * Every card still waiting for an answer, oldest first. Anything resolved in
 * the meantime — from another tab, from Telegram, by the sweep — is dropped
 * from the in-memory set as we pass: the DB is the authority on what is still
 * open, this map only remembers where things were sent.
 */
export async function openCardFrames(): Promise<WebCardFrame[]> {
  const frames = new Map<string, WebCardFrame>();

  for (const [id, frame] of deliveredCards) {
    if (!(await lookupCard(id))) {
      deliveredCards.delete(id);
      continue;
    }
    frames.set(id, frame);
  }

  const db = getDb();
  if (await hasTable(db, 'pending_questions')) {
    for (const row of await pendingQuestionsForChannel()) {
      if (!frames.has(row.question_id)) {
        frames.set(row.question_id, await frameFromQuestion(row, row.platform_id ?? ''));
      }
    }
  }

  return [...frames.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
}

// ── Settlement ──

/**
 * A card is not owned by the client that answered it. The same row can be
 * resolved from a Telegram tap, from `ncl`, or from another browser tab, and
 * every connected client has to see it close — so settlement broadcasts, and
 * it is the host's own approval-resolved event that drives it rather than the
 * frame that happened to arrive here.
 *
 * The broadcaster is set by the live adapter and cleared on teardown; the
 * callback is registered once, at import, because the registry has no
 * unregister and a per-setup registration would stack up across restarts.
 */
let broadcastSettled: ((frame: WebCardSettled) => void) | null = null;

export function setSettleBroadcaster(fn: ((frame: WebCardSettled) => void) | null): void {
  broadcastSettled = fn;
}

registerApprovalResolvedHandler((event) => {
  const id = event.approval.approval_id;
  if (!deliveredCards.delete(id)) return; // not a card this channel showed
  broadcastSettled?.({
    type: 'approval-settled',
    approvalId: id,
    kind: 'approval',
    outcome: event.outcome,
    ...(event.userId ? { userId: event.userId } : {}),
  });
});

/**
 * Questions have no resolved-callback registry — the interactive module writes
 * the answer into the session and deletes the row. The client that answered
 * told us what it chose, so close the card in the other tabs from here.
 */
export function settleQuestion(approvalId: string, value: string): void {
  deliveredCards.delete(approvalId);
  broadcastSettled?.({ type: 'approval-settled', approvalId, kind: 'question', outcome: 'answered', value });
}

export interface ParsedApprovalResponse {
  approvalId: string;
  value: string;
}

export function parseApprovalResponse(frame: Record<string, unknown>): ParsedApprovalResponse | { error: string } {
  const approvalId = frame.approvalId;
  const value = frame.value;
  if (typeof approvalId !== 'string' || !approvalId) return { error: 'approval-response requires approvalId' };
  if (typeof value !== 'string' || !value) return { error: 'approval-response requires value' };
  return { approvalId, value };
}
