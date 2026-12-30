// RF Hunter — SubGHz Brute / Capture-Neighbor / De Bruijn for Cardputer + CC1101
// Designed for custom Bruce Cyber Cyan fork (240x135, mquickjs ES5, txPulses API)

var display = require('display');
var keyboard = require('keyboard');
var dialog = require('dialog');
var subghz = require('subghz');
var storage = require('storage');
var audio = require('audio');

// Theme colors (inherits Cyber Cyan from firmware globals if present)
var C_BG  = (typeof BRUCE_BGCOLOR  !== 'undefined') ? BRUCE_BGCOLOR  : 0x0000;
var C_PRI = (typeof BRUCE_PRICOLOR !== 'undefined') ? BRUCE_PRICOLOR : 0x073F;
var C_SEC = (typeof BRUCE_SECCOLOR !== 'undefined') ? BRUCE_SECCOLOR : 0x03B6;
var C_WHT = 0xFFFF;
var C_GRN = 0x07E0;
var C_YEL = 0xFFE0;
var C_RED = 0xF800;
var C_GRY = 0x4208;

var W = display.width();
var H = display.height();

// Protocol presets (timings in microseconds)
// enc: 'came' (gap+high), 'princeton' (high+gap), 'custom' (subghz.transmit)
var PROTOCOLS = [
    { name: "CAME 12b",       subProto: "CAME",        bits: 12, te: 320,  rep: 4, freq: 433.92, enc: "came",      pilot: -11520, debruijn: true  },
    { name: "Nice FLO 12b",   subProto: "Nice FLO",    bits: 12, te: 700,  rep: 4, freq: 433.92, enc: "came",      pilot: -25200, debruijn: true  },
    { name: "Princeton 24b",  subProto: "Princeton",   bits: 24, te: 350,  rep: 4, freq: 433.92, enc: "princeton", pilot: -10850, debruijn: false },
    { name: "GateTX 24b",     subProto: "GateTX",      bits: 24, te: 350,  rep: 4, freq: 433.92, enc: "gatetx",    pilot: -10850, debruijn: false },
    { name: "Linear 10b",     subProto: "Linear",      bits: 10, te: 500,  rep: 4, freq: 300.00, enc: "princeton", pilot: -18000, debruijn: true  },
    { name: "Chamberlain 9b", subProto: "Chamberlain", bits: 9,  te: 1000, rep: 4, freq: 390.00, enc: "princeton", pilot: -39000, debruijn: true  },
    { name: "Custom (CLI)",   subProto: "Princeton",   bits: 24, te: 174,  rep: 6, freq: 433.92, enc: "custom",    pilot: -10000, debruijn: false }
];

var FREQUENCIES = [300.00, 310.00, 315.00, 318.00, 390.00, 433.92, 868.35, 915.00];

// Active configuration
var cfg = {
    protoIdx: 0,
    freq: 433.92,
    startVal: 0x000,
    rangeBits: 12,
    te: 320,
    repeat: 4,
    delayMs: 30,
    sound: true
};

function beep(freq, dur) {
    if (!cfg.sound) return;
    try { audio.tone(freq, dur, true); } catch (e) {}
}

function padHex(val, bits) {
    var digits = Math.ceil(bits / 4);
    var s = (val >>> 0).toString(16).toUpperCase();
    while (s.length < digits) s = "0" + s;
    return s;
}

function formatSubKey(val) {
    // Flipper/Bruce 8-byte space-separated hex key: "00 00 00 00 00 00 0A BC"
    var s = (val >>> 0).toString(16).toUpperCase();
    while (s.length < 16) s = "0" + s;
    var out = "";
    for (var i = 0; i < 16; i += 2) {
        if (i > 0) out += " ";
        out += s.substring(i, i + 2);
    }
    return out;
}

function applyPreset(idx) {
    var p = PROTOCOLS[idx];
    cfg.protoIdx = idx;
    cfg.freq = p.freq;
    cfg.te = p.te;
    cfg.repeat = p.rep;
    cfg.rangeBits = (p.bits <= 12) ? p.bits : 8;
    cfg.startVal = (p.bits <= 12) ? 0 : 0x445700;
}

