import {
    createCipheriv,
    createDecipheriv,
    createHmac,
    createSecretKey,
    hkdfSync,
    randomBytes,
    timingSafeEqual,
} from "node:crypto";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const QRCode = require("qrcode-terminal/vendor/QRCode/index.js");

const period = 30;
const digits = 6;
const maximumFailures = 8;
const cooldownSeconds = 300;
const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

export function authenticatorSetupKey(secret) {
    let bits = 0;
    let remainder = 0;
    let value = "";
    for (const byte of secret) {
        remainder = (remainder << 8) | byte;
        bits += 8;
        while (bits >= 5) {
            bits -= 5;
            value += alphabet[(remainder >>> bits) & 31];
        }
    }
    if (bits) value += alphabet[(remainder << (5 - bits)) & 31];
    return value;
}

export function totp(secret, counter) {
    const input = Buffer.alloc(8);
    input.writeBigUInt64BE(BigInt(counter));
    const mac = createHmac("sha1", secret).update(input).digest();
    const offset = mac[mac.length - 1] & 15;
    const value = mac.readUInt32BE(offset) & 0x7fffffff;
    return String(value % 10 ** digits).padStart(digits, "0");
}

export function authenticatorQr(secret) {
    const issuer = "Ladybird";
    const label = issuer + ":" + encodeURIComponent("Private MCP");
    const uri =
        "otpauth://totp/" +
        label +
        "?secret=" +
        authenticatorSetupKey(secret) +
        "&issuer=" +
        issuer +
        "&algorithm=SHA1&digits=" +
        digits +
        "&period=" +
        period;
    const qr = new QRCode(-1, 1);
    qr.addData(uri);
    qr.make();
    const size = qr.getModuleCount();
    const path = [];
    for (let row = 0; row < size; row += 1) {
        for (let col = 0; col < size; col += 1) {
            if (qr.isDark(row, col)) path.push("M" + (col + 4) + " " + (row + 4) + "h1v1h-1z");
        }
    }
    return (
        '<svg xmlns="http://www.w3.org/2000/svg" width="292" height="292" viewBox="0 0 ' +
        (size + 8) +
        " " +
        (size + 8) +
        '" role="img" aria-label="Código QR de Google Authenticator" shape-rendering="crispEdges">' +
        '<rect width="100%" height="100%" fill="white"/><path fill="black" d="' +
        path.join("") +
        '"/></svg>'
    );
}

export function createTotpGate(db, password, origin, now) {
    const key = createSecretKey(
        Buffer.from(
            hkdfSync("sha256", Buffer.from(password, "base64url"), origin, "codex-vps-demo totp encryption v1", 32)
        )
    );
    db.exec(
        "CREATE TABLE IF NOT EXISTS demo_totp_authenticator (slot INTEGER PRIMARY KEY CHECK(slot=1), seed BLOB NOT NULL, last_counter INTEGER NOT NULL);" +
            "CREATE TABLE IF NOT EXISTS demo_totp_pairing (slot INTEGER PRIMARY KEY CHECK(slot=1), reference TEXT NOT NULL, expires_at INTEGER NOT NULL);" +
            "CREATE TABLE IF NOT EXISTS demo_totp_rate (slot INTEGER PRIMARY KEY CHECK(slot=1), failures INTEGER NOT NULL, window_end INTEGER NOT NULL);"
    );
    const enrolled = db.prepare("SELECT seed, last_counter FROM demo_totp_authenticator WHERE slot=1");
    const approval = db.prepare("SELECT reference,expires_at FROM demo_totp_pairing WHERE slot=1");
    const consumeApproval = db.prepare("DELETE FROM demo_totp_pairing WHERE slot=1");
    const activate = db.prepare("INSERT INTO demo_totp_authenticator VALUES (1,?,?)");
    const advance = db.prepare("UPDATE demo_totp_authenticator SET last_counter=? WHERE slot=1 AND last_counter<?");
    const rate = db.prepare("SELECT failures,window_end FROM demo_totp_rate WHERE slot=1");
    const setRate = db.prepare("INSERT OR REPLACE INTO demo_totp_rate VALUES (1,?,?)");
    const clearRate = db.prepare("DELETE FROM demo_totp_rate WHERE slot=1");

    function isApproved(reference) {
        const row = approval.get();
        return typeof reference === "string" && row?.reference === reference && row.expires_at > now();
    }

    function encrypt(secret) {
        const nonce = randomBytes(12);
        const cipher = createCipheriv("aes-256-gcm", key, nonce);
        return Buffer.concat([nonce, cipher.update(secret), cipher.final(), cipher.getAuthTag()]);
    }

    function decrypt(seed) {
        const value = Buffer.from(seed);
        const decipher = createDecipheriv("aes-256-gcm", key, value.subarray(0, 12));
        decipher.setAuthTag(value.subarray(-16));
        return Buffer.concat([decipher.update(value.subarray(12, -16)), decipher.final()]);
    }

    function verify(input, enrollment) {
        db.exec("BEGIN IMMEDIATE");
        try {
            const epoch = now();
            const row = enrolled.get();
            const previousRate = rate.get();
            const limited = previousRate && previousRate.window_end > epoch && previousRate.failures >= maximumFailures;
            if (limited) {
                db.exec("COMMIT");
                return "locked";
            }
            if (enrollment ? row || !isApproved(enrollment.reference) : !row) {
                db.exec("COMMIT");
                return "inactive";
            }

            const secret = enrollment ? enrollment.secret : decrypt(row.seed);
            const counter = Math.floor(epoch / period);
            const submitted = typeof input === "string" ? input.replace(/[\s-]/g, "") : "";
            let accepted;
            if (/^\d{6}$/.test(submitted)) {
                const given = Buffer.from(submitted);
                for (const candidate of [counter, counter - 1, counter + 1]) {
                    if (candidate < 0 || candidate <= (row?.last_counter ?? -1)) continue;
                    if (timingSafeEqual(Buffer.from(totp(secret, candidate)), given)) accepted = candidate;
                }
            }
            if (accepted === undefined) {
                const currentWindow = previousRate && previousRate.window_end > epoch;
                setRate.run(
                    currentWindow ? previousRate.failures + 1 : 1,
                    currentWindow ? previousRate.window_end : epoch + cooldownSeconds
                );
                db.exec("COMMIT");
                return "invalid";
            }
            if (enrollment) {
                activate.run(encrypt(secret), accepted);
                consumeApproval.run();
            } else {
                advance.run(accepted, accepted);
            }
            clearRate.run();
            db.exec("COMMIT");
            return "accepted";
        } catch (error) {
            db.exec("ROLLBACK");
            throw error;
        }
    }

    return { enrolled: () => Boolean(enrolled.get()), isApproved, verify };
}
