import {
  api,
  type AdminConfig,
  type Answer,
  type Category,
  type DigIn,
  type DigInOption,
  type EscalationChildren,
  type EscalationNode,
  type EscalationPath,
  type EscalationStep,
  type FollowupPrompt,
  type GapWarning,
  type QuestionRoot,
} from "../api";
import { CATEGORY_LABEL, CATEGORY_ORDER } from "../blockCard";

const ROOT_BLOCK_FIELDS = [
  ["Morning", "q1"],
  ["Midday", "q2"],
  ["Afternoon", "q3"],
  ["Evening", "q4"],
] as const;

function emptyFollowup(): FollowupPrompt {
  return { prompt: "", options: Object.fromEntries(CATEGORY_ORDER.map((c) => [c, ""])) as FollowupPrompt["options"] };
}

// Order-matched to CATEGORY_ORDER (environment/people/impact/capacity) — a deliberately looser, more
// conversational framing than the admin-facing CATEGORY_LABEL names, since these are the literal button
// text an end user taps.
const DEFAULT_CATEGORY_ANSWERS = ["Chance", "Others", "Plans", "Myself"] as const;

/** Sensible starting content for a newly authored node's follow-up — every field here is a real,
 * editable value from the moment the node exists (not a blank the runtime silently substitutes for),
 * so the admin only ever has to type something if they actually want it to read differently. */
function defaultFollowup(valence: Answer): FollowupPrompt {
  return {
    prompt: valence === "yes" ? "What helped most?" : "What got in the way?",
    options: Object.fromEntries(CATEGORY_ORDER.map((c, i) => [c, DEFAULT_CATEGORY_ANSWERS[i]])) as FollowupPrompt["options"],
  };
}

/** A brand-new swap invite's only genuinely required fields are the invite question itself and the
 * first (Morning) timeslot question — see renderBlockQuestionsFields, which mirrors that single
 * question into all four slots until an admin explicitly diverges. Follow-up prompt/options start
 * filled with defaultFollowup's defaults rather than blank, for the same reason. */
function emptyNode(): EscalationNode {
  return {
    inviteQuestion: "",
    blockQuestions: { q1: "", q2: "", q3: "", q4: "" },
    yes: defaultFollowup("yes"),
    no: defaultFollowup("no"),
    children: { yes: {}, no: {} },
  };
}

function emptyDigInOption(): DigInOption {
  return { label: "", blockQuestions: { q1: "", q2: "", q3: "", q4: "" } };
}

function emptyDigIn(): DigIn {
  return { prompt: "", options: [emptyDigInOption(), emptyDigInOption(), emptyDigInOption(), emptyDigInOption()] };
}

function childAt(children: EscalationChildren, step: EscalationStep): EscalationNode | undefined {
  return step.category === null ? (step.valence === "yes" ? children.generalYes : children.generalNo) : children[step.valence][step.category];
}

function setChildAt(children: EscalationChildren, step: EscalationStep, node: EscalationNode): void {
  if (step.category === null) {
    if (step.valence === "yes") children.generalYes = node;
    else children.generalNo = node;
  } else {
    children[step.valence][step.category] = node;
  }
}

/** Mirrors backend/src/recommendations.ts's own isUnfinishedNode. A node the map already counts as
 * "filled" (✓) can still be genuinely unauthored content — e.g. the blank node addInvite creates,
 * waiting to be typed into the Sheet — which is exactly the state a gap warning fires on (see
 * checkGapWarning). Used only to decide whether a hot cell (see renderQuestionMap) should override that
 * ✓ with a "!" instead; the ✓/– presence split itself is unchanged. */
function isUnfinishedNode(node: EscalationNode): boolean {
  return !node.inviteQuestion.trim() || !node.blockQuestions.q1.trim();
}

/** Follows a node's `ref` chain (if any) to the real node it ultimately points to — mirrors
 * backend/src/recommendations.ts's own derefNode, including the cycle guard. */
function derefNode(root: QuestionRoot, node: EscalationNode, seen: Set<string> = new Set()): EscalationNode | null {
  if (!node.ref) return node;
  const key = JSON.stringify(node.ref);
  if (seen.has(key)) return null;
  seen.add(key);
  const target = resolveNode(root, node.ref);
  return target ? derefNode(root, target, seen) : null;
}

/** Walks the tree from the root along `path` — mirrors backend/src/recommendations.ts's resolveNode.
 * Returns the RAW node at the final step (a reference's own empty shell, not silently swapped for its
 * target) so callers like renderNodeEditor can detect `.ref` and show it as what it is, but still
 * dereferences through any `ref` passed through along the WAY there, since further escalation from an
 * intermediate reference has to use the real target's own children, not the empty shell's. */
function resolveNode(root: QuestionRoot, path: EscalationPath): EscalationNode | null {
  let node: EscalationNode | null = null;
  let children: EscalationChildren = root.children;
  for (const step of path) {
    const next = childAt(children, step);
    if (!next) return null;
    node = next;
    const resolved = derefNode(root, next);
    if (!resolved) return null;
    children = resolved.children;
  }
  return node;
}

/** What a node's row should show as its "question" — a reference (see EscalationNode.ref) has none of
 * its own, so this shows what it points to instead, same label-then-invite-question priority the
 * "jump to an existing question" picker's own options use. */
function nodePreviewText(root: QuestionRoot, node: EscalationNode): string {
  if (node.ref) {
    const target = derefNode(root, node);
    return `→ ${target?.label || target?.inviteQuestion || "(broken reference)"}`;
  }
  return node.inviteQuestion || "(blank — fill it in on the Sheet)";
}

interface RefTarget {
  path: EscalationPath;
  display: string;
}

/** Every real (non-reference) node in the tree, root included, for the "jump to an existing question"
 * picker — a reference can't itself be a target (no chains authored from the UI; resolution tolerates
 * them defensively, but nothing should create one). Same label-then-invite-question priority the
 * Sheet's own Path ID/analytics dropdowns use. */
function collectRefTargets(root: QuestionRoot): RefTarget[] {
  const targets: RefTarget[] = [{ path: [], display: root.label || "Routine question" }];
  const walk = (children: EscalationChildren, path: EscalationPath) => {
    for (const step of SLOTS) {
      const child = childAt(children, step);
      if (!child || child.ref) continue;
      const childPath = [...path, step];
      targets.push({ path: childPath, display: child.label || child.inviteQuestion || "(no question text yet)" });
      walk(child.children, childPath);
    }
  };
  walk(root.children, []);
  return targets;
}

/** Round-trips an EscalationPath through the URL hash (e.g. "#admin/yes.people/no.general") so a
 * specific question view is a real, shareable/bookmarkable address instead of in-memory-only state
 * that a tab switch or reload throws away. "general" stands in for a null category (the mixed slot) —
 * not a Category value itself, so it can't collide with a real one. */
const GENERAL_CATEGORY_TOKEN = "general";

function encodeStep(step: EscalationStep): string {
  return `${step.valence}.${step.category ?? GENERAL_CATEGORY_TOKEN}`;
}

