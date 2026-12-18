import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { shareReviewerPreferences } from "../src/reviewerPreferences.js";
import { ConsiliumStateStore } from "../src/server/stateStore.js";
import type { PersistedConsiliumState, ReviewerSelection } from "../src/types.js";

const single: ReviewerSelection = { provider: "codex", model: "", effort: "medium" };
const council: ReviewerSelection = { provider: "codex", model: "custom", effort: "high" };
const claude: ReviewerSelection = { provider: "claude", model: "opus", effort: "low" };
const antigravity: ReviewerSelection = { provider: "antigravity", model: "gemini", effort: "" };
const directories: string[] = [];

function createStore() {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "consilium-preferences-"));
  directories.push(directory);
  return new ConsiliumStateStore(directory);
}

afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

it.each(["single", "council"] as const)("migrates conflicting legacy choices in favor of %s", (selectionMode) => {
  const store = createStore();
  fs.writeFileSync(store.getStateFilePath(), JSON.stringify({
    selectionMode, activeReviewer: single, councilReviewers: [council, claude],
  }));
  const state = store.loadState();
  expect(state.activeReviewer).toEqual(selectionMode === "single" ? single : council);
  expect(state.councilReviewers[0]).toBe(state.activeReviewer);
  expect(state.councilReviewers[1]).toEqual(claude);
});

it("links both modes after JSON transport without changing membership", () => {
  const payload: PersistedConsiliumState = JSON.parse(JSON.stringify(createStore().loadState()));
  const state = shareReviewerPreferences(payload);
  state.activeReviewer.model = "custom";
  expect(state.councilReviewers[0]?.model).toBe("custom");
  state.selectionMode = "council";
  state.councilReviewers[0]!.effort = "high";
  expect(state.activeReviewer).toEqual(council);
  expect(state.councilReviewers).toHaveLength(2);
});

it("keeps a provider's choices across removal, restart and re-selection", async () => {
  const store = createStore();
  await store.updateState((state) => ({
    ...state, selectionMode: "council", councilReviewers: [council, claude, antigravity],
  }));
  await store.updateState((state) => ({
    ...state, selectionMode: "single", activeReviewer: antigravity, councilReviewers: [antigravity, claude],
  }));
  const restarted = new ConsiliumStateStore(path.dirname(store.getStateFilePath()));
  const loaded = restarted.loadState();
  expect(loaded.councilReviewers).toEqual([antigravity, claude]);
  const saved = loaded.reviewerPreferences.find((reviewer) => reviewer.provider === "codex");
  expect(saved).toEqual(council);
  const updated = await restarted.updateState((state) => ({ ...state, activeReviewer: saved! }));
  expect(updated.activeReviewer).toEqual(council);
  expect(updated.councilReviewers).toEqual([antigravity, claude]);
});
