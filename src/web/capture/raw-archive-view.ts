// Browses retained raw event archives in bounded pages
// Supports session archives and user-selected local files
// Keeps the raw audit view separate from replay

import type { CaptureResources } from "../../core/capture/options";
import { exportRawArchive, hasSession, rawArchivePageBytes, readRawArchivePage } from "../api";
import { element } from "../display";
import { action } from "../event-display";

type SavePicker = (options: { suggestedName: string }) => Promise<{ createWritable(): Promise<WritableStream<Uint8Array>> }>;
const savePicker = (window as Window & { showSaveFilePicker?: SavePicker }).showSaveFilePicker;

export class RawArchiveView {
  readonly host = element("details");
  private readonly status = element("p");
  private readonly identity = element("p");
  private readonly content = element("pre");
  private readonly first = action("First page", () => { void this.load(0); });
  private readonly previous = action("Previous page", () => { void this.load(Math.max(0, this.offset - rawArchivePageBytes)); });
  private readonly next = action("Next page", () => { void this.load(this.nextOffset); });
  private readonly last = action("Last page", () => {
    const size = this.archive?.bytes ?? 0;
    void this.load(size === 0 ? 0 : Math.floor((size - 1) / rawArchivePageBytes) * rawArchivePageBytes);
  });
  private readonly file = element("input");
  private readonly choose = action("Choose raw archive file", () => this.file.click());
  private readonly useSession = action("Use session archive", () => {
    this.selectedFile = null;
    this.file.value = "";
    this.useSession.hidden = true;
    this.identity.textContent = "";
    void this.load(0);
  });
  private readonly exportFile = action("Export raw events", () => { void this.export(); });
  private archive: NonNullable<CaptureResources["archive"]> | null = null;
  private selectedFile: File | null = null;
  private sessionArchive = false;
  private runId = "";
  private offset = 0;
  private nextOffset = 0;
  private abort: AbortController | null = null;
  private exportAbort: AbortController | null = null;
  private revision = 0;
  private archiveRevision = 0;
  private loaded = false;

  constructor() {
    this.host.className = "raw-archive-view";
    this.host.hidden = true;
    this.status.setAttribute("aria-live", "polite");
    this.content.setAttribute("aria-label", "Raw event archive page");
    this.file.type = "file";
    this.file.hidden = true;
    this.file.setAttribute("aria-label", "Raw archive file");
    this.file.addEventListener("change", () => this.selectFile());
    this.host.append(element("summary", "Browse retained raw events"),
      element("p", "Pages use byte offsets and can split a recorded event or UTF-8 character. Replay uses the recording preview."),
      this.choose, this.useSession, this.exportFile, this.file, this.identity,
      this.first, this.previous, this.next, this.last, this.status, this.content);
    this.disableNavigation();
    this.host.addEventListener("toggle", () => {
      if (this.host.open && !this.loaded && this.archive && this.sessionArchive) void this.load(0);
    });
  }

  open(runId: string, origin: "captured" | "imported", archive?: CaptureResources["archive"]): void {
    this.dispose();
    this.host.open = false;
    this.runId = runId;
    this.archive = archive ?? null;
    this.selectedFile = null;
    this.file.value = "";
    this.sessionArchive = origin === "captured" && hasSession && !!archive;
    this.useSession.hidden = true;
    this.exportFile.hidden = !this.sessionArchive || !savePicker;
    this.exportFile.disabled = false;
    this.offset = this.nextOffset = 0;
    this.loaded = false;
    this.identity.textContent = "";
    this.status.textContent = this.sessionArchive ? "" : "Choose the separately saved raw archive to browse it.";
    this.content.textContent = "";
    this.disableNavigation();
    this.host.hidden = this.archive === null;
  }

  dispose(): void {
    this.revision++;
    this.archiveRevision++;
    this.abort?.abort();
    this.abort = null;
    this.exportAbort?.abort();
    this.exportAbort = null;
  }