// Build pulse array for a single code according to protocol
function buildPulses(proto, val, te, repeat) {
    var pulses = [];
    var bits = proto.bits;
    var r, i, bit;
    for (r = 0; r < repeat; r++) {
        if (proto.enc === "came") {
            // Pilot gap + start bit
            pulses.push(proto.pilot);
            pulses.push(te);
            for (i = bits - 1; i >= 0; i--) {
                bit = (val >>> i) & 1;
                if (bit) {
                    pulses.push(-2 * te);
                    pulses.push(te);
                } else {
                    pulses.push(-te);
                    pulses.push(2 * te);
                }
            }
        } else if (proto.enc === "gatetx") {
            pulses.push(te);
            pulses.push(proto.pilot);
            for (i = bits - 1; i >= 0; i--) {
                bit = (val >>> i) & 1;
                if (bit) {
                    pulses.push(2 * te);
                    pulses.push(-te);
                } else {
                    pulses.push(te);
                    pulses.push(-2 * te);
                }
            }
        } else {
            // Princeton / Linear / Chamberlain (1:3 vs 3:1)
            for (i = bits - 1; i >= 0; i--) {
                bit = (val >>> i) & 1;
                if (bit) {
                    pulses.push(3 * te);
                    pulses.push(-te);
                } else {
                    pulses.push(te);
                    pulses.push(-3 * te);
                }
            }
            pulses.push(te);
            pulses.push(proto.pilot);
        }
    }
    return pulses;
}

function sendSingleCode(proto, val, txReady) {
    if (proto.enc === "custom" || !txReady) {
        var hex = padHex(val, proto.bits);
        var freqHz = Math.round(cfg.freq * 1000000);
        return subghz.transmit(hex, freqHz, cfg.te, cfg.repeat);
    }
    var pulses = buildPulses(proto, val, cfg.te, cfg.repeat);
    return subghz.txPulses(pulses);
}

function saveSubFile(proto, val) {
    try { storage.mkdir("/BruceRF"); } catch (e) {}
    var hex = padHex(val, proto.bits);
    var safeProto = proto.subProto.replace(/ /g, "_");
    var path = "/BruceRF/hunter_" + safeProto + "_" + hex + ".sub";
    var freqHz = Math.round(cfg.freq * 1000000);
    var content =
        "Filetype: Flipper SubGhz Key File\n" +
        "Version: 1\n" +
        "Frequency: " + freqHz + "\n" +
        "Preset: FuriHalSubGhzPresetOok650Async\n" +
        "Protocol: " + proto.subProto + "\n" +
        "Bit: " + proto.bits + "\n" +
        "Key: " + formatSubKey(val) + "\n" +
        "TE: " + cfg.te + "\n";
    var ok = storage.write(path, content, "write");
    if (ok) beep(1400, 60);
    else beep(300, 120);
    return ok ? path : "";
}

// ============================================================================
// Cyber Cyan HUD Renderer (240x135)
// ============================================================================
function drawHudFrame(title, subtitle) {
    display.fill(C_BG);
    display.drawFillRect(0, 0, W, 18, C_SEC);
    display.setTextSize(1);
    display.setTextColor(C_WHT);
    display.drawString(title, 6, 5);
    display.setTextColor(C_PRI);
    display.drawString(subtitle, W - subtitle.length * 6 - 6, 5);
    display.drawRect(0, 0, W, H, C_PRI);
    // Footer bar
    display.drawFastHLine(2, H - 15, W - 4, C_SEC);
    display.setTextColor(C_PRI);
    display.drawString("SPC:Pause ,/:Step ENT:Tx S:Save", 6, H - 11);
}

