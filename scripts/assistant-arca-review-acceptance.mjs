// P2-018: Windows/Linux review closed-loop acceptance (03-ATOMIC-TASKS.md P2-018).
// Runs the isolated Pi loop on built modules and, when an isolated Arca v1.4.215
// runtime + review worktree are present, captures real CLI/window/note evidence.
// No production Pi, no real project repo, no auto-merge/publish; an Arca "done" is never a delivery.
// Usage:
//   node scripts/assistant-arca-review-acceptance.mjs
// Optional isolated-runtime overrides:
//   ARCA_CLI_EXE, ORCA_USER_DATA_PATH, ARCA_WORKTREE, ARCA_COPIED_NOTE, ARCA_EVIDENCE_DIR
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const ROOT = join(import.meta.dirname, "..");
const TEMP_ROOT = process.env.TEMP ?? tmpdir();
const realPath = (value) => {
  if (!value) return null;
  try {
    return realpathSync.native(value);
  } catch {
    return resolve(value);
  }
};
const EVIDENCE_DIR = process.env.ARCA_EVIDENCE_DIR
  ?? join(ROOT, "verification", "reports", "evidence", "assistant-home");
const ARCA_CLI = realPath(process.env.ARCA_CLI_EXE
  ?? join(TEMP_ROOT, "Arca-v1.4.215-runtime", "resources", "bin", "orca.exe"));
const ARCA_PROFILE = realPath(process.env.ORCA_USER_DATA_PATH
  ?? join(TEMP_ROOT, "pi-arca-e2e-profile"));
const DEFAULT_REVIEW_WORKTREE = join(TEMP_ROOT, "pi-arca-real-e2e", "copy", "review");
const ARCA_WORKTREE_RAW = process.env.ARCA_WORKTREE
  ?? (existsSync(DEFAULT_REVIEW_WORKTREE) ? DEFAULT_REVIEW_WORKTREE : null);
const ARCA_WORKTREE = ARCA_WORKTREE_RAW ? realPath(ARCA_WORKTREE_RAW) : null;
const DEFAULT_COPIED_NOTE = join(EVIDENCE_DIR, "p2-018-real-arca-copied-note.txt");
const ARCA_COPIED_NOTE = process.env.ARCA_COPIED_NOTE
  ?? (existsSync(DEFAULT_COPIED_NOTE) ? DEFAULT_COPIED_NOTE : null);
const EXPECTED = {
  version: "1.4.215",
  commandCount: 440,
  baseCommit: "e2693fc673d993dceecbd6325327bd529df5b860",
  finalHead: "d1bb6bf5719c63d3907fede7997345e4df83d3cf",
  finalTree: "5f5bcea95a7d1f82e307376d42ad572b822c7646",
  file: "src/b.txt",
  line: 2,
  body: "P2-018 acceptance: clarify the added line.",
  copiedNoteSha256: "91dfa6cba03a6282eba840c4d720ffdee194609c09a3cafba9e855a8d46daf19",
};

mkdirSync(EVIDENCE_DIR, { recursive: true });
const { Store } = await import(pathToFileURL(join(ROOT, "apps/server/dist/store/store.js")).href);
const { createReviewCopy, cleanupReviewCopy } = await import(pathToFileURL(join(ROOT, "apps/server/dist/assistant/review-copy.js")).href);
const { committedReviewDiff, uncommittedReviewDiff } = await import(pathToFileURL(join(ROOT, "apps/server/dist/assistant/review-diff.js")).href);
const { importAnnotationDraft } = await import(pathToFileURL(join(ROOT, "apps/server/dist/assistant/annotation-import.js")).href);
const { checkAnnotationAnchor } = await import(pathToFileURL(join(ROOT, "apps/server/dist/assistant/annotation-relocate.js")).href);
const { submitFeedback } = await import(pathToFileURL(join(ROOT, "apps/server/dist/assistant/feedback-submit.js")).href);
const { buildSyncStatus } = await import(pathToFileURL(join(ROOT, "apps/server/dist/assistant/offline-sync.js")).href);
const { buildManualOpenPlan } = await import(pathToFileURL(join(ROOT, "apps/server/dist/assistant/review-manual-open.js")).href);
const {
  issueReviewGrant,
  pairConnector,
  revokeReviewGrant,
  validateReviewGrant,
} = await import(pathToFileURL(join(ROOT, "apps/server/dist/assistant/connector-pairing.js")).href);
const { parseArcaClipboardNotes, arcaClipboardNoteId } = await import(
  pathToFileURL(join(ROOT, "packages/contracts/dist/annotation-clipboard.js")).href
);

