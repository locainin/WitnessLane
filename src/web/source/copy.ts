// Copies the displayed value and offers a manual fallback when access is denied

import { element } from "../display";
import { icon } from "../icons";

export function copyControl(label: string, value: () => string, target: HTMLElement): { host: HTMLElement; clear: () => void } {
  const wrapper = element("span"); wrapper.className = "copy-control";
  const button = element("button"); button.type = "button";
  button.setAttribute("aria-label", `Copy ${label}`);
  button.title = `Copy ${label}`;
  button.append(icon("copy"));
  const status = element("span"); status.className = "copy-feedback"; status.setAttribute("role", "status");
  const name = label[0]!.toUpperCase() + label.slice(1);
  let generation = 0;
  const clear = () => {
    generation++;
    button.replaceChildren(icon("copy"));
    status.textContent = "";
  };
  button.addEventListener("click", async () => {
    clear();
    const current = generation;
    try {
      await navigator.clipboard.writeText(value());
      if (current !== generation) return;
      button.replaceChildren(icon("check"));
      status.textContent = `${name} copied`;
    } catch {
      if (current !== generation) return;
      // Keep the visible value selectable when clipboard writes are blocked
      document.getSelection()?.selectAllChildren(target);
      button.replaceChildren(icon("copy"));
      status.textContent = `${name} selected. Use the copy shortcut.`;
    }
  });
  button.addEventListener("blur", () => { button.replaceChildren(icon("copy")); });
  wrapper.append(button, status);
  return { host: wrapper, clear };
}
