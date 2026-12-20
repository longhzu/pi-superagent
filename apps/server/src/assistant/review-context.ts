// P2 production context: derive review identity from server-owned Tickets/events/workspaces,
// keep annotation provenance attached to the selected review session, and expose only safe DTOs
// to the authenticated assistant UI.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, realpathSync, statSync } from "node:fs";
import { hostname } from "node:os";
import path from "node:path";
import type {
  ProjectPolicy,
  ReviewDescription,
  ReviewFileRef,
} from "@superagent/contracts";
import type { SuperAgentConfig } from "../config.js";
import type {
  FeedbackDraftEntry,
  ReviewSessionRecord,
  Store,
} from "../store/store.js";
import { checkAnnotationAnchor, type AnchorCheckResult } from "./annotation-relocate.js";
import { importAnnotationDraft, type ImportResult } from "./annotation-import.js";
import { committedReviewDiff, uncommittedReviewDiff, workspaceFingerprint } from "./review-diff.js";
import { validateReviewDescription } from "./review-description.js";
import { buildManualOpenPlan, type ManualOpenPlan } from "./review-manual-open.js";
import { buildReviewAudit, type ReviewAuditPage } from "./review-audit.js";
import { mapPathUnderRoot, normalizeRepoIdentity } from "./repo-path.js";
import { cleanGitEnv } from "../workspace/git.js";

const HEX_COMMIT = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const MAX_ANNOTATION_FILE_BYTES = 2 * 1024 * 1024;
const MAX_DRAFT_BODY_CHARS = 20_000;
const SECRET = /(?:secret|password|api[_-]?key|bearer)\s*[:=]/i;
const COMMAND = /^(?:rm|mv|cp|git|sudo|curl|wget|node|bash|sh|powershell|cmd)\s/m;

export type ReviewRelocation = {
  relocatedLineStart: number | null;
  relocatedLineEnd: number | null;
  reason: string | null;
  multipleCandidates: boolean;
};

export interface ReviewAnnotationView {
  id: string;
  noteId: string;
  version: number;
  ticketId: string;
  candidate: string;
  file: string;
  lineStart: number;
  lineEnd: number;
  body: string;
  source: string;
  createdAt: string;
  staleReason: string | null;
  relocation: ReviewRelocation | null;
}

export interface ReviewContext {
  itemId: string;
  revision: number | null;
  tickets: Array<{ ticketId: string; state: string; role: string; attempt: number }>;
  defaultTicketId: string | null;
  sessions: ReviewSessionRecord[];
  session: ReviewSessionRecord | null;
  annotations: ReviewAnnotationView[];
  draft: ReturnType<Store["listFeedbackDrafts"]>[number] | null;
  description: ReviewDescription | null;
  manualOpen: ManualOpenPlan | null;
  audit: ReviewAuditPage;
}

type AnnotationRow = {
  id: string;
  note_id: string;
  version: number;
  ticket_id: string;
  item_id: string;
  project_id: string;
  actor: string;
  review_session_id: string | null;
  candidate: string;
  file: string;
  line_start: number;
  line_end: number;
  body: string;
  source: string;
  created_at: string;
};

function hashLabel(prefix: string, value: string): string {
  return `${prefix}-${createHash("sha256").update(value).digest("hex").slice(0, 20)}`;
}

