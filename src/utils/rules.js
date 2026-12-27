// Pure business rules for Buddy / Live (no database access, so they are unit-testable).

/** How long after a shift ends the caregiver may still see the patient's phone and address. */
const ACCESS_WINDOW_MS = 3 * 60 * 60 * 1000;
const GEOFENCE_RADIUS_M = Number(process.env.GEOFENCE_RADIUS_M) || 500;

/** Metres between two {latitude, longitude} points. */
function distanceMeters(a, b) {
    const rad = (d) => (d * Math.PI) / 180;
    const dLat = rad(b.latitude - a.latitude);
    const dLng = rad(b.longitude - a.longitude);
    const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.latitude)) * Math.cos(rad(b.latitude)) * Math.sin(dLng / 2) ** 2;
    return Math.round(2 * 6371000 * Math.asin(Math.sqrt(h)));
}

const hasCoords = (p) => !!p && Number.isFinite(p.latitude) && Number.isFinite(p.longitude) && !(p.latitude === 0 && p.longitude === 0);

const sameAddress = (a, b) => {
    const n = (s) => String(s || '').toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
    return !!n(a) && n(a) === n(b);
};

/**
 * Decides a check-in from the device position and the patient's known places
 * ([{ text, latitude, longitude }]). Only a place that matches the visit address
 * can block: if the visit address has no coordinates we cannot say the
 * caregiver is in the wrong place, so the check-in is recorded as flagged.
 */
function assessLocation({ position, places, address, accuracy = 0, radius = GEOFENCE_RADIUS_M }) {
    if (!hasCoords(position)) return { status: 'NO_DEVICE_LOCATION', distance: null, blocked: false };
    const usable = (places || []).filter(hasCoords);
    const matching = usable.filter((p) => sameAddress(p.text, address));
    const pool = matching.length ? matching : usable;
    if (!pool.length) return { status: 'UNVERIFIED', distance: null, blocked: false };
    const distance = Math.min(...pool.map((p) => distanceMeters(position, p)));
    // Poor GPS indoors must not lock a caregiver out, but the allowance is capped.
    const allowed = radius + Math.min(Math.max(Number(accuracy) || 0, 0), 100);
    if (distance <= allowed) return { status: 'VERIFIED', distance, blocked: false };
    return matching.length ? { status: 'OUTSIDE', distance, blocked: true } : { status: 'UNVERIFIED', distance, blocked: false };
}

const num = (v) => {
    const m = String(v ?? '').match(/\d+(\.\d+)?/);
    return m ? Number(m[0]) : null;
};

/** Returns a list of human-readable reasons when recorded vitals need attention. */
function assessVitals({ bp, pulse, temperature, spo2 } = {}) {
    const alerts = [];
    const pressure = String(bp ?? '').match(/(\d{2,3})\s*\/\s*(\d{2,3})/);
    if (pressure) {
        const [sys, dia] = [Number(pressure[1]), Number(pressure[2])];
        if (sys >= 160 || dia >= 100) alerts.push(`High blood pressure ${sys}/${dia}`);
        else if (sys < 90 || dia < 60) alerts.push(`Low blood pressure ${sys}/${dia}`);
    }
    const p = num(pulse);
    if (p !== null && (p > 120 || p < 50)) alerts.push(`Abnormal pulse ${p} bpm`);
    const s = num(spo2);
    if (s !== null && s > 0 && s < 92) alerts.push(`Low SpO2 ${s}%`);
    let t = num(temperature);
    if (t !== null && t > 0) {
        if (t < 50) t = (t * 9) / 5 + 32; // entered in Celsius
        if (t >= 101 || t < 95) alerts.push(`Abnormal temperature ${temperature}`);
    }
    return alerts;
}

const accessExpired = (shiftEnd, now = Date.now()) => !!shiftEnd && now > new Date(shiftEnd).getTime() + ACCESS_WINDOW_MS;

/**
 * When a booked visit ends. Bookings are often saved as a bare date (midnight
 * UTC or midnight IST), which means "that day", not "over at midnight".
 */
function bookingEnd(booking) {
    const value = booking?.endDate || booking?.scheduledDate;
    if (!value) return null;
    const d = new Date(value);
    const minutes = d.getUTCHours() * 60 + d.getUTCMinutes();
    return minutes === 0 || minutes === 18 * 60 + 30 ? new Date(d.getTime() + 24 * 60 * 60 * 1000) : d;
}

/** "9876543210" -> "98XXXXXX10" */
function maskPhone(phone) {
    const d = String(phone || '').replace(/\D/g, '').slice(-10);
    if (!d) return '';
    if (d.length < 5) return 'X'.repeat(d.length);
    return `${d.slice(0, 2)}${'X'.repeat(d.length - 4)}${d.slice(-2)}`;
}

/** Offline actions carry the time they really happened; accept it only within the last 48 hours. */
function actionTime(clientTime, offline, now = Date.now()) {
    const t = offline && clientTime ? new Date(clientTime).getTime() : NaN;
    return Number.isFinite(t) && t <= now + 5 * 60 * 1000 && t >= now - 48 * 3600 * 1000 ? new Date(t) : new Date(now);
}

module.exports = { ACCESS_WINDOW_MS, GEOFENCE_RADIUS_M, distanceMeters, assessLocation, assessVitals, accessExpired, maskPhone, actionTime, bookingEnd };