const results = [];
const record = (name, verdict, detail) => {
  results.push({ name, verdict, detail });
  console.log(`${verdict} ${name}: ${detail}`);
};
const writeJson = (name, value) => {
  writeFileSync(join(EVIDENCE_DIR, name), `${JSON.stringify(value, null, 2)}\n`, "utf8");
};
const samePath = (left, right) => {
  const a = realPath(left) ?? "";
  const b = realPath(right) ?? "";
  if (!a || !b) return false;
  return process.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
};
const cliTarget = ARCA_CLI.toLowerCase().endsWith(".js") ? process.execPath : ARCA_CLI;
const cliArgs = (args) => ARCA_CLI.toLowerCase().endsWith(".js") ? [ARCA_CLI, ...args] : args;
const invoke = (args, options = {}) => {
  try {
    const stdout = execFileSync(cliTarget, cliArgs(args), {
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      windowsHide: true,
      ...options,
    });
    return { status: 0, stdout, stderr: "" };
  } catch (error) {
    if (!options.allowNonZero) throw error;
    return {
      status: typeof error.status === "number" ? error.status : -1,
      stdout: String(error.stdout ?? ""),
      stderr: String(error.stderr ?? ""),
    };
  }
};
const parseJson = (raw) => JSON.parse(raw.trim());
const git = (cwd, args) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();

function createFeedbackFixture(dir) {
  const store = new Store(join(dir, "control.db"));
  const ticket = store.receiveEvent({
    id: randomUUID(),
    sourceKind: "local_panel",
    sourceInstanceId: "demo",
    receivedAt: new Date().toISOString(),
    actor: { id: "Administrator", displayName: "Administrator" },
    requestText: "Implement a small testable feature",
    metadata: {},
  });
  const reg = store.registerWorkItem({
    projectId: "demo",
    originKind: "manual",
    originKey: `e2e-${randomUUID()}`,
    title: "t",
    goal: "g",
    acceptance: [],
    ownerActor: "Administrator",
  });
  const itemId = reg.item.id;
  const revision = store.latestWorkItemRevision(itemId).revision;
  store.db.prepare("UPDATE work_item_tickets SET item_id=?, revision=?, role='standalone' WHERE ticket_id=?")
    .run(itemId, revision, ticket.id);
  const thread = store.getThreadByTicket(ticket.id);
  const subExisting = store.db.prepare("SELECT 1 FROM subscriptions WHERE thread_id=? AND ticket_id=?")
    .get(thread.id, ticket.id);
  if (!subExisting) {
    store.db.prepare("INSERT INTO subscriptions(id, thread_id, ticket_id, active, created_at) VALUES (?, ?, ?, 1, ?)")
      .run(`SUB-${ticket.id}`, thread.id, ticket.id, new Date().toISOString());
  }
  return { store, ticketId: ticket.id, itemId, revision };
}