function decodeStep(segment: string): EscalationStep | null {
  const [valence, categoryToken] = segment.split(".");
  if (valence !== "yes" && valence !== "no") return null;
  if (categoryToken === GENERAL_CATEGORY_TOKEN) return { valence, category: null };
  if ((CATEGORY_ORDER as string[]).includes(categoryToken)) return { valence, category: categoryToken as Category };
  return null;
}

function encodeHashForPath(path: EscalationPath): string {
  return path.length === 0 ? "admin" : "admin/" + path.map(encodeStep).join("/");
}

/** Reads the escalation path out of the current URL hash. A step that fails to decode, or that
 * doesn't actually resolve against the live tree (stale link to a category an admin later removed),
 * truncates the path there rather than erroring — the same resilience an accepted override's own
 * stored path already gets when it no longer resolves. */
function decodePathFromHash(root: QuestionRoot): EscalationPath {
  const segments = location.hash.slice(1).split("/").slice(1);
  const path: EscalationPath = [];
  let children = root.children;
  for (const segment of segments) {
    const step = decodeStep(segment);
    const node = step && childAt(children, step);
    if (!step || !node) break;
    path.push(step);
    children = node.children;
  }
  return path;
}

/** A step's true label is whatever the PARENT node's own yes/no follow-up option text says for that
 * category — the literal button text a real end-user taps — not a fixed generic name, since admins can
 * customize that text per node. Falls back to CATEGORY_LABEL only while the option text is genuinely
 * still blank. Prefixed with which valence this step came from ("Yes: "/"No: ") — the category/button
 * text alone doesn't say whether it was reached via a yes-streak or a no-streak, and two different
 * nodes can share the same category under opposite valences. The "Mixed" (general) slots aren't tied
 * to one category and already name their own valence, so they keep their existing fixed text as-is. */
function dynamicStepLabel(step: EscalationStep, parentYes: FollowupPrompt, parentNo: FollowupPrompt): string {
  if (step.category === null) return step.valence === "yes" ? "Mixed (yes-streak)" : "Mixed (no-streak)";
  const prompt = step.valence === "yes" ? parentYes : parentNo;
  const label = prompt.options[step.category] || CATEGORY_LABEL[step.category];
  return `${step.valence === "yes" ? "Yes" : "No"}: ${label}`;
}

/** The 10 possible child slots off any node, in the same fixed order the map's columns and the tree
 * editor's two branch groups both use. */
const SLOTS: EscalationStep[] = [
  ...CATEGORY_ORDER.map((category) => ({ valence: "yes" as const, category })),
  { valence: "yes" as const, category: null },
  ...CATEGORY_ORDER.map((category) => ({ valence: "no" as const, category })),
  { valence: "no" as const, category: null },
];

/** Adds a blank swap invite at `step` under the node at `parentPath` (whose children are `children`).
 * See renderAdmin's own addInvite for what that actually does. */
type AddInvite = (children: EscalationChildren, parentPath: EscalationPath, step: EscalationStep) => void;

interface MapRow {
  path: EscalationPath;
  label: string;
  /** Admin-set via the Sheet's "Label" column only — distinct from `label` above (the breadcrumb
   * trail): a free-text nickname for telling rows apart at a glance, read-only here. */
  customLabel: string | undefined;
  questionPreview: string;
}

/** Depth-first walk collecting every AUTHORED node (root always included, since it always exists) —
 * an unauthored slot never gets a row of its own, only a gap indicator on its parent's row. */
function collectRows(root: QuestionRoot): MapRow[] {
  const rootPreview = `${root.blockQuestions.q1} (+3 more)`;
  const rows: MapRow[] = [{ path: [], label: "Routine question", customLabel: root.label, questionPreview: rootPreview }];

  // Carries each step's own parent yes/no down the walk (needed for dynamicStepLabel) and the labels
  // built so far (joined for display, same as the old flat childPath.map(stepLabel).join(" → ")).
  const walk = (children: EscalationChildren, path: EscalationPath, parentYes: FollowupPrompt, parentNo: FollowupPrompt, priorLabels: string[]) => {
    for (const step of SLOTS) {
      const child = childAt(children, step);
      if (!child) continue;
      const childPath = [...path, step];
      const labels = [...priorLabels, dynamicStepLabel(step, parentYes, parentNo)];
      rows.push({ path: childPath, label: labels.join(" → "), customLabel: child.label, questionPreview: nodePreviewText(root, child) });
      walk(child.children, childPath, child.yes, child.no, labels);
    }
  };
  walk(root.children, [], root.yes, root.no, []);
  return rows;
}

interface DiffEntry {
  path: EscalationPath;
  label: string;
  kind: "added" | "removed" | "changed";
  changes: string[];
}

function diffField(label: string, from: string, to: string, changes: string[]): void {
  if (from !== to) changes.push(`${label}: "${from || "(blank)"}" → "${to || "(blank)"}"`);
}

function diffFollowup(prefix: string, from: FollowupPrompt, to: FollowupPrompt, changes: string[]): void {
  diffField(`${prefix} prompt`, from.prompt, to.prompt, changes);
  for (const cat of CATEGORY_ORDER) diffField(`${prefix} ${CATEGORY_LABEL[cat]}`, from.options[cat], to.options[cat], changes);
}

function diffBlockQuestions(prefix: string, from: Record<string, string>, to: Record<string, string>, changes: string[]): void {
  for (const [label, block] of ROOT_BLOCK_FIELDS) diffField(`${prefix}${label}`, from[block], to[block], changes);
}

/** Field-level diff for one node — blockQuestions is skipped when either side has a digIn (superseded
 * by whichever option is picked, comparing it would just be noise), compared per-option instead. */
function diffNode(from: EscalationNode, to: EscalationNode): string[] {
  const changes: string[] = [];
  diffField("Label", from.label ?? "", to.label ?? "", changes);

  // A reference's other fields are blank on both sides regardless of which target it points to, so
  // comparing them would silently hide the one change that actually matters here.
  const fromRef = from.ref ? JSON.stringify(from.ref) : "";
  const toRef = to.ref ? JSON.stringify(to.ref) : "";
  if (fromRef !== toRef) {
    if (!from.ref) changes.push("Became a reference to another question");
    else if (!to.ref) changes.push("No longer a reference — now its own question");
    else changes.push("Reference target changed");
  }
  if (from.ref || to.ref) return changes;

  diffField("Swap invite", from.inviteQuestion, to.inviteQuestion, changes);
  if (!from.digIn && !to.digIn) {
    diffBlockQuestions("", from.blockQuestions, to.blockQuestions, changes);
  } else if (!from.digIn && to.digIn) {
    changes.push("Follow-up: added");
  } else if (from.digIn && !to.digIn) {
    changes.push("Follow-up: removed");
  } else if (from.digIn && to.digIn) {
    diffField("Follow-up prompt", from.digIn.prompt, to.digIn.prompt, changes);
    from.digIn.options.forEach((option, i) => {
      const toOption = to.digIn!.options[i];
      diffField(`Option ${i + 1} label`, option.label, toOption.label, changes);
      diffBlockQuestions(`Option ${i + 1} `, option.blockQuestions, toOption.blockQuestions, changes);
    });
  }
  diffFollowup("Yes", from.yes, to.yes, changes);
  diffFollowup("No", from.no, to.no, changes);
  return changes;
}

