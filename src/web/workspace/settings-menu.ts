// Keeps the settings menu within the visible viewport
// Closes it on outside clicks and returns focus after Escape

import { bindDismissibleDetails } from "../display";

export class SettingsMenu {
  private readonly trigger: HTMLElement;
  private readonly menu: HTMLElement;
  private readonly shortcuts: { control: HTMLElement; slot: Comment }[];
  private readonly popover: ReturnType<typeof bindDismissibleDetails>;
  private compact = false;

  constructor(private readonly details: HTMLDetailsElement, shortcuts: HTMLElement[] = []) {
    this.trigger = details.querySelector<HTMLElement>(":scope > summary")!;
    this.menu = details.querySelector<HTMLElement>(":scope > .more-menu")!;
    this.shortcuts = shortcuts.map((control) => {
      const slot = document.createComment("desktop action slot");
      control.before(slot);
      return { control, slot };
    });
    this.popover = bindDismissibleDetails(details, this.trigger, { panel: this.menu, align: "right" });
    // Reposition when nested disclosures (such as Capture settings) change menu height
    details.addEventListener("toggle", () => this.popover.position(), true);
  }

  open(): void {
    this.details.open = true;
    this.popover.position();
  }

  setCompact(compact: boolean): void {
    if (this.compact === compact) return;
    const focused = document.activeElement;
    const restore = focused instanceof HTMLElement && this.shortcuts.some(({ control }) => control.contains(focused));
    this.compact = compact;
    // Move the existing controls so one action maintains one state and handler
    if (compact) this.menu.prepend(...this.shortcuts.map(({ control }) => control).filter((control) => control.isConnected));
    else for (const { control, slot } of this.shortcuts) if (control.isConnected) slot.after(control);
    if (restore) (compact && !this.details.open ? this.trigger : focused).focus({ preventScroll: true });
    this.popover.position();
  }
}
