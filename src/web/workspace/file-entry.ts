import { icon } from "../icons";

// The start screen uses the same readers as the individual file buttons
export function bindFileEntry(host: HTMLElement, source: ((file: File) => void) | null, recording: (file: File) => void): void {
  bindCommands(host.querySelector(".terminal-commands")!);
  const picker = host.querySelector("input")!;
  const message = host.querySelector<HTMLElement>('[role="alert"]')!;
  // The standalone viewer can replay recordings without running a local service
  if (!source) {
    picker.accept = ".json,application/json";
    host.querySelector("h2 + p")!.textContent = "Open a saved recording or run wl with a C or Rust source file in the terminal.";
    host.querySelector("button span")!.textContent = "Choose recording";
    host.querySelector(".drop-hint")!.textContent = "Or drop a .json recording here";
  }
  const open = (files: FileList): void => {
    const file = files[0];
    message.textContent = "";
    if (!file || files.length !== 1) {
      message.textContent = "Choose one file at a time.";
      return;
    }
    // Unknown extensions must never be submitted to the source inspector
    if (/\.json$/i.test(file.name)) recording(file);
    else if (!source) message.textContent = "Choose a .json recording. Run wl with a source file to record it.";
    else if (/\.(c|rs)$/i.test(file.name)) source(file);
    else message.textContent = "Choose a .c, .rs or .json file.";
  };
  const choose = host.querySelector<HTMLButtonElement>(".primary")!;
  choose.prepend(icon("folder"));
  choose.addEventListener("click", () => picker.click());
  picker.addEventListener("change", () => {
    if (picker.files?.length) open(picker.files);
    picker.value = "";
  });

  host.addEventListener("dragover", (event) => {
    if (!event.dataTransfer?.types.includes("Files")) return;
    event.preventDefault();
    event.dataTransfer.dropEffect = "copy";
    host.classList.add("dragging");
  });
  host.addEventListener("dragleave", (event) => {
    if (!(event.relatedTarget instanceof Node && host.contains(event.relatedTarget))) host.classList.remove("dragging");
  });
  host.addEventListener("drop", (event) => {
    event.preventDefault();
    host.classList.remove("dragging");
    if (event.dataTransfer) open(event.dataTransfer.files);
  });
}

// Use the displayed text for both the accessible name and clipboard contents
function bindCommands(panel: HTMLElement): void {
  panel.querySelector("summary")!.prepend(icon("terminal"));
  const feedback = panel.querySelector<HTMLElement>("[aria-live]")!;
  for (const code of panel.querySelectorAll("code")) {
    const command = code.textContent;
    const button = document.createElement("button");
    button.type = "button";
    button.title = button.ariaLabel = `Copy ${command}`;
    button.append(icon("copy"));
    button.addEventListener("click", async () => {
      try {
        await navigator.clipboard.writeText(command);
        button.replaceChildren(icon("check"));
        feedback.textContent = `Copied ${command}`;
      } catch {
        // Some offline browsers restrict clipboard writes
        document.getSelection()?.selectAllChildren(code);
        feedback.textContent = "Command selected. Use the copy shortcut.";
      }
    });
    button.addEventListener("blur", () => {
      button.replaceChildren(icon("copy"));
      feedback.textContent = "";
    });
    code.parentElement!.append(button);
  }
}
