import {
  LIVE_BLOCKS,
  isLiveBlockId,
  type Answer,
  type Category,
  type EscalationChildren,
  type EscalationNode,
  type EscalationPath,
  type EscalationStep,
  type FollowupPrompt,
  type GapWarning,
  type LiveBlockId,
  type QuestionOverride,
  type QuestionRoot,
  type RecommendationNudge,
  type TriggerConfig,
  type UserState,
} from "./types";
import { todayLocal } from "./state";

function daysBetween(a: string, b: string): number {
  const msPerDay = 24 * 60 * 60 * 1000;
  return Math.round((Date.parse(b + "T00:00:00Z") - Date.parse(a + "T00:00:00Z")) / msPerDay);
}

/** Global key for a declined streak — "<valence>:<category>" or "<valence>:general" for the
 * mixed-category slot. Not scoped by block: responses across all four blocks count toward the same
 * streak now (see detectStreaks), so a decline has to reset the same global count. */
function declinedStreakKey(valence: Answer, category: Category | null): string {
  return `${valence}:${category ?? "general"}`;
}

/** A swap invite added in Admin but not yet filled in (Admin adds blanks straight into the Sheet to be
 * authored there) — treated exactly like an unauthored slot until it has its two genuinely required
 * fields: the invite question and the Morning question (the other timeslots fall back to Morning on
 * pull). Otherwise a real user could be offered an invite with no text. */
export function isUnfinishedNode(node: EscalationNode): boolean {
  return !node.inviteQuestion.trim() || !node.blockQuestions.q1.trim();
}

/** Follows a node's `ref` chain (if any) to the real node it ultimately points to — see
 * EscalationNode.ref's own doc comment. A `seen` set guards against a cycle even though the admin UI
 * only ever creates a single hop straight to an already-real (non-ref) node; a broken/cyclic chain
 * resolves to null rather than looping forever. */
export function derefNode(root: QuestionRoot, node: EscalationNode, seen: Set<string> = new Set()): EscalationNode | null {
  if (!node.ref) return node;
  const key = JSON.stringify(node.ref);
  if (seen.has(key)) return null;
  seen.add(key);
  const target = resolveNode(root, node.ref, seen);
  return target ? derefNode(root, target, seen) : null;
}

/** Walks the escalation tree from the root along `path`, step by step, transparently following any
 * `ref` (convergence) it passes through along the way — a referenced slot's own `children` is unused,
 * so escalating further from it has to use the REAL target's children, not the empty shell's. `[]`
 * means "the root" — callers that need root's own children just use `root.children` directly instead of
 * calling this with `[]`. Returns null if any step along the way is missing — shouldn't happen for a
 * real stored override (every step it was built from once existed), but a defensive null beats a throw.
 * `seen` is threaded through to derefNode across every step, not just within a single hop — otherwise a
 * ref chain that loops back to itself would recurse through resolveNode/derefNode forever, one fresh
 * empty Set per hop, rather than actually getting caught by the guard derefNode's own doc comment
 * promises. */
export function resolveNode(root: QuestionRoot, path: EscalationPath, seen: Set<string> = new Set()): EscalationNode | null {
  let node: EscalationNode | null = null;
  let children: EscalationChildren = root.children;
  for (const step of path) {
    const next = step.category === null ? (step.valence === "yes" ? children.generalYes : children.generalNo) : children[step.valence][step.category];
    if (!next) return null;
    const resolved = derefNode(root, next, seen);
    if (!resolved) return null;
    node = resolved;
    children = resolved.children;
  }
  return node;
}

/**
 * An active override's content, resolved LIVE against the current tree rather than the frozen snapshot
 * taken at accept time — an admin editing that node's question/follow-up text (a very ordinary thing to
 * do, especially on a single-admin account where the admin and the user are the same person) should be
 * reflected wherever this question is shown, not just in Admin. Falls back to the override's own
 * denormalized snapshot only if the tree has since changed shape enough that `path` no longer resolves
 * (the node was deleted/restructured) — better than a broken question with nothing to show at all.
 */
export function resolveOverrideContent(
  root: QuestionRoot,
  override: QuestionOverride,
): { blockQuestions: Record<LiveBlockId, string>; yes: FollowupPrompt; no: FollowupPrompt } {
  const node = resolveNode(root, override.path);
  if (node) return { blockQuestions: node.blockQuestions, yes: node.yes, no: node.no };
  return { blockQuestions: override.blockQuestions, yes: override.yes, no: override.no };
}

function pathsEqual(a: EscalationPath, b: EscalationPath): boolean {
  if (a.length !== b.length) return false;
  return a.every((step, i) => step.valence === b[i].valence && step.category === b[i].category);
}

