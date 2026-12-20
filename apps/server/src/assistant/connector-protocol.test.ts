import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { validateConnectorRequest, CONNECTOR_ACTIONS } from "./connector-protocol.js";

describe("connector protocol allowlist (P2-014)", () => {
  it("allows each registered action when its grant unlocks it", () => {
    const candidate = "a".repeat(40);
    assert.equal(validateConnectorRequest({ action: "query_review_copy", params: { itemId: "W-1", ticketId: "T-1" } }, ["read_review_description"]).ok, true);
    assert.equal(validateConnectorRequest({ action: "create_review_copy", params: { itemId: "W-1", ticketId: "T-1", revision: 1, candidate } }, ["open_review_copy"]).ok, true);
    assert.equal(validateConnectorRequest({ action: "open_review_window", params: { itemId: "W-1", ticketId: "T-1" } }, ["open_review_copy"]).ok, true);
    assert.equal(validateConnectorRequest({ action: "export_annotations", params: { itemId: "W-1", ticketId: "T-1", candidate } }, ["export_annotations"]).ok, true);
    assert.equal(validateConnectorRequest({ action: "submit_draft", params: { itemId: "W-1", ticketId: "T-1", candidate, draftId: "D" } }, ["submit_draft"]).ok, true);
    assert.equal(validateConnectorRequest({ action: "cleanup_copy", params: { itemId: "W-1" } }, ["cleanup_copy"]).ok, true);
  });

  it("refuses an unknown action without a subprocess", () => {
    const result = validateConnectorRequest({ action: "rm_rf_everything", params: {} }, ["open_review_copy"]);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "unknown_action");
  });

  it("refuses an action not unlocked by the grant", () => {
    const result = validateConnectorRequest({ action: "submit_draft", params: { itemId: "W-1" } }, ["read_review_description"]);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "action_not_granted");
  });

  it("refuses extra fields beyond the known parameter keys", () => {
    const result = validateConnectorRequest({ action: "query_review_copy", params: { itemId: "W-1", shell: "rm -rf" } }, ["read_review_description"]);
    assert.equal(result.ok, false);
    assert.equal(result.reason, "unexpected_param");
  });

  it("refuses an absolute path and path traversal in parameters", () => {
    assert.equal(validateConnectorRequest({ action: "query_review_copy", params: { itemId: "/etc/passwd" } }, ["read_review_description"]).reason, "absolute_path");
    assert.equal(validateConnectorRequest({ action: "query_review_copy", params: { itemId: "C:\\repo\\a" } }, ["read_review_description"]).reason, "absolute_path");
    assert.equal(validateConnectorRequest({ action: "query_review_copy", params: { itemId: "src/../secret" } }, ["read_review_description"]).reason, "path_traversal");
  });

  it("the allowlist has exactly the six registered actions", () => {
    assert.equal(CONNECTOR_ACTIONS.length, 6);
    assert.ok(CONNECTOR_ACTIONS.includes("create_review_copy"));
    assert.ok(CONNECTOR_ACTIONS.includes("cleanup_copy"));
  });
});