function insideRoot(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/** Resolve a Ticket workspace only when both the configured work root and the real path contain it. */
function safeWorkspacePath(config: SuperAgentConfig, workspacePath: string | null): string | null {
  if (!workspacePath || !existsSync(workspacePath)) return null;
  try {
    const root = realpathSync(config.workDir);
    const resolved = realpathSync(workspacePath);
    if (!insideRoot(root, resolved) || !statSync(resolved).isDirectory()) return null;
    return resolved;
  } catch {
    return null;
  }
}

function registeredSourceRoot(config: SuperAgentConfig, projectId: string): string | null {
  const configured = config.projects.find((project) => project.id === projectId)?.sourcePath;
  if (!configured || !existsSync(configured)) return null;
  try {
    const resolved = realpathSync(configured);
    return statSync(resolved).isDirectory() ? resolved : null;
  } catch {
    return null;
  }
}

function gitBuffer(config: SuperAgentConfig, cwd: string, args: string[]): Buffer {
  return execFileSync(config.gitExecutable, [
    "--no-optional-locks", "-c", "core.hooksPath=NUL", "-c", "credential.helper=",
    "-c", "diff.external=", "-c", "core.fsmonitor=false", "-C", cwd, ...args,
  ], {
    env: cleanGitEnv(), windowsHide: true, timeout: 30_000, maxBuffer: 16 * 1024 * 1024,
  });
}

function gitText(config: SuperAgentConfig, cwd: string, args: string[]): string {
  return gitBuffer(config, cwd, args).toString("utf8").trim();
}

function safeRepoRelative(file: string): string | null {
  if (!file || file.includes("\0") || file.includes("\\") || file.startsWith("/")
    || /^[a-zA-Z]:/.test(file) || file.split("/").some((part) => part === ".." || part === "")) {
    return null;
  }
  return file;
}

function taskWorkspace(
  store: Store,
  config: SuperAgentConfig,
  ticketId: string,
): string | null {
  try {
    return safeWorkspacePath(config, store.getTask(ticketId).workspacePath);
  } catch {
    return null;
  }
}

function workspaceForSession(
  store: Store,
  config: SuperAgentConfig,
  session: ReviewSessionRecord,
): string | null {
  const workspace = taskWorkspace(store, config, session.ticketId);
  if (!workspace || hashLabel("ws", workspace) !== session.workspaceId) return null;
  return workspace;
}

/**
 * Whether a persisted session still identifies the candidate it claims to represent. Committed
 * candidates are immutable. An uncommitted candidate is valid only while the exact Ticket
 * workspace still has its bound HEAD, base tree and content fingerprint.
 */
export function isReviewSessionCandidateCurrent(
  store: Store,
  config: SuperAgentConfig,
  session: ReviewSessionRecord,
): boolean {
  if (session.status !== "current") return false;
  if (!config.projects.some((project) => project.id === session.projectId)) return false;
  if (session.candidateKind !== "uncommitted") return true;
  if (!session.baseTree || !session.workspaceFingerprint
    || session.candidateKey !== session.workspaceFingerprint) return false;
  const workspace = workspaceForSession(store, config, session);
  if (!workspace) return false;
  try {
    const head = gitText(config, workspace, ["rev-parse", "HEAD"]);
    const baseTree = gitText(config, workspace, ["rev-parse", `${session.baseCommit}^{tree}`]);
    return head === session.finalHead
      && baseTree === session.baseTree
      && workspaceFingerprint(workspace, config.gitExecutable) === session.workspaceFingerprint;
  } catch {
    return false;
  }
}

function candidateFromEvents(store: Store, ticketId: string): { finalHead: string; finalTree: string } | null {
  for (const event of [...store.listEvents(ticketId)].reverse()) {
    if (!["delivered", "delivery_evidence_bound", "review_dispatched"].includes(event.type)) continue;
    const head = event.data?.finalHead;
    const tree = event.data?.finalTree;
    if (typeof head === "string" && typeof tree === "string"
      && HEX_COMMIT.test(head) && HEX_COMMIT.test(tree)) {
      return { finalHead: head, finalTree: tree };
    }
  }
  return null;
}

/**
 * Create or replay the current review session from server-owned Ticket facts. A delivered or
 * review-dispatched event supplies the exact final commit/tree. Otherwise a clean registered
 * Ticket workspace is a committed candidate, while a dirty workspace binds its exact base tree,
 * content fingerprint and complete changed-file list as an uncommitted candidate.
 */
export function registerReviewSessionFromTicket(
  store: Store,
  config: SuperAgentConfig,
  project: ProjectPolicy,
  input: { itemId: string; ticketId: string; actor: string },
): { ok: true; session: ReviewSessionRecord; duplicate: boolean }
  | { ok: false; reason: string } {
  const mapping = store.db.prepare(
    "SELECT item_id, revision FROM work_item_tickets WHERE ticket_id=? AND item_id=?",
  ).get(input.ticketId, input.itemId) as { item_id: string; revision: number } | undefined;
  if (!mapping) return { ok: false, reason: "ticket_item_mismatch" };
  let task;
  try { task = store.getTask(input.ticketId); } catch { return { ok: false, reason: "ticket_not_found" }; }
  if (task.projectId !== project.id) return { ok: false, reason: "ticket_project_mismatch" };

  const baseCommit = task.mandate?.contract.baseCommit ?? task.contract?.baseCommit ?? task.baseCommit;
  if (!baseCommit || !HEX_COMMIT.test(baseCommit)) return { ok: false, reason: "base_commit_missing" };
  const workspacePath = safeWorkspacePath(config, task.workspacePath);
  let finalHead: string;
  let finalTree: string | null;
  let candidateKind: "committed" | "uncommitted" = "committed";
  let baseTree: string | null = null;
  let workspaceFingerprintValue: string | null = null;
  let files: string[] = [];
  const evidence = candidateFromEvents(store, input.ticketId);
  if (evidence) {
    finalHead = evidence.finalHead;
    finalTree = evidence.finalTree;
    const roots = [
      workspacePath,
      registeredSourceRoot(config, project.id),
    ].filter((value): value is string => Boolean(value));
    let verified = false;
    for (const root of roots) {
      try {
        const diff = committedReviewDiff(root, baseCommit, finalHead, finalTree, config.gitExecutable);
        if (diff.complete) {
          files = diff.files.map((file) => file.path);
          verified = true;
          break;
        }
      } catch {
        // The frozen commit may live only in one of the registered roots.
      }
    }
    if (!verified) return { ok: false, reason: "candidate_inspection_failed" };
  } else {
    if (!workspacePath) return { ok: false, reason: "review_workspace_unavailable" };
    try {
      const status = gitText(config, workspacePath, [
        "status", "--porcelain=v1", "-z", "--untracked-files=all", "--ignore-submodules=none",
      ]);
      finalHead = gitText(config, workspacePath, ["rev-parse", "HEAD"]);
      const headTree = gitText(config, workspacePath, ["rev-parse", "HEAD^{tree}"]);
      const baseTreeForDiff = gitText(config, workspacePath, ["rev-parse", `${baseCommit}^{tree}`]);
      gitBuffer(config, workspacePath, ["merge-base", "--is-ancestor", baseCommit, finalHead]);
      if (status) {
        candidateKind = "uncommitted";
        finalTree = null;
        baseTree = baseTreeForDiff;
        const diff = uncommittedReviewDiff(workspacePath, baseTree, config.gitExecutable);
        if (!diff.complete) return { ok: false, reason: "candidate_diff_incomplete" };
        const stableFingerprint = workspaceFingerprint(workspacePath, config.gitExecutable);
        if (stableFingerprint !== diff.workspaceFingerprint) {
          return { ok: false, reason: "candidate_changed_during_inspection" };
        }
        workspaceFingerprintValue = diff.workspaceFingerprint;
        files = diff.files.map((file) => file.path);
      } else {
        finalTree = headTree;
        const diff = committedReviewDiff(
          workspacePath, baseCommit, finalHead, finalTree, config.gitExecutable,
        );
        if (!diff.complete) return { ok: false, reason: "candidate_diff_incomplete" };
        files = diff.files.map((file) => file.path);
      }
    } catch {
      return { ok: false, reason: "candidate_inspection_failed" };
    }
    if (!HEX_COMMIT.test(finalHead)
      || (candidateKind === "committed" && (!finalTree || !HEX_COMMIT.test(finalTree)))
      || (candidateKind === "uncommitted" && (!baseTree || !HEX_COMMIT.test(baseTree)))) {
      return { ok: false, reason: "candidate_inspection_failed" };
    }
  }
  const hostSeed = `${hostname()}|${path.resolve(project.sourcePath)}`;
  const workspaceSeed = workspacePath ?? `${project.id}:${mapping.revision}:${input.ticketId}`;
  try {
    return {
      ok: true,
      ...store.registerReviewSession({
        itemId: input.itemId,
        ticketId: input.ticketId,
        projectId: project.id,
        actor: input.actor,
        hostId: hashLabel("host", hostSeed),
        workspaceId: hashLabel("ws", workspaceSeed),
        baseCommit,
        finalHead,
        finalTree,
        candidateKind,
        baseTree,
        workspaceFingerprint: workspaceFingerprintValue,
        files,
      }),
    };
  } catch (error) {
    return {
      ok: false,
      reason: error instanceof Error && /bound to another scope/i.test(error.message)
        ? "review_session_scope_mismatch" : "review_session_registration_failed",
    };
  }
}

function readCommittedFile(
  store: Store,
  config: SuperAgentConfig,
  session: ReviewSessionRecord,
  file: string,
): { content: string; lineCount: number; binary: boolean } | null {
  const relative = safeRepoRelative(file);
  if (!relative) return null;
  const registered = config.projects.find((project) => project.id === session.projectId);
  const roots = [
    workspaceForSession(store, config, session),
    registered ? path.resolve(registered.sourcePath) : null,
  ].filter((value): value is string => Boolean(value) && existsSync(value!));
  for (const root of roots) {
    try {
      const bytes = gitBuffer(config, root, ["show", `${session.finalHead}:${relative}`]);
      if (bytes.length > MAX_ANNOTATION_FILE_BYTES) return null;
      if (bytes.includes(0)) return { content: "", lineCount: 0, binary: true };
      const content = bytes.toString("utf8");
      const lines = content.split(/\r?\n/);
      if (lines.length > 1 && lines.at(-1) === "") lines.pop();
      return { content, lineCount: lines.length, binary: false };
    } catch {
      // The commit may live only in the Ticket workspace/worktree. Try the next registered root.
    }
  }
  return null;
}

function readUncommittedFile(
  store: Store,
  config: SuperAgentConfig,
  session: ReviewSessionRecord,
  file: string,
): { content: string; lineCount: number; binary: boolean } | null {
  const relative = safeRepoRelative(file);
  if (!relative || !session.workspaceFingerprint) return null;
  const workspace = workspaceForSession(store, config, session);
  if (!workspace) return null;
  try {
    if (workspaceFingerprint(workspace, config.gitExecutable) !== session.workspaceFingerprint) return null;
    const platform = process.platform === "win32" ? "win32" : "linux";
    const mapped = mapPathUnderRoot(
      normalizeRepoIdentity({ registeredRoot: workspace, hostId: "review-session" }),
      relative,
      platform,
    );
    if (!mapped.ok || !mapped.path) return null;
    const stat = lstatSync(mapped.path);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > MAX_ANNOTATION_FILE_BYTES) return null;
    const bytes = readFileSync(mapped.path);
    // A Worker may change the working tree while the file is being read. Bind the bytes to the
    // persisted candidate again after the read so annotations never describe a mixed snapshot.
    if (workspaceFingerprint(workspace, config.gitExecutable) !== session.workspaceFingerprint) return null;
    if (bytes.includes(0)) return { content: "", lineCount: 0, binary: true };
    const content = bytes.toString("utf8");
    const lines = content.split(/\r?\n/);
    if (lines.length > 1 && lines.at(-1) === "") lines.pop();
    return { content, lineCount: lines.length, binary: false };
  } catch {
    return null;
  }
}

