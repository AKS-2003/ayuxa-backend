// ──────────────────────────────────────────────
//  Buddy Controller — Ayuxa Buddy (caregiver app)
//  Identity lives in medico's `caregivers` table (req.caregiver);
//  everything Buddy-specific lives in caregiver_profiles and its
//  related tables (req.caregiverProfile).
// ──────────────────────────────────────────────

const prisma = require('../config/database');
const medicoRepo = require('../services/medico.repository');
const { generateEmployeeId } = require('../utils/helpers');
const otpService = require('../services/otp.service');
const { deleteFile } = require('../services/storage.service');
const { logger } = require('../config/logger');
const { isValidAadhaar, isValidPan, isValidName, isValidEmail, normalizeIndianMobile } = require('../utils/validators');
const { assessLocation, assessVitals, accessExpired, actionTime, bookingEnd } = require('../utils/rules');

/** Patient work (visits, uploads, patient data) is for HQ-verified staff only. */
function requireVerified(req, res) {
    if (req.caregiverProfile.kycStatus === 'ACCEPTED') return true;
    res.status(403).json({ success: false, code: 'NOT_VERIFIED', message: 'Your account is not verified by Ayuxa HQ yet.' });
    return false;
}

/** Hides phone and address once the access window for a visit has closed. */
const redactVisit = (c) => (accessExpired(c.shiftEnd) ? { ...c, mobile: '', address: '' } : c);

const redactBooking = (b) => {
    const visitEnd = bookingEnd(b);
    return accessExpired(visitEnd)
        ? { ...b, visitEnd, addressLine: '', pickupAddress: '', latitude: null, longitude: null, users: b.users && { ...b.users, phone: '' } }
        : { ...b, visitEnd };
};

/** Strips the session refresh token (and FCM device token) before exposing a CaregiverProfile to its own client. */
function sanitizeProfile(profile) {
    if (!profile) return profile;
    const { refreshToken, fcmDeviceToken, ...safe } = profile;
    return safe;
}

/** GET /api/buddy/me */
const getMe = async (req, res, next) => {
    try {
        const [profile, bookings] = await Promise.all([
            prisma.caregiverProfile.findUnique({
                where: { id: req.caregiverProfile.id },
                include: {
                    checkIns: { include: { tasks: true }, orderBy: { shiftStart: 'desc' } },
                    uploads: { orderBy: { uploadedAt: 'desc' } },
                    notifications: { orderBy: { createdAt: 'desc' } },
                },
            }),
            medicoRepo.listBookingsForCaregiver(req.caregiver.id),
        ]);

        const verified = profile.kycStatus === 'ACCEPTED';
        const safeProfile = {
            ...sanitizeProfile(profile),
            checkIns: verified ? profile.checkIns.map(redactVisit) : [],
            uploads: verified
                ? profile.uploads.map((u) => (accessExpired(u.uploadedAt) ? { ...u, mobile: '' } : u))
                : [],
        };
        const visibleBookings = verified
            ? bookings.filter((b) => !['CANCELLED', 'COMPLETED'].includes(b.status)).map(redactBooking)
            : [];

        res.json({ success: true, data: { caregiver: req.caregiver, profile: safeProfile, bookings: visibleBookings } });
    } catch (error) {
        next(error);
    }
};

/**
 * PUT /api/buddy/me — registration_screen.dart's "Save & Continue" submits
 * the full profile here in one call: identity fields (name/email) are
 * written to medico's caregivers row, everything else to caregiver_profiles.
 */
