// READ-ONLY report: existing family links whose phone is neither the patient's own
// number nor one of their emergency contacts (links made before that rule was
// enforced). Nothing is changed or deleted.   node scripts/audit-family-links.js
require('dotenv').config();
const prisma = require('../src/config/database');
const medicoRepo = require('../src/services/medico.repository');

const last10 = (n) => String(n || '').replace(/\D/g, '').slice(-10);

(async () => {
    const links = await prisma.familyPatientLink.findMany({ include: { account: { select: { phone: true } } } });
    let bad = 0;
    for (const link of links) {
        const patient = await medicoRepo.findUserById(link.patientUserId);
        if (!patient) continue;
        if (last10(patient.phone) === last10(link.account.phone)) continue;
        if (await medicoRepo.isEmergencyContactForUser(patient.id, link.account.phone)) continue;
        bad += 1;
        console.log(`link ${link.id}  account ******${last10(link.account.phone).slice(-4)}  patient ${patient.uniqueUserId}  (${link.relation})`);
    }
    console.log(`${bad} of ${links.length} links are not backed by the patient's records.`);
    process.exit(0);
})().catch((e) => { console.error(e.message); process.exit(1); });