/**
 * Every path present in either tree, one entry per node that's new, removed, or has at least one
 * changed field — same SLOTS-based walk collectRows uses, just comparing two trees in lockstep instead
 * of reading one. An added/removed node is reported once, not recursed into (everything under it is
 * implicitly new/gone too — keeping the review list itself reviewable).
 */
function diffQuestionRoots(current: QuestionRoot, candidate: QuestionRoot): DiffEntry[] {
  const entries: DiffEntry[] = [];

  const rootChanges: string[] = [];
  diffField("Label", current.label ?? "", candidate.label ?? "", rootChanges);
  diffBlockQuestions("", current.blockQuestions, candidate.blockQuestions, rootChanges);
  diffFollowup("Yes", current.yes, candidate.yes, rootChanges);
  diffFollowup("No", current.no, candidate.no, rootChanges);
  if (rootChanges.length > 0) entries.push({ path: [], label: "Routine question", kind: "changed", changes: rootChanges });

  const walk = (
    curChildren: EscalationChildren,
    candChildren: EscalationChildren,
    path: EscalationPath,
    curParentYes: FollowupPrompt,
    curParentNo: FollowupPrompt,
    priorLabels: string[],
  ) => {
    for (const step of SLOTS) {
      const curNode = childAt(curChildren, step);
      const candNode = childAt(candChildren, step);
      if (!curNode && !candNode) continue;
      const labels = [...priorLabels, dynamicStepLabel(step, curParentYes, curParentNo)];
      const childPath = [...path, step];
      if (curNode && candNode) {
        const changes = diffNode(curNode, candNode);
        if (changes.length > 0) entries.push({ path: childPath, label: labels.join(" → "), kind: "changed", changes });
        walk(curNode.children, candNode.children, childPath, curNode.yes, curNode.no, labels);
      } else if (candNode) {
        entries.push({ path: childPath, label: labels.join(" → "), kind: "added", changes: [] });
      } else if (curNode) {
        entries.push({ path: childPath, label: labels.join(" → "), kind: "removed", changes: [] });
      }
    }
  };
  walk(current.children, candidate.children, [], current.yes, current.no, []);
  return entries;
}

/** Save is the only way anything goes out to the Sheet — it saves, then pushes the whole live tree (a
 * full replace, KV is always the source of truth on that direction), so the Sheet can never drift from
 * what's live and there's no separate push to wonder about. Pull reads it back but never writes to KV
 * itself — it hands back a candidate tree the admin reviews via diffQuestionRoots, and only "Apply &
 * save" replaces config.questionRoot and saves it (with the rest of the page's pending edits). */
function renderSheetSyncSection(
  saving: boolean,
  saveStatus: string,
  pullStatus: string,
  pullPreview: { root: QuestionRoot; diff: DiffEntry[] } | null,
  handlers: { onSave: () => void; onPull: () => void; onApply: () => void; onCancel: () => void },
): HTMLElement {
  const card = document.createElement("div");
  card.className = "card";

  const h = document.createElement("h3");
  h.textContent = "Save & Google Sheet";
  card.appendChild(h);

  const note = document.createElement("p");
  note.className = "muted";
  note.textContent =
    "Save all changes makes every edit on this page live (trigger settings included) and updates the Sheet to match. Pull reads the Sheet back and shows exactly what would change; Apply & save then makes it live.";
  card.appendChild(note);

  const saveRow = document.createElement("div");
  const saveBtn = document.createElement("button");
  saveBtn.type = "button";
  saveBtn.className = "btn btn-primary";
  saveBtn.textContent = saving ? "Saving…" : "Save all changes";
  if (saving) saveBtn.setAttribute("disabled", "true");
  saveBtn.addEventListener("click", handlers.onSave);
  saveRow.appendChild(saveBtn);
  const saveStatusEl = document.createElement("span");
  saveStatusEl.className = "muted";
  saveStatusEl.style.marginLeft = "8px";
  saveStatusEl.textContent = saveStatus;
  saveRow.appendChild(saveStatusEl);
  card.appendChild(saveRow);

  const pullRow = document.createElement("div");
  pullRow.style.marginTop = "10px";
  const pullBtn = document.createElement("button");
  pullBtn.type = "button";
  pullBtn.className = "btn";
  pullBtn.textContent = "Pull from Sheet";
  pullBtn.addEventListener("click", handlers.onPull);
  pullRow.appendChild(pullBtn);
  const pullStatusEl = document.createElement("span");
  pullStatusEl.className = "muted";
  pullStatusEl.style.marginLeft = "8px";
  pullStatusEl.textContent = pullStatus;
  pullRow.appendChild(pullStatusEl);
  card.appendChild(pullRow);

  if (pullPreview) {
    const preview = document.createElement("div");
    preview.style.marginTop = "16px";

    if (pullPreview.diff.length === 0) {
      const p = document.createElement("p");
      p.className = "muted";
      p.textContent = "No differences — the Sheet matches what's already live.";
      preview.appendChild(p);
    } else {
      const summary = document.createElement("p");
      summary.className = "muted";
      summary.style.fontWeight = "600";
      summary.textContent = `${pullPreview.diff.length} node${pullPreview.diff.length === 1 ? "" : "s"} would change:`;
      preview.appendChild(summary);

      for (const entry of pullPreview.diff) {
        const body = document.createElement("div");
        if (entry.changes.length > 0) {
          for (const change of entry.changes) {
            const p = document.createElement("p");
            p.className = "muted";
            p.textContent = change;
            body.appendChild(p);
          }
        } else {
          const p = document.createElement("p");
          p.className = "muted";
          p.textContent = entry.kind === "added" ? "This whole node is new." : "This whole node would be removed.";
          body.appendChild(p);
        }
        const titlePrefix = entry.kind === "added" ? "New: " : entry.kind === "removed" ? "Removed: " : "";
        preview.appendChild(accordion(`${titlePrefix}${entry.label}`, body));
      }
    }

    const actionRow = document.createElement("div");
    actionRow.className = "btn-row";
    actionRow.style.marginTop = "10px";
    if (pullPreview.diff.length > 0) {
      const applyBtn = document.createElement("button");
      applyBtn.type = "button";
      applyBtn.className = "btn btn-primary";
      applyBtn.textContent = "Apply & save";
      applyBtn.addEventListener("click", handlers.onApply);
      actionRow.appendChild(applyBtn);
    }
    const cancelBtn = document.createElement("button");
    cancelBtn.type = "button";
    cancelBtn.className = "btn";
    cancelBtn.textContent = "Cancel";
    cancelBtn.addEventListener("click", handlers.onCancel);
    actionRow.appendChild(cancelBtn);
    preview.appendChild(actionRow);

    card.appendChild(preview);
  }

  return card;
}