const updateMe = async (req, res, next) => {
    try {
        const {
            name, email, emailOtp,
            gender, dob, photoUrl,
            presentAddress, permanentAddress, emergencyNumber,
            aadhaarNumber, panNumber,
            aadhaarUploaded, panUploaded, otherDocsUploaded,
            aadhaarDocUrl, panDocUrl, otherDocsUrl,
            preferredLanguage, jobRole,
        } = req.body;

        const fail = (status, message, code) => res.status(status).json({ success: false, message, ...(code && { code }) });

        // Identity-field validation — never trust the client.
        if (name !== undefined && !isValidName(name)) return fail(422, 'Please enter a valid name containing only letters.');
        if (aadhaarNumber !== undefined && aadhaarNumber !== '' && !isValidAadhaar(aadhaarNumber)) {
            return fail(422, 'Please enter a valid 12-digit Aadhaar number.');
        }
        if (panNumber !== undefined && panNumber !== '' && !isValidPan(panNumber)) {
            return fail(422, 'Please enter a valid 10-character PAN (e.g. ABCDE1234F).');
        }
        if (emergencyNumber !== undefined && emergencyNumber !== '' && !normalizeIndianMobile(emergencyNumber)) {
            return fail(422, 'Please enter a valid 10-digit emergency number.');
        }
        // The same file can't serve as two different identity proofs.
        const docUrls = [aadhaarDocUrl, panDocUrl, otherDocsUrl].filter(Boolean);
        if (new Set(docUrls).size !== docUrls.length) {
            return fail(422, 'The same file cannot be used for more than one document. Please upload separate, genuine documents.');
        }
        const JOB_ROLES = ['Nurse', 'Caregiver', 'Attendant', 'Physiotherapist', 'Home Health Aide'];
        if (jobRole !== undefined && !JOB_ROLES.includes(jobRole)) {
            return fail(422, 'Please select a valid job role.');
        }
        if (dob !== undefined && dob && !(new Date(dob) < new Date())) return fail(422, 'Date of birth must be in the past.');

        // An existing email can only be replaced after the new address is
        // proven with an OTP; otherwise anyone with a session could repoint
        // the caregiver's admin-visible contact record at an unverified inbox.
        let nextEmail;
        let emailNowVerified = false;
        if (email !== undefined) {
            nextEmail = String(email || '').trim().toLowerCase();
            const current = String(req.caregiver.email || '').trim().toLowerCase();
            if (nextEmail && !isValidEmail(nextEmail)) return fail(422, 'Please enter a valid email address.');
            if (nextEmail === current) {
                nextEmail = undefined;
            } else if (current) {
                if (!emailOtp) return fail(403, 'Verify the new email with the OTP sent to it before saving.', 'EMAIL_VERIFICATION_REQUIRED');
                const verification = await otpService.verifyOTP(nextEmail, String(emailOtp));
                if (!verification.success) return fail(400, 'Invalid or expired OTP');
                emailNowVerified = true;
            }
        }

        if (name !== undefined || nextEmail !== undefined) {
            await medicoRepo.updateCaregiverProfile(req.caregiver.id, { name, email: nextEmail });
        }

        const profile = await prisma.caregiverProfile.update({
            where: { id: req.caregiverProfile.id },
            data: {
                ...(nextEmail !== undefined && { emailVerified: emailNowVerified }),
                ...(gender !== undefined && { gender }),
                ...(dob !== undefined && { dob: dob ? new Date(dob) : null }),
                ...(photoUrl !== undefined && { photoUrl }),
                ...(presentAddress !== undefined && { presentAddress }),
                ...(permanentAddress !== undefined && { permanentAddress }),
                ...(emergencyNumber !== undefined && { emergencyNumber }),
                ...(aadhaarNumber !== undefined && { aadhaarNumber }),
                ...(panNumber !== undefined && { panNumber: String(panNumber).trim().toUpperCase() }),
                ...(aadhaarUploaded !== undefined && { aadhaarUploaded }),
                ...(panUploaded !== undefined && { panUploaded }),
                ...(otherDocsUploaded !== undefined && { otherDocsUploaded }),
                ...(aadhaarDocUrl !== undefined && { aadhaarDocUrl }),
                ...(panDocUrl !== undefined && { panDocUrl }),
                ...(otherDocsUrl !== undefined && { otherDocsUrl }),
                ...(preferredLanguage !== undefined && { preferredLanguage }),
                ...(jobRole !== undefined && { jobRole }),
            },
        });

        const caregiver = await medicoRepo.findCaregiverById(req.caregiver.id);
        res.json({ success: true, data: { caregiver, profile: sanitizeProfile(profile) } });
    } catch (error) {
        next(error);
    }
};

