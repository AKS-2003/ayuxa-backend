// ──────────────────────────────────────────────
//  Medico Repository
//  The ONLY place in this codebase allowed to query medico's tables.
//  Reads are unrestricted; the ONE sanctioned write is
//  createCaregiver() for Buddy self-signup — it only ever INSERTs a
//  brand-new `caregivers` row (same shape medico's own admin panel
//  creates), never updates or deletes an existing medico row. Every
//  other write Buddy/Connect need goes in this backend's own tables
//  (caregiver_profiles, caregiver_uploads, ayuxa_service_visits, ...).
// ──────────────────────────────────────────────

const crypto = require('crypto');
const medico = require('../config/medicoDatabase');

// Deleting a medico User is a soft delete: status flips to 'DELETED' and
// phone is mangled to `deleted_<uuid>_<original phone>` (to free up the
// unique constraint for reuse) — the row itself is never removed. Every
// patient-facing lookup below must exclude DELETED rows, or a phone
// number recycled by a new signup can resolve back to the old deleted
// account (either because the mangled phone still matches a last-10-digit
// suffix search, or because id/uniqueUserId lookups never touch phone at
// all and so never even see the mangling).

/**
 * Look up a medico patient (User) by phone. Tries an exact match first,
 * then falls back to a last-10-digit suffix match so +91/leading-zero/
 * spacing differences between what was typed and how medico stored the
 * number don't block lookups. Both branches exclude soft-deleted users.
 */
const findUserByPhone = async (phone) => {
    const exact = await medico.users.findFirst({ where: { phone, status: { not: 'DELETED' } } });
    if (exact) return exact;

    const last10 = String(phone || '').replace(/\D/g, '').slice(-10);
    if (last10.length !== 10) return null;
    return medico.users.findFirst({
        where: { phone: { endsWith: last10 }, status: { not: 'DELETED' } },
        orderBy: { createdAt: 'desc' },
    });
};

/** Look up a medico patient (User) by id, excluding soft-deleted accounts. */
const findUserById = (id) => medico.users.findFirst({ where: { id, status: { not: 'DELETED' } } });

/** Same as findUserById but includes soft-deleted accounts — admin support views only. */
const findUserByIdIncludingDeleted = (id) => medico.users.findUnique({ where: { id } });

/**
 * Look up a medico patient (User) by their public "Ayuxa ID"
 * (medico's uniqueUserId, e.g. MED-BLR-00001) — used by Ayuxa Connect's
 * family-linking flows. Excludes soft-deleted accounts — uniqueUserId
 * isn't mangled on delete, so a deleted patient would otherwise still
 * resolve here.
 */
const findUserByUniqueUserId = (uniqueUserId) =>
    medico.users.findFirst({ where: { uniqueUserId, status: { not: 'DELETED' } } });

/**
 * True if `phone` is a registered emergency contact for the given patient
 * (a patient can have multiple emergency contacts) — used by Ayuxa
 * Connect's "Emergency Contact" login mode.
 */
const isEmergencyContactForUser = async (userId, phone) => {
    // Compare the last 10 digits so +91 / spacing differences between how the
    // contact was saved and how they type it at login don't lock them out.
    const last10 = (n) => String(n || '').replace(/\D/g, '').slice(-10);
    const contacts = await medico.emergency_contacts.findMany({ where: { userId } });
    return contacts.some((c) => last10(c.phone) === last10(phone));
};

/**
 * Look up a medico caregiver by phone — used for Buddy login. Tries an
 * exact match first (fast path), then falls back to a last-10-digit
 * suffix match so +91/leading-zero/spacing differences between what the
 * caregiver typed and how medico stored the number don't block login.
 */
const findCaregiverByPhone = async (phone) => {
    const exact = await medico.caregivers.findUnique({ where: { phone } });
    if (exact) return exact;

    const last10 = String(phone || '').replace(/\D/g, '').slice(-10);
    if (last10.length !== 10) return null;
    return medico.caregivers.findFirst({ where: { phone: { endsWith: last10 } } });
};