interface StreakCounts {
  categoryCount: number;
  generalCount: number;
  categoryThreshold: number;
  generalThreshold: number;
}

/**
 * The response-count math shared by detectStreaks and checkGapWarning below — counts *responses*, not
 * consecutive days, globally across all four live blocks, not per block. A decline's asOfTimestamp is a
 * floor: responses at or before it don't count toward a fresh streak (see declinedStreakKey). Split out
 * so the "did we just cross the line" check (detectStreaks) and the "are we one response short of it,
 * with nothing ready to propose" check (checkGapWarning) can't drift apart on how a streak is counted.
 */
function computeStreakCounts(
  state: UserState,
  thresholds: TriggerConfig,
  justAnswered: { answer: Answer; category: Category },
): StreakCounts {
  const valence = justAnswered.answer;

  const categoryFloor = state.declinedStreaks[declinedStreakKey(valence, justAnswered.category)]?.asOfTimestamp;
  const categoryCount = state.answers.filter(
    (a) =>
      isLiveBlockId(a.block) &&
      a.answer === justAnswered.answer &&
      a.category === justAnswered.category &&
      (!categoryFloor || a.timestamp > categoryFloor),
  ).length;

  const generalFloor = state.declinedStreaks[declinedStreakKey(valence, null)]?.asOfTimestamp;
  const generalCount = state.answers.filter(
    (a) => isLiveBlockId(a.block) && a.answer === justAnswered.answer && a.category && (!generalFloor || a.timestamp > generalFloor),
  ).length;

  return {
    categoryCount,
    generalCount,
    categoryThreshold: valence === "yes" ? thresholds.categoryYesThreshold : thresholds.categoryNoThreshold,
    generalThreshold: valence === "yes" ? thresholds.generalYesThreshold : thresholds.generalNoThreshold,
  };
}

/**
 * Checks whether the response just recorded (`justAnswered`) has pushed a streak's total response count
 * to threshold, and if so proposes a recommendation. The yes valence covers yes-streaks (do more of
 * what's working), no covers no-streaks — symmetric per spec.
 *
 * Only the two counts this one response could have just moved (its own exact category, and the
 * general/mixed one) are checked — a call only ever evaluates one response, so at most one
 * recommendation is ever produced per call.
 *
 * If the count shares a single category throughout, that's the specific per-category invitation (8 of
 * the 10 slots). The general yes/no invitation (the remaining 2 slots) counts every response of that
 * valence regardless of category.
 *
 * The invitation itself is resolved against the account's CURRENT node in the escalation tree (root, or
 * wherever an already-accepted override has advanced to) — if that node has no child authored at this
 * (valence, category) slot, nothing is proposed at all. Escalation only ever goes as deep as an admin
 * has actually built it; there's no fallback to some default set. See checkGapWarning for the admin-side
 * heads-up about exactly that gap, fired one response earlier.
 */
export function detectStreaks(
  state: UserState,
  thresholds: TriggerConfig,
  root: QuestionRoot,
  justAnswered: { block: LiveBlockId; answer: Answer; category: Category; timestamp: string },
): RecommendationNudge[] {
  const newRecs: RecommendationNudge[] = [];

  // One shared tree position for the whole account now (accepting a swap invite moves every block at
  // once).
  const currentPath = state.activeOverride?.path ?? [];
  const children = currentPath.length === 0 ? root.children : (resolveNode(root, currentPath)?.children ?? root.children);

  // A valence IS just which answer produced this streak direction — same Answer type, no translation.
  const valence: Answer = justAnswered.answer;

  const { categoryCount, generalCount, categoryThreshold, generalThreshold } = computeStreakCounts(state, thresholds, justAnswered);

  // Both thresholds can be met at once (counts only grow), so the category slot is tried first and the
  // general one is the fallback when the category slot isn't authored/finished — otherwise a long-running
  // mixed streak would be shadowed forever by an empty category slot.
  const candidates: EscalationStep[] = [];
  if (categoryCount >= categoryThreshold) candidates.push({ valence, category: justAnswered.category });
  if (generalCount >= generalThreshold) candidates.push({ valence, category: null });

  let step: EscalationStep | null = null;
  let child: ReturnType<typeof derefNode> = null;
  for (const candidate of candidates) {
    const slot = candidate.category === null ? (valence === "yes" ? children.generalYes : children.generalNo) : children[valence][candidate.category];
    if (!slot) continue; // nothing authored at this slot — try the next candidate, else no invite and no error
    // The slot itself might be a reference (see EscalationNode.ref) — its own fields are blank, so the
    // nudge's content has to come from whatever it actually points to, not the empty shell.
    const resolved = derefNode(root, slot);
    if (!resolved || isUnfinishedNode(resolved)) continue;
    step = candidate;
    child = resolved;
    break;
  }
  if (!step || !child) return newRecs;
  const runCategory: Category | null = step.category;

  const candidatePath = [...currentPath, step];

  // Dedup compares the FULL path, not just the trailing {valence, category} — two structurally
  // distinct nodes at different depths can share the same trailing step (e.g. a depth-1 node and
  // some depth-3 descendant that also happens to end in the same category/valence). Only an actually
  // still-open (pending) one counts here — a declined one is a resolved, historical fact, not something
  // sitting unresolved, so the same pattern recurring later (once the decline's own floor clears) is
  // free to propose a genuinely new invitation for the same path.
  const alreadyPending = state.recommendationHistory.some((n) => n.status === "pending" && pathsEqual(n.path, candidatePath));
  const alreadyActive = Boolean(state.activeOverride && pathsEqual(state.activeOverride.path, candidatePath));
  if (alreadyPending || alreadyActive) return newRecs;

  newRecs.push({
    id: crypto.randomUUID(),
    kind: "recommendation",
    status: "pending",
    block: justAnswered.block,
    path: candidatePath,
    node: { inviteQuestion: child.inviteQuestion, blockQuestions: child.blockQuestions, yes: child.yes, no: child.no, digIn: child.digIn },
    category: runCategory,
    valence,
    asOfTimestamp: justAnswered.timestamp,
    createdAt: new Date().toISOString(),
  });

  return newRecs;
}

