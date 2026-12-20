import assert from 'node:assert/strict';
import { HotelEngine } from './engine.mjs';

// All identities, rooms and messages in this scenario are synthetic.
const room = (number, occupant = null) => ({
  room: number, floor: Math.floor(number / 100), type: 'double',
  clean: true, cleaner_inside: false, occupied_by: occupant
});
const pages = [
  { booking_id: 'STAY', room: 403, status: 'checked_in', room_type: 'double', step_free: false },
  { booking_id: 'NEW', status: 'booked', room_type: 'double', step_free: true }
];
const actions = [];
const mock = {
  async get(path) {
    const page = path === '/bookings' ? 1 : 2;
    const data = {
      '/status': { finished: false },
      '/rooms': { rooms: [room(103), room(303), room(403, 'STAY'), room(404)] },
      '/events?after=0': { next: 3, events: [
        { event_id: 1, type: 'notice', data: { text: 'Nobody can stay above floor 3. Residents need another room by 16:00.' } },
        { event_id: 2, type: 'guest.arrived', data: { booking_id: 'NEW' } },
        { event_id: 3, type: 'message.received', data: { booking_id: 'NEW', message_id: 'M1', text: 'Can I get a refund?' } }
      ] },
      '/bookings': { page, pages: 2, bookings: [pages[0]] },
      '/bookings?page=2': { page, pages: 2, bookings: [pages[1]] }
    };
    assert.ok(data[path], 'Unexpected read ' + path);
    return { hotel_time: '14:00', ...data[path] };
  },
  async post(path, body) { actions.push({path, ...body}); return {ok:true}; }
};
const agent = new HotelEngine(mock, {log: (kind, text) => {
  if (['MOVE', 'ASSIGN', 'REPLY'].includes(kind)) console.log(kind, text);
}});
await agent.cycle();
assert.deepEqual(actions.filter(x => x.path === '/assign').map(x => [x.booking_id,x.room]), [['STAY',303],['NEW',103]]);
assert.ok(agent.blocked.has('404') && agent.blocked.has('403'));
assert.ok(actions.some(x => x.path === '/reply' && x.escalate));
console.log('Offline checks passed. Floor 4 blocked, step-free arrival on floor 1, refund referred for review.');
