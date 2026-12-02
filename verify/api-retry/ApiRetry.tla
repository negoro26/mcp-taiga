---- MODULE ApiRetry ----
EXTENDS Naturals

CONSTANTS Requests, MaxThrottle, MaxRevokes, ClearOnlyOwnToken

VARIABLES minValid, revokes, tok, next, pc, used, resp, sends, logins, sleeps, throttle, final, result, discardedFresh

vars == <<minValid, revokes, tok, next, pc, used, resp, sends, logins, sleeps, throttle, final, result, discardedFresh>>

Init ==
  /\ minValid = 1
  /\ revokes = 0
  /\ tok = 1
  /\ next = 1
  /\ pc = [r \in Requests |-> "get"]
  /\ used = [r \in Requests |-> 0]
  /\ resp = [r \in Requests |-> "none"]
  /\ sends = [r \in Requests |-> 0]
  /\ logins = [r \in Requests |-> 0]
  /\ sleeps = [r \in Requests |-> 0]
  /\ throttle = [r \in Requests |-> MaxThrottle]
  /\ final = [r \in Requests |-> FALSE]
  /\ result = [r \in Requests |-> "pending"]
  /\ discardedFresh = FALSE

Finish(r, outcome) ==
  /\ result' = [result EXCEPT ![r] = outcome]
  /\ pc' = [pc EXCEPT ![r] = "done"]

Get(r) ==
  /\ pc[r] = "get"
  /\ IF tok /= 0
       THEN /\ used' = [used EXCEPT ![r] = tok]
            /\ pc' = [pc EXCEPT ![r] = "send"]
            /\ UNCHANGED logins
       ELSE /\ pc' = [pc EXCEPT ![r] = "login"]
            /\ logins' = [logins EXCEPT ![r] = @ + 1]
            /\ UNCHANGED used
  /\ UNCHANGED <<minValid, revokes, tok, next, resp, sends, sleeps, throttle, final, result, discardedFresh>>

Login(r) ==
  /\ pc[r] = "login"
  /\ next' = next + 1
  /\ tok' = next + 1
  /\ used' = [used EXCEPT ![r] = next + 1]
  /\ pc' = [pc EXCEPT ![r] = "send"]
  /\ UNCHANGED <<minValid, revokes, resp, sends, logins, sleeps, throttle, final, result, discardedFresh>>

Send(r) ==
  /\ pc[r] = "send"
  /\ sends' = [sends EXCEPT ![r] = @ + 1]
  /\ \E answer \in (IF used[r] < minValid THEN {"401"} ELSE {"200", "429short", "429long", "500"}) :
       resp' = [resp EXCEPT ![r] = answer]
  /\ pc' = [pc EXCEPT ![r] = "recv"]
  /\ UNCHANGED <<minValid, revokes, tok, next, used, logins, sleeps, throttle, final, result, discardedFresh>>

Retries401(r) == IF ClearOnlyOwnToken THEN ~final[r] ELSE (tok /= 0 /\ ~final[r])

TokenAfter401(r) == IF ClearOnlyOwnToken /\ tok /= used[r] THEN tok ELSE 0

Recv(r) ==
  /\ pc[r] = "recv"
  /\ \/ /\ resp[r] = "200"
        /\ Finish(r, "ok")
        /\ UNCHANGED <<minValid, revokes, tok, next, used, resp, sends, logins, sleeps, throttle, final, discardedFresh>>
     \/ /\ resp[r] = "401"
        /\ IF Retries401(r)
             THEN /\ discardedFresh' = (discardedFresh \/ (tok /= 0 /\ tok /= used[r] /\ TokenAfter401(r) = 0))
                  /\ tok' = TokenAfter401(r)
                  /\ final' = [final EXCEPT ![r] = TRUE]
                  /\ pc' = [pc EXCEPT ![r] = "get"]
                  /\ UNCHANGED result
             ELSE /\ Finish(r, "fail401")
                  /\ UNCHANGED <<tok, final, discardedFresh>>
        /\ UNCHANGED <<minValid, revokes, next, used, resp, sends, logins, sleeps, throttle>>
     \/ /\ resp[r] = "429short"
        /\ IF ~final[r] /\ throttle[r] > 0
             THEN /\ throttle' = [throttle EXCEPT ![r] = @ - 1]
                  /\ sleeps' = [sleeps EXCEPT ![r] = @ + 1]
                  /\ pc' = [pc EXCEPT ![r] = "wait"]
                  /\ UNCHANGED result
             ELSE /\ Finish(r, "fail429")
                  /\ UNCHANGED <<throttle, sleeps>>
        /\ UNCHANGED <<minValid, revokes, tok, next, used, resp, sends, logins, final, discardedFresh>>
     \/ /\ resp[r] = "429long"
        /\ IF ~final[r] /\ throttle[r] > 0
             THEN Finish(r, "rateLimited")
             ELSE Finish(r, "fail429")
        /\ UNCHANGED <<minValid, revokes, tok, next, used, resp, sends, logins, sleeps, throttle, final, discardedFresh>>
     \/ /\ resp[r] = "500"
        /\ Finish(r, "fail500")
        /\ UNCHANGED <<minValid, revokes, tok, next, used, resp, sends, logins, sleeps, throttle, final, discardedFresh>>

Wait(r) ==
  /\ pc[r] = "wait"
  /\ pc' = [pc EXCEPT ![r] = "get"]
  /\ UNCHANGED <<minValid, revokes, tok, next, used, resp, sends, logins, sleeps, throttle, final, result, discardedFresh>>

Revoke ==
  /\ revokes < MaxRevokes
  /\ revokes' = revokes + 1
  /\ minValid' = next + 1
  /\ UNCHANGED <<tok, next, pc, used, resp, sends, logins, sleeps, throttle, final, result, discardedFresh>>

AllDone == \A r \in Requests : pc[r] = "done"

Step == Revoke \/ \E r \in Requests : Get(r) \/ Login(r) \/ Send(r) \/ Recv(r) \/ Wait(r)

Done == AllDone /\ UNCHANGED vars

Spec == Init /\ [][Step \/ Done]_vars /\ WF_vars(Step \/ Done)

SendsBounded == \A r \in Requests : sends[r] <= 4

SleepsBounded == \A r \in Requests : sleeps[r] <= MaxThrottle

LoginsBounded == \A r \in Requests : logins[r] <= 2

NoSpurious401 == \A r \in Requests : result[r] = "fail401" => final[r]

FreshTokenKept == ~discardedFresh

Terminates == <>AllDone

====