function readCandidateFile(
  store: Store,
  config: SuperAgentConfig,
  session: ReviewSessionRecord,
  file: string,
): { content: string; lineCount: number; binary: boolean } | null {
  return session.candidateKind === "uncommitted"
    ? readUncommittedFile(store, config, session, file)
    : readCommittedFile(store, config, session, file);
}

export function annotationFileLineCounts(
  store: Store,
  config: SuperAgentConfig,
  session: ReviewSessionRecord,
  file: string,
): { ok: true; fileLineCounts: Record<string, number> } | { ok: false; reason: string } {
  const relative = safeRepoRelative(file);
  if (!relative) return { ok: false, reason: "pathTraversal" };
  const read = readCandidateFile(store, config, session, relative);
  if (!read) return { ok: false, reason: "candidate_file_unavailable" };
  if (read.binary) return { ok: false, reason: "binary_file" };
  return { ok: true, fileLineCounts: { [relative]: read.lineCount } };
}

function relocationFor(
  store: Store,
  config: SuperAgentConfig,
  row: AnnotationRow,
  target: ReviewSessionRecord,
): { staleReason: string; relocation: ReviewRelocation } {
  const previous: ReviewSessionRecord = (row.review_session_id
    ? row.review_session_id === target.id
      ? target
      : store.getReviewSession(row.review_session_id)
    : null) ?? {
        id: "legacy",
        itemId: row.item_id,
        ticketId: row.ticket_id,
        projectId: row.project_id,
        actor: row.actor,
        hostId: target.hostId,
        workspaceId: target.workspaceId,
        baseCommit: target.baseCommit,
        finalHead: row.candidate,
        finalTree: null,
        candidateKind: "committed",
        candidateKey: row.candidate,
        baseTree: null,
        workspaceFingerprint: null,
        files: [],
        descriptionVersion: 0,
        status: "stale",
        createdAt: row.created_at,
      };
  if (previous.candidateKind === "uncommitted"
    && !isReviewSessionCandidateCurrent(store, config, previous)) {
    const candidateChanged: ReviewRelocation = {
      relocatedLineStart: null,
      relocatedLineEnd: null,
      reason: "candidate_changed",
      multipleCandidates: false,
    };
    return { staleReason: "candidate_changed", relocation: candidateChanged };
  }
  const oldFile = readCandidateFile(store, config, previous, row.file);
  const newFile = readCandidateFile(store, config, target, row.file);
  let checked: AnchorCheckResult;
  if (!oldFile || oldFile.binary || !newFile || newFile.binary) {
    checked = {
      state: "unlocatable", relocatedLineStart: null, relocatedLineEnd: null,
      reason: "file_binary_or_missing", multipleCandidates: false,
    };
  } else {
    const original = oldFile.content.split(/\r?\n/)
      .slice(Math.max(0, row.line_start - 1), row.line_end).join("\n");
    checked = checkAnnotationAnchor({
      file: row.file,
      lineStart: row.line_start,
      lineEnd: row.line_end,
      body: row.body,
      originalContent: original,
      newContent: newFile.content,
      binary: false,
    });
  }
  const relocation: ReviewRelocation = {
    relocatedLineStart: checked.relocatedLineStart,
    relocatedLineEnd: checked.relocatedLineEnd,
    reason: checked.reason,
    multipleCandidates: checked.multipleCandidates,
  };
  return { staleReason: checked.reason ?? "candidate_changed", relocation };
}

