// Controller behaviour with the database replaced by in-memory fakes.
const test = require('node:test');
const assert = require('node:assert');

const sent = { caregiver: [], connect: [], visits: [] };
let visit;
let emergency = false;

const stub = (path, exports) => { const id = require.resolve(path); require.cache[id] = { id, filename: id, loaded: true, exports }; };
stub('../src/config/database', {
    caregiverCheckIn: {
        findFirst: async () => visit && { ...visit },
        create: async ({ data }) => ({ id: 'new', ...data }),
        update: async ({ data }) => (visit = { ...visit, ...data }),
    },
    caregiverNotification: { create: async ({ data }) => sent.caregiver.push(data) },
    connectNotification: { create: async ({ data }) => sent.connect.push(data) },
    serviceVisit: { create: async ({ data }) => sent.visits.push(data) },
    familyPatientLink: { findMany: async () => [{ accountId: 'fam' }], findUnique: async () => null, upsert: async () => ({ id: 'link' }) },
});
stub('../src/services/medico.repository', {
    listAddressPlaces: async () => [{ text: 'Home', latitude: 12.9756, longitude: 77.6068 }],
    listBookingsForCaregiver: async () => [],
    findUserByUniqueUserId: async () => ({ id: 'p1', phone: '9811111111', uniqueUserId: 'MED-1' }),
    isEmergencyContactForUser: async () => emergency,
});
stub('../src/config/logger', { logger: { info() {}, warn() {}, error() {} } });
stub('../src/services/otp.service', {});
stub('../src/services/medicoBilling.service', {});

const buddy = require('../src/controllers/buddy.controller');
const connect = require('../src/controllers/connect.controller');

const call = async (handler, { body = {}, kyc = 'ACCEPTED', phone } = {}) => {
    const res = { code: 200, status(c) { this.code = c; return this; }, json(b) { this.body = b; return this; } };
    const req = { body, params: { id: 'v1' }, caregiver: { id: 'c1', name: 'Asha' }, caregiverProfile: { id: 'cp1', kycStatus: kyc }, familyAccount: { id: 'fam', phone } };
    await handler(req, res, (e) => { throw e; });
    return res;
};
const freshVisit = (over = {}) => (visit = { id: 'v1', patientUserId: 'p1', patientName: 'Ravi', address: 'Home', caregiverRole: 'Nurse', checkedIn: false, checkOutTime: null, ...over });

test('unverified staff cannot check in', async () => {
    freshVisit();
    const res = await call(buddy.checkIn, { kyc: 'PENDING_VERIFICATION' });
    assert.equal(res.code, 403);
});

test('check-in is blocked 5 km away and with a mock location, allowed at the door', async () => {
    freshVisit();
    assert.equal((await call(buddy.checkIn, { body: { latitude: 13.0206, longitude: 77.6068 } })).body.code, 'OUTSIDE_GEOFENCE');
    assert.equal((await call(buddy.checkIn, { body: { latitude: 12.9756, longitude: 77.6068, isMocked: true } })).body.code, 'MOCK_LOCATION');
    const ok = await call(buddy.checkIn, { body: { latitude: 12.9757, longitude: 77.6068 } });
    assert.equal(ok.body.data.locationStatus, 'VERIFIED');
});

test('an app version that sends no location can still check in, flagged', async () => {
    freshVisit();
    const res = await call(buddy.checkIn, { body: { selfieUrl: 'x' } });
    assert.equal(res.body.data.locationStatus, 'NO_DEVICE_LOCATION');
});

test('abnormal vitals alert caregiver and family once, even if check-out is re-sent', async () => {
    freshVisit({ checkedIn: true });
    sent.caregiver.length = sent.connect.length = sent.visits.length = 0;
    await call(buddy.checkOut, { body: { bp: '200/120', spo2: '85' } });
    await call(buddy.checkOut, { body: { bp: '200/120', spo2: '85' } });
    assert.equal(sent.caregiver.length, 1);
    assert.equal(sent.connect.length, 1);
    assert.equal(sent.visits.length, 1);
    assert.equal(sent.visits[0].vitalsSpo2, '85');
});

test('linking needs the signed-in number to be registered for the patient', async () => {
    const body = { ayuxaId: 'MED-1', primaryMobile: '9811111111' };
    emergency = false;
    assert.equal((await call(connect.linkPatient, { body, phone: '9822222222' })).code, 403);
    assert.equal((await call(connect.linkPatient, { body, phone: '+919811111111' })).code, 201);
    emergency = true;
    assert.equal((await call(connect.linkPatient, { body, phone: '9822222222' })).code, 201);
});