/**
 * The mirror image of detectStreaks' own `if (!slot) return` gap check above: where THAT silently
 * accepts a missing/unfinished destination slot forever (nothing is ever proposed there, on this
 * response or any later one), this catches it one response early — so whoever authors questions gets a
 * window to fill the slot in before the next matching answer arrives and the gap passes by unnoticed.
 * Same tree position and same counts as detectStreaks (see computeStreakCounts); only the trigger point
 * (one response SHORT of threshold, not at it) and which way the slot check goes (must be missing or
 * unfinished, not present) are inverted.
 *
 * Deduped via state.notifiedGaps, keyed and reset exactly like state.declinedStreaks (see
 * declinedStreakKey) — a fresh tree position starts a fresh warning budget, same as it starts a fresh
 * streak-decline budget. Mutates state.notifiedGaps the moment it fires (there's no RecommendationNudge
 * to attach the dedup to, since the slot isn't authored); returns the candidate for the caller to
 * persist globally (see types.ts's GapWarning) and notify the admin with.
 */
export function checkGapWarning(
  state: UserState,
  thresholds: TriggerConfig,
  root: QuestionRoot,
  justAnswered: { answer: Answer; category: Category; timestamp: string },
): Omit<GapWarning, "id" | "userId" | "email" | "createdAt"> | null {
  const currentPath = state.activeOverride?.path ?? [];
  const children = currentPath.length === 0 ? root.children : (resolveNode(root, currentPath)?.children ?? root.children);
  const valence = justAnswered.answer;

  const { categoryCount, generalCount, categoryThreshold, generalThreshold } = computeStreakCounts(state, thresholds, justAnswered);

  let category: Category | null;
  let count: number;
  let threshold: number;
  // >= rather than an exact-match "count === threshold - 1": a call only ever moves a count by 1, so in
  // practice these coincide, but this also survives an admin lowering a threshold out from under an
  // already-in-progress streak without silently skipping the warning.
  if (categoryCount >= categoryThreshold - 1 && categoryCount < categoryThreshold) {
    category = justAnswered.category;
    count = categoryCount;
    threshold = categoryThreshold;
  } else if (generalCount >= generalThreshold - 1 && generalCount < generalThreshold) {
    category = null;
    count = generalCount;
    threshold = generalThreshold;
  } else {
    return null;
  }

  const slot = category === null ? (valence === "yes" ? children.generalYes : children.generalNo) : children[valence][category];
  const child = slot ? derefNode(root, slot) : null;
  if (child && !isUnfinishedNode(child)) return null; // ready — nothing to warn about

  const key = declinedStreakKey(valence, category);
  if (state.notifiedGaps[key]) return null; // already warned at this tree position
  state.notifiedGaps[key] = justAnswered.timestamp;

  return { path: [...currentPath, { valence, category }], valence, category, count, threshold };
}

export type AcceptOutcome = "ok" | "not-found" | "digin-choice-required" | "invalid-digin-choice";

