// Share one full source and selection between the inspector and the expanded reader
import { element } from "../display";
import { action } from "../event-display";
import { icon } from "../icons";
import { copyControl } from "./copy";

export function createSourceReader(text: string, label: string, sync: () => void, reveal: () => void) {
  const pane = element("details");
  pane.className = "source-pane";
  const summary = element("summary", "Full source");
  const content = element("div");
  content.className = "source-content";
  const header = element("div");
  header.className = "pane-heading";
  const location = element("span");
  const source = element("pre", text);
  source.setAttribute("aria-label", label);
  const dialog = element("dialog");
  dialog.className = "source-reader";
  dialog.setAttribute("aria-label", "Source reader");

  const expandButton = (name: string) => {
    const expand = action("", () => {
      dialog.append(content);
      dialog.addEventListener("close", () => {
        pane.append(content);
        // Moving the toolbar into the dialog can detach its focused button
        expand.focus({ preventScroll: true });
        reveal();
      }, { once: true });
      dialog.showModal();
      reveal();
    });
    expand.title = name;
    expand.setAttribute("aria-label", name);
    expand.append(icon("expand"));
    return expand;
  };

  const wrap = action("Wrap lines", () => {
    wrap.setAttribute("aria-pressed", String(source.classList.toggle("wrapped")));
    reveal();
  });
  wrap.setAttribute("aria-pressed", "false");
  const close = action("Close", () => {
    if (dialog.open) dialog.close();
    else pane.open = false;
  });
  header.append(element("h2", label), location, wrap, copyControl("source", () => text, source).host,
    expandButton("Expand full source"), close);
  content.append(header, source);
  pane.append(summary, content);
  // Prepare large source highlights only when the disclosure opens
  summary.addEventListener("click", () => { if (!pane.open) sync(); });
  pane.addEventListener("toggle", reveal);
  return { source, pane, dialog, location, expand: expandButton("Expand source") };
}