export async function renderAdmin(root: HTMLElement): Promise<void> {
  root.innerHTML = `<h2>Admin</h2><div class="card">Loading…</div>`;
  try {
    // Analytics is only a prioritization aid here — a failure (it scans every user) must never block
    // editing questions, so it degrades to "no counts shown" instead of the admin error state.
    const [config, analytics] = await Promise.all([api.getAdminConfig(), api.getAnalytics().catch(() => null)]);
    const answersByPath = new Map<string, number>((analytics?.questionPaths ?? []).map((qp) => [JSON.stringify(qp.path), qp.totalAnswers]));
    root.innerHTML = "";

    const heading = document.createElement("h2");
    heading.textContent = "Admin";
    root.appendChild(heading);

    const intro = document.createElement("p");
    intro.className = "muted";
    intro.textContent = "Edits apply immediately on save — no redeploy needed. This is the canonical place to edit question content.";
    root.appendChild(intro);

    if (analytics) root.appendChild(renderCategoryAnswerTotals(analytics.categoryTotals));

    const mapCard = document.createElement("div");
    root.appendChild(mapCard);

    const inviteNotice = document.createElement("p");
    inviteNotice.className = "muted";
    inviteNotice.setAttribute("role", "status");
    root.appendChild(inviteNotice);

    const treeCard = document.createElement("div");
    root.appendChild(treeCard);

    // Seeded from the URL hash instead of always starting at the root, so a bookmarked/shared link (or
    // just switching to Home/Analytics and back) lands back on the exact question it pointed at.
    let currentPath: EscalationPath = decodePathFromHash(config.questionRoot);
    // Collapsed by default — a wide table that isn't needed on most visits shouldn't sit open in the
    // way. Lives here (not inside renderQuestionMap) so it survives renderBoth tearing the map card
    // down and rebuilding it on every navigation, instead of silently re-collapsing on each click.
    let mapExpanded = false;
    // Re-renders both cards — the map's own rows/gaps change the moment a new node is created via the
    // tree editor's "add a swap invite" affordance, so it needs to stay in sync with every navigation,
    // not just the tree editor itself. Also keeps the hash in sync so the address bar always names the
    // question actually on screen — the browser Back button steps through prior questions as a result,
    // though only across tab switches; it won't repaint live while Admin stays mounted (nothing listens
    // for hashchange in that window, deliberately, to avoid a second global listener with no teardown
    // hook to remove it with).
    const navigate = (path: EscalationPath) => {
      currentPath = path;
      location.hash = encodeHashForPath(path);
      renderBoth();
    };
    // The map sits above the tree editor — jumping from a map row/cell should bring the editor it just
    // navigated into view, unlike navigating from inside the (already-visible) editor itself.
    const navigateFromMap = (path: EscalationPath) => {
      navigate(path);
      treeCard.scrollIntoView({ behavior: "smooth", block: "start" });
    };
    const toggleMap = () => {
      mapExpanded = !mapExpanded;
      renderBoth();
    };
    // Content is authored in the Sheet, not here — so adding a swap invite doesn't jump into an editor
    // for it. It adds the blank node, saves, and pushes, so a blank row is waiting in the Sheet to fill
    // in (then Pull from Sheet brings it back). A blank node is never offered to users in the meantime
    // (see the backend's isUnfinishedNode). Saving here saves every other pending edit on the page too.
    const addInvite: AddInvite = (children, parentPath, step) => {
      setChildAt(children, step, emptyNode());
      renderBoth();
      const where = collectRows(config.questionRoot).find((r) => JSON.stringify(r.path) === JSON.stringify([...parentPath, step]))?.label ?? "that slot";
      inviteNotice.textContent = `Adding a blank swap invite at ${where}…`;
      void saveAndPush().then((result) => {
        inviteNotice.textContent = result.ok
          ? `Blank swap invite added at ${where} — fill in its row in the Sheet, then Pull from Sheet.`
          : `Added at ${where}. ${result.message}`;
        if (result.ok && config.sheetUrl) {
          const link = document.createElement("a");
          link.href = config.sheetUrl;
          link.target = "_blank";
          link.rel = "noopener";
          link.textContent = " Open Sheet →";
          inviteNotice.appendChild(link);
        }
      });
    };
    const renderBoth = () => {
      mapCard.innerHTML = "";
      mapCard.appendChild(
        renderQuestionMap(config.questionRoot, config.gapWarnings ?? [], navigateFromMap, mapExpanded, toggleMap, addInvite, analytics ? answersByPath : null),
      );
      treeCard.innerHTML = "";
      treeCard.appendChild(renderNodeEditor(config.questionRoot, currentPath, navigate, addInvite));
    };
    renderBoth();

    root.appendChild(renderTriggersSection(config));

    const sheetCard = document.createElement("div");
    root.appendChild(sheetCard);
    let saving = false;
    let saveStatus = "";
    let pullStatus = "";
    let pullPreview: { root: QuestionRoot; diff: DiffEntry[] } | null = null;
    const renderSheetCard = () => {
      sheetCard.innerHTML = "";
      sheetCard.appendChild(
        renderSheetSyncSection(saving, saveStatus, pullStatus, pullPreview, {
          onSave: () => void saveAndPush(),
          onPull: async () => {
            pullStatus = "Pulling…";
            pullPreview = null;
            renderSheetCard();
            try {
              const result = await api.pullQuestionsFromSheet();
              if ("errors" in result) {
                pullStatus = result.errors.join(" ");
              } else {
                pullStatus = "";
                pullPreview = { root: result.root, diff: diffQuestionRoots(config.questionRoot, result.root) };
              }
            } catch (err) {
              pullStatus = err instanceof Error ? err.message : "Pull failed.";
            }
            renderSheetCard();
          },
          // Reviewing the diff IS the confirmation step, so applying saves straight away rather than
          // leaving the pulled tree sitting unsaved behind a second button.
          onApply: async () => {
            if (!pullPreview) return;
            config.questionRoot = pullPreview.root;
            pullPreview = null;
            pullStatus = "";
            currentPath = [];
            renderBoth();
            const result = await saveAndPush();
            // On failure, the save status next to Save all changes already says exactly what happened
            // (including "saved, but the Sheet update failed", where it IS live) — don't repeat it here.
            pullStatus = result.ok ? "Applied and saved — it's live." : "";
            renderSheetCard();
          },
          onCancel: () => {
            pullPreview = null;
            pullStatus = "";
            renderSheetCard();
          },
        }),
      );
    };
    renderSheetCard();

    // Shared by Save all changes and addInvite. The Sheet push reads the tree back out of KV (see
    // handlePushToSheet), so it only makes sense once the save has actually landed there — a save that
    // fails must not attempt it at all, or the Sheet would get whatever it last held, not what was edited.
    async function saveAndPush(): Promise<{ ok: true } | { ok: false; message: string }> {
      saving = true;
      saveStatus = "";
      renderSheetCard();
      const result = await (async (): Promise<{ ok: true } | { ok: false; message: string }> => {
        try {
          await api.saveAdminConfig(config);
        } catch (err) {
          return { ok: false, message: `Saving failed: ${err instanceof Error ? err.message : "unknown error"}` };
        }
        try {
          await api.pushQuestionsToSheet();
          return { ok: true };
        } catch (err) {
          return { ok: false, message: `Saved, but the Sheet update failed: ${err instanceof Error ? err.message : "unknown error"}` };
        }
      })();
      saving = false;
      saveStatus = result.ok ? "Saved — the Sheet is up to date." : result.message;
      renderSheetCard();
      return result;
    }
  } catch (err) {
    root.innerHTML = `<div class="card error">Couldn't load admin config.</div>`;
    console.error(err);
  }
}