// ---- 1. Real Arca v1.4.215 capability boundary.
let versionReady = false;
let commandSurfaceReady = false;
if (!existsSync(ARCA_CLI)) {
  record("arca-cli-version", "NOT_RUN", `Arca CLI unavailable at ${ARCA_CLI}`);
  record("arca-cli-command-surface", "NOT_RUN", "requires Arca CLI");
  record("arca-source-line-note-cli-boundary", "NOT_RUN", "requires Arca CLI");
} else {
  try {
    const version = invoke(["--version"]).stdout.trim();
    versionReady = version === EXPECTED.version;
    record("arca-cli-version", versionReady ? "PASS" : "FAIL", `version=${version}`);
  } catch (error) {
    record("arca-cli-version", "FAIL", `probe failed: ${error.message.slice(0, 160)}`);
  }

  if (versionReady) {
    try {
      const raw = invoke(["agent-context", "--json"]).stdout;
      writeFileSync(join(EVIDENCE_DIR, "p2-018-real-arca-agent-context.json"), raw, "utf8");
      const schema = parseJson(raw);
      const commands = Array.isArray(schema.commands) ? schema.commands : [];
      const commandNames = commands.map((entry) => String(entry.command));
      const commandSet = new Set(commandNames);
      const required = ["status", "file diff", "file open", "reference list", "tab annotations", "docs comment"];
      const missing = required.filter((command) => !commandSet.has(command));
      const countOk = schema.schemaVersion === 1
        && Number(schema.commandCount) === EXPECTED.commandCount
        && commandNames.length === EXPECTED.commandCount
        && commandSet.size === EXPECTED.commandCount;
      commandSurfaceReady = countOk && missing.length === 0;
      record(
        "arca-cli-command-surface",
        commandSurfaceReady ? "PASS" : "FAIL",
        `schema=${schema.schemaVersion} declared=${schema.commandCount} actual=${commandNames.length} unique=${commandSet.size} missing=${missing.join(",") || "none"}`,
      );

      const sourceLineCommands = commands
        .filter((entry) => /(?:source|diff).*(?:annotat|comment|note)|(?:annotat|comment|note).*(?:source|diff)/i
          .test(`${entry.command} ${entry.summary ?? ""}`))
        .map((entry) => entry.command);
      const annotationCommands = commands
        .filter((entry) => /annotat|comment|note/i.test(entry.command))
        .map((entry) => ({ command: entry.command, summary: entry.summary }));
      const knownCommandsAreNotSourceDiff = annotationCommands.every((entry) =>
        entry.command === "tab annotations" || / comment(?: |$)/.test(entry.command));
      writeJson("p2-018-real-arca-annotation-command-boundary.json", {
        sourceLineCommands,
        annotationCommands,
      });
      record(
        "arca-source-line-note-cli-boundary",
        sourceLineCommands.length === 0 && knownCommandsAreNotSourceDiff ? "PASS" : "FAIL",
        "source-line-note-cli=0; tab annotations=browser tabs; docs/jira/linear comment=document or issue comments",
      );
    } catch (error) {
      record("arca-cli-command-surface", "FAIL", `agent-context failed: ${error.message.slice(0, 160)}`);
      record("arca-source-line-note-cli-boundary", "NOT_RUN", "agent-context did not complete");
    }
  } else {
    record("arca-cli-command-surface", "NOT_RUN", "requires Arca CLI version 1.4.215");
    record("arca-source-line-note-cli-boundary", "NOT_RUN", "requires Arca CLI version 1.4.215");
  }
}