function updateHud(val, idx, total, proto, paused, statusMsg, etaSec) {
    // Status badge
    display.drawFillRect(6, 22, W - 12, 14, C_BG);
    display.setTextSize(1);
    if (paused) {
        display.setTextColor(C_YEL);
        display.drawString("[PAUSED]  ESC:Exit", 8, 24);
    } else {
        display.setTextColor(C_GRN);
        display.drawString("[TX RUN]  ESC:Stop", 8, 24);
    }
    var pct = total > 0 ? Math.floor((idx * 100) / total) : 0;
    var pctStr = pct + "%";
    display.setTextColor(C_WHT);
    display.drawString(pctStr, W - pctStr.length * 6 - 8, 24);

    // Big HEX code
    display.drawFillRect(6, 38, W - 12, 30, C_BG);
    display.setTextSize(2);
    display.setTextColor(C_PRI);
    var hexStr = "0x" + padHex(val, proto.bits);
    display.drawString(hexStr, 10, 44);

    // Index & ETA
    display.setTextSize(1);
    display.setTextColor(C_WHT);
    display.drawFillRect(6, 70, W - 12, 14, C_BG);
    var info = idx + "/" + total + "  te:" + cfg.te + "  ETA:" + etaSec + "s";
    display.drawString(info, 8, 72);

    // Progress bar
    var bx = 8, by = 88, bw = W - 16, bh = 10;
    display.drawRect(bx, by, bw, bh, C_SEC);
    display.drawFillRect(bx + 1, by + 1, bw - 2, bh - 2, C_BG);
    var fillW = total > 0 ? Math.floor(((bw - 2) * idx) / total) : 0;
    if (fillW > 0) display.drawFillRect(bx + 1, by + 1, fillW, bh - 2, paused ? C_YEL : C_PRI);

    // Bottom status message
    display.drawFillRect(6, 102, W - 12, 14, C_BG);
    if (statusMsg) {
        display.setTextColor(C_GRN);
        display.drawString(statusMsg, 8, 104);
    }
}

function readKeyAction() {
    if (keyboard.getEscPress()) return "ESC";
    if (keyboard.getSelPress()) return "ENTER";
    var keys = keyboard.getKeysPressed();
    if (!keys || keys.length === 0) return "";
    var k = keys[0];
    if (k === " ") return "PAUSE";
    if (k === ",") return "PREV";
    if (k === "/") return "NEXT";
    if (k === "s" || k === "S") return "SAVE";
    if (k === "\n" || k === "\r") return "ENTER";
    return "";
}

// ============================================================================
// Mode 1: Interactive Step Brute-Force
// ============================================================================
function runInteractiveBrute(startVal, count, customTitle) {
    var proto = PROTOCOLS[cfg.protoIdx];
    var txReady = false;
    if (proto.enc !== "custom") {
        txReady = subghz.txSetup(cfg.freq);
        if (!txReady) {
            dialog.error("CC1101 txSetup failed!", true);
            return;
        }
    }

    var title = customTitle || proto.name;
    var sub = cfg.freq.toFixed(2) + "MHz";
    drawHudFrame(title, sub);

    var idx = 0;
    var paused = false;
    var statusMsg = "";
    var startMs = now();
    var sentCount = 0;

    try {
        while (idx < count) {
            var curVal = (startVal + idx) >>> 0;
            var elapsed = (now() - startMs) / 1000;
            var rate = (sentCount > 2 && elapsed > 0.2) ? (sentCount / elapsed) : 10;
            var eta = Math.max(0, Math.round((count - idx) / rate));

            updateHud(curVal, idx + 1, count, proto, paused, statusMsg, eta);

            if (!paused) {
                var ok = sendSingleCode(proto, curVal, txReady);
                sentCount++;
                if (!ok) statusMsg = "TX error! Check CC1101";

                // Poll keyboard during delay
                var waitEnd = now() + cfg.delayMs;
                var action = "";
                while (now() < waitEnd) {
                    action = readKeyAction();
                    if (action !== "") break;
                    delay(10);
                }
                if (action === "") action = readKeyAction();

                if (action === "ESC") {
                    break;
                } else if (action === "PAUSE") {
                    paused = true;
                    statusMsg = "Paused at 0x" + padHex(curVal, proto.bits);
                    beep(900, 35);
                    delay(180);
                    continue;
                } else if (action === "SAVE") {
                    paused = true;
                    var saved = saveSubFile(proto, curVal);
                    statusMsg = saved ? "Saved: " + saved.substring(9) : "Save failed!";
                    delay(200);
                    continue;
                } else if (action === "PREV") {
                    paused = true;
                    if (idx > 0) idx--;
                    statusMsg = "Stepped back (paused)";
                    delay(150);
                    continue;
                } else if (action === "ENTER") {
                    sendSingleCode(proto, curVal, txReady);
                    statusMsg = "Re-sent 0x" + padHex(curVal, proto.bits);
                    delay(150);
                    continue;
                }
                idx++;
            } else {
                // Paused loop: fine-tune exact code
                var pAct = readKeyAction();
                if (pAct === "ESC") {
                    break;
                } else if (pAct === "PAUSE") {
                    paused = false;
                    statusMsg = "Resumed";
                    startMs = now();
                    sentCount = 0;
                    beep(1100, 35);
                    delay(180);
                } else if (pAct === "PREV") {
                    if (idx > 0) idx--;
                    curVal = (startVal + idx) >>> 0;
                    sendSingleCode(proto, curVal, txReady);
                    statusMsg = "Back -> TX 0x" + padHex(curVal, proto.bits);
                    beep(700, 20);
                    delay(160);
                } else if (pAct === "NEXT") {
                    if (idx < count - 1) idx++;
                    curVal = (startVal + idx) >>> 0;
                    sendSingleCode(proto, curVal, txReady);
                    statusMsg = "Next -> TX 0x" + padHex(curVal, proto.bits);
                    beep(850, 20);
                    delay(160);
                } else if (pAct === "ENTER") {
                    sendSingleCode(proto, curVal, txReady);
                    statusMsg = "Sent 0x" + padHex(curVal, proto.bits);
                    beep(1000, 25);
                    delay(180);
                } else if (pAct === "SAVE") {
                    var sp = saveSubFile(proto, curVal);
                    statusMsg = sp ? "Saved: " + sp.substring(9) : "Save failed!";
                    delay(250);
                } else {
                    delay(25);
                }
            }
        }
    } finally {
        if (txReady) subghz.txEnd();
    }

    if (idx >= count) {
        beep(1500, 80);
        dialog.success("Done! Sent " + count + " codes", true);
    }
}

