import assert from "node:assert/strict";
import {test} from "vitest";
import {
  buildEventContext,
  MISSING_TOKEN_ERROR_CODE,
  missingTokenSkipReason,
  ProjectBoardConfigurationError,
} from "../src/event-context.ts";

function pullRequestPayload(options: {head: string; base?: string; fork: boolean; author?: string}): unknown {
  const base = options.base ?? "ChainSafe/lodestar";
  return {
    repository: {full_name: base},
    pull_request: {
      number: 9732,
      user: {login: options.author ?? "contributor"},
      head: {repo: {full_name: options.head, fork: options.fork}},
      base: {repo: {full_name: base}},
    },
  };
}

test.each(["pull_request", "pull_request_review"])("missing token is tolerated for a fork %s event", (eventName) => {
  const context = buildEventContext(
    eventName,
    "reviewer",
    "ChainSafe/lodestar",
    pullRequestPayload({head: "contributor/lodestar", fork: true}),
  );

  assert.equal(missingTokenSkipReason(context), "fork_pull_request");
  assert.deepEqual(context.pullRequest, {owner: "ChainSafe", repo: "lodestar", number: 9732});
});

test("missing token is tolerated when the workflow runs in an unmanaged repository", () => {
  const context = buildEventContext("schedule", "github-actions[bot]", "external_contributor/lodestar", null);

  assert.equal(context.repositoryOwner, "external_contributor");
  assert.equal(missingTokenSkipReason(context), "unmanaged_repository");
  assert.equal(missingTokenSkipReason(context, "external_contributor"), null);
});

test("missing token is not hidden when the workflow repository is unknown", () => {
  const context = buildEventContext("schedule", "github-actions[bot]", "", null);

  assert.equal(context.repositoryOwner, null);
  assert.equal(missingTokenSkipReason(context), null);
});

test("missing token fails for a fork pull_request_target event", () => {
  const context = buildEventContext(
    "pull_request_target",
    "contributor",
    "ChainSafe/lodestar",
    pullRequestPayload({head: "contributor/lodestar", fork: true}),
  );

  assert.equal(missingTokenSkipReason(context), null);
});

test.each(["pull_request", "pull_request_review"])(
  "missing token fails for a same-repository %s event even when the repository is a fork",
  (eventName) => {
    const context = buildEventContext(
      eventName,
      "reviewer",
      "ChainSafe/lodestar",
      pullRequestPayload({head: "ChainSafe/lodestar", fork: true}),
    );

    assert.equal(missingTokenSkipReason(context), null);
  },
);

test.each(["pull_request", "pull_request_target", "pull_request_review"])(
  "missing token is tolerated for a Dependabot %s event",
  (eventName) => {
    const context = buildEventContext(
      eventName,
      "dependabot[bot]",
      "ChainSafe/lodestar",
      pullRequestPayload({head: "ChainSafe/lodestar", fork: false, author: "dependabot[bot]"}),
    );

    assert.equal(missingTokenSkipReason(context), "dependabot_event");
  },
);

test("Dependabot PR author alone does not hide a missing token", () => {
  const context = buildEventContext(
    "pull_request",
    "maintainer",
    "ChainSafe/lodestar",
    pullRequestPayload({head: "ChainSafe/lodestar", fork: false, author: "dependabot[bot]"}),
  );

  assert.equal(missingTokenSkipReason(context), null);
});

test("missing token configuration errors carry a stable code and context", () => {
  const context = buildEventContext("schedule", "github-actions[bot]", "ChainSafe/lodestar", null);
  const error = new ProjectBoardConfigurationError(context);

  assert.equal(missingTokenSkipReason(context), null);
  assert.equal(error.code, MISSING_TOKEN_ERROR_CODE);
  assert.deepEqual(error.metadata, {eventName: "schedule", repository: "ChainSafe/lodestar"});
  assert.match(error.message, /PROJECT_BOARD_CONFIG_TOKEN_MISSING/);
  assert.match(error.message, /"eventName":"schedule"/);
});
