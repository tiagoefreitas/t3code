import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it } from "vite-plus/test";
import { isVoiceThreadVisible, useVoiceThreadOwnership } from "./useVoiceThreadOwnership";

const target = { environmentId: "environment", threadId: "thread-a" };
const thread = { name: "Thread", params: target };
const files = { name: "ThreadFiles" };
const fullscreen = { name: "ThreadInspectorFullscreen", params: target };

it.each([
  ["thread", { ...target, threadId: "thread-b" }],
  ["environment", { ...target, environmentId: "another" }],
])("detects a changed %s behind overlays and in fullscreen", (_, params) => {
  expect(isVoiceThreadVisible([thread, files], target)).toBe(true);
  expect(isVoiceThreadVisible([{ ...thread, params }, files], target)).toBe(false);
  expect(isVoiceThreadVisible([thread, { ...fullscreen, params }], target)).toBe(false);
});
it("does not keep recording on navigating home or opening a draft", () => {
  expect(isVoiceThreadVisible([{ name: "Home" }], target)).toBe(false);
  expect(isVoiceThreadVisible([thread, { name: "Thread", params: { draft: {} } }], target)).toBe(
    false,
  );
});

function setup() {
  const flags = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const previous = flags.IS_REACT_ACT_ENVIRONMENT;
  flags.IS_REACT_ACT_ENVIRONMENT = true;
  const root = createRoot(document.createElement("div"));
  let active: typeof target | null = target;
  let stops = 0;
  const controller = {
    isActiveFor: (t: typeof target) =>
      active?.environmentId === t.environmentId && active?.threadId === t.threadId,
    stop: () => {
      active = null;
      stops++;
    },
  };
  function Screen({
    name,
    visible,
    ownsRoute = true,
  }: {
    name: string;
    visible: boolean;
    ownsRoute?: boolean;
  }) {
    useVoiceThreadOwnership(controller, target, name, visible, ownsRoute);
    return null;
  }
  return {
    render(overlay?: string, visible = true, ownsRoute = true) {
      act(() =>
        root.render(
          <>
            <Screen name="Thread" visible={visible} ownsRoute={ownsRoute} />
            {overlay ? <Screen name={overlay} visible={visible} ownsRoute={ownsRoute} /> : null}
          </>,
        ),
      );
    },
    replaceCall() {
      active = { ...target, threadId: "another" };
    },
    close() {
      act(() => root.render(null));
    },
    get stops() {
      return stops;
    },
    [Symbol.dispose]() {
      act(() => root.unmount());
      if (previous === undefined) delete flags.IS_REACT_ACT_ENVIRONMENT;
      else flags.IS_REACT_ACT_ENVIRONMENT = previous;
    },
  };
}

it("keeps the call when Files closes and ends it when the owning thread unmounts", () => {
  using view = setup();
  view.render(files.name);
  view.render();
  expect(view.stops).toBe(0);
  view.close();
  expect(view.stops).toBe(1);
});

it("ends the call when the fullscreen owner closes over a mounted thread", () => {
  using view = setup();
  view.render(fullscreen.name);
  view.render();
  expect(view.stops).toBe(1);
});

it("stops a hidden thread even while its component is still mounted", () => {
  using view = setup();
  view.render();
  view.render(undefined, false);
  expect(view.stops).toBe(1);
});

it("leaves a replacement call alone when its predecessor unmounts", () => {
  using view = setup();
  view.render();
  view.replaceCall();
  view.close();
  expect(view.stops).toBe(0);
});

it("keeps a call alive while a draft promotes onto the thread route", () => {
  using view = setup();
  view.render(undefined, false, false);
  expect(view.stops).toBe(0);
  view.render(undefined, true, true);
  expect(view.stops).toBe(0);
  view.close();
  expect(view.stops).toBe(1);
});