// ============================================================================
// Mode 2: Capture Signal -> Neighbor Brute
// ============================================================================
function parseSubField(text, fieldName) {
    var lines = text.split("\n");
    var prefix = fieldName + ":";
    for (var i = 0; i < lines.length; i++) {
        if (lines[i].indexOf(prefix) === 0) {
            return lines[i].substring(prefix.length).replace(/^\s+|\s+$/g, "");
        }
    }
    return "";
}

function runCaptureAndBrute() {
    display.fill(C_BG);
    display.drawFillRect(0, 0, W, 18, C_SEC);
    display.setTextSize(1);
    display.setTextColor(C_WHT);
    display.drawString("Capture -> Neighbor Brute", 6, 5);
    display.setTextColor(C_PRI);
    display.drawString("Freq: " + cfg.freq.toFixed(2) + " MHz", 10, 34);
    display.setTextColor(C_WHT);
    display.drawString("Press remote button now...", 10, 54);
    display.drawString("(Waiting up to 10s)", 10, 72);

    subghz.setFrequency(cfg.freq);
    var raw = subghz.read(10);
    if (!raw || raw.length === 0) {
        dialog.warning("No signal captured", true);
        return;
    }

    var pName = parseSubField(raw, "Protocol");
    var fStr  = parseSubField(raw, "Frequency");
    var bStr  = parseSubField(raw, "Bit");
    var kStr  = parseSubField(raw, "Key");
    var teStr = parseSubField(raw, "TE");

    if (!kStr) {
        dialog.warning("Captured RAW (no Key field).\nTry ProtoPirate for RAW.", true);
        return;
    }

    // Parse last 8 hex digits of Key (up to 32-bit value)
    var hexClean = kStr.replace(/\s+/g, "");
    if (hexClean.length > 8) hexClean = hexClean.substring(hexClean.length - 8);
    var capVal = parseInt(hexClean, 16) >>> 0;
    var capFreq = fStr ? (parseInt(fStr, 10) / 1000000) : cfg.freq;
    var capTe = teStr ? parseInt(teStr, 10) : cfg.te;

    // Match protocol preset if known
    var matchedIdx = cfg.protoIdx;
    for (var i = 0; i < PROTOCOLS.length; i++) {
        if (pName && pName.toLowerCase().indexOf(PROTOCOLS[i].subProto.toLowerCase()) >= 0) {
            matchedIdx = i;
            break;
        }
    }
    cfg.protoIdx = matchedIdx;
    cfg.freq = capFreq;
    if (capTe > 50 && capTe < 5000) cfg.te = capTe;

    beep(1300, 60);

    var radOpts = {};
    radOpts["+/- 16  (33 codes)"]   = "16";
    radOpts["+/- 64  (129 codes)"]  = "64";
    radOpts["+/- 256 (513 codes)"]  = "256";
    radOpts["+/- 1024 (2049 codes)"] = "1024";
    radOpts["Cancel"] = "";

    dialog.info(
        "Captured: " + (pName || "Unknown") + "\n" +
        "Key: 0x" + padHex(capVal, PROTOCOLS[cfg.protoIdx].bits) + "\n" +
        "Freq: " + cfg.freq.toFixed(2) + " MHz | TE: " + cfg.te,
        true
    );

    var radChoice = dialog.choice(radOpts);
    if (!radChoice) return;
    var radius = parseInt(radChoice, 10);
    var startV = (capVal >= radius) ? (capVal - radius) : 0;
    var totalC = radius * 2 + 1;

    runInteractiveBrute(startV, totalC, "Neighbor: " + PROTOCOLS[cfg.protoIdx].name);
}