function descriptionFor(
  store: Store,
  config: SuperAgentConfig,
  session: ReviewSessionRecord,
  annotations: AnnotationRow[],
): ReviewDescription | null {
  let files: ReviewFileRef[] = session.files.map((file) => ({ path: file }));
  if (files.length === 0 && session.candidateKind === "committed" && session.finalTree) {
    const workspace = workspaceForSession(store, config, session)
      ?? registeredSourceRoot(config, session.projectId);
    try {
      if (workspace) {
        files = committedReviewDiff(
          workspace, session.baseCommit, session.finalHead, session.finalTree, config.gitExecutable,
        ).files.map((file) => ({ path: file.path }));
      }
    } catch {
      files = [];
    }
  }
  const known = new Set(files.map((file) => file.path));
  for (const annotation of annotations) {
    if (!known.has(annotation.file)) {
      files.push({ path: annotation.file });
      known.add(annotation.file);
    }
  }
  const description: ReviewDescription = {
    projectId: session.projectId,
    itemId: session.itemId,
    ticketId: session.ticketId,
    hostId: session.hostId,
    workspaceId: session.workspaceId,
    baseCommit: session.baseCommit,
    finalHead: session.finalHead,
    finalTree: session.finalTree,
    candidateKind: session.candidateKind,
    ...(session.baseTree ? { baseTree: session.baseTree } : {}),
    ...(session.workspaceFingerprint ? { workspaceFingerprint: session.workspaceFingerprint } : {}),
    files,
  };
  return validateReviewDescription(description, {
    registeredProjectIds: config.projects.map((project) => project.id),
    currentFinalHead: session.finalHead,
  }).length === 0 ? description : null;
}