/** The caregiver's own files. Documents they uploaded for a patient are not theirs to remove. */
const PERSONAL_FOLDERS = ['caregiver-kyc', 'caregiver-pcc', 'caregiver-profile', 'caregiver-selfies'];

/**
 * DELETE /api/buddy/me — erases everything Buddy holds about the caregiver:
 * profile, identity documents, selfies, shifts, uploads list, notifications and
 * sessions. Kept: the patients' visit history, and the staff row in medico's
 * caregivers table, which the Ayuxa Care platform owns.
 */
const deleteAccount = async (req, res, next) => {
    try {
        // Found by who uploaded them, never by URLs on the profile (the client can set those).
        const files = await prisma.mediaAsset.findMany({
            where: { uploadedBy: `caregiver:${req.caregiver.id}`, folder: { in: PERSONAL_FOLDERS } },
        });
        // Sessions, check-ins (and their tasks), uploads and notifications cascade.
        await prisma.caregiverProfile.delete({ where: { id: req.caregiverProfile.id } });

        // The account is gone at this point; a file that won't delete is logged for follow-up.
        await Promise.all(files.map(async (f) => {
            try {
                await deleteFile(f.fileUrl);
                await prisma.mediaAsset.delete({ where: { id: f.id } });
            } catch (e) {
                logger.error(`[AccountDeletion] file ${f.id} not removed: ${e.message}`);
            }
        }));

        res.clearCookie('auth-token');
        res.clearCookie('refresh-token');
        res.json({ success: true, message: 'Account deleted' });
    } catch (error) {
        next(error);
    }
};

/** POST /api/buddy/me/kyc/submit */
const submitKyc = async (req, res, next) => {
    try {
        const profile = await prisma.caregiverProfile.update({
            where: { id: req.caregiverProfile.id },
            data: { kycStatus: 'PENDING_VERIFICATION' },
        });
        res.json({ success: true, data: sanitizeProfile(profile) });
    } catch (error) {
        next(error);
    }
};

/** POST /api/buddy/me/pcc */
const uploadPcc = async (req, res, next) => {
    try {
        const { pccDocUrl } = req.body;
        const profile = await prisma.caregiverProfile.update({
            where: { id: req.caregiverProfile.id },
            data: { pccUploaded: true, ...(pccDocUrl !== undefined && { pccDocUrl }) },
        });
        await prisma.caregiverNotification.create({
            data: {
                profileId: profile.id,
                title: 'PCC Received',
                body: 'Your Police Clearance Certificate has been submitted for review.',
                category: 'approval',
                channels: ['push', 'email'],
            },
        });
        res.json({ success: true, data: sanitizeProfile(profile) });
    } catch (error) {
        next(error);
    }
};

/** POST /api/buddy/me/agreement/accept */
const acceptAgreement = async (req, res, next) => {
    try {
        const profile = await prisma.caregiverProfile.update({
            where: { id: req.caregiverProfile.id },
            data: { agreementAccepted: true, offerLetterGenerated: true },
        });
        await prisma.caregiverNotification.create({
            data: {
                profileId: profile.id,
                title: 'Digital Offer Letter Ready',
                body: 'Your offer letter has been generated. Tap to view.',
                category: 'offerLetter',
                channels: ['email', 'sms'],
            },
        });
        res.json({ success: true, data: sanitizeProfile(profile) });
    } catch (error) {
        next(error);
    }
};

