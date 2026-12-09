import { ReplayInspector, type InspectorSnapshot, type InspectorView } from "../../../src/web/replay/inspector";

// Exercises the inspector in a browser without rebuilding the app


declare global {
  interface Window {
    inspectorHarness: {
      show: (view: InspectorView) => void;
      reset: () => void;
      view: () => InspectorView;
      save: () => void;
      restore: () => void;
      addSecond: () => void;
    };
  }
}

const inspector = new ReplayInspector();
let snapshot: InspectorSnapshot | null = null;
inspector.host.id = "inspector-under-test";
for (const [name, panel] of [["selected", inspector.selected], ["review", inspector.review]] as const) {
  const action = document.createElement("button");
  action.textContent = `${name} action`;
  const content = document.createElement("div");
  content.style.height = "900px";
  panel.append(action, content);
}
document.querySelector("#mount")!.append(inspector.host);

window.inspectorHarness = {
  show: (view) => inspector.show(view),
  reset: () => inspector.reset(),
  view: () => inspector.view,
  save: () => { snapshot = inspector.snapshot(); },
  restore: () => { if (snapshot) inspector.restore(snapshot); },
  addSecond: () => document.querySelector("#mount")!.append(new ReplayInspector().host),
};
