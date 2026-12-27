// Account deletion, with the database and file storage replaced by fakes.
const test = require('node:test');
const assert = require('node:assert');

const log = [];
let query;
const stub = (path, exports) => { const id = require.resolve(path); require.cache[id] = { id, filename: id, loaded: true, exports }; };
stub('../src/config/database', {
    mediaAsset: {
        findMany: async (q) => { query = q; return [{ id: 'f1', fileUrl: 'u1' }, { id: 'f2', fileUrl: 'broken' }]; },
        delete: async ({ where }) => log.push(`asset ${where.id}`),
    },
    caregiverProfile: { delete: async ({ where }) => log.push(`profile ${where.id}`) },
});
stub('../src/services/storage.service', {
    deleteFile: async (url) => { if (url === 'broken') throw new Error('nope'); log.push(`file ${url}`); },
});
stub('../src/services/medico.repository', {});
stub('../src/config/logger', { logger: { info() {}, warn() {}, error() {} } });
stub('../src/services/otp.service', {});

const { deleteAccount } = require('../src/controllers/buddy.controller');

test('deleting a caregiver account removes the profile and only their own personal files', async () => {
    let body;
    const res = { clearCookie() {}, json: (b) => { body = b; } };
    await deleteAccount({ caregiver: { id: 'cg1' }, caregiverProfile: { id: 'pr1' } }, res, assert.fail);

    assert.equal(body.success, true);
    assert.equal(query.where.uploadedBy, 'caregiver:cg1');
    assert.ok(!query.where.folder.in.includes('caregiver-uploads'), 'patient documents stay');
    // A file that fails to delete keeps its record and does not fail the request.
    assert.deepEqual(log, ['profile pr1', 'file u1', 'asset f1']);
});