/** POST /api/buddy/me/check-ins — start tracking a shift (from a medico booking or ad hoc) */
const createCheckInRecord = async (req, res, next) => {
    try {
        if (!requireVerified(req, res)) return;
        const {
            bookingId, patientName, patientCode, address, mobile,
            caregiverRole, scopeOfWork, shiftStart, shiftEnd, tasks,
        } = req.body;
        let { patientUserId } = req.body;

        // A retried (or offline-queued) request must not create the same visit twice.
        const open = await prisma.caregiverCheckIn.findFirst({
            where: { profileId: req.caregiverProfile.id, patientCode, shiftStart: new Date(shiftStart), checkOutTime: null },
            include: { tasks: true },
        });
        if (open) return res.json({ success: true, data: open });

        // Booking-based visits carry the patient's id or Ayuxa ID as patientCode.
        if (!patientUserId && patientCode) {
            const patient = (await medicoRepo.findUserById(patientCode)) || (await medicoRepo.findUserByUniqueUserId(patientCode));
            patientUserId = patient?.id;
        }

        const checkIn = await prisma.caregiverCheckIn.create({
            data: {
                profileId: req.caregiverProfile.id,
                bookingId, patientUserId, patientName, patientCode, address, mobile,
                caregiverRole, scopeOfWork,
                shiftStart: new Date(shiftStart),
                shiftEnd: new Date(shiftEnd),
                tasks: { create: (tasks || []).map((title) => ({ title })) },
            },
            include: { tasks: true },
        });

        res.status(201).json({ success: true, data: checkIn });
    } catch (error) {
        next(error);
    }
};

/** POST /api/buddy/me/check-ins/:id/check-in */
const checkIn = async (req, res, next) => {
    try {
        if (!requireVerified(req, res)) return;
        const { selfieUrl, latitude, longitude, accuracy, isMocked, offline, clientTime } = req.body;

        const existing = await prisma.caregiverCheckIn.findFirst({
            where: { id: req.params.id, profileId: req.caregiverProfile.id },
            include: { tasks: true },
        });
        if (!existing) return res.status(404).json({ success: false, message: 'Check-in record not found' });
        if (existing.checkOutTime) return res.status(409).json({ success: false, message: 'This visit is already completed.' });
        if (existing.checkedIn) return res.json({ success: true, data: existing });

        if (isMocked === true) {
            return res.status(422).json({ success: false, code: 'MOCK_LOCATION', message: 'A fake (mock) location was detected. Turn it off and try again.' });
        }

        const position = latitude != null && longitude != null ? { latitude: Number(latitude), longitude: Number(longitude) } : null;
        let places = [];
        if (position) {
            const [saved, bookings] = await Promise.all([
                existing.patientUserId ? medicoRepo.listAddressPlaces(existing.patientUserId) : [],
                medicoRepo.listBookingsForCaregiver(req.caregiver.id),
            ]);
            places = [
                ...saved,
                ...bookings
                    .filter((b) => b.userId === existing.patientUserId)
                    .map((b) => ({ text: b.addressLine, latitude: b.latitude, longitude: b.longitude })),
            ];
        }
        const location = assessLocation({ position, places, address: existing.address, accuracy });
        if (location.blocked) {
            const km = (location.distance / 1000).toFixed(1);
            return res.status(422).json({ success: false, code: 'OUTSIDE_GEOFENCE', message: `You are ${km} km from the patient's address. Check in when you arrive.` });
        }

        const updated = await prisma.caregiverCheckIn.update({
            where: { id: existing.id },
            data: {
                checkedIn: true,
                checkInTime: actionTime(clientTime, offline),
                checkInSelfieUrl: selfieUrl,
                checkOutSelfieUrl: null,
                checkInLat: position?.latitude ?? null,
                checkInLng: position?.longitude ?? null,
                checkInDistanceM: location.distance,
                locationStatus: location.status,
            },
            include: { tasks: true },
        });
        res.json({ success: true, data: updated });
    } catch (error) {
        next(error);
    }
};