function listContextAnnotations(
  store: Store,
  config: SuperAgentConfig,
  session: ReviewSessionRecord,
): { rows: AnnotationRow[]; views: ReviewAnnotationView[] } {
  const rows = store.db.prepare(
    `SELECT * FROM annotation_imports
     WHERE item_id=? AND project_id=? AND actor=? AND ticket_id=?
     ORDER BY version DESC, created_at DESC, id DESC`,
  ).all(session.itemId, session.projectId, session.actor, session.ticketId) as unknown as AnnotationRow[];
  const latestByNote = new Map<string, AnnotationRow>();
  for (const row of rows) {
    if (latestByNote.has(row.note_id)) continue;
    latestByNote.set(row.note_id, row);
  }
  const selectedRows = [...latestByNote.values()];
  const views = selectedRows.map((row): ReviewAnnotationView => {
    const current = row.review_session_id === session.id && row.candidate === session.candidateKey
      && session.status === "current";
    const checked = current
      ? { staleReason: null, relocation: null }
      : relocationFor(store, config, row, session);
    return {
      id: row.id,
      noteId: row.note_id,
      version: Number(row.version),
      ticketId: row.ticket_id,
      candidate: row.candidate,
      file: row.file,
      lineStart: Number(row.line_start),
      lineEnd: Number(row.line_end),
      body: row.body,
      source: row.source,
      createdAt: row.created_at,
      staleReason: checked.staleReason,
      relocation: checked.relocation,
    };
  });
  return { rows: selectedRows, views };
}