// ---- 2. Real isolated Arca runtime, window, diff tab and UI-created line note.
let realNoteVerified = false;
let parsedClipboardNote = null;
if (!commandSurfaceReady) {
  record("arca-desktop-window", "NOT_RUN", "requires verified Arca CLI");
  record("arca-real-candidate", "NOT_RUN", "requires verified Arca CLI");
  record("arca-real-worktree-note", "NOT_RUN", "requires verified Arca CLI");
  record("arca-browser-tab-annotations-boundary", "NOT_RUN", "requires verified Arca CLI");
  record("arca-file-diff", "NOT_RUN", "requires verified Arca CLI");
  record("arca-file-open-line", "NOT_RUN", "requires verified Arca CLI");
} else if (!existsSync(ARCA_PROFILE) || !ARCA_WORKTREE || !existsSync(ARCA_WORKTREE)) {
  record("arca-desktop-window", "NOT_RUN", `isolated profile/worktree unavailable: profile=${existsSync(ARCA_PROFILE)} worktree=${Boolean(ARCA_WORKTREE && existsSync(ARCA_WORKTREE))}`);
  record("arca-real-candidate", "NOT_RUN", "requires isolated real Arca review worktree");
  record("arca-real-worktree-note", "NOT_RUN", "requires running isolated Arca runtime");
  record("arca-browser-tab-annotations-boundary", "NOT_RUN", "requires running isolated Arca runtime");
  record("arca-file-diff", "NOT_RUN", "requires running isolated Arca runtime");
  record("arca-file-open-line", "NOT_RUN", "requires running isolated Arca runtime");
} else {
  const cliEnv = { ...process.env, ORCA_USER_DATA_PATH: ARCA_PROFILE };
  try {
    const status = parseJson(invoke(["status", "--json"], { env: cliEnv }).stdout);
    const sanitizedStatus = {
      ok: status.ok,
      app: status.result?.app,
      runtime: {
        state: status.result?.runtime?.state,
        reachable: status.result?.runtime?.reachable,
        connectionState: status.result?.runtime?.connectionState,
        runtimeId: status.result?.runtime?.runtimeId,
        appVersion: status.result?.runtime?.appVersion,
      },
      graph: status.result?.graph,
    };
    writeJson("p2-018-real-arca-status.json", sanitizedStatus);
    const desktopReady = status.ok === true
      && status.result?.app?.running === true
      && status.result?.app?.desktopWindowStatus === "available"
      && status.result?.runtime?.state === "ready"
      && status.result?.runtime?.reachable === true
      && status.result?.runtime?.appVersion === EXPECTED.version
      && Boolean(status.result?.runtime?.runtimeId);
    record(
      "arca-desktop-window",
      desktopReady ? "PASS" : "FAIL",
      `running=${status.result?.app?.running} window=${status.result?.app?.desktopWindowStatus} runtime=${status.result?.runtime?.state} version=${status.result?.runtime?.appVersion}`,
    );
    if (!desktopReady) throw new Error("isolated Arca runtime is not ready");

    const head = git(ARCA_WORKTREE, ["rev-parse", "HEAD"]);
    const tree = git(ARCA_WORKTREE, ["rev-parse", "HEAD^{tree}"]);
    const fileBody = git(ARCA_WORKTREE, ["show", `HEAD:${EXPECTED.file}`]);
    const lines = fileBody.split(/\r?\n/);
    if (lines.at(-1) === "") lines.pop();
    const candidateOk = head === EXPECTED.finalHead
      && tree === EXPECTED.finalTree
      && lines.length === 2
      && lines[1] === "review note target";
    if (!candidateOk) {
      writeJson("p2-018-real-arca-candidate.json", { head, tree, lines });
    }
    record(
      "arca-real-candidate",
      candidateOk ? "PASS" : "FAIL",
      `head=${head.slice(0, 12)} tree=${tree.slice(0, 12)} lines=${lines.length}`,
    );
    if (!candidateOk) throw new Error("real review candidate does not match the frozen evidence");

    const reference = parseJson(invoke([
      "reference", "list", "--worktree", `path:${ARCA_WORKTREE}`, "--json",
    ], { env: cliEnv }).stdout);
    const worktree = reference.result?.worktree;
    const identityKey = worktree?.identity?.key;
    const selector = identityKey ? `identity:${identityKey}` : null;
    const realComment = (worktree?.diffComments ?? []).find((comment) =>
      comment.filePath === EXPECTED.file
      && comment.lineNumber === EXPECTED.line
      && comment.body === EXPECTED.body
      && comment.source === "diff");
    writeJson("p2-018-real-arca-worktree-note.json", {
      ok: reference.ok,
      worktree: {
        id: worktree?.id,
        identity: worktree?.identity,
        path: worktree?.path,
        head: worktree?.head,
      },
      diffComments: worktree?.diffComments,
    });
    realNoteVerified = reference.ok === true
      && Boolean(selector)
      && worktree?.head === EXPECTED.finalHead
      && samePath(String(worktree?.path ?? ""), ARCA_WORKTREE)
      && Boolean(realComment);
    record(
      "arca-real-worktree-note",
      realNoteVerified ? "PASS" : "FAIL",
      `selector=${selector ?? "missing"} file=${realComment?.filePath ?? "missing"} line=${realComment?.lineNumber ?? "missing"} persisted=true`,
    );
    if (!realNoteVerified) throw new Error("real Arca diff comment was not returned by the runtime");

    const tabRun = invoke([
      "tab", "annotations", "--worktree", selector, "--json",
    ], { env: cliEnv, allowNonZero: true });
    let tabJson = null;
    try {
      tabJson = parseJson(tabRun.stdout);
    } catch {
      // The exit code and stderr remain available for the boundary verdict.
    }
    const browserOnlyOutcome = tabRun.status === 0 && tabJson?.ok === true
      || tabRun.status !== 0 && tabJson?.ok === false && tabJson?.error?.code === "browser_no_tab";
    writeJson("p2-018-real-arca-tab-annotations.json", {
      exitCode: tabRun.status,
      response: tabJson,
      interpretation: "tab annotations is browser-tab-only and is never counted as source diff annotation support",
    });
    record(
      "arca-browser-tab-annotations-boundary",
      browserOnlyOutcome ? "PASS" : "FAIL",
      `exit=${tabRun.status} code=${tabJson?.error?.code ?? "ok"} semantics=browser-tab-only`,
    );

    const diffRun = invoke([
      "file", "diff", EXPECTED.file, "--worktree", selector, "--json",
    ], { env: cliEnv });
    const diffJson = parseJson(diffRun.stdout);
    writeJson("p2-018-real-arca-file-diff.json", diffJson);
    record(
      "arca-file-diff",
      diffJson.ok === true && diffJson.result?.opened === true && diffJson.result?.relativePath === EXPECTED.file ? "PASS" : "FAIL",
      `ok=${diffJson.ok} opened=${diffJson.result?.opened} file=${diffJson.result?.relativePath}`,
    );

    const openRun = invoke([
      "file", "open", EXPECTED.file, "--line", String(EXPECTED.line),
      "--worktree", selector, "--focus", "--json",
    ], { env: cliEnv });
    const openJson = parseJson(openRun.stdout);
    writeJson("p2-018-real-arca-file-open-line.json", openJson);
    record(
      "arca-file-open-line",
      openJson.ok === true && openJson.result?.opened === true && openJson.result?.relativePath === EXPECTED.file ? "PASS" : "FAIL",
      `ok=${openJson.ok} opened=${openJson.result?.opened} line=${EXPECTED.line} focus=true`,
    );
  } catch (error) {
    writeJson("p2-018-real-arca-probe-error.json", {
      message: String(error?.message ?? error),
      status: typeof error?.status === "number" ? error.status : null,
      stderr: String(error?.stderr ?? "").slice(0, 4000),
      stdout: String(error?.stdout ?? "").slice(0, 4000),
    });
    if (!results.some((result) => result.name === "arca-desktop-window")) {
      record("arca-desktop-window", "FAIL", error.message.slice(0, 160));
    }
    for (const name of [
      "arca-real-candidate",
      "arca-real-worktree-note",
      "arca-browser-tab-annotations-boundary",
      "arca-file-diff",
      "arca-file-open-line",
    ]) {
      if (!results.some((result) => result.name === name)) {
        record(name, "NOT_RUN", "isolated Arca runtime probe did not reach this check");
      }
    }
  }
}