  private disableNavigation(): void {
    this.first.disabled = this.previous.disabled = this.next.disabled = this.last.disabled = true;
  }

  private selectFile(): void {
    const selected = this.file.files?.[0];
    if (!selected || !this.archive) return;
    this.dispose();
    this.exportFile.disabled = false;
    this.loaded = false;
    this.content.textContent = "";
    this.disableNavigation();
    if (selected.size !== this.archive.bytes) {
      this.selectedFile = null;
      this.file.value = "";
      this.identity.textContent = "";
      this.status.textContent = "The selected file does not match the recorded size.";
      this.useSession.hidden = !this.sessionArchive;
      return;
    }
    this.selectedFile = selected;
    this.identity.textContent = "File size matches. Its digest has not been verified against the recording.";
    this.useSession.hidden = !this.sessionArchive;
    void this.load(0);
  }

  private async export(): Promise<void> {
    const archive = this.archive;
    if (!archive || !this.sessionArchive || !savePicker) return;
    const revision = this.archiveRevision;
    this.exportFile.disabled = true;
    try {
      const file = await savePicker.call(window, { suggestedName: "witnesslane-events.ndjson" });
      if (revision !== this.archiveRevision) return;
      const destination = await file.createWritable();
      if (revision !== this.archiveRevision) {
        await destination.abort();
        return;
      }
      const abort = new AbortController();
      this.exportAbort = abort;
      this.status.textContent = "Exporting raw events…";
      await exportRawArchive(this.runId, archive.bytes, destination, abort.signal);
      if (revision === this.archiveRevision) this.status.textContent = "Raw events saved. The file digest has not been verified by the browser.";
    } catch (error) {
      if (revision !== this.archiveRevision) return;
      this.status.textContent = error instanceof Error && error.name === "AbortError" ? "Raw event export canceled. Destination cleanup may still be finishing."
        : error instanceof Error ? `Raw event export failed: ${error.message}` : "Raw event export failed.";
    } finally {
      if (revision === this.archiveRevision) {
        this.exportAbort = null;
        this.exportFile.disabled = false;
      }
    }
  }

  private async load(offset: number): Promise<void> {
    const archive = this.archive;
    if (!archive) return;
    const selected = this.selectedFile;
    if (!selected && !this.sessionArchive) {
      this.status.textContent = "Choose the separately saved raw archive to browse it.";
      return;
    }
    this.abort?.abort();
    const abort = new AbortController();
    this.abort = abort;
    const revision = ++this.revision;
    this.disableNavigation();
    this.status.textContent = "Loading archive page…";
    try {
      const end = Math.min(archive.bytes, offset + rawArchivePageBytes);
      const page = selected
        ? { bytes: new Uint8Array(await selected.slice(offset, end).arrayBuffer()), nextOffset: end }
        : await readRawArchivePage(this.runId, offset, archive, abort.signal);
      if (page.bytes.byteLength !== end - offset) throw new Error("The archive changed while reading its page.");
      if (revision !== this.revision) return;
      this.offset = offset;
      this.nextOffset = page.nextOffset;
      this.loaded = true;
      this.content.textContent = new TextDecoder("utf-8").decode(page.bytes);
      this.status.textContent = `Bytes ${offset}–${page.nextOffset} of ${archive.bytes}${archive.truncated ? " · archive truncated" : ""}`;
      this.first.disabled = this.previous.disabled = offset === 0;
      this.next.disabled = this.last.disabled = page.nextOffset >= archive.bytes;
    } catch (error) {
      if (revision !== this.revision) return;
      this.status.textContent = error instanceof Error ? `Archive page unavailable: ${error.message}` : "Archive page unavailable.";
      this.first.disabled = this.previous.disabled = this.offset === 0;
      this.next.disabled = this.last.disabled = this.loaded ? this.nextOffset >= archive.bytes : archive.bytes <= 0;
    } finally {
      if (revision === this.revision) this.abort = null;
    }
  }
}
