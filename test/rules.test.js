const test = require('node:test');
const assert = require('node:assert');
const { assessLocation, assessVitals, accessExpired, maskPhone, actionTime, distanceMeters } = require('../src/utils/rules');

const home = { text: '12, MG Road, Bengaluru', latitude: 12.9756, longitude: 77.6068 };
const near = { latitude: 12.9760, longitude: 77.6070 };
const far = { latitude: 13.0206, longitude: 77.6068 }; // ~5 km north

test('geofence: near passes, 5 km away is blocked', () => {
    assert.equal(assessLocation({ position: near, places: [home], address: home.text }).status, 'VERIFIED');
    const r = assessLocation({ position: far, places: [home], address: home.text });
    assert.equal(r.blocked, true);
    assert.ok(distanceMeters(far, home) > 4900);
});

test('geofence: never blocks when the visit address cannot be located', () => {
    assert.equal(assessLocation({ position: far, places: [], address: 'x' }).blocked, false);
    assert.equal(assessLocation({ position: far, places: [home], address: 'Some other place' }).blocked, false);
    assert.equal(assessLocation({ position: null, places: [home], address: home.text }).status, 'NO_DEVICE_LOCATION');
});

test('vitals: the reported values raise alerts, normal ones do not', () => {
    assert.equal(assessVitals({ bp: '200/120', spo2: '85' }).length, 2);
    assert.deepEqual(assessVitals({ bp: '120/80', pulse: '76', temperature: '98.6', spo2: '98' }), []);
    assert.deepEqual(assessVitals({ temperature: '37' }), []);
    assert.equal(assessVitals({ temperature: '103' }).length, 1);
    assert.deepEqual(assessVitals({ bp: '', pulse: null }), []);
});

test('access window, masking and offline time', () => {
    const now = Date.now();
    assert.equal(accessExpired(new Date(now - 7 * 86400000), now), true);
    assert.equal(accessExpired(new Date(now - 3600000), now), false);
    assert.equal(maskPhone('+91 98765 43210'), '98XXXXXX10');
    const earlier = new Date(now - 3600000).toISOString();
    assert.equal(actionTime(earlier, true, now).toISOString(), earlier);
    assert.equal(actionTime(earlier, false, now).getTime(), now);
    assert.equal(actionTime(new Date(now - 9 * 86400000).toISOString(), true, now).getTime(), now);
});

test('a date-only booking lasts the whole day', () => {
    const { bookingEnd } = require('../src/utils/rules');
    assert.equal(bookingEnd({ scheduledDate: '2026-03-10T00:00:00Z' }).toISOString(), '2026-03-11T00:00:00.000Z');
    assert.equal(bookingEnd({ endDate: '2026-03-09T18:30:00Z' }).toISOString(), '2026-03-10T18:30:00.000Z');
    assert.equal(bookingEnd({ endDate: '2026-03-10T11:00:00Z' }).toISOString(), '2026-03-10T11:00:00.000Z');
});