/** POST /api/buddy/me/check-ins/:id/check-out */
const checkOut = async (req, res, next) => {
    try {
        if (!requireVerified(req, res)) return;
        const { selfieUrl, bp, pulse, temperature, spo2, careSummary, comments, offline, clientTime } = req.body;

        const existing = await prisma.caregiverCheckIn.findFirst({
            where: { id: req.params.id, profileId: req.caregiverProfile.id },
            include: { tasks: true },
        });
        if (!existing) return res.status(404).json({ success: false, message: 'Check-in record not found' });
        // Re-sending a saved check-out must not record a second visit.
        if (existing.checkOutTime) return res.json({ success: true, data: existing });

        const checkOutTime = actionTime(clientTime, offline);
        const alerts = assessVitals({ bp, pulse, temperature, spo2 });
        const vitalsAlert = alerts.length ? alerts.join('; ') : null;

        const updated = await prisma.caregiverCheckIn.update({
            where: { id: existing.id },
            data: {
                checkedIn: false,
                checkOutTime,
                checkOutSelfieUrl: selfieUrl,
                vitalsBp: bp,
                vitalsPulse: pulse,
                vitalsTemp: temperature,
                vitalsSpo2: spo2,
                vitalsAlert,
                careSummary,
                checkoutComments: comments,
            },
            include: { tasks: true },
        });

        if (updated.patientUserId) {
            await prisma.serviceVisit.create({
                data: {
                    patientUserId: updated.patientUserId,
                    providerType: updated.caregiverRole,
                    providerName: req.caregiver.name || 'Ayuxa Buddy',
                    visitDate: updated.checkInTime || new Date(),
                    checkOutTime,
                    notes: careSummary,
                    vitalsBp: bp || null,
                    vitalsPulse: pulse || null,
                    vitalsTemp: temperature || null,
                    vitalsSpo2: spo2 || null,
                    vitalsAlert,
                },
            });
        }

        if (vitalsAlert) {
            // The visit is already saved, so an alert that fails to send must not fail the check-out.
            try {
                await prisma.caregiverNotification.create({
                    data: {
                        profileId: req.caregiverProfile.id,
                        title: 'Abnormal Vitals Recorded',
                        body: `${updated.patientName}: ${vitalsAlert}. Inform the care team or doctor now.`,
                        category: 'shiftUpdate',
                        channels: ['push'],
                    },
                });
                if (updated.patientUserId) {
                    const links = await prisma.familyPatientLink.findMany({ where: { patientUserId: updated.patientUserId } });
                    await Promise.all(links.map((l) => prisma.connectNotification.create({
                        data: {
                            accountId: l.accountId,
                            title: 'Vitals Need Attention',
                            body: `${updated.patientName}: ${vitalsAlert}.`,
                            category: 'recordUpdated',
                        },
                    })));
                }
            } catch (e) {
                logger.error(`[Vitals] alert failed: ${e.message}`);
            }
        }

        res.json({ success: true, data: updated });
    } catch (error) {
        next(error);
    }
};

/** PUT /api/buddy/me/check-ins/:checkInId/tasks/:taskId */
const toggleTask = async (req, res, next) => {
    try {
        const task = await prisma.checkInTask.findUnique({ where: { id: req.params.taskId }, include: { checkIn: true } });
        if (!task || task.checkIn.profileId !== req.caregiverProfile.id || task.checkInId !== req.params.checkInId) {
            return res.status(404).json({ success: false, message: 'Task not found' });
        }
        const updated = await prisma.checkInTask.update({ where: { id: task.id }, data: { done: typeof req.body?.done === 'boolean' ? req.body.done : !task.done } });
        res.json({ success: true, data: updated });
    } catch (error) {
        next(error);
    }
};

/** POST /api/buddy/me/uploads */
const addUpload = async (req, res, next) => {
    try {
        if (!requireVerified(req, res)) return;
        const { fileName, fileUrl, category, patientCode, mobile } = req.body;
        let { patientUserId } = req.body;

        // The Patient ID must belong to an active patient, and the mobile must
        // be that patient's number — no free-text uploads against made-up IDs.
        const mobile10 = normalizeIndianMobile(mobile);
        if (!patientCode || !String(patientCode).trim()) {
            return res.status(422).json({ success: false, message: 'Patient ID is required.' });
        }
        if (!mobile10) {
            return res.status(422).json({ success: false, message: 'Enter a valid 10-digit patient mobile number.' });
        }
        const patient = await medicoRepo.findUserByUniqueUserId(String(patientCode).trim());
        if (!patient) {
            return res.status(404).json({ success: false, message: 'No active patient found with that Patient ID.' });
        }
        if (normalizeIndianMobile(patient.phone) !== mobile10) {
            return res.status(422).json({ success: false, message: "That mobile number doesn't match this patient's records." });
        }
        patientUserId = patient.id;

        const upload = await prisma.caregiverUpload.create({
            data: {
                profileId: req.caregiverProfile.id,
                patientUserId: patientUserId || null,
                fileName, fileUrl, category, patientCode: patient.uniqueUserId, mobile: mobile10,
                uploadedBy: req.caregiver.name || 'Ayuxa Buddy',
            },
        });

        if (patientUserId) {
            const links = await prisma.familyPatientLink.findMany({ where: { patientUserId } });
            await Promise.all(links.map((l) => prisma.connectNotification.create({
                data: {
                    accountId: l.accountId,
                    title: 'New Document Added',
                    body: `${category || 'A document'} was added to the care record by ${upload.uploadedBy}.`,
                    category: 'documentUploaded',
                },
            })));
        }

        res.status(201).json({ success: true, data: upload });
    } catch (error) {
        next(error);
    }
};