/**
 * `digInChoice` is required (and must index a non-blank option) when the node being accepted has its
 * own `digIn` — see DigIn's doc comment. yes/no always come from the node itself regardless of which
 * digIn option (if any) was picked; only blockQuestions is superseded by the option's own.
 */
export function acceptRecommendation(state: UserState, recommendationId: string, digInChoice?: number): AcceptOutcome {
  const idx = state.recommendationHistory.findIndex((n) => n.id === recommendationId);
  if (idx === -1) return "not-found";
  const rec = state.recommendationHistory[idx];

  let blockQuestions = rec.node.blockQuestions;
  if (rec.node.digIn) {
    if (digInChoice === undefined) return "digin-choice-required";
    const option = rec.node.digIn.options[digInChoice];
    if (!option || !option.label) return "invalid-digin-choice";
    blockQuestions = option.blockQuestions;
  }

  // Never removed, whatever its prior status — accepting a long-declined (or still-pending) invite from
  // wherever it's shown is exactly the point of keeping this history around at all.
  rec.status = "accepted";
  rec.resolvedAt = new Date().toISOString();
  if (rec.trigger === "unanswered" && state.activeOverride) {
    // A step back retires the question being stepped out of — the one place an override retires now.
    state.retiredOverrides.push(state.activeOverride);
  }
  if (rec.path.length === 0) {
    // Stepping back to the routine question itself — no override at all (declines reset as below).
    state.activeOverride = undefined;
    state.declinedStreaks = {};
    state.notifiedGaps = {};
    return "ok";
  }
  state.activeOverride = {
    path: rec.path,
    blockQuestions,
    yes: rec.node.yes,
    no: rec.node.no,
    category: rec.category,
    digInChoice: rec.node.digIn ? digInChoice! : null,
    acceptedAt: new Date().toISOString(),
  };
  // A decline's meaning is tied to the tree position it was declined at, which just moved for the
  // whole account, not just the one block that produced this accepted invitation. Every OTHER
  // recommendation's own status is left exactly as it was — unlike the old pendingNudges-based
  // mechanic, nothing here goes stale just because the account's position moved; each one stays
  // exactly what it always was: a specific offer, on a specific answer, still open to being accepted
  // later regardless of what's currently active.
  state.declinedStreaks = {};
  state.notifiedGaps = {};
  return "ok";
}

/**
 * Can the account go back to the question that was active when an answer was given (`path`, as
 * AnswerRecord.path records it — [] for the routine question)? Only when it differs from the current
 * one and the node still exists and is finished in the tree; a path that no longer resolves is shown
 * as the routine question in History (routes/question.ts), so offering to "return" to it would
 * silently do something else.
 */
export function canReturnToPath(state: UserState, root: QuestionRoot, path: EscalationPath): boolean {
  if (pathsEqual(path, state.activeOverride?.path ?? [])) return false;
  if (path.length === 0) return true;
  const node = resolveNode(root, path);
  return node !== null && !isUnfinishedNode(node);
}

/**
 * The user, looking at an old answer in History, chose to make the question it was answered under
 * their question again. Unlike acceptRecommendation this isn't a response to an invite, so nothing is
 * marked accepted/declined; the question being left retires exactly as it does on a step back, and any
 * still-open step-back invite is resolved as declined since the user just made that choice themselves.
 * Live tree content is used (see resolveOverrideContent), so a digIn node returns with its base
 * question, digInChoice null.
 */
export function returnToQuestion(state: UserState, root: QuestionRoot, path: EscalationPath): "ok" | "not-returnable" {
  if (!canReturnToPath(state, root, path)) return "not-returnable";

  if (state.activeOverride) state.retiredOverrides.push(state.activeOverride);
  const pending = pendingReturnInvite(state);
  if (pending) {
    pending.status = "declined";
    pending.resolvedAt = new Date().toISOString();
  }

  if (path.length === 0) {
    state.activeOverride = undefined;
  } else {
    const node = resolveNode(root, path)!;
    state.activeOverride = {
      path,
      blockQuestions: node.blockQuestions,
      yes: node.yes,
      no: node.no,
      category: path[path.length - 1].category,
      digInChoice: null,
      acceptedAt: new Date().toISOString(),
    };
  }
  // Same reasoning as acceptRecommendation: declines and gap warnings are tied to a tree position that
  // just moved.
  state.declinedStreaks = {};
  state.notifiedGaps = {};
  return "ok";
}

/** The user said no — mark it declined (never removed) and remember the exact streak declined so
 * detectStreaks won't re-propose it while that same run continues. */
