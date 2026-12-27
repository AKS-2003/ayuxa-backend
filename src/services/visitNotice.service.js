// Tells the caregiver and the family when HQ changes or cancels a visit. The
// notification rows also go out as push (see config/database.js).
const prisma = require('../config/database');
const { logger } = require('../config/logger');

async function notifyVisitChange(visit, action) {
    // The change itself is already saved; a failed notice must not fail the admin's request.
    try {
        const when = new Date(visit.shiftStart).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata', dateStyle: 'medium', timeStyle: 'short' });
        const title = action === 'cancelled' ? 'Visit Cancelled' : 'Visit Updated';
        await prisma.caregiverNotification.create({
            data: {
                profileId: visit.profileId,
                title,
                body: `Your visit for ${visit.patientName} (${when}) was ${action}.`,
                category: 'shiftUpdate',
                channels: ['push'],
            },
        });
        if (!visit.patientUserId) return;
        const links = await prisma.familyPatientLink.findMany({ where: { patientUserId: visit.patientUserId } });
        await Promise.all(links.map((l) => prisma.connectNotification.create({
            data: { accountId: l.accountId, title, body: `The visit for ${visit.patientName} (${when}) was ${action}.`, category: 'shiftUpdate' },
        })));
    } catch (e) {
        logger.error(`[VisitNotice] ${e.message}`);
    }
}

module.exports = { notifyVisitChange };