/**
 * A read-only overview of every question actually authored so far: one row per node (root included),
 * its own breadcrumb path and question preview, and a filled (✓) / empty (–) indicator for each of its
 * 10 possible child slots — the same fixed slot order the tree editor's two branch groups use. Purely
 * informational for now (per decision: no inline creation here yet, that may come later) — every
 * button just navigates the tree editor below to that path, reusing its existing create-on-demand
 * "Not yet configured" affordance rather than duplicating it. Collapsible (default collapsed) since a
 * wide table isn't needed on every visit — `expanded`/`onToggle` are owned by renderAdmin, not this
 * function, so the state survives this card being torn down and rebuilt on every navigation.
 */
/** One line per person, describing a still-open gap warning at this exact slot — the hover title for a
 * "hot" empty cell (see renderQuestionMap). Several people can be one-away at the same never-authored
 * slot at once, so this joins them rather than picking just one. */
function gapWarningTooltip(warnings: GapWarning[]): string {
  return warnings
    .map((w) => `${w.email ?? "an anonymous user"} is ${w.count}/${w.threshold} responses into this — no question ready yet`)
    .join("\n");
}

/** All-time answers per category across every user, most-answered first — so an admin deciding which
 * category's questions to write next can see where the real volume is. Yes/no shown as plain counts
 * (not a bar chart) to keep this a quick read on a page that's mostly for editing. */
function renderCategoryAnswerTotals(totals: Record<Category, { yes: number; no: number }>): HTMLElement {
  const card = document.createElement("div");
  card.className = "card";
  const h = document.createElement("h3");
  h.textContent = "Answers by category";
  card.appendChild(h);

  const note = document.createElement("p");
  note.className = "muted";
  note.textContent = "All-time, across every user and question — to help decide which category needs questions next.";
  card.appendChild(note);

  const rows = CATEGORY_ORDER.map((cat) => ({ cat, yes: totals[cat]?.yes ?? 0, no: totals[cat]?.no ?? 0 })).sort(
    (a, b) => b.yes + b.no - (a.yes + a.no),
  );
  for (const { cat, yes, no } of rows) {
    const p = document.createElement("p");
    p.textContent = `${CATEGORY_LABEL[cat]}: ${yes + no} (${yes} yes · ${no} no)`;
    card.appendChild(p);
  }
  return card;
}

function renderQuestionMap(
  root: QuestionRoot,
  gapWarnings: GapWarning[],
  navigate: (path: EscalationPath) => void,
  expanded: boolean,
  onToggle: () => void,
  addInvite: AddInvite,
  answersByPath: Map<string, number> | null,
): HTMLElement {
  const card = document.createElement("div");
  card.className = "card";

  // Keyed by JSON.stringify(path) — cheap exact-path lookup per cell, same key shape pathsEqual-style
  // comparisons elsewhere in this file already rely on (see e.g. the pull-preview diff).
  const hotSlots = new Map<string, GapWarning[]>();
  for (const w of gapWarnings) {
    const key = JSON.stringify(w.path);
    const existing = hotSlots.get(key);
    if (existing) existing.push(w);
    else hotSlots.set(key, [w]);
  }

  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "accordion-toggle" + (expanded ? " expanded" : "");
  const hotLabel = hotSlots.size > 0 ? ` · ${hotSlots.size} need${hotSlots.size === 1 ? "s" : ""} a question soon` : "";
  toggle.innerHTML = `<span>Question map${hotLabel}</span><span class="chev">▾</span>`;
  toggle.addEventListener("click", onToggle);
  card.appendChild(toggle);

  if (!expanded) return card;

  const body = document.createElement("div");
  body.className = "accordion-body";

  const note = document.createElement("p");
  note.className = "muted";
  note.textContent =
    "Every question authored so far, and which of its own swap invites are filled in versus still open. Click a row's path to open it, or a slot directly to jump straight to that gap. A slot marked ! has someone one response away from that streak with nothing authored to offer them — also emailed, if configured (see ADMIN_EMAIL).";
  body.appendChild(note);

  const scroller = document.createElement("div");
  scroller.className = "map-scroll";
  const table = document.createElement("table");
  table.className = "map-table";

  const thead = document.createElement("thead");
  const groupRow = document.createElement("tr");
  groupRow.innerHTML = `<th rowspan="2">Path</th><th rowspan="2">Label</th><th rowspan="2">Question</th>${answersByPath ? `<th rowspan="2">Answers</th>` : ""}<th colspan="5">Yes-path</th><th colspan="5">No-path</th>`;
  const labelRow = document.createElement("tr");
  const slotLabels = [...CATEGORY_ORDER.map((c) => CATEGORY_LABEL[c]), "Mixed"];
  labelRow.innerHTML = [...slotLabels, ...slotLabels].map((label) => `<th>${label}</th>`).join("");
  thead.append(groupRow, labelRow);
  table.appendChild(thead);

  const tbody = document.createElement("tbody");
  for (const row of collectRows(root)) {
    const tr = document.createElement("tr");

    const pathCell = document.createElement("td");
    const pathBtn = document.createElement("button");
    pathBtn.type = "button";
    pathBtn.className = "map-link";
    pathBtn.textContent = row.label;
    pathBtn.addEventListener("click", () => navigate(row.path));
    pathCell.appendChild(pathBtn);
    tr.appendChild(pathCell);

    const labelCell = document.createElement("td");
    labelCell.className = "map-label" + (row.customLabel ? "" : " muted");
    labelCell.textContent = row.customLabel || "—";
    tr.appendChild(labelCell);

    const qCell = document.createElement("td");
    qCell.className = "map-question";
    qCell.textContent = row.questionPreview || "(no question text yet)";
    tr.appendChild(qCell);

    if (answersByPath) {
      const answersCell = document.createElement("td");
      answersCell.textContent = String(answersByPath.get(JSON.stringify(row.path)) ?? 0);
      tr.appendChild(answersCell);
    }

    const children = row.path.length === 0 ? root.children : resolveNode(root, row.path)!.children;
    for (const slot of SLOTS) {
      const cell = document.createElement("td");
      cell.className = "map-slot";
      const existing = childAt(children, slot);
      // A slot can exist (a blank node was created) without being genuinely ready — same distinction
      // checkGapWarning itself makes (missing OR unfinished), so a still-blank node with an open warning
      // shows as hot too, not as a misleadingly-done ✓.
      const dereffed = existing ? derefNode(root, existing) : null;
      const finished = Boolean(dereffed && !isUnfinishedNode(dereffed));
      const hotHere = finished ? undefined : hotSlots.get(JSON.stringify([...row.path, slot]));
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "map-slot-btn" + (hotHere ? " hot" : existing ? " filled" : " empty");
      btn.textContent = hotHere ? "!" : existing ? "✓" : "–";
      btn.title = hotHere
        ? gapWarningTooltip(hotHere)
        : existing
          ? nodePreviewText(root, existing)
          : "Not yet configured — click to add a blank swap invite to the Sheet";
      btn.addEventListener("click", () => {
        // Same as renderLeaf's own "add a swap invite": an empty slot gets a blank row in the Sheet,
        // staying right here rather than jumping into the editor for it.
        if (existing) navigate([...row.path, slot]);
        else addInvite(children, row.path, slot);
      });
      cell.appendChild(btn);
      tr.appendChild(cell);
    }

    tbody.appendChild(tr);
  }
  table.appendChild(tbody);
  scroller.appendChild(table);
  body.appendChild(scroller);
  card.appendChild(body);

  return card;
}

