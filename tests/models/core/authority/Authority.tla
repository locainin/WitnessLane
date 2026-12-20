---- MODULE Authority ----
VARIABLES envelope, boundary, supervised, semantic, buildBound, launch, channelMode

Init ==
  \/ /\ envelope \in {"mismatched", "missing"}
     /\ boundary = FALSE
     /\ supervised = TRUE
     /\ semantic = "consistent"
     /\ buildBound = TRUE
     /\ launch = "full"
     /\ channelMode = "complete"
  \/ /\ envelope = "bound"
     /\ boundary = TRUE
     /\ supervised = TRUE
     /\ semantic = "consistent"
     /\ buildBound = TRUE
     /\ launch = "full"
     /\ channelMode = "complete"
  \/ /\ envelope = "bound"
     /\ boundary = FALSE
     /\ supervised \in BOOLEAN
     /\ semantic \in {"consistent", "inconsistent", "unavailable"}
     /\ buildBound \in BOOLEAN
     /\ launch \in {"full", "prelaunch", "none"}
     /\ channelMode \in {"complete", "truncated", "scope_drops"}

Next == UNCHANGED <<envelope, boundary, supervised, semantic, buildBound, launch, channelMode>>
====
