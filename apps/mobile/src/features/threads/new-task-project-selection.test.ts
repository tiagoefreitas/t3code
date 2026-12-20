import { EnvironmentId, ProjectId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { type HomeProjectScope } from "../home/homeThreadList";
import {
  filterProjectScopes,
  getProjectScopeSelectionTarget,
  isSameRepository,
  newTaskDestination,
  newTaskListEnvironmentId,
  resolveDraftProjectSelection,
  resolveEnvironmentProjectMatch,
  resolveLatestCreatedThreadProject,
  resolveNewTaskScratchOption,
} from "./new-task-project-selection";

function makeProject(
  id: string,
  environmentId = "environment",
  options: {
    readonly title?: string;
    readonly workspaceRoot?: string;
    readonly repositoryKey?: string;
  } = {},
): EnvironmentProject {
  return {
    environmentId: EnvironmentId.make(environmentId),
    id: ProjectId.make(id),
    title: options.title ?? id,
    workspaceRoot: options.workspaceRoot ?? `/work/${id}`,
    repositoryIdentity: options.repositoryKey
      ? {
          canonicalKey: options.repositoryKey,
          locator: {
            source: "git-remote",
            remoteName: "origin",
            remoteUrl: `https://${options.repositoryKey}.git`,
          },
        }
      : null,
    defaultModelSelection: null,
    scripts: [],
    createdAt: "2026-07-01T00:00:00.000Z",
    updatedAt: "2026-07-01T00:00:00.000Z",
  };
}

function makeScope(projects: ReadonlyArray<EnvironmentProject>): HomeProjectScope {
  return {
    key: "github.com/t3tools/t3code",
    title: "T3 Code",
    representative: projects[0]!,
    projects,
    projectRefs: projects.map((project) => ({
      environmentId: project.environmentId,
      projectId: project.id,
    })),
    pinned: false,
    archived: false,
  };
}

describe("getProjectScopeSelectionTarget", () => {
  it("prefers a connected copy of a project that spans environments", () => {
    const mac = makeProject("t3code", "mac");
    const server = makeProject("t3code", "server");
    const target = (connected: ReadonlyArray<string>, preferred: string | null = null) =>
      getProjectScopeSelectionTarget(
        makeScope([mac, server]),
        preferred === null ? null : EnvironmentId.make(preferred),
        new Set(connected.map((id) => EnvironmentId.make(id))),
      );
    expect(target(["server"])).toBe(server);
    expect(target(["server"], "mac")).toBe(server);
    expect(target(["mac", "server"], "server")).toBe(server);
    expect(target(["mac", "server"])).toBe(mac);
    // With nothing connected, the usual order still applies.
    expect(target([], "server")).toBe(server);
    expect(target([])).toBe(mac);
  });
});

describe("filterProjectScopes", () => {
  it("finds a project typed without its accents", () => {
    const composed = makeScope([makeProject("cv", "environment", { title: "Résumé" })]);
    const decomposed = makeScope([
      makeProject("cv", "environment", { title: "Re\u0301sume\u0301" }),
    ]);
    expect(filterProjectScopes([composed], "resume")).toEqual([composed]);
    expect(filterProjectScopes([decomposed], "résumé")).toEqual([decomposed]);
  });
});

describe("newTaskListEnvironmentId", () => {
  it("reads a disabled or removed host's filter as all environments, like the thread list", () => {
    const disabled = EnvironmentId.make("disabled");
    const enabled = EnvironmentId.make("enabled");
    const environments = [
      { environmentId: disabled, isEnabled: false },
      { environmentId: enabled, isEnabled: true },
    ];

    expect(newTaskListEnvironmentId(disabled, environments)).toBeNull();
    expect(newTaskListEnvironmentId(EnvironmentId.make("removed"), environments)).toBeNull();
    expect(newTaskListEnvironmentId(enabled, environments)).toBe(enabled);
  });
});

describe("resolveEnvironmentProjectMatch", () => {
  it("follows the same repository onto the target machine", () => {
    const selected = makeProject("t3code", "mac", { repositoryKey: "github.com/t3tools/t3code" });
    const target = [
      makeProject("other", "server", { repositoryKey: "github.com/t3tools/other" }),
      makeProject("t3code-clone", "server", { repositoryKey: "github.com/t3tools/t3code" }),
    ];
    expect(resolveEnvironmentProjectMatch(target, selected)).toBe(target[1]);
    expect(isSameRepository(target[1]!, selected)).toBe(true);
  });
});

describe("resolveDraftProjectSelection", () => {
  const projects = [makeProject("t3code"), makeProject("t3code-2")];
  const draft = { incomingShareId: undefined, pickerClosed: false };

  it("selects the only logical project for shared content", () => {
    expect(
      resolveDraftProjectSelection(null, projects, [makeScope(projects)], {
        ...draft,
        incomingShareId: "share",
      }),
    ).toEqual({ kind: "select", project: projects[0] });
  });

  it("dismisses the draft when the first picker closes without a choice", () => {
    expect(
      resolveDraftProjectSelection(null, projects, [makeScope(projects)], {
        ...draft,
        pickerClosed: true,
      }),
    ).toEqual({ kind: "dismiss" });
  });

  it("keeps the draft when the picker closes after a choice", () => {
    expect(
      resolveDraftProjectSelection("environment:t3code-2", projects, [makeScope(projects)], {
        ...draft,
        pickerClosed: true,
      }),
    ).toEqual({ kind: "preserve" });
  });
});

describe("newTaskDestination", () => {
  const picker = { draft: { requestId: "request" } };

  function destination(options: {
    readonly useLastProject: boolean | undefined;
    readonly projects: ReadonlyArray<EnvironmentProject>;
    readonly listEnvironmentId?: EnvironmentId | null;
    readonly current?: EnvironmentProject;
    readonly filtered?: EnvironmentProject;
    readonly latestThread?: EnvironmentProject;
    readonly last?: { readonly environmentId: string; readonly projectId: string };
  }) {
    return newTaskDestination({
      projects: options.projects,
      requestId: "request",
      useLastProject: options.useLastProject,
      listEnvironmentId: options.listEnvironmentId,
      currentProject: options.current && {
        environmentId: options.current.environmentId,
        projectId: options.current.id,
      },
      filteredProject: options.filtered && {
        environmentId: options.filtered.environmentId,
        projectId: options.filtered.id,
      },
      latestThreadProject: options.latestThread && {
        environmentId: options.latestThread.environmentId,
        projectId: options.latestThread.id,
      },
      lastProject: options.last,
    });
  }

  it("prefers the filtered project, then latest created thread project ahead of viewed and remembered ones", () => {
    const projects = [
      makeProject("remembered"),
      makeProject("current", "other-environment"),
      makeProject("latest-created", "third-environment"),
    ];
    expect(
      destination({
        useLastProject: true,
        projects,
        current: projects[1],
        filtered: projects[0],
        latestThread: projects[2],
        last: { environmentId: "environment", projectId: "remembered" },
      }),
    ).toEqual({
      draft: { requestId: "request", environmentId: "environment", projectId: "remembered" },
    });
    expect(
      destination({
        useLastProject: true,
        projects,
        current: projects[1],
        latestThread: projects[2],
        last: { environmentId: "environment", projectId: "remembered" },
      }),
    ).toEqual({
      draft: {
        requestId: "request",
        environmentId: "third-environment",
        projectId: "latest-created",
      },
    });
  });

  it("stays inside the filtered environment instead of jumping to a thread or last project on another host", () => {
    const macProject = makeProject("mac-proj", "mac");
    const serverProject = makeProject("server-proj", "server");
    expect(
      destination({
        useLastProject: true,
        projects: [macProject, serverProject],
        listEnvironmentId: EnvironmentId.make("server"),
        current: macProject,
        latestThread: serverProject,
        last: { environmentId: "mac", projectId: "mac-proj" },
      }),
    ).toEqual({
      draft: { requestId: "request", environmentId: "server", projectId: "server-proj" },
    });
  });

  it("starts in the remembered project of its own environment when there is no current or latest thread one", () => {
    const projects = [makeProject("chosen"), makeProject("chosen", "other-environment")];
    expect(
      destination({
        useLastProject: true,
        projects,
        last: { environmentId: "other-environment", projectId: "chosen" },
      }),
    ).toEqual({
      draft: { requestId: "request", environmentId: "other-environment", projectId: "chosen" },
    });
  });

  it("always opens the picker when the preference is off", () => {
    const only = makeProject("only");
    expect(
      destination({
        useLastProject: false,
        projects: [only],
        current: only,
        filtered: only,
        latestThread: only,
        last: { environmentId: "environment", projectId: "only" },
      }),
    ).toEqual(picker);
  });
});

describe("resolveLatestCreatedThreadProject", () => {
  it("picks the latest created thread's project on the filtered environment or globally when unfiltered", () => {
    const macOld = makeProject("mac-old", "mac");
    const macNew = makeProject("mac-new", "mac");
    const serverOld = makeProject("server-old", "server");
    const serverNew = makeProject("server-new", "server");
    const projects = [macOld, macNew, serverOld, serverNew];
    const threads = [
      { environmentId: "mac", projectId: "mac-old", createdAt: "2026-12-18T10:00:00.000Z" },
      { environmentId: "server", projectId: "server-old", createdAt: "2026-12-18T12:00:00.000Z" },
      { environmentId: "server", projectId: "server-new", createdAt: "2026-12-19T14:00:00.000Z" },
      { environmentId: "mac", projectId: "mac-new", createdAt: "2026-12-20T09:00:00.000Z" },
      // Subagent and deleted threads must not override user-created threads.
      {
        environmentId: "server",
        projectId: "server-old",
        createdAt: "2026-12-20T15:00:00.000Z",
        lineage: { relationshipToParent: "subagent" },
      },
      {
        environmentId: "mac",
        projectId: "mac-old",
        createdAt: "2026-12-20T16:00:00.000Z",
        deletedAt: "2026-12-20T16:01:00.000Z",
      },
    ];

    expect(
      resolveLatestCreatedThreadProject({
        projects,
        threads,
        environmentId: "server",
      }),
    ).toBe(serverNew);

    expect(
      resolveLatestCreatedThreadProject({
        projects,
        threads,
        environmentId: null,
      }),
    ).toBe(macNew);
  });

  it("falls back to the most recently updated project in the filtered environment when it has no threads", () => {
    const older = {
      ...makeProject("older", "server"),
      updatedAt: "2026-12-01T00:00:00.000Z",
    };
    const newer = {
      ...makeProject("newer", "server"),
      updatedAt: "2026-12-19T00:00:00.000Z",
    };
    const otherHost = makeProject("mac-proj", "mac");
    expect(
      resolveLatestCreatedThreadProject({
        projects: [older, newer, otherHost],
        threads: [
          { environmentId: "mac", projectId: "mac-proj", createdAt: "2026-12-20T12:00:00.000Z" },
        ],
        environmentId: "server",
      }),
    ).toBe(newer);
  });
});

describe("resolveNewTaskScratchOption", () => {
  const environmentId = EnvironmentId.make("environment");
  const otherId = EnvironmentId.make("other");

  it("keeps the selected environment when every offering environment is connected", () => {
    expect(
      resolveNewTaskScratchOption({
        environments: [
          { environmentId: otherId, connectionState: "connected" },
          { environmentId, connectionState: "connected" },
        ],
        serverConfigs: new Map([
          [environmentId, { scratchWorkspaceRoot: "/scratch" }],
          [otherId, { scratchWorkspaceRoot: "/other-scratch" }],
        ]),
        selectedEnvironmentId: environmentId,
      }),
    ).toEqual({ environmentId, ready: true });
  });
});