/**
 * Every node in the escalation tree — root included — gets the identical editor shape: (non-root only)
 * a swap invite field, the same 4 timed question fields root has, its own shared yes/no follow-up, and
 * two branch groups of 5 leaves each (Friends/Colleagues/Family/Me/Mixed, once for the Yes-path and
 * once for the No-path). `navigate` re-renders this same card at a different path — see renderAdmin's
 * `renderBoth`.
 */
function renderNodeEditor(root: QuestionRoot, path: EscalationPath, navigate: (path: EscalationPath) => void, addInvite: AddInvite): HTMLElement {
  const card = document.createElement("div");
  card.className = "card";

  const crumbs = document.createElement("div");
  crumbs.className = "breadcrumbs";
  crumbs.appendChild(breadcrumb("Routine question", path.length === 0, () => navigate([])));
  // Walks alongside the path, carrying each step's own parent yes/no (dynamicStepLabel needs the
  // PARENT's option text, not the step's own node) — root seeds it, each resolved step's own yes/no
  // becomes the parent for the next step.
  let parentYes = root.yes;
  let parentNo = root.no;
  for (let i = 0; i < path.length; i++) {
    const sep = document.createElement("span");
    sep.className = "breadcrumb-sep";
    sep.textContent = "/";
    crumbs.appendChild(sep);
    const target = path.slice(0, i + 1);
    crumbs.appendChild(breadcrumb(dynamicStepLabel(path[i], parentYes, parentNo), i === path.length - 1, () => navigate(target)));
    const stepNode = resolveNode(root, target);
    if (stepNode) {
      parentYes = stepNode.yes;
      parentNo = stepNode.no;
    }
  }
  card.appendChild(crumbs);

  const node = path.length === 0 ? null : resolveNode(root, path);
  if (path.length > 0 && !node) {
    const err = document.createElement("p");
    err.className = "error";
    err.textContent = "This node couldn't be found — it may have been removed elsewhere.";
    card.appendChild(err);
    return card;
  }

  const h = document.createElement("h3");
  if (path.length === 0) {
    h.textContent = "Routine question";
  } else {
    // The label for THIS node's own step comes from its parent's yes/no — one level up from
    // parentYes/parentNo above, which by now hold this node's OWN yes/no after the breadcrumb loop.
    const grandparentPath = path.slice(0, -1);
    const grandparentNode = grandparentPath.length === 0 ? null : resolveNode(root, grandparentPath);
    const labelYes = grandparentNode ? grandparentNode.yes : root.yes;
    const labelNo = grandparentNode ? grandparentNode.no : root.no;
    h.textContent = `Swap invite: ${dynamicStepLabel(path[path.length - 1], labelYes, labelNo)}`;
  }
  card.appendChild(h);

  // The same free-text nickname as the Sheet's "Label" column (also shown in the map) — optional, just
  // for telling questions apart at a glance. Editable on a reference too, since its label is its own.
  const labelTarget = path.length === 0 ? root : node!;
  card.appendChild(fieldLabel("Nickname (optional) — shown in the question map and analytics"));
  card.appendChild(textInput(labelTarget.label ?? "", (v) => (labelTarget.label = v.trim() || undefined), "e.g. Gratitude check"));

  // A reference (see EscalationNode.ref) has no content of its own to edit — everything here comes
  // from whatever it points to, so show that instead of the normal editable form, which would just be
  // dead inputs. Its OWN invite/label are still real (see collectRefTargets/nodePreviewText); only
  // block questions, follow-up, digIn, and further escalation are shared with the target.
  if (node?.ref) {
    const refNote = document.createElement("p");
    const target = derefNode(root, node);
    refNote.textContent = `This slot is a reference — it shares its content with "${target?.label || target?.inviteQuestion || "(no question text yet)"}", so editing that question updates this one too.`;
    card.appendChild(refNote);

    const goBtn = document.createElement("button");
    goBtn.type = "button";
    goBtn.className = "btn";
    goBtn.textContent = "Go to the real question →";
    goBtn.addEventListener("click", () => navigate(node.ref!));
    card.appendChild(goBtn);

    const removeBtn = document.createElement("button");
    removeBtn.type = "button";
    removeBtn.className = "link-btn";
    removeBtn.style.marginLeft = "12px";
    removeBtn.textContent = "Remove reference — start a fresh question here instead";
    removeBtn.addEventListener("click", () => {
      const parentPath = path.slice(0, -1);
      const parentChildren = parentPath.length === 0 ? root.children : resolveNode(root, parentPath)!.children;
      setChildAt(parentChildren, path[path.length - 1], emptyNode());
      navigate(path);
    });
    card.appendChild(removeBtn);

    return card;
  }

  if (path.length > 0) {
    const inviteNote = document.createElement("p");
    inviteNote.className = "muted";
    inviteNote.textContent = "Asked once, as a yes/no confirmation, when the streak that unlocks this fires.";
    card.appendChild(inviteNote);
    card.appendChild(fieldLabel("Swap invite"));
    card.appendChild(textInput(node!.inviteQuestion, (v) => (node!.inviteQuestion = v)));

    card.appendChild(renderDigInSection(node!, path, navigate));
  }

  // Once a follow-up (digIn) picks among up to 4 options, THIS node's own timed questions are
  // superseded by whichever option ends up chosen — showing them here would just be dead inputs.
  const showBlockQuestions = path.length === 0 || !node!.digIn;
  if (showBlockQuestions) {
    const blockQuestionsNote = document.createElement("p");
    blockQuestionsNote.className = "muted";
    blockQuestionsNote.style.marginTop = "16px";
    blockQuestionsNote.textContent =
      path.length === 0
        ? "Each block's question is its own complete, independent sentence — write it exactly as it should read, since a user who's skipped the other three might see only this one on a given day."
        : "Once accepted, this becomes the routine question on every block going forward — its own complete, independent sentence per time of day, just like the routine question above.";
    card.appendChild(blockQuestionsNote);

    const blockQuestions = path.length === 0 ? root.blockQuestions : node!.blockQuestions;
    card.appendChild(renderBlockQuestionsFields(blockQuestions));
  }

  const followupNote = document.createElement("p");
  followupNote.className = "muted";
  followupNote.style.marginTop = "16px";
  followupNote.textContent = "Follow-up, asked right after answering:";
  card.appendChild(followupNote);

  const yes = path.length === 0 ? root.yes : node!.yes;
  const no = path.length === 0 ? root.no : node!.no;
  card.appendChild(renderFollowupEditor(yes, "Yes → WHY"));
  card.appendChild(renderFollowupEditor(no, "No → WHY"));

  const children = path.length === 0 ? root.children : node!.children;
  card.appendChild(renderBranchGroup("Yes-path swap invites", "yes", yes, children, root, path, navigate, addInvite));
  card.appendChild(renderBranchGroup("No-path swap invites", "no", no, children, root, path, navigate, addInvite));

  return card;
}