/** Look up a medico caregiver by email — used for Buddy email-OTP login. */
const findCaregiverByEmail = (email) => medico.caregivers.findFirst({ where: { email } });

/** Look up a medico caregiver by id. */
const findCaregiversByIds = (ids) =>
    ids.length ? medico.caregivers.findMany({ where: { id: { in: ids } }, select: { id: true, name: true, email: true, phone: true } }) : [];

/** Ids of medico caregivers whose name, email or phone contains [term]. */
const searchCaregiverIds = async (term) => {
    const rows = await medico.caregivers.findMany({
        where: { OR: [{ name: { contains: term, mode: 'insensitive' } }, { email: { contains: term, mode: 'insensitive' } }, { phone: { contains: term } }] },
        select: { id: true },
        take: 500,
    });
    return rows.map((r) => r.id);
};

/** One-line default address for a patient (used to pre-fill assignments), or null. */
const getDefaultAddress = async (userId) => {
    const a = await medico.addresses.findFirst({ where: { userId }, orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }] });
    if (!a) return null;
    const line = [a.line1 || a.addressLine1, a.line2 || a.addressLine2, a.landmark, a.cityName || a.city, a.state, a.pincode].filter(Boolean).join(', ');
    return { text: line, latitude: a.latitude, longitude: a.longitude };
};

/** Every saved address of a patient that could be a visit location (text + coordinates). */
const listAddressPlaces = async (userId) => {
    const rows = await medico.addresses.findMany({ where: { userId } });
    return rows.map((a) => ({
        text: [a.line1 || a.addressLine1, a.line2 || a.addressLine2, a.landmark, a.cityName || a.city, a.state, a.pincode].filter(Boolean).join(', '),
        latitude: a.latitude,
        longitude: a.longitude,
    }));
};

const findCaregiverById = (id) => medico.caregivers.findUnique({ where: { id }, include: { cities: { select: { name: true } } } });

/** A patient's medico-side health reports (for display alongside Ayuxa's own records). */
const listHealthReportsForUser = (userId) =>
    medico.health_reports.findMany({ where: { userId }, orderBy: { reportDate: 'desc' } });

/** A patient's medico-side emergency contacts. */
const listEmergencyContactsForUser = (userId) =>
    medico.emergency_contacts.findMany({ where: { userId } });

/**
 * A patient's active/most-recent subscriptions with plan details — read
 * only (see connect.controller.js: family accounts can't authenticate as
 * the patient in medico, so real payment actions aren't proxied here).
 */
const listSubscriptionsForUser = (userId) =>
    medico.subscriptions.findMany({
        where: { userId },
        include: { plans_subscriptions_planIdToplans: true },
        orderBy: { createdAt: 'desc' },
    });


/** Visible plans of one planType (CARE | HOMEMAKER) with benefits + billing cycles, like medico's /plans/by-category (COMPANION inherits Lifeline benefits). */
/** A visible plan by id (used to price a checkout server-side). */
const findPlanById = (id) => medico.plans.findFirst({ where: { id, isVisible: true } });

const listPlansByType = async (planType) => {
    const include = { plan_benefits: { orderBy: { displayOrder: 'asc' } }, plan_billing_cycles: true };
    const plans = await medico.plans.findMany({ where: { planType: planType.toUpperCase(), isVisible: true }, orderBy: { sortOrder: 'asc' }, include });
    const isCompanion = (p) => (p.name || '').toUpperCase().includes('COMPANION') || p.metadata?.code === 'COMPANION';
    const lifeline = plans.some(isCompanion)
        ? await medico.plans.findFirst({ where: { OR: [{ name: { contains: 'Lifeline', mode: 'insensitive' } }, { name: { contains: 'Care Plan', mode: 'insensitive' } }] }, include })
        : null;
    return plans.map((p) => {
        const inherited = isCompanion(p) && lifeline ? lifeline.plan_benefits.map((b) => ({ ...b, id: `inherited-${b.id}`, planId: p.id })) : [];
        const { plan_benefits, plan_billing_cycles, ...rest } = p;
        return { ...rest, planBenefits: [...inherited, ...plan_benefits], billingCycles: plan_billing_cycles };
    });
};

