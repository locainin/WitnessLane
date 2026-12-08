// Presents the identity and capture details of the current recording
// Replaces archive access and labels when a new recording opens

import type { NativeRecordingBundle } from "../../core/recording/native";
import type { ReplayState } from "../../core/replay";
import type { ValidatedTrace } from "../../core/trace";
import { captureMetadata } from "../capture/metadata";
import { RawArchiveView } from "../capture/raw-archive-view";
import { bindDismissibleDetails, boundedText, element } from "../display";
import { RecordingIdentity } from "./identity";

export class ReplayMetadata {
  readonly host = element("details");
  private readonly description = element("p", "Open a recording to browse its recorded events.");
  private readonly identity = new RecordingIdentity();
  private readonly targetInputs = element("p");
  private readonly captureInfo = element("p");
  private readonly archive = new RawArchiveView();
  private readonly popover: ReturnType<typeof bindDismissibleDetails>;
  private name = "";
  private provenance: "imported" | "captured" = "imported";

  constructor() {
    this.host.className = "recording-metadata";
    const details = element("div");
    details.className = "recording-description";
    this.targetInputs.className = "recorded-target-env";
    this.captureInfo.className = "recorded-capture-info";
    details.append(this.description, this.identity.host, this.targetInputs, this.captureInfo, this.archive.host);
    const summary = element("summary", "Recording details");
    this.host.append(summary, details);
    this.popover = bindDismissibleDetails(this.host, summary, { panel: details, align: "right" });
  }

  open(trace: ValidatedTrace, name: string, provenance: "imported" | "captured",
    evidence: NativeRecordingBundle | undefined, hasCompanion: boolean): void {
    this.host.open = false;
    this.name = name;
    this.provenance = provenance;
    this.targetInputs.textContent = evidence?.targetEnv === undefined ? "Target environment inputs unavailable."
      : evidence.targetEnv.length === 0 ? "No explicit target environment inputs."
      : ["Recorded target environment", ...evidence.targetEnv.map(([key, value]) => `${key}=${value}`)].join("\n");
    this.captureInfo.textContent = captureMetadata(evidence?.captureOptions, evidence?.captureResources, hasCompanion);
    // Opening a new archive also retires any pending reads from the old one
    this.archive.open(trace.bundle.runId, provenance, evidence?.captureResources?.archive);
    this.identity.set(trace.bundle.runId);
  }

  render(state: ReplayState): void {
    const bundle = state.trace.bundle;
    const provenance = this.provenance === "captured" ? "Supervised capture here"
      : bundle.origin === "native-recording" ? "Native recording claim (imported)" : "Test fixture";
    const exitCode = bundle.supervisor.code === null ? "" : ` ${bundle.supervisor.code}`;
    const supervisor = this.provenance === "captured" ? "supervisor outcome" : "imported supervisor claim";
    this.description.textContent = `${boundedText(this.name, 100)} · ${provenance} · retained prefix ${state.completeness} · ${supervisor}: ${bundle.supervisor.termination}${exitCode} · Coverage: ${boundedText(bundle.coverage.notes, 180)}`;
  }

  dispose(): void { this.popover.dispose(); this.archive.dispose(); }
}
