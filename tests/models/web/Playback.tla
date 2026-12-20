---- MODULE Playback ----
EXTENDS Sequences, Naturals
VARIABLES trace, cursor, phase, loop, pauseFinding

Pos(c) == IF c = "0" THEN 0 ELSE IF c = "1" THEN 1 ELSE 2
Str(n) == IF n = 0 THEN "0" ELSE IF n = 1 THEN "1" ELSE "2"

BoundStart(l) == IF l = "range" THEN 1 ELSE 0
BoundEnd(l) == IF l = "finding" THEN 1 ELSE 2

NextLoop(l) ==
  IF l = "off" THEN "recording"
  ELSE IF l = "recording" THEN "range"
  ELSE IF l = "range" THEN "finding"
  ELSE "off"

Init ==
  /\ trace = "_"
  /\ cursor = "0"
  /\ phase = "paused"
  /\ loop = "off"
  /\ pauseFinding \in BOOLEAN

CanStep == Len(trace) < 5

Start ==
  /\ CanStep
  /\ phase /= "playing"
  /\ (loop /= "off" \/ cursor /= "2")
  /\ trace' = trace \o "s"
  /\ cursor' = IF Pos(cursor) < BoundStart(loop) \/ Pos(cursor) >= BoundEnd(loop)
               THEN Str(BoundStart(loop))
               ELSE cursor
  /\ phase' = "playing"
  /\ UNCHANGED <<loop, pauseFinding>>

Tick ==
  /\ CanStep
  /\ phase = "playing"
  /\ trace' = trace \o "t"
  /\ IF Pos(cursor) >= BoundEnd(loop)
     THEN /\ IF loop = "off"
             THEN /\ cursor' = cursor
                  /\ phase' = "ended"
             ELSE /\ cursor' = Str(BoundStart(loop))
                  /\ phase' = "playing"
     ELSE LET nextPos == Pos(cursor) + 1 IN
          /\ cursor' = Str(nextPos)
          /\ phase' = IF pauseFinding /\ nextPos = 1 THEN "paused"
                      ELSE IF nextPos >= BoundEnd(loop) /\ loop = "off" THEN "ended"
                      ELSE "playing"
  /\ UNCHANGED <<loop, pauseFinding>>

Pause ==
  /\ CanStep
  /\ phase = "playing"
  /\ trace' = trace \o "p"
  /\ phase' = "paused"
  /\ UNCHANGED <<cursor, loop, pauseFinding>>

Seek ==
  /\ CanStep
  /\ trace' = trace \o "e"
  /\ cursor' = IF cursor = "2" THEN "0" ELSE "2"
  /\ phase' = "paused"
  /\ UNCHANGED <<loop, pauseFinding>>

CycleLoop ==
  /\ CanStep
  /\ trace' = trace \o "l"
  /\ loop' = NextLoop(loop)
  /\ phase' = IF phase = "playing" THEN "paused" ELSE phase
  /\ UNCHANGED <<cursor, pauseFinding>>

ChangeSpeed ==
  /\ CanStep
  /\ phase = "playing"
  /\ trace' = trace \o "c"
  /\ UNCHANGED <<cursor, phase, loop, pauseFinding>>

Reset ==
  /\ CanStep
  /\ trace' = trace \o "z"
  /\ phase' = "paused"
  /\ loop' = "off"
  /\ UNCHANGED <<cursor, pauseFinding>>

Next ==
  \/ Start
  \/ Tick
  \/ Pause
  \/ Seek
  \/ CycleLoop
  \/ ChangeSpeed
  \/ Reset
  \/ UNCHANGED <<trace, cursor, phase, loop, pauseFinding>>
====