/** A patient's memberships grouped by planType, like medico's /subscriptions/me/memberships. */
const getMembershipsForUser = async (userId) => {
    const include = { plans_subscriptions_planIdToplans: true, plans_subscriptions_scheduledPlanIdToplans: true };
    const toItem = (sub, o = {}) => {
        const plan = sub.plans_subscriptions_planIdToplans;
        return {
            id: sub.id, planId: sub.planId, planName: plan.name, planType: plan.planType,
            maxConcurrent: plan.maxConcurrent, tierLevel: plan.tierLevel, status: sub.status,
            billingCycle: sub.billingCycle, startDate: sub.startDate, expiryDate: sub.expiryDate,
            daysRemaining: Math.max(0, Math.floor((new Date(sub.expiryDate) - new Date()) / 86400000)),
            amount: sub.amount, autoRenew: sub.autoRenew,
            scheduledDowngrade: sub.plans_subscriptions_scheduledPlanIdToplans
                ? { planId: sub.scheduledPlanId, planName: sub.plans_subscriptions_scheduledPlanIdToplans.name, activatesOn: sub.scheduledChangeDate } : null,
            ...o,
        };
    };
    const live = await medico.subscriptions.findMany({
        where: { userId, status: { in: ['ACTIVE', 'SCHEDULED_DOWNGRADE', 'EXPIRING'] }, expiryDate: { gte: new Date() } },
        include, orderBy: { createdAt: 'desc' },
    });
    const grouped = {};
    for (const sub of live) (grouped[sub.plans_subscriptions_planIdToplans.planType || 'CARE'] ||= []).push(toItem(sub));
    for (const cat of ['CARE', 'HOMEMAKER']) {
        if (grouped[cat]?.length) continue;
        // PAYMENT_PENDING / failed checkouts were never paid for, so they must not show up as an "expired" plan with a future date.
        const last = await medico.subscriptions.findFirst({ where: { userId, status: { in: ['ACTIVE', 'EXPIRED', 'EXPIRING', 'CANCELLED', 'UPGRADED', 'SCHEDULED_DOWNGRADE'] }, plans_subscriptions_planIdToplans: { planType: cat } }, include, orderBy: { expiryDate: 'desc' } });
        if (last) grouped[cat] = [toItem(last, { status: last.status === 'CANCELLED' ? 'CANCELLED' : 'EXPIRED', daysRemaining: 0, scheduledDowngrade: null })];
    }
    return { memberships: grouped, categories: Object.keys(grouped) };
};

/** A patient's payment history — read only, same reasoning as above. */
const listPaymentsForUser = (userId) =>
    medico.payments.findMany({ where: { userId }, orderBy: { createdAt: 'desc' } });

/** A caregiver's medico-side bookings — used to seed Buddy check-in screens. */
const listBookingsForCaregiver = (caregiverId) =>
    medico.bookings.findMany({
        where: { caregiverId },
        orderBy: { scheduledDate: 'desc' },
        include: { users: { select: { id: true, name: true, phone: true } } },
    });

const findBookingById = (id) => medico.bookings.findUnique({ where: { id } });

/** Cities a new caregiver can be assigned to (defaults new signups to the first enabled city). */
const listEnabledCities = () =>
    medico.cities.findMany({ where: { isEnabled: true }, orderBy: { name: 'asc' }, select: { id: true, name: true, code: true } });