export function buildReviewContext(
  store: Store,
  config: SuperAgentConfig,
  project: ProjectPolicy,
  input: { itemId: string; actor: string; sessionId?: string | null; ticketId?: string | null },
): ReviewContext {
  const latestRevision = store.latestWorkItemRevision(input.itemId);
  const ticketRows = store.db.prepare(
    `SELECT ticket_id, revision, step_id, role, attempt
     FROM work_item_tickets WHERE item_id=? ORDER BY created_at, ticket_id`,
  ).all(input.itemId) as Array<{
    ticket_id: string; revision: number; step_id: string | null;
    role: string; attempt: number;
  }>;
  const tickets = ticketRows.map((row) => {
    let state = "UNKNOWN";
    try { state = String(store.getTask(row.ticket_id).state); } catch { /* stale mapping */ }
    return {
      ticketId: String(row.ticket_id),
      state,
      role: String(row.role),
      attempt: Number(row.attempt),
    };
  });
  const allSessions = store.listReviewSessions(input.itemId, input.actor, project.id);
  const sessions = allSessions
    .filter((session) => session.projectId === project.id
      && (!input.ticketId || session.ticketId === input.ticketId))
    .map((session): ReviewSessionRecord => (
      session.status === "current" && !isReviewSessionCandidateCurrent(store, config, session)
        ? { ...session, status: "stale" }
        : session
    ));
  let session: ReviewSessionRecord | null = null;
  if (input.sessionId) {
    session = sessions.find((candidate) => candidate.id === input.sessionId) ?? null;
  } else {
    session = sessions.find((candidate) => candidate.status === "current") ?? sessions[0] ?? null;
  }
  const defaultTicketId = session?.ticketId ?? tickets.at(-1)?.ticketId ?? null;
  if (!session) {
    return {
      itemId: input.itemId,
      revision: latestRevision?.revision ?? null,
      tickets,
      defaultTicketId,
      sessions,
      session: null,
      annotations: [],
      draft: null,
      description: null,
      manualOpen: null,
      audit: buildReviewAudit(store, { projectId: project.id, itemId: input.itemId, limit: 50 }),
    };
  }
  const { rows, views } = listContextAnnotations(store, config, session);
  const description = descriptionFor(store, config, session, rows);
  const draft = store.listFeedbackDrafts(input.itemId, input.actor)
    .find((candidate) => candidate.candidate === session!.candidateKey) ?? null;
  return {
    itemId: input.itemId,
    revision: latestRevision?.revision ?? null,
    tickets,
    defaultTicketId: session.ticketId,
    sessions,
    session,
    annotations: views,
    draft,
    description,
    manualOpen: description && session.status === "current" ? buildManualOpenPlan(description) : null,
    audit: buildReviewAudit(store, { projectId: project.id, itemId: input.itemId, limit: 50 }),
  };
}