// ---- 3. Parse the real "Copy all notes" text and replay it into Pi exactly once.
if (!ARCA_COPIED_NOTE || !existsSync(ARCA_COPIED_NOTE)) {
  record("arca-copied-note-parse", "NOT_RUN", "real copied-note evidence unavailable");
  record("arca-real-note-import", "NOT_RUN", "real copied-note evidence unavailable");
} else {
  try {
    const copiedBytes = readFileSync(ARCA_COPIED_NOTE);
    const raw = copiedBytes.toString("utf8");
    const copiedDigest = createHash("sha256").update(copiedBytes).digest("hex");
    const notes = parseArcaClipboardNotes(raw);
    parsedClipboardNote = notes.length === 1 ? notes[0] : null;
    const parseOk = Boolean(parsedClipboardNote)
      && parsedClipboardNote.file === EXPECTED.file
      && parsedClipboardNote.lineRange.start === EXPECTED.line
      && parsedClipboardNote.lineRange.end === EXPECTED.line
      && parsedClipboardNote.body === EXPECTED.body
      && copiedDigest === EXPECTED.copiedNoteSha256;
    record(
      "arca-copied-note-parse",
      parseOk ? "PASS" : "FAIL",
      `notes=${notes.length} file=${parsedClipboardNote?.file ?? "missing"} line=${parsedClipboardNote?.lineRange?.start ?? "missing"} sha256=${copiedDigest.slice(0, 12)} stableId=${parsedClipboardNote ? arcaClipboardNoteId(parsedClipboardNote).slice(0, 27) : "missing"}`,
    );
  } catch (error) {
    record("arca-copied-note-parse", "FAIL", error.message.slice(0, 160));
  }

  if (!parsedClipboardNote || !realNoteVerified) {
    record("arca-real-note-import", "NOT_RUN", "requires a parsed copied note cross-checked against the live Arca runtime");
  } else {
    const dir = mkdtempSync(join(tmpdir(), "pi-p2-real-note-"));
    let fixture;
    try {
      fixture = createFeedbackFixture(dir);
      const review = fixture.store.registerReviewSession({
        itemId: fixture.itemId,
        ticketId: fixture.ticketId,
        projectId: "demo",
        actor: "Administrator",
        hostId: "host-1",
        workspaceId: "ws-1",
        baseCommit: EXPECTED.baseCommit,
        finalHead: EXPECTED.finalHead,
        finalTree: EXPECTED.finalTree,
        candidateKind: "committed",
      });
      const draft = {
        noteId: arcaClipboardNoteId(parsedClipboardNote),
        version: 1,
        ticketId: fixture.ticketId,
        candidate: EXPECTED.finalHead,
        file: parsedClipboardNote.file,
        lineRange: parsedClipboardNote.lineRange,
        body: parsedClipboardNote.body,
        source: "arca-manual",
        createdAt: new Date().toISOString(),
      };
      const importContext = {
        actor: "Administrator",
        projectId: "demo",
        itemId: fixture.itemId,
        ticketId: fixture.ticketId,
        reviewSessionId: review.session.id,
        fileLineCounts: { [EXPECTED.file]: 2 },
      };
      const first = importAnnotationDraft(fixture.store, draft, importContext);
      const second = importAnnotationDraft(fixture.store, draft, importContext);
      const row = fixture.store.db.prepare(
        "SELECT COUNT(*) AS count FROM annotation_imports WHERE note_id=? AND candidate=?",
      ).get(draft.noteId, draft.candidate);
      const rowCount = Number(row?.count ?? 0);
      record(
        "arca-real-note-import",
        first.ok && !first.duplicate && second.ok && second.duplicate && first.id === second.id && rowCount === 1 ? "PASS" : "FAIL",
        `first=${first.reason ?? "ok"} replayDuplicate=${second.duplicate} rows=${rowCount}`,
      );
    } catch (error) {
      record("arca-real-note-import", "FAIL", error.message.slice(0, 160));
    } finally {
      fixture?.store.close();
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
  }
}

// ---- 4. Pi-side closed loop on a real git repo + built modules.
{
  const dir = mkdtempSync(join(tmpdir(), "pi-p2-e2e-"));
  const repo = join(dir, "repo");
  mkdirSync(join(repo, "src"), { recursive: true });
  writeFileSync(join(repo, "src", "a.txt"), "line2\nline3\n");
  const gitInRepo = (args) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
  gitInRepo(["init"]);
  gitInRepo(["config", "user.name", "T"]);
  gitInRepo(["config", "user.email", "t@localhost"]);
  gitInRepo(["add", "src"]);
  gitInRepo(["commit", "-m", "base"]);
  const baseCommit = gitInRepo(["rev-parse", "HEAD"]).trim();
  writeFileSync(join(repo, "src", "b.txt"), "added\n");
  gitInRepo(["add", "src"]);
  gitInRepo(["commit", "-m", "add b"]);
  const finalHead = gitInRepo(["rev-parse", "HEAD"]).trim();
  const finalTree = gitInRepo(["rev-parse", "HEAD^{tree}"]).trim();

  const fixture = createFeedbackFixture(dir);
  const { store, ticketId, itemId, revision } = fixture;
  const initialTicketState = store.getTask(ticketId).state;
  const review = store.registerReviewSession({
    itemId,
    ticketId,
    projectId: "demo",
    actor: "Administrator",
    hostId: "host-1",
    workspaceId: "ws-1",
    baseCommit,
    finalHead,
    finalTree,
    candidateKind: "committed",
  });

  // 4a. Open the isolated review copy: commit/tree match.
  const copy = createReviewCopy({ sourcePath: repo, finalHead, finalTree, tempRoot: join(dir, "copy") });
  record(
    "review-copy",
    copy.ok && copy.commit === finalHead && copy.tree === finalTree ? "PASS" : "FAIL",
    `ok=${copy.ok} commit=${copy.commit === finalHead}`,
  );

  // 4b. Full diff of the committed candidate matches git diff-tree.
  const diff = committedReviewDiff(copy.reviewPath, baseCommit, finalHead, finalTree);
  const independent = gitInRepo(["diff-tree", "-r", "--name-only", baseCommit, finalHead])
    .trim().split("\n").filter(Boolean).sort();
  record(
    "committed-diff",
    diff.complete && JSON.stringify(diff.files.map((file) => file.path).sort()) === JSON.stringify(independent) ? "PASS" : "FAIL",
    `files=${diff.files.length} independent=${independent.length}`,
  );

  // 4c. An uncommitted candidate includes staged, unstaged and untracked files.
  const copyGit = (args) => execFileSync("git", args, { cwd: copy.reviewPath, encoding: "utf8" });
  writeFileSync(join(copy.reviewPath, "src", "a.txt"), "staged\n");
  copyGit(["add", "src/a.txt"]);
  writeFileSync(join(copy.reviewPath, "src", "a.txt"), "unstaged\n");
  writeFileSync(join(copy.reviewPath, "src", "c.txt"), "untracked\n");
  const uncommitted = uncommittedReviewDiff(copy.reviewPath, copy.tree);
  const uncommittedPaths = uncommitted.files.map((file) => file.path).sort();
  record(
    "uncommitted-diff",
    uncommitted.complete && JSON.stringify(uncommittedPaths) === JSON.stringify(["src/a.txt", "src/c.txt"]) ? "PASS" : "FAIL",
    `files=${uncommittedPaths.join(",")}`,
  );

  // 4d. Import a line annotation.
  const importCtx = {
    actor: "Administrator",
    projectId: "demo",
    itemId,
    ticketId,
    reviewSessionId: review.session.id,
    fileLineCounts: { "src/a.txt": 2 },
  };
  const imported = importAnnotationDraft(store, {
    noteId: "N-1",
    version: 1,
    ticketId,
    candidate: finalHead,
    file: "src/a.txt",
    lineRange: { start: 1, end: 2 },
    body: "line2\nline3",
    source: "arca-manual",
    createdAt: new Date().toISOString(),
  }, importCtx);
  record("annotation-import", imported.ok ? "PASS" : "FAIL", `ok=${imported.ok}`);

  // 4e. User confirmation: zero inputs before, exactly one after.
  const inputsBefore = store.listInputs({ ticketId }).length;
  const feedbackInput = {
    projectId: "demo",
    itemId,
    revision,
    ticketId,
    reviewSessionId: review.session.id,
    candidate: finalHead,
    actor: "Administrator",
    entries: [{
      noteId: "N-1",
      version: 1,
      body: "line2\nline3",
      source: "arca-manual",
      included: true,
      staleReason: null,
    }],
  };
  const submitted = submitFeedback(store, feedbackInput);
  const replayed = submitFeedback(store, feedbackInput);
  const inputsAfter = store.listInputs({ ticketId }).length;
  record(
    "feedback-one-input",
    submitted.ok && replayed.ok && replayed.duplicate && inputsAfter === inputsBefore + 1 ? "PASS" : "FAIL",
    `before=${inputsBefore} after=${inputsAfter} ok=${submitted.ok} reason=${submitted.reason} replayDuplicate=${replayed.duplicate} replayReason=${replayed.reason}`,
  );

  // 4f. A newer candidate makes the old review session stale, and the old session cannot submit.
  writeFileSync(join(repo, "src", "a.txt"), "head\nline2\nline3\n");
  gitInRepo(["add", "src/a.txt"]);
  gitInRepo(["commit", "-m", "move annotated lines"]);
  const nextHead = gitInRepo(["rev-parse", "HEAD"]).trim();
  const nextTree = gitInRepo(["rev-parse", "HEAD^{tree}"]).trim();
  const nextReview = store.registerReviewSession({
    itemId,
    ticketId,
    projectId: "demo",
    actor: "Administrator",
    hostId: "host-1",
    workspaceId: "ws-1",
    baseCommit,
    finalHead: nextHead,
    finalTree: nextTree,
    candidateKind: "committed",
  });
  const oldReview = store.getReviewSession(review.session.id);
  const relocated = checkAnnotationAnchor({
    file: "src/a.txt",
    lineStart: 1,
    lineEnd: 2,
    body: "line2\nline3",
    originalContent: "line2\nline3",
    newContent: "head\nline2\nline3\n",
  });
  const staleSubmit = submitFeedback(store, feedbackInput);
  record(
    "annotation-expire",
    oldReview?.status === "stale"
      && nextReview.session.status === "current"
      && relocated.state === "stale"
      && relocated.relocatedLineStart === 2
      && !staleSubmit.ok
      && staleSubmit.reason === "review_session_stale" ? "PASS" : "FAIL",
    `old=${oldReview?.status} next=${nextReview.session.status} state=${relocated.state} relocated=${relocated.relocatedLineStart} staleSubmit=${staleSubmit.reason}`,
  );

  // 4g. Offline degradation: drafts kept, evidence page reachable.
  const offline = buildSyncStatus({
    online: false,
    unsyncedNoteIds: ["N-1"],
    lastSyncedAt: null,
    unresolvedTempDir: null,
  });
  record(
    "offline-degradation",
    offline.state === "offline" && offline.unsyncedNoteIds.length === 1 ? "PASS" : "FAIL",
    `state=${offline.state}`,
  );

  // 4h. Manual-open fallback when the connector is offline.
  const plan = buildManualOpenPlan({
    projectId: "demo",
    itemId,
    ticketId: "T-1",
    hostId: "host-1",
    workspaceId: "ws 中文",
    baseCommit,
    finalHead,
    finalTree,
    candidateKind: "committed",
    files: [{ path: "src/a.txt" }],
  });
  record(
    "manual-open-fallback",
    plan.steps.length >= 3 && plan.directoryReference.includes("ws") ? "PASS" : "FAIL",
    `steps=${plan.steps.length}`,
  );

  // 4i. Revoking the short-lived connector grant immediately falls back to the same Pi manual path.
  const pair = pairConnector(store, { hostId: "host-1", label: "isolated-p2-018" });
  const grant = issueReviewGrant(store, {
    pairId: pair.pairId,
    projectId: "demo",
    itemId,
    ticketId,
    revision,
    hostId: "host-1",
    actions: ["read_review_description"],
    ttlMs: 60_000,
  });
  const grantRequest = {
    projectId: "demo",
    itemId,
    ticketId,
    revision,
    hostId: "host-1",
    action: "read_review_description",
  };
  const grantBeforeRevoke = validateReviewGrant(store, grant.token, grantRequest);
  const revoked = revokeReviewGrant(store, grant.grantId);
  const grantAfterRevoke = validateReviewGrant(store, grant.token, grantRequest);
  const revokedFallback = buildManualOpenPlan({
    projectId: "demo",
    itemId,
    ticketId,
    hostId: "host-1",
    workspaceId: "ws-1",
    baseCommit,
    finalHead,
    finalTree,
    candidateKind: "committed",
    files: [{ path: "src/a.txt" }],
  });
  record(
    "revocation-falls-back-to-pi",
    grantBeforeRevoke.ok && revoked && !grantAfterRevoke.ok && grantAfterRevoke.reason === "revoked"
      && revokedFallback.steps.length >= 3 ? "PASS" : "FAIL",
    `before=${grantBeforeRevoke.ok} revoked=${revoked} replay=${grantAfterRevoke.reason} manualSteps=${revokedFallback.steps.length}`,
  );

  // 4j. Review confirmation does not make the Ticket DELIVERED.
  const finalTicketState = store.getTask(ticketId).state;
  record(
    "arca-done-not-delivered",
    finalTicketState === initialTicketState && finalTicketState !== "DELIVERED" ? "PASS" : "FAIL",
    `before=${initialTicketState} after=${finalTicketState}`,
  );

  cleanupReviewCopy(copy, join(dir, "copy"));
  store.close();
  rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

// ---- 5. Linux platform.
if (process.platform === "linux") {
  record("linux-platform", "NOT_RUN", "Linux host has no isolated desktop Arca runtime in this acceptance run");
} else {
  record("linux-platform", "NOT_RUN", "current host is not Linux; no WSL/Docker/VM distribution and CI requires a forbidden push");
}

const passed = results.filter((result) => result.verdict === "PASS").length;
const failed = results.filter((result) => result.verdict === "FAIL").length;
const notRun = results.filter((result) => result.verdict === "NOT_RUN").length;
writeJson("p2-018-real-windows-result.json", {
  generatedAt: new Date().toISOString(),
  platform: process.platform,
  summary: { passed, failed, notRun },
  results,
});
console.log(`\n${passed} PASS / ${failed} FAIL / ${notRun} NOT_RUN`);
process.exit(failed === 0 ? 0 : 1);
