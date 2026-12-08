// Presents native finding scenes inside the replay interaction canvas
// Keeps scene callbacks bound to the active recording and finding review state

import type { AddressSpan } from "../../core/replay/evidence-query";
import { qualifiedStaticStorage } from "../../core/race/recorded/storage";
import type { NativeFinding } from "../../core/review/check-registry";
import type { TraceEvent, ValidatedTrace } from "../../core/trace";
import type { NativeWaitCycle } from "../../core/wait/native/analysis";
import type { DetectorReports } from "../finding/detector/report";
import { mutexMisuseFindingView } from "../finding/mutex/misuse-view";
import { waitCycleFindingView } from "../finding/mutex/wait-cycle-view";
import { nativeFindingPicture } from "../finding/picture";
import type { FindingTarget } from "../finding/position";
import { raceFindingView } from "../finding/race/view";
import type { InteractionCanvas } from "../interaction/canvas";
import type { Picture } from "../interaction/picture";
import type { FindingReview } from "./finding-review";

interface FindingSceneHost {
  readonly trace: () => ValidatedTrace | null;
  readonly inWorkspace: () => boolean;
  readonly review: FindingReview;
  readonly reports: DetectorReports;
  readonly flow: InteractionCanvas;
  readonly selectEvent: (event: TraceEvent) => void;
  readonly openSiteSource: (id: string) => void;
  readonly revealSource: () => void;
  readonly followRange?: (range: AddressSpan) => void;
  readonly openFinding: (index: number, target: Extract<FindingTarget, { kind: "native" }>) => void;
}

export class FindingScenes {
  constructor(private readonly host: FindingSceneHost) {}

  presentRace(trace: ValidatedTrace, finding: NativeFinding, reopen: () => void): void {
    this.host.reports.scene.hidden = true;
    this.host.flow.finding(raceFindingView(trace, this.host.review.evidence, finding, (event) => {
      const active = this.host.review.active;
      const current = active === null ? undefined : this.host.review.targets[active];
      if (this.host.trace() !== trace || current?.kind !== "native" || current.finding.id !== finding.id
        || current.finding.checkId !== finding.checkId) return;
      this.host.flow.keepFindingWhile(() => this.host.selectEvent(event));
      this.host.revealSource();
    }, this.host.review.raceStorage ??= qualifiedStaticStorage(trace, this.host.review.evidence), this.host.followRange), reopen);
  }

  presentWaitCycle(
    trace: ValidatedTrace,
    finding: NativeFinding,
    cycle: NativeWaitCycle,
    reopen: () => void,
    onSelectEdge?: (index: number) => void,
  ): void {
    this.host.reports.scene.hidden = true;
    this.host.flow.finding(waitCycleFindingView(trace, finding, cycle, (id) => {
      if (this.host.trace() === trace) this.host.openSiteSource(id);
    }, onSelectEdge), reopen, "mutex-finding");
  }

  presentMutexMisuse(
    trace: ValidatedTrace,
    finding: NativeFinding,
    detail: Extract<NonNullable<NativeFinding["detail"]>, { readonly kind: "mutex" }>,
    reopen: () => void,
  ): void {
    this.host.reports.scene.hidden = true;
    this.host.flow.finding(mutexMisuseFindingView(trace, finding, detail, (id) => {
      if (this.host.trace() === trace) this.host.openSiteSource(id);
    }), reopen, "mutex-finding");
  }

  nativePicture(trace: ValidatedTrace, finding: NativeFinding): Picture | null {
    return nativeFindingPicture(trace, finding, (event) => {
      if (this.host.inWorkspace()) this.host.flow.keepFindingWhile(() => this.host.selectEvent(event));
      else this.host.selectEvent(event);
    });
  }

  presentMatched(
    trace: ValidatedTrace,
    matched: { readonly index: number; readonly target: Extract<FindingTarget, { kind: "native" }> },
  ): void {
    const { index, target } = matched;
    const { finding } = target;
    this.host.reports.scene.hidden = true;
    this.host.review.active = index;
    if (finding.checkId === "data-race") {
      this.presentRace(trace, finding, () => {
        if (this.host.trace() === trace) this.host.openFinding(index, target);
      });
      this.host.review.refresh();
    } else if (finding.detail?.kind === "wait-cycle") {
      this.presentWaitCycle(trace, finding, finding.detail.cycle, () => {
        if (this.host.trace() === trace) this.host.openFinding(index, target);
      });
      this.host.review.refresh();
    } else if (finding.detail?.kind === "mutex") {
      this.presentMutexMisuse(trace, finding, finding.detail, () => {
        if (this.host.trace() === trace) this.host.openFinding(index, target);
      });
      this.host.review.refresh();
    } else {
      const scene = this.nativePicture(trace, finding);
      if (scene) {
        this.host.flow.report(scene);
        this.host.review.refresh();
      }
    }
  }
}