/** Paginated/searchable medico patients (Users) — admin panel's Connect patient lookup. */
// Soft-deleted patients (status 'DELETED') are excluded: they can't be
// assigned or linked, so listing them only leads to "account not found" errors.
const userSearchWhere = (search) => ({
    status: { not: 'DELETED' },
    ...(search && {
        OR: [
            { name: { contains: search, mode: 'insensitive' } },
            { phone: { contains: search } },
            { uniqueUserId: { contains: search, mode: 'insensitive' } },
        ],
    }),
});

const listUsers = ({ skip, take, search }) =>
    medico.users.findMany({ where: userSearchWhere(search), skip, take, orderBy: { createdAt: 'desc' } });

const countUsers = (search) => medico.users.count({ where: userSearchWhere(search) });

/**
 * The one sanctioned write into medico's schema: creates a brand-new
 * `caregivers` row for Buddy self-signup, identical in shape to what
 * medico's own admin panel writes (see medico/backend/src/controllers/
 * caregiver.controller.js `createCaregiver`). Never updates or deletes
 * an existing medico row.
 */
const createCaregiver = ({ name, phone, email, cityId }) =>
    medico.caregivers.create({
        data: {
            id: crypto.randomUUID(),
            name,
            phone,
            email,
            cityId,
            updatedAt: new Date(),
        },
    });

/** Updates name/email/specialization on an existing medico caregiver row (never touches other fields). */
const updateCaregiverProfile = (id, { name, email, specialization }) =>
    medico.caregivers.update({
        where: { id },
        data: {
            ...(name !== undefined && { name }),
            ...(email !== undefined && { email }),
            ...(specialization !== undefined && { specialization }),
            updatedAt: new Date(),
        },
    });

/**
 * Updates name+phone on an existing emergency_contacts row for a patient —
 * emergency_contact_card.dart's edit action. `id` has no compound unique
 * with `userId` in medico's schema, so ownership is verified with a fetch
 * first — the caller (connect.controller.js) must never skip this check,
 * since it's what stops a family account from editing a contact on a
 * patient it isn't linked to.
 */
const updateEmergencyContact = async (userId, contactId, { name, phone, relationship }) => {
    const existing = await medico.emergency_contacts.findUnique({ where: { id: contactId } });
    if (!existing || existing.userId !== userId) return null;

    return medico.emergency_contacts.update({
        where: { id: contactId },
        data: {
            ...(name !== undefined && { name }),
            ...(phone !== undefined && { phone }),
            ...(relationship !== undefined && { relationship }),
            updatedAt: new Date(),
        },
    });
};

/**
 * Adds an emergency contact exactly the way medico's own app does
 * (user.controller.js addEmergencyContact): one row in emergency_contacts.
 */
const createEmergencyContact = (userId, { name, phone, relationship }) =>
    medico.emergency_contacts.create({
        data: { id: require('crypto').randomUUID(), userId, name, phone, relationship, updatedAt: new Date() },
    });

/** Removes a contact, but only if it belongs to [userId]. */
const deleteEmergencyContact = async (userId, contactId) => {
    const existing = await medico.emergency_contacts.findUnique({ where: { id: contactId } });
    if (!existing || existing.userId !== userId) return false;
    await medico.emergency_contacts.delete({ where: { id: contactId } });
    return true;
};

module.exports = {
    findUserByPhone,
    findUserById,
    findUserByIdIncludingDeleted,
    findUserByUniqueUserId,
    isEmergencyContactForUser,
    findCaregiverByPhone,
    findCaregiverByEmail,
    findCaregiverById,
    findCaregiversByIds,
    searchCaregiverIds,
    getDefaultAddress,
    listAddressPlaces,
    listHealthReportsForUser,
    listEmergencyContactsForUser,
    listSubscriptionsForUser,
    listPaymentsForUser,
    listPlansByType,
    findPlanById,
    getMembershipsForUser,
    listBookingsForCaregiver,
    findBookingById,
    listEnabledCities,
    listUsers,
    countUsers,
    createCaregiver,
    updateCaregiverProfile,
    updateEmergencyContact,
    createEmergencyContact,
    deleteEmergencyContact,
};