export function relocateReviewAnnotation(
  store: Store,
  config: SuperAgentConfig,
  input: {
    annotationId: string;
    targetSessionId: string;
    itemId: string;
    projectId: string;
    actor: string;
    /** Re-check the mutable target workspace inside the annotation-import transaction. */
    assertTargetCurrent?: () => boolean;
  },
): { ok: true; relocation: ImportResult; noteId: string; version: number }
  | { ok: false; reason: string } {
  const row = store.db.prepare(
    "SELECT * FROM annotation_imports WHERE id=?",
  ).get(input.annotationId) as unknown as AnnotationRow | undefined;
  if (!row || row.item_id !== input.itemId || row.project_id !== input.projectId
    || row.actor !== input.actor) {
    return { ok: false, reason: "annotation_not_found" };
  }
  const target = store.getReviewSession(input.targetSessionId);
  if (!target || target.itemId !== input.itemId || target.projectId !== input.projectId
    || target.actor !== input.actor || target.ticketId !== row.ticket_id) {
    return { ok: false, reason: "review_session_scope_mismatch" };
  }
  if (target.status !== "current"
    || (input.assertTargetCurrent && !input.assertTargetCurrent())) {
    return { ok: false, reason: "review_session_stale" };
  }
  if (row.candidate === target.candidateKey) return { ok: false, reason: "annotation_current" };
  const checked = relocationFor(store, config, row, target);
  if (checked.relocation.multipleCandidates) return { ok: false, reason: "multiple_candidates" };
  if (checked.relocation.relocatedLineStart === null || checked.relocation.relocatedLineEnd === null) {
    return { ok: false, reason: checked.relocation.reason ?? "context_lost" };
  }
  const counts = annotationFileLineCounts(store, config, target, row.file);
  if (!counts.ok) return { ok: false, reason: counts.reason };
  const highest = store.db.prepare(
    "SELECT COALESCE(MAX(version), 0) AS version FROM annotation_imports WHERE note_id=?",
  ).get(row.note_id) as { version: number };
  const version = Math.max(Number(highest.version), Number(row.version)) + 1;
  const result = importAnnotationDraft(store, {
    noteId: row.note_id,
    version,
    ticketId: target.ticketId,
    candidate: target.candidateKey,
    file: row.file,
    lineRange: {
      start: checked.relocation.relocatedLineStart,
      end: checked.relocation.relocatedLineEnd,
    },
    body: row.body,
    source: row.source,
    createdAt: new Date().toISOString(),
  }, {
    actor: target.actor,
    projectId: target.projectId,
    itemId: target.itemId,
    ticketId: target.ticketId,
    reviewSessionId: target.id,
    fileLineCounts: counts.fileLineCounts,
    ...(input.assertTargetCurrent ? { assertCandidateCurrent: input.assertTargetCurrent } : {}),
  });
  if (!result.ok) return { ok: false, reason: result.reason ?? "annotation_import_failed" };
  return { ok: true, relocation: result, noteId: row.note_id, version };
}

/**
 * Normalise a draft save against imported notes. The server derives candidate, source and stale
 * state; the client can edit text, bump a version and choose inclusion, but cannot manufacture a
 * note or erase a stale marker.
 */
export function normaliseReviewDraftEntries(
  store: Store,
  config: SuperAgentConfig,
  session: ReviewSessionRecord,
  input: FeedbackDraftEntry[],
): { ok: true; entries: FeedbackDraftEntry[] } | { ok: false; reason: string } {
  if (!Array.isArray(input) || input.length > 200) return { ok: false, reason: "invalid_entry" };
  const rows = store.db.prepare(
    `SELECT * FROM annotation_imports
     WHERE item_id=? AND project_id=? AND actor=? AND ticket_id=?
     ORDER BY version DESC, created_at DESC, id DESC`,
  ).all(session.itemId, session.projectId, session.actor, session.ticketId) as unknown as AnnotationRow[];
  const authoritative = new Map<string, { row: AnnotationRow; staleReason: string | null }>();
  for (const row of rows) {
    if (authoritative.has(row.note_id)) continue;
    const current = row.review_session_id === session.id && row.candidate === session.candidateKey;
    authoritative.set(row.note_id, {
      row,
      staleReason: current ? null : relocationFor(store, config, row, session).staleReason,
    });
  }
  const seen = new Set<string>();
  const entries: FeedbackDraftEntry[] = [];
  for (const entry of input) {
    if (!entry || typeof entry.noteId !== "string" || !entry.noteId
      || !Number.isInteger(entry.version) || entry.version < 1
      || typeof entry.body !== "string" || entry.body.length > MAX_DRAFT_BODY_CHARS
      || typeof entry.source !== "string" || typeof entry.included !== "boolean") {
      return { ok: false, reason: "invalid_entry" };
    }
    if (seen.has(entry.noteId)) return { ok: false, reason: "invalid_entry" };
    seen.add(entry.noteId);
    if (SECRET.test(entry.body) || COMMAND.test(entry.body)) return { ok: false, reason: "invalid_entry" };
    const source = authoritative.get(entry.noteId);
    if (!source || source.row.source !== entry.source || entry.version < Number(source.row.version)) {
      return { ok: false, reason: "unknown_annotation" };
    }
    entries.push({
      noteId: entry.noteId,
      version: entry.version,
      body: entry.body,
      source: source.row.source,
      included: entry.included && source.staleReason === null,
      staleReason: source.staleReason,
    });
  }
  return { ok: true, entries };
}
