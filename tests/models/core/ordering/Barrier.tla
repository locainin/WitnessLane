---- MODULE Barrier ----
VARIABLES mode, scenario, serial, fault

Init ==
  \/ /\ mode \in {"pthread", "rust"}
     /\ scenario \in {"one", "two_sequential", "two_overlapped", "two_unsealed", "reuse_after", "reuse_live"}
     /\ serial \in {"unique", "none", "duplicate"}
     /\ fault = "none"
  \/ /\ mode \in {"pthread", "rust"}
     /\ scenario \in {"one", "two_overlapped"}
     /\ serial = "unique"
     /\ fault \in {"missing_leave", "site_mismatch", "ordinal_gap", "raw_mismatch"}
  \/ /\ mode \in {"pthread", "rust"}
     /\ scenario = "three_thread_out_of_order"
     /\ serial \in {"unique", "none"}
     /\ fault = "none"

Next == UNCHANGED <<mode, scenario, serial, fault>>
====
