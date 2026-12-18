---- MODULE Evidence ----
VARIABLES beforeA, beforeB, memory, synchronization, storage, threads, atomics, barrier

Init == /\ beforeA \in BOOLEAN /\ beforeB \in BOOLEAN
        /\ memory = TRUE /\ synchronization = TRUE /\ storage = TRUE
        /\ threads = TRUE /\ atomics = TRUE /\ barrier = TRUE

Next == /\ UNCHANGED <<beforeA, beforeB>>
        /\ memory' \in {memory, FALSE}
        /\ synchronization' \in {synchronization, FALSE}
        /\ storage' \in {storage, FALSE}
        /\ threads' \in {threads, FALSE}
        /\ atomics' \in {atomics, FALSE}
        /\ barrier' \in {barrier, FALSE}
====