export function declineRecommendation(state: UserState, recommendationId: string): boolean {
  const rec = state.recommendationHistory.find((n) => n.id === recommendationId);
  if (!rec) return false;
  rec.status = "declined";
  rec.resolvedAt = new Date().toISOString();
  // A declined step-back isn't a streak — its resolvedAt restarts checkUnanswered's clock instead.
  if (rec.trigger !== "unanswered") state.declinedStreaks[declinedStreakKey(rec.valence, rec.category)] = { asOfTimestamp: rec.asOfTimestamp };
  return true;
}

/** Offered in place of a parent invite when the parent is the routine question itself, which has no
 * invite question of its own. */
export const RETURN_TO_ROUTINE_INVITE = "Want to go back to your usual check-in?";

/** The still-open "step back" invite, if any — shown in place of the question on today's unanswered
 * cards (routes/question.ts) and sent in place of the question's push (push.ts). */
export function pendingReturnInvite(state: UserState): RecommendationNudge | undefined {
  return state.recommendationHistory.find((n) => n.trigger === "unanswered" && n.status === "pending");
}

/**
 * The only way a swapped-in question retires: it goes completely unanswered — no answer in any block —
 * for thresholds.returnAfterUnansweredDays full calendar days in a row. Rather than silently switching
 * the question back, this offers its parent's swap invite in the question's place (the parent being the
 * routine question gets RETURN_TO_ROUTINE_INVITE instead, since the root has no invite of its own).
 * Accepting steps back exactly one level (see acceptRecommendation); declining keeps the current
 * question and restarts the clock from the decline. Answering at all — including a "no" — never counts
 * against a question: only silence does. Lazy, like everything else here: run whenever the app asks for
 * a question or a push is due, so it reaches notification-only users too. Returns the new invite (also
 * pushed onto recommendationHistory), or null if nothing changed.
 */
export function checkUnanswered(state: UserState, root: QuestionRoot, thresholds: TriggerConfig, now = new Date()): RecommendationNudge | null {
  const override = state.activeOverride;
  if (!override || pendingReturnInvite(state)) return null;

  const tz = state.cadence.timezone;
  const localDate = (iso: string) => todayLocal(tz, new Date(iso));
  // The clock starts from whichever came last: accepting this question, the latest answer given (by
  // when it was given — backfilling a past day in History is engagement too), or declining a previous
  // step-back invite from this same question.
  const starts = [localDate(override.acceptedAt)];
  for (const a of state.answers) {
    if (isLiveBlockId(a.block)) starts.push(a.date, localDate(a.timestamp));
  }
  for (const n of state.recommendationHistory) {
    if (n.trigger === "unanswered" && n.resolvedAt && n.fromPath && pathsEqual(n.fromPath, override.path)) starts.push(localDate(n.resolvedAt));
  }
  const clockStart = starts.reduce((latest, d) => (d > latest ? d : latest));
  // Answered Monday, then nothing Tuesday/Wednesday/Thursday (3 full days) — offered from Friday.
  if (daysBetween(clockStart, todayLocal(tz, now)) <= thresholds.returnAfterUnansweredDays) return null;

  // The parent's invite, if the parent is a real, finished node — otherwise (the parent is the routine
  // question, or has since been removed/blanked in Admin) the fixed "go back to routine" invite.
  let parentPath = override.path.slice(0, -1);
  const parent = parentPath.length > 0 ? resolveNode(root, parentPath) : null;
  let node: RecommendationNudge["node"];
  if (parent && !isUnfinishedNode(parent)) {
    node = { inviteQuestion: parent.inviteQuestion, blockQuestions: parent.blockQuestions, yes: parent.yes, no: parent.no, digIn: parent.digIn };
  } else {
    parentPath = [];
    node = { inviteQuestion: RETURN_TO_ROUTINE_INVITE, blockQuestions: root.blockQuestions, yes: root.yes, no: root.no };
  }

  const lastStep = parentPath[parentPath.length - 1];
  const createdAt = now.toISOString();
  const invite: RecommendationNudge = {
    id: crypto.randomUUID(),
    kind: "recommendation",
    trigger: "unanswered",
    status: "pending",
    // Not tied to any answer or block — display/logging only (see RecommendationNudge.block).
    block: LIVE_BLOCKS[0],
    path: parentPath,
    fromPath: override.path,
    node,
    category: lastStep?.category ?? null,
    // The routine question has no step of its own — the valence of the branch being stepped out of.
    valence: lastStep?.valence ?? override.path[0]?.valence ?? "yes",
    // Never matches an AnswerRecord.timestamp, so routes/question.ts never attaches it to an answer.
    asOfTimestamp: createdAt,
    createdAt,
  };
  state.recommendationHistory.push(invite);
  return invite;
}
