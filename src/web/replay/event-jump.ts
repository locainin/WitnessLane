// Numeric entry uses the slider's bounds and commits through the same seek path
import { bindDismissibleDetails, element } from "../display";
import { icon } from "../icons";

export function eventJump(scrub: HTMLInputElement, position: HTMLElement, seek: (value: number) => void) {
  const host = element("details");
  host.className = "event-jump";
  const trigger = element("summary");
  trigger.addEventListener("click", (event) => { if (scrub.disabled) event.preventDefault(); });
  trigger.setAttribute("role", "button");
  trigger.setAttribute("aria-label", "Go to event");
  trigger.setAttribute("aria-describedby", "cursor-position");
  trigger.title = "Go to event number";
  position.id = "cursor-position";
  trigger.append(position, icon("jump"));
  const panel = element("form");
  const number = element("input");
  number.type = "number";
  number.inputMode = "numeric";
  number.min = scrub.min;
  number.required = true;
  const label = element("label", "Event number");
  label.append(number);
  const go = element("button", "Go");
  go.className = "primary";
  const hint = element("small");
  panel.append(label, go, hint);
  host.append(trigger, panel);

  // Keep edits independent of playback until the form is submitted
  host.addEventListener("toggle", () => {
    if (!host.open) return;
    number.max = scrub.max;
    number.value = scrub.value;
    hint.textContent = `0–${scrub.max} · 0 returns to the start`;
    number.focus();
    number.select();
  });
  panel.addEventListener("submit", (event) => {
    event.preventDefault();
    seek(number.valueAsNumber);
    host.open = false;
    trigger.focus();
  });
  const popover = bindDismissibleDetails(host, trigger, panel);
  return { host, trigger, dispose: popover.dispose };
}
