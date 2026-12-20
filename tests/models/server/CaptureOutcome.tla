---- MODULE CaptureOutcome ----
VARIABLES termination, completeness, evidenceLoss, missingProperty, checkResult, detectorFinding

Init ==
  \/ /\ termination \in {"timeout", "signaled"}
     /\ completeness = "complete"
     /\ evidenceLoss = FALSE
     /\ missingProperty = FALSE
     /\ checkResult \in {"passed", "failed_qualified"}
     /\ detectorFinding \in {"none", "qualified"}
  \/ /\ termination \in {"exited_0", "exited_1"}
     /\ completeness \in {"complete", "incomplete"}
     /\ evidenceLoss \in BOOLEAN
     /\ missingProperty \in BOOLEAN
     /\ checkResult \in {"passed", "failed_qualified", "failed_unproved", "unknown", "none"}
     /\ detectorFinding \in {"none", "qualified", "unproved"}

Next == UNCHANGED <<termination, completeness, evidenceLoss, missingProperty, checkResult, detectorFinding>>
====