// ============================================================================
// Mode 3: Fast De Bruijn B(2, n) for 9..12-bit protocols
// ============================================================================
function generateDeBruijnPacked(n) {
    // FKM algorithm, stores bits packed into byte array (~514 bytes for n=12)
    var totalBits = (1 << n) + n - 1;
    var packed = [];
    var bitCount = 0;
    var curByte = 0;
    var curPos = 0;

    function pushBit(b) {
        if (b) curByte |= (1 << curPos);
        curPos++;
        bitCount++;
        if (curPos === 8) {
            packed.push(curByte);
            curByte = 0;
            curPos = 0;
        }
    }

    var a = [];
    for (var i = 0; i <= 2 * n; i++) a.push(0);

    function db(t, p) {
        if (t > n) {
            if (n % p === 0) {
                for (var j = 1; j <= p; j++) pushBit(a[j]);
            }
        } else {
            a[t] = a[t - p];
            db(t + 1, p);
            for (var v = a[t - p] + 1; v < 2; v++) {
                a[t] = v;
                db(t + 1, t);
            }
        }
    }

    db(1, 1);
    // Wrap around first (n-1) bits so every n-bit window appears
    for (var k = 0; k < n - 1; k++) {
        var b0 = (packed[k >> 3] >> (k & 7)) & 1;
        pushBit(b0);
    }
    if (curPos > 0) packed.push(curByte);
    return { bytes: packed, length: totalBits };
}

function getPackedBit(packed, idx) {
    return (packed[idx >> 3] >> (idx & 7)) & 1;
}