/**
 * Optional per node — most swap invites don't need this. When present, asks digIn.prompt once, right
 * after the invite is accepted, and waits for one of up to 4 admin-defined options before the override
 * actually takes effect (see DigIn's doc comment in api.ts). Options deliberately carry only a label +
 * their own 4 timed questions, not a full WHY follow-up of their own — keeping this manageable in
 * admin: ~20 fields per follow-up instead of ~50.
 */
function renderDigInSection(node: EscalationNode, path: EscalationPath, navigate: (path: EscalationPath) => void): HTMLElement {
  const wrap = document.createElement("div");
  wrap.style.marginTop = "16px";

  if (!node.digIn) {
    const addBtn = document.createElement("button");
    addBtn.type = "button";
    addBtn.className = "link-btn";
    addBtn.textContent = "Add a follow-up — let the user pick from up to 4 options before this takes effect";
    addBtn.addEventListener("click", () => {
      node.digIn = emptyDigIn();
      navigate(path);
    });
    wrap.appendChild(addBtn);
    return wrap;
  }

  const digIn = node.digIn;

  const groupLabel = document.createElement("p");
  groupLabel.className = "muted";
  groupLabel.style.fontWeight = "600";
  groupLabel.textContent = "Follow-up";
  wrap.appendChild(groupLabel);

  wrap.appendChild(fieldLabel("Prompt — asked once, right after accepting"));
  wrap.appendChild(textInput(digIn.prompt, (v) => (digIn.prompt = v)));

  digIn.options.forEach((option, index) => {
    const body = document.createElement("div");
    body.appendChild(fieldLabel("Label"));
    body.appendChild(textInput(option.label, (v) => (option.label = v), `Option ${index + 1}`));
    body.appendChild(renderBlockQuestionsFields(option.blockQuestions));
    wrap.appendChild(accordion(option.label || `Option ${index + 1}`, body));
  });

  const removeBtn = document.createElement("button");
  removeBtn.type = "button";
  removeBtn.className = "link-btn";
  removeBtn.style.marginTop = "8px";
  removeBtn.textContent = "Remove follow-up";
  removeBtn.addEventListener("click", () => {
    node.digIn = undefined;
    navigate(path);
  });
  wrap.appendChild(removeBtn);

  return wrap;
}

function breadcrumb(label: string, isCurrent: boolean, onClick: () => void): HTMLElement {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "breadcrumb" + (isCurrent ? " current" : "");
  btn.textContent = label;
  if (!isCurrent) btn.addEventListener("click", onClick);
  return btn;
}

function renderBranchGroup(
  title: string,
  valence: Answer,
  prompt: FollowupPrompt,
  children: EscalationChildren,
  root: QuestionRoot,
  path: EscalationPath,
  navigate: (path: EscalationPath) => void,
  addInvite: AddInvite,
): HTMLElement {
  const wrap = document.createElement("div");
  wrap.style.marginTop = "16px";

  const label = document.createElement("p");
  label.className = "muted";
  label.style.fontWeight = "600";
  label.textContent = title;
  wrap.appendChild(label);

  // Each leaf's true label is this node's own configured option text for that category — the literal
  // button text a real user taps — falling back to CATEGORY_LABEL only while it's still blank.
  for (const cat of CATEGORY_ORDER) {
    wrap.appendChild(renderLeaf(prompt.options[cat] || CATEGORY_LABEL[cat], { valence, category: cat }, children, root, path, navigate, addInvite));
  }
  wrap.appendChild(renderLeaf("Mixed", { valence, category: null }, children, root, path, navigate, addInvite));

  return wrap;
}

function renderLeaf(
  label: string,
  step: EscalationStep,
  children: EscalationChildren,
  root: QuestionRoot,
  path: EscalationPath,
  navigate: (path: EscalationPath) => void,
  addInvite: AddInvite,
): HTMLElement {
  const row = document.createElement("div");
  row.className = "leaf-row";

  const labelEl = document.createElement("span");
  labelEl.className = "leaf-label";
  labelEl.textContent = label;
  row.appendChild(labelEl);

  const existing = childAt(children, step);
  if (existing) {
    const preview = document.createElement("p");
    preview.className = "leaf-preview muted";
    preview.textContent = nodePreviewText(root, existing);
    row.appendChild(preview);

    const openBtn = document.createElement("button");
    openBtn.type = "button";
    openBtn.className = "link-btn";
    openBtn.textContent = "Open →";
    openBtn.addEventListener("click", () => navigate([...path, step]));
    row.appendChild(openBtn);
  } else {
    const addBtn = document.createElement("button");
    addBtn.type = "button";
    addBtn.className = "link-btn";
    addBtn.textContent = "Not yet configured — add a swap invite";
    addBtn.addEventListener("click", () => addInvite(children, path, step));
    row.appendChild(addBtn);

    // Convergence (see EscalationNode.ref's own doc comment): as a path goes deeper, it can lead back
    // to a question that already exists elsewhere instead of always authoring a new one — the account's
    // own breadcrumb still records the path actually walked, only the content is shared.
    const targets = collectRefTargets(root);
    if (targets.length > 0) {
      const refRow = document.createElement("div");
      refRow.className = "leaf-ref-row";
      const refSelect = document.createElement("select");
      const blankOpt = document.createElement("option");
      blankOpt.value = "";
      blankOpt.textContent = "— or jump to an existing question —";
      refSelect.appendChild(blankOpt);
      for (const target of targets) {
        const opt = document.createElement("option");
        opt.value = JSON.stringify(target.path);
        opt.textContent = target.display;
        refSelect.appendChild(opt);
      }
      refRow.appendChild(refSelect);

      const jumpBtn = document.createElement("button");
      jumpBtn.type = "button";
      jumpBtn.className = "link-btn";
      jumpBtn.textContent = "Jump →";
      jumpBtn.addEventListener("click", () => {
        if (!refSelect.value) return;
        const targetPath = JSON.parse(refSelect.value) as EscalationPath;
        setChildAt(children, step, {
          ref: targetPath,
          inviteQuestion: "",
          blockQuestions: { q1: "", q2: "", q3: "", q4: "" },
          yes: emptyFollowup(),
          no: emptyFollowup(),
          children: { yes: {}, no: {} },
        });
        navigate([...path, step]);
      });
      refRow.appendChild(jumpBtn);
      row.appendChild(refRow);
    }
  }

  return row;
}