/** PUT /api/buddy/me/device-token  { token } — registers this device for push; null clears it (logout) */
const setDeviceToken = async (req, res, next) => {
    try {
        const token = req.body.token ? String(req.body.token) : null;
        if (token) await prisma.caregiverProfile.updateMany({ where: { fcmDeviceToken: token, NOT: { id: req.caregiverProfile.id } }, data: { fcmDeviceToken: null } });
        await prisma.caregiverProfile.update({ where: { id: req.caregiverProfile.id }, data: { fcmDeviceToken: token } });
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
};

/** PUT /api/buddy/me/notifications/:notificationId/read */
const markNotificationRead = async (req, res, next) => {
    try {
        const result = await prisma.caregiverNotification.updateMany({
            where: { id: req.params.notificationId, profileId: req.caregiverProfile.id },
            data: { read: true },
        });
        if (result.count === 0) return res.status(404).json({ success: false, message: 'Notification not found' });
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
};

/** PUT /api/buddy/me/notifications/read-all */
const markAllNotificationsRead = async (req, res, next) => {
    try {
        await prisma.caregiverNotification.updateMany({
            where: { profileId: req.caregiverProfile.id, read: false },
            data: { read: true },
        });
        res.json({ success: true });
    } catch (error) {
        next(error);
    }
};

// ─── Admin-facing ────────────────────────────

/** PUT /api/buddy/profiles/:caregiverId/kyc (admin) */
const setKycStatus = async (req, res, next) => {
    try {
        const { status } = req.body;
        const profile = await prisma.caregiverProfile.findUnique({ where: { caregiverId: req.params.caregiverId } });
        if (!profile) return res.status(404).json({ success: false, message: 'Caregiver profile not found' });

        // A decision already made can't be repeated (guards double-clicks and concurrent admins).
        if (profile.kycStatus === status) {
            return res.status(409).json({ success: false, message: `KYC is already ${status.toLowerCase()}.` });
        }

        const data = { kycStatus: status };
        if (status === 'ACCEPTED' && !profile.employeeId) data.employeeId = generateEmployeeId();

        const updated = await prisma.caregiverProfile.update({ where: { id: profile.id }, data });

        if (status === 'ACCEPTED' || status === 'REJECTED') {
            await prisma.caregiverNotification.create({
                data: {
                    profileId: profile.id,
                    title: status === 'ACCEPTED' ? 'KYC Approved' : 'KYC Needs Attention',
                    body: status === 'ACCEPTED'
                        ? 'Your KYC was approved. You can now continue with onboarding.'
                        : 'Your KYC could not be approved. Please check your documents and submit again.',
                    category: 'approval',
                    channels: ['push'],
                },
            });
        }
        res.json({ success: true, data: sanitizeProfile(updated) });
    } catch (error) {
        next(error);
    }
};

module.exports = {
    getMe, deleteAccount, updateMe, submitKyc, uploadPcc, acceptAgreement,
    createCheckInRecord, checkIn, checkOut, toggleTask, addUpload, markAllNotificationsRead, markNotificationRead, setDeviceToken,
    setKycStatus,
};
