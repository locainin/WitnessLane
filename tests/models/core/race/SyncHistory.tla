---- MODULE SyncHistory ----
VARIABLES kind, first, second, variant

Init ==
  \/ /\ kind = "c_rwlock"
     /\ first \in {"write", "two_reads"}
     /\ second \in {"none", "write", "two_reads", "overlap_writer"}
     /\ variant \in {"immediate", "interleaved", "missing_end", "reenter_pending", "failed_zero"}
     /\ (second = "none" => variant \in {"immediate", "missing_end", "failed_zero"})
  \/ /\ kind = "c_rwlock"
     /\ first \in {"read_unbalanced", "double_read", "foreign_unlock"}
     /\ second = "none"
     /\ variant = "immediate"
  \/ /\ kind = "rust_rwlock"
     /\ first \in {"write", "two_reads"}
     /\ second \in {"write", "two_reads"}
     /\ variant \in {"valid", "before_begin", "after_end", "wrong_owner", "reused_scope"}
  \/ /\ kind = "c_once"
     /\ first = "publish"
     /\ second = "none"
     /\ variant \in {"owner_first", "other_first", "missing_owner", "once_before_publish", "duplicate_publish", "failed_zero"}

Next == UNCHANGED <<kind, first, second, variant>>
====