function renderFollowupEditor(prompt: FollowupPrompt, title: string): HTMLElement {
  const body = document.createElement("div");
  body.appendChild(textInput(prompt.prompt, (v) => (prompt.prompt = v), "Question text"));

  for (const cat of Object.keys(prompt.options) as Category[]) {
    body.appendChild(textInput(prompt.options[cat], (v) => (prompt.options[cat] = v), CATEGORY_LABEL[cat]));
  }

  return accordion(title, body);
}

/** A collapsed-by-default toggle around `body` — nesting one accordion's body inside another (a
 * follow-up nested inside the node editor) is what makes these "layered". */
function accordion(title: string, body: HTMLElement): HTMLElement {
  const wrap = document.createElement("div");
  wrap.className = "accordion";

  const toggle = document.createElement("button");
  toggle.type = "button";
  toggle.className = "accordion-toggle";
  toggle.innerHTML = `<span>${title}</span><span class="chev">▾</span>`;

  body.classList.add("accordion-body");
  body.hidden = true;

  toggle.addEventListener("click", () => {
    const expanded = body.hidden;
    body.hidden = !expanded;
    toggle.classList.toggle("expanded", expanded);
  });

  wrap.append(toggle, body);
  return wrap;
}

function renderTriggersSection(config: AdminConfig): HTMLElement {
  const card = document.createElement("div");
  card.className = "card";
  const h = document.createElement("h3");
  h.textContent = "Escalation & streak triggers";
  card.appendChild(h);

  const note = document.createElement("p");
  note.className = "muted";
  note.textContent =
    "How many responses with the same answer, before a swap invite is proposed — counted across all four blocks, not per day.";
  card.appendChild(note);

  card.appendChild(
    numberField(
      "Yes streak, same category (responses)",
      config.triggers.categoryYesThreshold,
      (v) => (config.triggers.categoryYesThreshold = v),
    ),
  );
  card.appendChild(
    numberField(
      "No streak, same category (responses)",
      config.triggers.categoryNoThreshold,
      (v) => (config.triggers.categoryNoThreshold = v),
    ),
  );
  card.appendChild(
    numberField(
      "Yes streak, any category (responses)",
      config.triggers.generalYesThreshold,
      (v) => (config.triggers.generalYesThreshold = v),
    ),
  );
  card.appendChild(
    numberField(
      "No streak, any category (responses)",
      config.triggers.generalNoThreshold,
      (v) => (config.triggers.generalNoThreshold = v),
    ),
  );
  card.appendChild(
    numberField(
      "Offer a step back after this many days with no answers",
      config.triggers.returnAfterUnansweredDays,
      (v) => (config.triggers.returnAfterUnansweredDays = v),
    ),
  );

  return card;
}

function fieldLabel(text: string): HTMLElement {
  const label = document.createElement("label");
  label.className = "muted";
  label.textContent = text;
  label.style.display = "block";
  label.style.marginTop = "10px";
  return label;
}

function textInput(value: string, onChange: (v: string) => void, placeholder?: string): HTMLInputElement {
  const input = document.createElement("input");
  input.type = "text";
  input.value = value;
  if (placeholder) input.placeholder = placeholder;
  input.addEventListener("input", () => onChange(input.value));
  return input;
}

/**
 * Defaults to ONE shared field that writes into all four timeslots at once — the vast majority of
 * questions are a single sentence asked identically morning to night, so that should be the effortless
 * path, not "type it once, then remember to click Copy to all." An expander reveals the four
 * independent timeslot fields (unchanged from before, Copy to all included) for the real minority case
 * that needs different wording per time of day. Starts expanded only when the four already differ —
 * existing per-timeslot content is shown as what it is, never silently collapsed and hidden.
 */
function renderBlockQuestionsFields(blockQuestions: Record<string, string>): HTMLElement {
  const wrap = document.createElement("div");
  const allSame = ROOT_BLOCK_FIELDS.every(([, block]) => blockQuestions[block] === blockQuestions.q1);

  const collapsed = document.createElement("div");
  collapsed.appendChild(fieldLabel("Question — every timeslot"));
  const singleInput = textInput(blockQuestions.q1, (v) => {
    for (const [, block] of ROOT_BLOCK_FIELDS) blockQuestions[block] = v;
  });
  collapsed.appendChild(singleInput);
  const expandBtn = document.createElement("button");
  expandBtn.type = "button";
  expandBtn.className = "link-btn";
  expandBtn.textContent = "Use different questions per time of day";
  collapsed.appendChild(expandBtn);

  const expanded = document.createElement("div");
  const inputs: Partial<Record<string, HTMLInputElement>> = {};
  for (const [label, block] of ROOT_BLOCK_FIELDS) {
    expanded.appendChild(fieldLabel(`${label} question`));
    const row = document.createElement("div");
    row.className = "block-question-row";

    const input = textInput(blockQuestions[block], (v) => (blockQuestions[block] = v));
    inputs[block] = input;
    row.appendChild(input);

    const copyBtn = document.createElement("button");
    copyBtn.type = "button";
    copyBtn.className = "link-btn";
    copyBtn.textContent = "Copy to all";
    copyBtn.title = "Copy this question into the other three timeslots — each stays editable afterward if one should read differently.";
    copyBtn.addEventListener("click", () => {
      const value = blockQuestions[block];
      for (const [, otherBlock] of ROOT_BLOCK_FIELDS) {
        if (otherBlock === block) continue;
        blockQuestions[otherBlock] = value;
        const otherInput = inputs[otherBlock];
        if (otherInput) otherInput.value = value;
      }
    });
    row.appendChild(copyBtn);

    expanded.appendChild(row);
  }
  const collapseBtn = document.createElement("button");
  collapseBtn.type = "button";
  collapseBtn.className = "link-btn";
  collapseBtn.textContent = "Use one question for every time of day";
  expanded.appendChild(collapseBtn);

  const setExpanded = (isExpanded: boolean) => {
    collapsed.hidden = isExpanded;
    expanded.hidden = !isExpanded;
  };
  expandBtn.addEventListener("click", () => setExpanded(true));
  collapseBtn.addEventListener("click", () => {
    const value = blockQuestions.q1;
    for (const [, block] of ROOT_BLOCK_FIELDS) {
      blockQuestions[block] = value;
      const input = inputs[block];
      if (input) input.value = value;
    }
    singleInput.value = value;
    setExpanded(false);
  });
  setExpanded(!allSame);

  wrap.append(collapsed, expanded);
  return wrap;
}

function numberField(label: string, value: number, onChange: (v: number) => void): HTMLElement {
  const wrap = document.createElement("div");
  wrap.appendChild(fieldLabel(label));
  const input = document.createElement("input");
  input.type = "number";
  input.min = "1";
  input.value = String(value);
  input.addEventListener("input", () => onChange(parseInt(input.value, 10) || value));
  wrap.appendChild(input);
  return wrap;
}
