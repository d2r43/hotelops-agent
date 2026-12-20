# HotelOps Agent

Event-driven operations automation for a simulated 20-room hotel. The agent works directly with the supplied hotel REST API, keeps its decisions in memory and writes a local operational audit log.

## Run on Windows

Requires Node.js 20 or later. No installation of third-party packages, cloud server or external AI API is necessary.

1. Extract the project to a folder on your computer.
2. Open your interview page. Keep its private API key available.
3. Copy **only the private hotel API key** from the interview page to the Windows clipboard.
4. Choose **Start a practice day (12 minutes)**.
5. Immediately double-click `start.cmd` or open a terminal inside the folder and run `node main.mjs`. The agent reads the copied key directly from the clipboard without asking you to type or paste it. The key is never printed or saved in this source code.
6. Leave the agent running. Watch for **NOTICE** alerts and verify that its interpretation matches the actual notice. Use the operator commands below if necessary.
7. At the end, check the interview page score and detailed feedback. Improve the program as needed before starting the one-time final run.

To run the final day, start it on your interview page and launch a **fresh agent process** immediately. Do not accidentally start the final day during testing. The agent never starts or resets a day itself.

If clipboard access is unavailable, supply the key through the `HOTEL_API_KEY` environment variable before launching. Copy the key first and do not copy other text before starting.

## Decision logic

- Polls the official event cursor for arrivals, booking changes, cancellations, checkouts, messages and notices.
- Uses the current room snapshot for actual occupancy and cleanliness; it treats the hourly booking report as a potentially stale baseline.
- Allocates vacant, clean, sufficiently large rooms, matching accessibility requirements and recognized guest comments. Current arrivals use min-cost bipartite matching to maximize served reservations. The booked room size and step-free requirements are mandatory. Other preferences, such as floors and larger beds, are prioritized but do not cause a guest to be refused if a safe booked-size room is available. Known future accessibility needs influence room preference.
- Recognizes larger-bed and additional-traveler requests, normalizes booking-change data, and safely retires arrival requests after their 30-minute wait limit. For incomplete arrivals the agent refreshes the booking report and checks alternate field names and nested records. A family room is preferred. After eight simulated minutes without size data, it may use a double, prioritizing floor 1. This is an uncertain fallback and cannot guarantee suitability if the API omits accessibility or capacity information. REVIEW lines identify these decisions. Known family bookings are never placed in smaller rooms.
- Schedules at most two cleaners in vacant dirty rooms, prioritizing waiting guests and older dirty rooms.
- Classifies messages into all detected applicable topics, replies with contextual language, escalates safety and refund requests, and never promises refunds.
- Queues mechanical faults for a single repair worker. Serious room hazards can trigger relocation to a genuinely suitable replacement.
- Detects clear room/floor closures, evacuation, cleaning and repair instructions in notices. Explicitly timed restrictions remain in force throughout the stated window and return rooms to inventory when the window ends. The complete notice is displayed immediately for human review. Unrecognized or ambiguous notices require intervention.
- Serializes API calls with a 270 ms minimum interval, below the documented limit of five requests per second. Temporary errors cause delayed retries, and room availability is refreshed before subsequent decisions. Duplicate-reply confirmations are reconciled instead of retried repeatedly.
- Logs the booking type, guest comment, and eligible/available rooms when a guest cannot be placed, allowing allocation problems to be diagnosed from the next practice run.

## Mid-day notice (25% of score)

The notice in the final run may differ from practice. Read it immediately. The agent does not invent new server endpoints.

| If the notice says… | Command |
|---|---|
| No new assignments on floor 3 | `block floor:3` |
| Floor 3 must be empty | `evacuate floor:3` |
| Rooms 201 and 202 are unavailable | `block 201 202` |
| Room 201 may be used again | `unblock 201` |
| Repair room 204 urgently | `repair 204` |
| Prioritize cleaning floor 2 | `clean floor:2` |
| Only one cleaner is available | `cleaners 1` |
| Repair person is unavailable | `repairer off` |
| Inspect current operations | `rooms`, `bookings`, `status`, `notice` |

Type commands in the same terminal while the agent runs. Rooms are still checked for size, occupancy, accessibility and cleanliness before an assignment. Use `move BOOKING_ID ROOM` only for a real reason. Manual commands are processed serially after the next live snapshot.

## Testing

```powershell
npm test
```

Tests exercise the decision engine and client against a local mock API. They do not contact the interview service or consume a real run. The actual service response format, message wording, and unforeseen notice must still be validated in a practice run. The deterministic text classifier is intentionally independent of external model availability and may miss unfamiliar wording. If a notice calls for a different kind of action, intervene using the documented API and the operator controls.

## Project files

- `main.mjs` — private key input, console, polling loop and audit logs.
- `api.mjs` — authenticated REST client, rate limiting and error handling.
- `engine.mjs` — current hotel state, event handling and action scheduler.
- `policy.mjs` — room matching, comment interpretation and message classification.
- `test/` — automated rules and API integration tests.

## Publishing to GitHub

Inspect the project and customize the explanations to match your understanding. Never publish your private interview key, the interview link, screenshots containing credentials, or operational audit logs. The `.gitignore` excludes local logs and environment files.

Create a new empty GitHub repository, then from this folder:

```powershell
git init
git add .
git commit -m "Build event-driven hotel operations agent"
git branch -M main
git remote add origin https://github.com/YOUR_USERNAME/YOUR_REPOSITORY.git
git push -u origin main
```

Submit the repository URL only after you have completed the final run and verified what the assessment asks for.

