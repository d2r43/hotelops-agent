import readline from 'node:readline';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { HotelAPI, sleep } from './api.mjs';
import { HotelEngine } from './engine.mjs';

const HELP = `
HOTEL OPS — operator commands (type during a running day)
  status                   Current counters and queues
  rooms                    Live room list
  bookings                 Active bookings and comments
  notice                   Show every received notice
  block 201 202            Prevent new assignments to rooms
  block floor:3            Prevent assignments to an entire floor
  evacuate floor:3         Block floor and move its occupants safely
  unblock 201              Restore room availability (only once safe)
  move BOOKING_ID 205      Move a staying guest to a suitable room
  assign BOOKING_ID 205    Assign a waiting guest, if room is suitable
  clean 201 202            Prioritize dirty vacant rooms
  repair 201               Prioritize a repair
  cleaners 0|1|2           Update available cleaner count
  repairer on|off          Update repair-person availability
  help                     Show this list
  exit                     Stop the agent (does not stop hotel day)
`;

async function readSecret() {
  const env = process.env.HOTEL_API_KEY?.trim();
  if (env) return env;
  if (process.platform !== 'win32') {
    throw new Error('Set the HOTEL_API_KEY environment variable before launching the agent.');
  }
  let key;
  try {
    key = execFileSync('powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', 'Get-Clipboard -Raw'],
      { encoding: 'utf8', windowsHide: true, timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  } catch {
    throw new Error('Could not read the Windows clipboard. Copy the hotel key again and relaunch, or set HOTEL_API_KEY.');
  }
  if (!/^hotel_[A-Za-z0-9_-]+$/.test(key)) {
    throw new Error('The Windows clipboard does not contain a hotel API key. Copy ONLY the key from the interview page and double-click start.cmd again.');
  }
  console.log('Private API key loaded from clipboard. Connecting...');
  return key;
}

async function main() {
  if (process.argv.includes('--help')) { console.log(HELP); return; }
  console.log('\nHOTEL OPS post-run | Live Operations Agent\nNo dependencies, no hosting, no third-party AI service.\n');
  const key = await readSecret();
  if (!key) throw new Error('No API key provided');
  fs.mkdirSync('logs', { recursive: true });
  const logPath = path.join('logs', 'run-' + new Date().toISOString().replace(/[:.]/g, '-') + '.log');
  const log = (kind, msg, time) => {
    const safe = String(msg).split(key).join('[redacted]');
    const line = '[' + time + '] [' + kind + '] ' + safe;
    console.log(line);
    fs.appendFileSync(logPath, line + '\n');
    if (kind === 'NOTICE') process.stdout.write('\x07');
  };
  let engine;
  const api = new HotelAPI(key, { onTime: t => engine?.updateTime(t) });
  engine = new HotelEngine(api, { log });
  console.log('Type help for commands. Keep this terminal open throughout the run.');
  console.log('Private audit log: ' + logPath + '\n');
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: Boolean(process.stdin.isTTY) });
  let stop = false;
  const stopAgent = () => { stop = true; };
  process.on('SIGINT', stopAgent);
  rl.on('line', line => {
    const cmd = line.trim().split(/\s+/)[0]?.toLowerCase();
    if (!cmd) return;
    if (cmd === 'help') console.log(HELP);
    else if (cmd === 'exit' || cmd === 'quit') stopAgent();
    else if (['status', 'rooms', 'bookings', 'notice'].includes(cmd)) engine.printState(cmd);
    else if (['block','evacuate','unblock','move','assign','clean','repair','cleaners','repairer'].includes(cmd)) engine.queueCommand(line);
    else console.log('Unknown command. Type help.');
  });
  let errors = 0, lastSummary = 0;
  while (!stop && !engine.done) {
    try {
      await engine.cycle();
      errors = 0;
      if (Date.now() - lastSummary >= 15000) { engine.printState(); lastSummary = Date.now(); }
      if (!engine.done && !stop) await sleep(550);
    } catch (err) {
      errors++;
      if (/day is over|day.*finished/i.test(err.message)) { engine.done = true; break; }
      engine.say('WARN', 'Cycle failed: ' + err.message);
      if (err.status === 401 || err.status === 403) {
        engine.say('ERROR', 'Wrong or unauthorized API key. Restart and paste the key from your own interview page.');
        break;
      }
      await sleep(Math.min(3000, 400 + errors * 350));
    }
  }
  rl.close();
  engine.printState();
  console.log(engine.done ? '\nHotel day reported finished. Check the interview page for results.' : '\nAgent stopped. The hotel day, if active, may continue.');
}
main().catch(e => { console.error('Startup error:', e.message); process.exitCode = 1; });