function runDeBruijn() {
    var proto = PROTOCOLS[cfg.protoIdx];
    if (!proto.debruijn) {
        dialog.warning("De Bruijn is for 9..12-bit protocols\n(CAME, Nice FLO, Linear, Chamberlain).\nSwitch protocol first!", true);
        return;
    }

    var n = proto.bits;
    var te = cfg.te;
    drawHudFrame("De Bruijn " + proto.name, cfg.freq.toFixed(2) + "MHz");
    display.setTextSize(1);
    display.setTextColor(C_PRI);
    display.drawString("Generating B(2," + n + ") sequence...", 10, 48);

    var seq = generateDeBruijnPacked(n);
    var txReady = subghz.txSetup(cfg.freq);
    if (!txReady) {
        dialog.error("CC1101 txSetup failed!", true);
        return;
    }

    var chunkBits = 64;
    var totalCodes = 1 << n;
    var bitIdx = 0;
    var paused = false;
    var narrowed = false;
    var narrowStart = 0;
    var startMs = now();

    try {
        while (bitIdx < seq.length) {
            // Reconstruct current n-bit window value for display
            var winVal = 0;
            for (var b = 0; b < n && (bitIdx + b) < seq.length; b++) {
                winVal = (winVal << 1) | getPackedBit(seq.bytes, bitIdx + b);
            }

            var pct = Math.floor((bitIdx * 100) / seq.length);
            var elapsed = (now() - startMs) / 1000;
            var rate = (bitIdx > chunkBits && elapsed > 0.2) ? (bitIdx / elapsed) : 200;
            var eta = Math.max(0, Math.round((seq.length - bitIdx) / rate));

            updateHud(winVal, Math.min(bitIdx, totalCodes), totalCodes, proto, paused,
                paused ? "SPC:Resume ENT:Pinpoint ESC:Exit" : "De Bruijn stream (" + chunkBits + "b/burst)", eta);

            if (!paused) {
                var pulses = [];
                var endBit = Math.min(seq.length, bitIdx + chunkBits);
                if (proto.enc === "came") {
                    pulses.push(proto.pilot);
                    pulses.push(te);
                    for (var i = bitIdx; i < endBit; i++) {
                        if (getPackedBit(seq.bytes, i)) {
                            pulses.push(-2 * te);
                            pulses.push(te);
                        } else {
                            pulses.push(-te);
                            pulses.push(2 * te);
                        }
                    }
                } else {
                    for (var j = bitIdx; j < endBit; j++) {
                        if (getPackedBit(seq.bytes, j)) {
                            pulses.push(3 * te);
                            pulses.push(-te);
                        } else {
                            pulses.push(te);
                            pulses.push(-3 * te);
                        }
                    }
                    pulses.push(te);
                    pulses.push(proto.pilot);
                }

                subghz.txPulses(pulses);

                var act = readKeyAction();
                if (act === "ESC") break;
                if (act === "PAUSE") {
                    paused = true;
                    beep(900, 40);
                    delay(180);
                    continue;
                }
                // Overlap by (n-1) bits between chunks so no boundary code is missed
                bitIdx += (chunkBits - (n - 1));
                if (bitIdx >= seq.length - (n - 1)) break;
            } else {
                var pa = readKeyAction();
                if (pa === "ESC") break;
                if (pa === "PAUSE") {
                    paused = false;
                    beep(1100, 35);
                    delay(180);
                } else if (pa === "ENTER") {
                    // Pinpoint mode: step through the last ~128 bit windows one by one!
                    narrowed = true;
                    narrowStart = Math.max(0, bitIdx - 128);
                    break;
                } else {
                    delay(25);
                }
            }
        }
    } finally {
        subghz.txEnd();
    }

    if (narrowed) {
        // Step through the De Bruijn window codes around where the user paused
        var winCount = Math.min(160, seq.length - n - narrowStart);
        if (winCount > 0) {
            var txOk = subghz.txSetup(cfg.freq);
            if (!txOk) return;
            drawHudFrame("Pinpoint " + proto.name, cfg.freq.toFixed(2) + "MHz");
            var wi = 0;
            var pMsg = "Paused: ,/:Step ENT:Tx S:Save";
            try {
                while (true) {
                    var pos = narrowStart + wi;
                    var wv = 0;
                    for (var k = 0; k < n; k++) wv = (wv << 1) | getPackedBit(seq.bytes, pos + k);
                    updateHud(wv, wi + 1, winCount, proto, true, pMsg, 0);
                    var ka = readKeyAction();
                    if (ka === "ESC") break;
                    else if (ka === "PREV") { if (wi > 0) wi--; sendSingleCode(proto, wv, txOk); pMsg = "TX 0x" + padHex(wv, n); delay(160); }
                    else if (ka === "NEXT") { if (wi < winCount - 1) wi++; sendSingleCode(proto, wv, txOk); pMsg = "TX 0x" + padHex(wv, n); delay(160); }
                    else if (ka === "ENTER") { sendSingleCode(proto, wv, txOk); pMsg = "Sent 0x" + padHex(wv, n); beep(1000, 25); delay(180); }
                    else if (ka === "SAVE") { var sp = saveSubFile(proto, wv); pMsg = sp ? "Saved: " + sp.substring(9) : "Save failed!"; delay(250); }
                    else delay(25);
                }
            } finally {
                subghz.txEnd();
            }
        }
    } else if (bitIdx >= seq.length - (n - 1)) {
        beep(1500, 80);
        dialog.success("De Bruijn complete!\nAll " + totalCodes + " codes sent.", true);
    }
}

// ============================================================================
// Menus
// ============================================================================
function selectProtocolMenu() {
    var opts = {};
    for (var i = 0; i < PROTOCOLS.length; i++) {
        var p = PROTOCOLS[i];
        var tag = (i === cfg.protoIdx) ? "> " : "  ";
        opts[tag + p.name + " (" + p.te + "us)"] = String(i);
    }
    var c = dialog.choice(opts);
    if (c !== "") applyPreset(parseInt(c, 10));
}

