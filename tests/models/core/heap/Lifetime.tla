---- MODULE Lifetime ----
VARIABLES outcome, replacement, pointer, reversed, partial

Init == /\ outcome = "pending"
        /\ replacement = FALSE
        /\ pointer = "original"
        /\ reversed = FALSE
        /\ partial = FALSE

Retired == outcome \in {"freed", "resized"}

Next == \/ /\ outcome = "pending"
           /\ outcome' \in {"freed", "resized", "failed"}
           /\ UNCHANGED <<replacement, pointer, reversed, partial>>
        \/ /\ Retired
           /\ replacement' = TRUE
           /\ UNCHANGED <<outcome, pointer, reversed, partial>>
        \/ /\ pointer' \in (IF replacement THEN {"replacement", "unknown"} ELSE {"unknown"})
           /\ UNCHANGED <<outcome, replacement, reversed, partial>>
        \/ /\ reversed' = TRUE
           /\ UNCHANGED <<outcome, replacement, pointer, partial>>
        \/ /\ partial' = TRUE
           /\ UNCHANGED <<outcome, replacement, pointer, reversed>>

ValidReuse == /\ replacement => Retired
              /\ (pointer = "replacement") => replacement
====
