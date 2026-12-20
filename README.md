# HotelOps Agent

A local Node.js agent for a simulated 20-room hotel. It reads booking reports, room snapshots and an event feed, then assigns rooms, schedules cleaning and repairs, and replies to guests.

**Review history.** The `final-run-v4` tag preserves the version used in the recorded assessment. The default branch contains a post-run revision. The changes below were tested locally, without replaying the scored day.

## Try the offline scenario

With Node.js 20 or newer, run these commands from the repository root. No credentials, package installation or external services are required.

```sh
node demo.mjs
node --test
```

The demo creates two booking pages, a floor restriction and a step-free arrival. It checks that an existing guest moves from 403 to 303, a new guest receives 103, floor 4 remains unavailable and a refund request goes to a manager. All 23 tests passed in local verification. The suite includes regression tests for booking pagination, accessibility and incident handling, plus a local HTTP server to exercise the REST client. GitHub Actions runs both commands on Node.js 22 and 24.

## What changed after the run

| Observed failure | Change | How to check |
| --- | --- | --- |
| Several arrivals had no room type. V4 read just one booking page and guessed a room. | Read subsequent pages, check report consistency, and hold bookings without a known size. Unknown access status limits placement to floor 1. | Tests cover page numbering, changed snapshots and incomplete bookings. |
| A notice referenced a door on floor 3 but restricted the floors above it. V4 missed the affected floor. | Resolve relative floor references, block the affected rooms and relocate occupants. | Run the demo or the fire-door regression test. |
| Indirect guest requests were misclassified. | Extend rules for upper-floor preferences, noise, lost items, arrival changes and selected multilingual faults. | See the message and preference tests. |
| A failed event poll could leave the agent using stale restrictions. | Skip writes for that cycle and retry the event feed. | See the unavailable event stream test. |

## How decisions work

1. **Read.** The client serializes calls at least 270 ms apart. The engine reads the report, processes events in cursor order and reconciles live occupancy.
2. **Constrain.** Exclude occupied, dirty, blocked and unavailable rooms. Enforce capacity and accessibility. Score the remaining choices by preferences and scarcity.
3. **Assign.** Minimum-cost maximum matching pairs waiting arrivals with available rooms. Live occupancy is updated in memory after accepted actions.
4. **Dispatch.** Schedule up to two cleaners and one repair worker. Reply to messages with topic-specific templates and escalate safety and refund cases.
5. **Review.** Display operational notices and allow an operator to intervene. The decision rules run locally and require no language model service.

## Source map

| File | Responsibility |
| --- | --- |
| `main.mjs` | Command loop, credentials and local logs |
| `api.mjs` | Authentication, timeouts and rate limiting |
| `engine.mjs` | State reconciliation, work queues and notices |
| `policy.mjs` | Eligibility, matching and message rules |
| `demo.mjs` | Offline scenario with assertions |
| `test/agent.test.mjs` | Unit and mock API tests |

## Authorized simulator use

The live agent sends writes to the configured simulation endpoint. Run it only during an authorized session. Supply `HOTEL_API_KEY` through the process environment. On Windows, if this variable is absent, the launcher reads a copied hotel key from the clipboard. Run `node main.mjs` or double-click `start.cmd`. Use `help` for operator commands. Keep credentials, raw logs and private links out of source control.

## Limits

The page query parameter is inferred from the report metadata and tested with mock responses only. Plain-language rules can miss unfamiliar wording or compound instructions. An incomplete booking may remain pending until its deadline. State is in memory, so restarting during a session can replay events. A successful write alone does not establish that a guest received a usable room. This project is a simulation exercise.