function selectFreqMenu() {
    var opts = {};
    for (var i = 0; i < FREQUENCIES.length; i++) {
        var f = FREQUENCIES[i];
        opts[f.toFixed(2) + " MHz"] = String(f);
    }
    opts["Custom MHz..."] = "custom";
    var c = dialog.choice(opts);
    if (c === "") return;
    if (c === "custom") {
        var inp = keyboard.keyboard(cfg.freq.toFixed(2), 10, "Freq (MHz):");
        var fv = parseFloat(inp);
        if (!isNaN(fv) && fv >= 280 && fv <= 930) cfg.freq = fv;
        else if (inp !== "") dialog.error("Range: 280..930 MHz", true);
    } else {
        cfg.freq = parseFloat(c);
    }
}

function settingsMenu() {
    while (true) {
        var p = PROTOCOLS[cfg.protoIdx];
        var opts = {};
        opts["Start HEX: 0x" + padHex(cfg.startVal, p.bits)] = "start";
        opts["Range bits: " + cfg.rangeBits + " (" + (1 << cfg.rangeBits) + ")"] = "bits";
        opts["TE (us): " + cfg.te] = "te";
        opts["Repeats: " + cfg.repeat] = "rep";
        opts["Delay (ms): " + cfg.delayMs] = "delay";
        opts["Sound: " + (cfg.sound ? "ON" : "OFF")] = "sound";
        opts["Back"] = "";

        var c = dialog.choice(opts);
        if (c === "") break;
        else if (c === "start") {
            var hs = keyboard.hexKeyboard(padHex(cfg.startVal, p.bits), 8, "Start HEX:");
            if (hs !== "") {
                var v = parseInt(hs, 16);
                if (!isNaN(v)) cfg.startVal = v >>> 0;
            }
        } else if (c === "bits") {
            var bs = keyboard.numKeyboard(String(cfg.rangeBits), 2, "Range bits (1..16):");
            var bv = parseInt(bs, 10);
            if (!isNaN(bv) && bv >= 1 && bv <= 16) cfg.rangeBits = bv;
        } else if (c === "te") {
            var ts = keyboard.numKeyboard(String(cfg.te), 5, "TE (us):");
            var tv = parseInt(ts, 10);
            if (!isNaN(tv) && tv >= 50 && tv <= 5000) cfg.te = tv;
        } else if (c === "rep") {
            var rs = keyboard.numKeyboard(String(cfg.repeat), 2, "Repeats (1..15):");
            var rv = parseInt(rs, 10);
            if (!isNaN(rv) && rv >= 1 && rv <= 15) cfg.repeat = rv;
        } else if (c === "delay") {
            var ds = keyboard.numKeyboard(String(cfg.delayMs), 4, "Delay ms (0..2000):");
            var dv = parseInt(ds, 10);
            if (!isNaN(dv) && dv >= 0 && dv <= 2000) cfg.delayMs = dv;
        } else if (c === "sound") {
            cfg.sound = !cfg.sound;
            if (cfg.sound) beep(1200, 40);
        }
    }
}

// ============================================================================
// Main Loop
// ============================================================================
applyPreset(0);
beep(1200, 40);

while (true) {
    var p = PROTOCOLS[cfg.protoIdx];
    var total = 1 << cfg.rangeBits;
    var menu = {};
    menu[">> Start Brute (" + total + ")"]    = "brute";
    menu[">> Fast De Bruijn (" + p.bits + "b)"] = "debruijn";
    menu[">> Capture -> Neighbor"]             = "capture";
    menu["Protocol: " + p.name]                = "proto";
    menu["Freq: " + cfg.freq.toFixed(2) + " MHz"] = "freq";
    menu["Settings (0x" + padHex(cfg.startVal, p.bits) + ")"] = "settings";
    menu["Exit"]                               = "";

    var choice = dialog.choice(menu);
    if (choice === "") break;
    else if (choice === "brute")    runInteractiveBrute(cfg.startVal, total, p.name);
    else if (choice === "debruijn") runDeBruijn();
    else if (choice === "capture")  runCaptureAndBrute();
    else if (choice === "proto")    selectProtocolMenu();
    else if (choice === "freq")     selectFreqMenu();
    else if (choice === "settings") settingsMenu();

    display.fill(C_BG);
}
