import { EnvironmentId, ProjectId, ProviderInstanceId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";
import { voiceThreadLaunchInput } from "./launch.ts";

const draft = {
  environmentId: EnvironmentId.make("mac"),
  projectId: ProjectId.make("project"),
  threadId: ThreadId.make("draft"),
  title: "New thread",
  modelSelection: { instanceId: ProviderInstanceId.make("pi-secondary"), model: "custom/model" },
  runtimeMode: "approval-required" as const,
};

describe("starting a voice conversation on a draft", () => {
  it.each(["mobile", "web"] as const)("creates one empty thread from %s", (source) => {
    const launch = voiceThreadLaunchInput(draft, source);
    expect(launch).not.toHaveProperty("initialMessage");
    expect(launch).not.toHaveProperty("reuseExistingThread");
    expect(launch).not.toHaveProperty("environmentId");
    expect(launch).toMatchObject({
      creationSource: source,
      threadId: draft.threadId,
      projectId: draft.projectId,
      modelSelection: draft.modelSelection,
      runtimeMode: draft.runtimeMode,
      workspaceStrategy: { type: "root" },
    });
    expect(voiceThreadLaunchInput(draft, source).commandId).toBe(launch.commandId);
    expect(
      voiceThreadLaunchInput({ ...draft, threadId: ThreadId.make("another") }, source).commandId,
    ).not.toBe(launch.commandId);
  });

  it("uses the chosen worktree or creates one from the selected repositories", () => {
    const input = {
      ...draft,
      envMode: "worktree" as const,
      branch: "origin/topic",
      startFromOrigin: true,
      worktreeRepositories: ["project/api", "project/ui"],
    };
    expect(voiceThreadLaunchInput(input, "mobile").workspaceStrategy).toEqual({
      type: "worktree",
      baseRef: "origin/topic",
      startFromOrigin: true,
      repositories: [{ path: "project/api" }, { path: "project/ui" }],
    });
    expect(
      voiceThreadLaunchInput({ ...input, worktreePath: "/checkout" }, "web").workspaceStrategy,
    ).toEqual({ type: "existing_worktree", branch: "origin/topic", worktreePath: "/checkout" });
  });
});
