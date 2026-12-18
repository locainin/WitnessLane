---- MODULE Deadlock ----
VARIABLES history, left, right, changedWord, resumed

Init == /\ history \in BOOLEAN
        /\ left = "idle"
        /\ right = "idle"
        /\ changedWord = FALSE
        /\ resumed = FALSE

Request(old, new) == \/ /\ old = "idle" /\ new \in {"blocking", "try"}
                     \/ /\ old = "try" /\ new = "failed"

Next == \/ /\ Request(left, left')
           /\ UNCHANGED <<history, right, changedWord, resumed>>
        \/ /\ Request(right, right')
           /\ UNCHANGED <<history, left, changedWord, resumed>>
        \/ /\ changedWord' = TRUE
           /\ UNCHANGED <<history, left, right, resumed>>
        \/ /\ resumed' = TRUE
           /\ UNCHANGED <<history, left, right, changedWord>>
====
