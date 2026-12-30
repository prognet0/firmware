// RF Hunter v5 — SubGHz Super Auto / Smart DIP / TE-Sweep / Capture-Buttons / De Bruijn
// For M5Stack Cardputer + CC1101 (Bruce Cyber Cyan fork, mquickjs ES5, 240x135)
// Protocol timings verified against src/modules/rf/protocols/rf_registry.cpp

var display = require('display');
var keyboard = require('keyboard');
var dialog = require('dialog');
var subghz = require('subghz');
var storage = require('storage');
var audio = require('audio');

var C_BG  = (typeof BRUCE_BGCOLOR  !== 'undefined') ? BRUCE_BGCOLOR  : 0x0000;
var C_PRI = (typeof BRUCE_PRICOLOR !== 'undefined') ? BRUCE_PRICOLOR : 0x073F;
var C_SEC = (typeof BRUCE_SECCOLOR !== 'undefined') ? BRUCE_SECCOLOR : 0x03B6;
var C_WHT = 0xFFFF;
var C_GRN = 0x07E0;
var C_YEL = 0xFFE0;
var C_RED = 0xF800;

var W = display.width();
var H = display.height();

// Verified protocol table (timings in us, matching Bruce rf_registry.cpp)
// enc:
//   "came"      -> space-coded: sync [pilot, +te],       0=[-2te,+te], 1=[-te,+2te]
//   "nice"      -> space-coded: sync [pilot, +te],       0=[-te,+2te], 1=[-2te,+te]
//   "gatetx"    -> space-coded: sync [-17150, +2te],     0=[-te,+2te], 1=[-2te,+te]
//   "princeton" -> high-first:  0=[+te,-3te], 1=[+3te,-te], sync [+syncHi, pilot]
//   "custom"    -> fallback via subghz.transmit()
var PROTOCOLS = [
    { name: "CAME 12b (gates)",      subProto: "CAME",        bits: 12, te: 320,  rep: 4, freq: 433.92, enc: "came",      pilot: -11520, syncHi: 320,  debruijn: true,  dict: "dip12"     },
    { name: "Nice FLO 12b (gates)",  subProto: "Nice FLO",    bits: 12, te: 700,  rep: 4, freq: 433.92, enc: "nice",      pilot: -25200, syncHi: 700,  debruijn: true,  dict: "dip12"     },
    { name: "Holtek 12b (CN/relay)", subProto: "Holtek",      bits: 12, te: 430,  rep: 4, freq: 433.92, enc: "nice",      pilot: -15480, syncHi: 430,  debruijn: true,  dict: "dip12"     },
    { name: "Ansonic 12b (gates)",   subProto: "Ansonic",     bits: 12, te: 555,  rep: 4, freq: 433.92, enc: "nice",      pilot: -19425, syncHi: 555,  debruijn: true,  dict: "dip12"     },
    { name: "Princeton 24b (CN)",    subProto: "Princeton",   bits: 24, te: 350,  rep: 4, freq: 433.92, enc: "princeton", pilot: -10850, syncHi: 350,  debruijn: false, dict: "princeton" },
    { name: "CAME 24b (gates)",      subProto: "CAME",        bits: 24, te: 320,  rep: 4, freq: 433.92, enc: "came",      pilot: -11520, syncHi: 320,  debruijn: false, dict: "came24"    },
    { name: "GateTX 24b (gates)",    subProto: "GateTX",      bits: 24, te: 350,  rep: 4, freq: 433.92, enc: "gatetx",    pilot: -17150, syncHi: 700,  debruijn: false, dict: "gatetx"    },
    { name: "Linear 10b (US)",       subProto: "Linear",      bits: 10, te: 500,  rep: 4, freq: 300.00, enc: "princeton", pilot: -21000, syncHi: 1500, debruijn: true,  dict: "dip12"     },
    { name: "Chamberlain 9b (US)",   subProto: "Chamberlain", bits: 9,  te: 1000, rep: 4, freq: 390.00, enc: "princeton", pilot: -39000, syncHi: 1000, debruijn: true,  dict: "dip12"     },
    { name: "Custom (CLI)",          subProto: "Princeton",   bits: 24, te: 174,  rep: 6, freq: 433.92, enc: "custom",    pilot: -10000, syncHi: 174,  debruijn: false, dict: "princeton" }
];

var FREQUENCIES = [300.00, 310.00, 315.00, 318.00, 390.00, 433.42, 433.92, 868.35, 868.80, 915.00];

var cfg = {
    protoIdx: 0,
    freq: 433.92,
    startVal: 0x000,
    rangeBits: 12,
    te: 320,
    repeat: 4,
    delayMs: 30,
    smartDip: true,
    teSweep: false,
    sound: true
};

var cc1101Ok = false;

function beep(freq, dur) {
    if (!cfg.sound) return;
    try { audio.tone(freq, dur, true); } catch (e) {}
}

function probeCC1101() {
    cc1101Ok = false;
    try {
        if (subghz.txSetup(cfg.freq)) {
            cc1101Ok = true;
            subghz.txEnd();
        }
    } catch (e) {
        cc1101Ok = false;
    }
    return cc1101Ok;
}

function padHex(val, bits) {
    var digits = Math.ceil(bits / 4);
    var s = (val >>> 0).toString(16).toUpperCase();
    while (s.length < digits) s = "0" + s;
    return s;
}

function formatSubKey(val) {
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
    cfg.startVal = (p.bits <= 12) ? 0 : 0x555550;
}

// Build pulse array matching Bruce rf_registry.cpp
function buildPulses(proto, val, te, repeat) {
    var pulses = [];
    var bits = proto.bits;
    var r, i, bit;
    var syncHi = (proto.enc === "gatetx") ? (2 * te) : ((proto.syncHi && proto.te) ? Math.round(te * (proto.syncHi / proto.te)) : te);
    for (r = 0; r < repeat; r++) {
        if (proto.enc === "came") {
            pulses.push(proto.pilot);
            pulses.push(te);
            for (i = bits - 1; i >= 0; i--) {
                bit = (val >>> i) & 1;
                if (bit) { pulses.push(-te);     pulses.push(2 * te); }
                else     { pulses.push(-2 * te); pulses.push(te); }
            }
        } else if (proto.enc === "nice" || proto.enc === "gatetx") {
            pulses.push(proto.pilot);
            pulses.push(syncHi);
            for (i = bits - 1; i >= 0; i--) {
                bit = (val >>> i) & 1;
                if (bit) { pulses.push(-2 * te); pulses.push(te); }
                else     { pulses.push(-te);     pulses.push(2 * te); }
            }
        } else {
            // Princeton / Linear / Chamberlain (high-first 1:3 / 3:1)
            for (i = bits - 1; i >= 0; i--) {
                bit = (val >>> i) & 1;
                if (bit) { pulses.push(3 * te); pulses.push(-te); }
                else     { pulses.push(te);     pulses.push(-3 * te); }
            }
            pulses.push(syncHi);
            pulses.push(proto.pilot);
        }
    }
    return pulses;
}

function sendWithTe(proto, val, te, txReady) {
    if (proto.enc === "custom" || !txReady) {
        var hex = padHex(val, proto.bits);
        var freqHz = Math.round(cfg.freq * 1000000);
        return subghz.transmit(hex, freqHz, te, cfg.repeat);
    }
    return subghz.txPulses(buildPulses(proto, val, te, cfg.repeat));
}

function sendSingleCode(proto, val, txReady, overrideTe) {
    var baseTe = overrideTe || cfg.te;
    if (!cfg.teSweep || overrideTe) {
        return sendWithTe(proto, val, baseTe, txReady);
    }
    var r1 = sendWithTe(proto, val, baseTe, txReady);
    var r2 = sendWithTe(proto, val, Math.max(50, Math.round(baseTe * 0.85)), txReady);
    var r3 = sendWithTe(proto, val, Math.round(baseTe * 1.15), txReady);
    return r1 && r2 && r3;
}

function saveSubFile(proto, val, teUsed) {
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
        "TE: " + (teUsed || cfg.te) + "\n";
    var ok = storage.write(path, content, "write");
    if (ok) beep(1400, 60);
    else beep(300, 120);
    return ok ? path : "";
}

// Protocol-specific Smart priority dictionaries (real structures per protocol!)
function buildSmartPriority(proto, startVal, count) {
    var list = [];
    var seen = {};
    var bits = proto.bits;
    var maxVal = (startVal + count - 1) >>> 0;
    var mask = (bits >= 24) ? 0xFFFFFF : ((1 << bits) - 1);

    function add(v) {
        v = (v & mask) >>> 0;
        if (v < startVal || v > maxVal) return;
        var k = String(v);
        if (seen[k]) return;
        seen[k] = 1;
        list.push(v);
    }

    var i, j, b;
    var btns4 = [0x1, 0x2, 0x4, 0x8, 0x3, 0xC, 0xF];

    if (proto.dict === "princeton") {
        // PT2262 (tri-state 00/01/11, no 10!) + EV1527 (20b ID + 4b btn)
        var ptBases = [
            0x555550, 0x000000, 0xFFFFF0, // all-Float, all-GND, all-VCC
            0x155550, 0x455550, 0x515550, 0x545550, 0x551550, 0x554550, 0x555150, 0x555450,
            0x055550, 0x505550, 0x550550, 0x555050, 0x005550, 0x550050,
            0x111110, 0x333330, 0x444440, 0xCCCCC0, 0x555500, 0x000550
        ];
        for (i = 0; i < ptBases.length; i++) {
            for (j = 0; j < 4; j++) add(ptBases[i] | btns4[j]);
        }
        add(0x555555); add(0x555553); add(0x55555C); add(0x55555F);
        add(0x000003); add(0x00000C); add(0x00000F); add(0xFFFFFF);
    } else if (proto.dict === "gatetx") {
        // GateTX 24b: 16-bit serial + 4-bit btn (F/E/D/C or 1/2/4/8) + 4-bit tail
        var gSerials = [0x0000, 0x0001, 0x0002, 0x0010, 0x0100, 0x1111, 0x1234, 0x5555, 0xAAAA, 0xFFFF];
        var gBtns = [0xF0, 0xE0, 0xD0, 0xC0, 0x10, 0x20, 0x40, 0x80, 0x0F, 0x01, 0x02, 0x04];
        for (i = 0; i < gSerials.length; i++) {
            for (j = 0; j < gBtns.length; j++) add((gSerials[i] << 8) | gBtns[j]);
        }
    } else if (proto.dict === "came24") {
        // CAME 24b: 20-22b code + 2-4b button (1,2,4,8 / 0..3)
        var cBases = [
            0x000000, 0x000010, 0x000100, 0x001000, 0x010000, 0x100000,
            0xC00000, 0xF00000, 0x555550, 0xAAAAA0, 0x123450, 0xABCDE0, 0xFFFFF0
        ];
        for (i = 0; i < cBases.length; i++) {
            for (j = 0; j < btns4.length; j++) add(cBases[i] | btns4[j]);
        }
    } else {
        // 9..12-bit classic DIP & factory defaults
        var classics = [
            0x000, 0xFFF, 0x555, 0xAAA, 0x333, 0xCCC, 0x0F0, 0xF0F, 0x00F, 0xFF0,
            0x123, 0x321, 0x111, 0x222, 0x444, 0x777, 0x888, 0xEEE, 0x999, 0x666
        ];
        for (i = 0; i < classics.length; i++) add(classics[i]);
        for (i = 0; i < bits; i++) { add(1 << i); add(mask ^ (1 << i)); }
        for (i = 0; i < bits - 1; i++) { add(3 << i); add(mask ^ (3 << i)); }
        for (i = 1; i < 16; i++) {
            var rep = 0;
            for (j = 0; j < Math.ceil(bits / 4); j++) rep = (rep << 4) | i;
            add(rep);
        }
        var edge = Math.min(16, count);
        for (i = 0; i < edge; i++) add(startVal + i);
        for (i = 0; i < edge; i++) add(maxVal - i);
    }

    return { list: list, seen: seen };
}

// ============================================================================
// Cyber Cyan HUD (240x135, flicker-free)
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
    display.drawFastHLine(2, H - 15, W - 4, C_SEC);
    display.setTextColor(C_PRI);
    display.drawString("SPC:P ,/:Step ENT:Tx T:TE S:Sav", 5, H - 11);
}

function updateHud(val, idx, total, proto, paused, statusMsg, etaSec, teDisp) {
    display.drawFillRect(6, 21, W - 12, 14, C_BG);
    display.setTextSize(1);
    if (paused) {
        display.setTextColor(C_YEL);
        display.drawString("[PAUSED]  ESC:Exit", 8, 23);
    } else {
        display.setTextColor(C_GRN);
        display.drawString("[TX RUN]  ESC:Stop", 8, 23);
    }
    var pct = total > 0 ? Math.floor((idx * 100) / total) : 0;
    var pctStr = pct + "%";
    display.setTextColor(C_WHT);
    display.drawString(pctStr, W - pctStr.length * 6 - 8, 23);

    display.drawFillRect(6, 37, W - 12, 30, C_BG);
    display.setTextSize(2);
    display.setTextColor(C_PRI);
    display.drawString("0x" + padHex(val, proto.bits), 10, 43);

    display.setTextSize(1);
    display.setTextColor(C_WHT);
    display.drawFillRect(6, 69, W - 12, 14, C_BG);
    var swTag = cfg.teSweep ? " SWP" : "";
    var info = idx + "/" + total + " te:" + (teDisp || cfg.te) + swTag + " " + etaSec + "s";
    display.drawString(info, 8, 71);

    var bx = 8, by = 87, bw = W - 16, bh = 10;
    display.drawRect(bx, by, bw, bh, C_SEC);
    display.drawFillRect(bx + 1, by + 1, bw - 2, bh - 2, C_BG);
    var fillW = total > 0 ? Math.floor(((bw - 2) * idx) / total) : 0;
    if (fillW > 0) display.drawFillRect(bx + 1, by + 1, fillW, bh - 2, paused ? C_YEL : C_PRI);

    display.drawFillRect(6, 101, W - 12, 14, C_BG);
    if (statusMsg) {
        display.setTextColor(C_GRN);
        display.drawString(statusMsg, 8, 103);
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
    if (k === "t" || k === "T") return "TE";
    if (k === "\n" || k === "\r") return "ENTER";
    return "";
}

// ============================================================================
// Mode 1: Interactive Brute-Force (Linear or Smart DIP + TE-Sweep)
// ============================================================================
function runInteractiveBrute(startVal, count, customTitle, forceLinear, smartOnly, silentDone) {
    var proto = PROTOCOLS[cfg.protoIdx];
    var txReady = false;
    if (proto.enc !== "custom") {
        txReady = subghz.txSetup(cfg.freq);
        if (!txReady) {
            cc1101Ok = false;
            dialog.error("CC1101 txSetup failed!\nCheck pins & power.", true);
            return "ERR";
        }
        cc1101Ok = true;
    }

    var useSmart = smartOnly || (cfg.smartDip && !forceLinear && count > 16);
    var smart = useSmart ? buildSmartPriority(proto, startVal, count) : null;
    var priLen = smart ? smart.list.length : 0;

    var remList = [];
    if (useSmart && !smartOnly) {
        for (var r = 0; r < count; r++) {
            var rv = (startVal + r) >>> 0;
            if (!smart.seen[String(rv)]) remList.push(rv);
        }
    }
    if (smart) smart.seen = null;
    var total = smartOnly ? priLen : (useSmart ? (priLen + remList.length) : count);

    function getValAt(i) {
        if (!useSmart) return (startVal + i) >>> 0;
        if (i < priLen) return smart.list[i];
        return remList[i - priLen];
    }

    var title = customTitle || proto.name;
    if (useSmart && !customTitle) title = "DIP:" + title;
    drawHudFrame(title, cfg.freq.toFixed(2) + "MHz");

    var idx = 0;
    var paused = false;
    var dirty = true;
    var statusMsg = useSmart ? ("Smart (" + priLen + " keys)") : "";
    var startMs = now();
    var sentCount = 0;
    var teOffsets = [1.0, 0.85, 1.15];
    var teStep = 0;

    try {
        while (idx < total) {
            var curVal = getValAt(idx);
            var activeTe = Math.max(50, Math.round(cfg.te * teOffsets[teStep]));

            if (!paused) {
                var elapsed = (now() - startMs) / 1000;
                var rate = (sentCount > 2 && elapsed > 0.2) ? (sentCount / elapsed) : 10;
                var eta = Math.max(0, Math.round((total - idx) / rate));
                var phaseMsg = (useSmart && idx < priLen) ? ("Smart " + (idx + 1) + "/" + priLen) : statusMsg;
                updateHud(curVal, idx + 1, total, proto, false, phaseMsg, eta, activeTe);

                var ok = sendSingleCode(proto, curVal, txReady, teStep !== 0 ? activeTe : 0);
                sentCount++;
                if (!ok) statusMsg = "TX error! Check CC1101";

                var waitEnd = now() + cfg.delayMs;
                var action = "";
                while (now() < waitEnd) {
                    action = readKeyAction();
                    if (action !== "") break;
                    delay(10);
                }
                if (action === "") action = readKeyAction();

                if (action === "ESC") break;
                else if (action === "PAUSE") {
                    paused = true; dirty = true;
                    statusMsg = "Paused at 0x" + padHex(curVal, proto.bits);
                    beep(900, 35); delay(180); continue;
                } else if (action === "SAVE") {
                    paused = true; dirty = true;
                    var sp = saveSubFile(proto, curVal, activeTe);
                    statusMsg = sp ? "Saved: " + sp.substring(9) : "Save failed!";
                    delay(200); continue;
                } else if (action === "PREV") {
                    paused = true; dirty = true;
                    if (idx > 0) idx--;
                    statusMsg = "Stepped back (paused)";
                    delay(150); continue;
                } else if (action === "ENTER") {
                    sendSingleCode(proto, curVal, txReady, activeTe);
                    statusMsg = "Re-sent 0x" + padHex(curVal, proto.bits);
                    delay(150); continue;
                }
                idx++;
            } else {
                if (dirty) {
                    updateHud(curVal, idx + 1, total, proto, true, statusMsg, 0, activeTe);
                    dirty = false;
                }
                var pAct = readKeyAction();
                if (pAct === "ESC") break;
                else if (pAct === "PAUSE") {
                    paused = false; teStep = 0; dirty = true;
                    statusMsg = "Resumed";
                    startMs = now(); sentCount = 0;
                    beep(1100, 35); delay(180);
                } else if (pAct === "PREV") {
                    if (idx > 0) idx--;
                    curVal = getValAt(idx);
                    sendSingleCode(proto, curVal, txReady, activeTe);
                    statusMsg = "Back -> 0x" + padHex(curVal, proto.bits);
                    dirty = true; beep(700, 20); delay(160);
                } else if (pAct === "NEXT") {
                    if (idx < total - 1) idx++;
                    curVal = getValAt(idx);
                    sendSingleCode(proto, curVal, txReady, activeTe);
                    statusMsg = "Next -> 0x" + padHex(curVal, proto.bits);
                    dirty = true; beep(850, 20); delay(160);
                } else if (pAct === "TE") {
                    teStep = (teStep + 1) % 3;
                    activeTe = Math.max(50, Math.round(cfg.te * teOffsets[teStep]));
                    sendSingleCode(proto, curVal, txReady, activeTe);
                    statusMsg = "TE=" + activeTe + "us -> TX";
                    dirty = true; beep(950, 20); delay(180);
                } else if (pAct === "ENTER") {
                    sendSingleCode(proto, curVal, txReady, activeTe);
                    statusMsg = "Sent 0x" + padHex(curVal, proto.bits);
                    dirty = true; beep(1000, 25); delay(180);
                } else if (pAct === "SAVE") {
                    var sv = saveSubFile(proto, curVal, activeTe);
                    statusMsg = sv ? "Saved: " + sv.substring(9) : "Save failed!";
                    dirty = true; delay(250);
                } else {
                    delay(25);
                }
            }
        }
    } finally {
        if (txReady) subghz.txEnd();
    }

    if (idx >= total) {
        beep(1500, 80);
        if (!silentDone) dialog.success("Done! Sent " + total + " codes", true);
        return "DONE";
    }
    return "STOP";
}

// ============================================================================
// Mode 2: Capture Signal -> Buttons (16) or Neighbor Brute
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
    display.drawString("Capture -> Buttons / Neighbor", 6, 5);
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

    var hexClean = kStr.replace(/\s+/g, "");
    if (hexClean.length > 8) hexClean = hexClean.substring(hexClean.length - 8);
    var capVal = parseInt(hexClean, 16) >>> 0;
    var capFreq = fStr ? (parseInt(fStr, 10) / 1000000) : cfg.freq;
    var capBits = bStr ? parseInt(bStr, 10) : 0;
    var capTe = teStr ? parseInt(teStr, 10) : cfg.te;

    for (var i = 0; i < PROTOCOLS.length; i++) {
        if (pName && pName.toLowerCase().indexOf(PROTOCOLS[i].subProto.toLowerCase()) >= 0) {
            if (!capBits || PROTOCOLS[i].bits === capBits) {
                cfg.protoIdx = i;
                break;
            }
        }
    }
    cfg.freq = capFreq;
    if (capTe > 50 && capTe < 5000) cfg.te = capTe;

    beep(1300, 60);

    dialog.info(
        "Captured: " + (pName || "Unknown") + "\n" +
        "Key: 0x" + padHex(capVal, PROTOCOLS[cfg.protoIdx].bits) + "\n" +
        "Freq: " + cfg.freq.toFixed(2) + " MHz | TE: " + cfg.te,
        true
    );

    var radOpts = {};
    radOpts["Buttons only (16 codes)"] = "btns";
    radOpts["Neighbor +/- 16 (33)"]    = "n16";
    radOpts["Neighbor +/- 64 (129)"]   = "n64";
    radOpts["Neighbor +/- 256 (513)"]  = "n256";
    radOpts["Neighbor +/- 1024 (2049)"] = "n1024";
    radOpts["Cancel"] = "";

    var radChoice = dialog.choice(radOpts);
    if (!radChoice) return;

    if (radChoice === "btns") {
        // Keep remote ID (upper bits), brute all 16 button values (0x0..0xF)
        var baseId = (capVal & 0xFFFFFFF0) >>> 0;
        runInteractiveBrute(baseId, 16, "Btns:" + PROTOCOLS[cfg.protoIdx].subProto, true, false, false);
    } else {
        var radius = parseInt(radChoice.substring(1), 10);
        var startV = (capVal >= radius) ? (capVal - radius) : 0;
        runInteractiveBrute(startV, radius * 2 + 1, "Nbr:" + PROTOCOLS[cfg.protoIdx].subProto, true, false, false);
    }
}

// ============================================================================
// Mode 3: Fast De Bruijn B(2, n) for 9..12-bit protocols
// ============================================================================
function generateDeBruijnPacked(n) {
    var totalBits = (1 << n) + n - 1;
    var packed = [];
    var curByte = 0, curPos = 0;

    function pushBit(b) {
        if (b) curByte |= (1 << curPos);
        curPos++;
        if (curPos === 8) { packed.push(curByte); curByte = 0; curPos = 0; }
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
    for (var k = 0; k < n - 1; k++) pushBit((packed[k >> 3] >> (k & 7)) & 1);
    if (curPos > 0) packed.push(curByte);
    return { bytes: packed, length: totalBits };
}

function getPackedBit(packed, idx) {
    return (packed[idx >> 3] >> (idx & 7)) & 1;
}

function getWindowVal(packed, pos, n, len) {
    var v = 0;
    for (var b = 0; b < n && (pos + b) < len; b++) {
        v = (v << 1) | getPackedBit(packed, pos + b);
    }
    return v;
}

function sendDeBruijnBurst(proto, seq, bitIdx, chunkBits, te) {
    var pulses = [];
    var endBit = Math.min(seq.length, bitIdx + chunkBits);
    var syncHi = (proto.syncHi && proto.te) ? Math.round(te * (proto.syncHi / proto.te)) : te;
    if (proto.enc === "came") {
        pulses.push(proto.pilot);
        pulses.push(te);
        for (var i = bitIdx; i < endBit; i++) {
            if (getPackedBit(seq.bytes, i)) { pulses.push(-te);     pulses.push(2 * te); }
            else                            { pulses.push(-2 * te); pulses.push(te); }
        }
    } else if (proto.enc === "nice") {
        pulses.push(proto.pilot);
        pulses.push(te);
        for (var k = bitIdx; k < endBit; k++) {
            if (getPackedBit(seq.bytes, k)) { pulses.push(-2 * te); pulses.push(te); }
            else                            { pulses.push(-te);     pulses.push(2 * te); }
        }
    } else {
        for (var j = bitIdx; j < endBit; j++) {
            if (getPackedBit(seq.bytes, j)) { pulses.push(3 * te); pulses.push(-te); }
            else                            { pulses.push(te);     pulses.push(-3 * te); }
        }
        pulses.push(syncHi);
        pulses.push(proto.pilot);
    }
    subghz.txPulses(pulses);
}

function runDeBruijn(silentDone, customTitle) {
    var proto = PROTOCOLS[cfg.protoIdx];
    if (!proto.debruijn) {
        dialog.warning("De Bruijn is for 9..12-bit protocols\n(CAME, Nice FLO, Holtek, Ansonic,\nLinear, Chamberlain).", true);
        return "ERR";
    }

    var n = proto.bits;
    var te = cfg.te;
    drawHudFrame(customTitle || ("DeBruijn " + proto.name), cfg.freq.toFixed(2) + "MHz");
    display.setTextSize(1);
    display.setTextColor(C_PRI);
    display.drawString("Generating B(2," + n + ")...", 10, 48);

    var seq = generateDeBruijnPacked(n);
    var txReady = subghz.txSetup(cfg.freq);
    if (!txReady) {
        cc1101Ok = false;
        dialog.error("CC1101 txSetup failed!", true);
        return "ERR";
    }
    cc1101Ok = true;

    var chunkBits = 64;
    var totalCodes = 1 << n;
    var bitIdx = 0;
    var paused = false;
    var dirty = true;
    var narrowed = false;
    var narrowStart = 0;
    var startMs = now();

    try {
        while (bitIdx < seq.length) {
            var winVal = getWindowVal(seq.bytes, bitIdx, n, seq.length);
            if (!paused) {
                var elapsed = (now() - startMs) / 1000;
                var rate = (bitIdx > chunkBits && elapsed > 0.2) ? (bitIdx / elapsed) : 200;
                var eta = Math.max(0, Math.round((seq.length - bitIdx) / rate));
                updateHud(winVal, Math.min(bitIdx, totalCodes), totalCodes, proto, false,
                    cfg.teSweep ? "De Bruijn + TE Sweep" : "De Bruijn (" + chunkBits + "b/burst)", eta, te);

                sendDeBruijnBurst(proto, seq, bitIdx, chunkBits, te);
                if (cfg.teSweep) {
                    sendDeBruijnBurst(proto, seq, bitIdx, chunkBits, Math.max(50, Math.round(te * 0.85)));
                    sendDeBruijnBurst(proto, seq, bitIdx, chunkBits, Math.round(te * 1.15));
                }

                var act = readKeyAction();
                if (act === "ESC") break;
                if (act === "PAUSE") {
                    paused = true; dirty = true;
                    beep(900, 40); delay(180); continue;
                }
                bitIdx += (chunkBits - (n - 1));
                if (bitIdx >= seq.length - (n - 1)) break;
            } else {
                if (dirty) {
                    updateHud(winVal, Math.min(bitIdx, totalCodes), totalCodes, proto, true,
                        "SPC:Resume ENT:Pinpoint ESC:Exit", 0, te);
                    dirty = false;
                }
                var pa = readKeyAction();
                if (pa === "ESC") break;
                else if (pa === "PAUSE") { paused = false; dirty = true; beep(1100, 35); delay(180); }
                else if (pa === "ENTER") { narrowed = true; narrowStart = Math.max(0, bitIdx - 128); break; }
                else delay(25);
            }
        }
    } finally {
        subghz.txEnd();
    }

    if (narrowed) {
        var winCount = Math.min(160, seq.length - n - narrowStart);
        if (winCount > 0) {
            var txOk = subghz.txSetup(cfg.freq);
            if (!txOk) return "ERR";
            drawHudFrame("Pinpoint " + proto.subProto, cfg.freq.toFixed(2) + "MHz");
            var wi = 0, pDirty = true, teStep = 0;
            var teOff = [1.0, 0.85, 1.15];
            var pMsg = ",/:Step T:TE ENT:Tx S:Save";
            try {
                while (true) {
                    var wv = getWindowVal(seq.bytes, narrowStart + wi, n, seq.length);
                    var aTe = Math.max(50, Math.round(cfg.te * teOff[teStep]));
                    if (pDirty) {
                        updateHud(wv, wi + 1, winCount, proto, true, pMsg, 0, aTe);
                        pDirty = false;
                    }
                    var ka = readKeyAction();
                    if (ka === "ESC") break;
                    else if (ka === "PREV") {
                        if (wi > 0) wi--;
                        wv = getWindowVal(seq.bytes, narrowStart + wi, n, seq.length);
                        sendSingleCode(proto, wv, txOk, aTe);
                        pMsg = "TX 0x" + padHex(wv, n);
                        pDirty = true; beep(700, 20); delay(160);
                    } else if (ka === "NEXT") {
                        if (wi < winCount - 1) wi++;
                        wv = getWindowVal(seq.bytes, narrowStart + wi, n, seq.length);
                        sendSingleCode(proto, wv, txOk, aTe);
                        pMsg = "TX 0x" + padHex(wv, n);
                        pDirty = true; beep(850, 20); delay(160);
                    } else if (ka === "TE") {
                        teStep = (teStep + 1) % 3;
                        aTe = Math.max(50, Math.round(cfg.te * teOff[teStep]));
                        sendSingleCode(proto, wv, txOk, aTe);
                        pMsg = "TE=" + aTe + "us -> TX";
                        pDirty = true; beep(950, 20); delay(180);
                    } else if (ka === "ENTER") {
                        sendSingleCode(proto, wv, txOk, aTe);
                        pMsg = "Sent 0x" + padHex(wv, n);
                        pDirty = true; beep(1000, 25); delay(180);
                    } else if (ka === "SAVE") {
                        var sp = saveSubFile(proto, wv, aTe);
                        pMsg = sp ? "Saved: " + sp.substring(9) : "Save failed!";
                        pDirty = true; delay(250);
                    } else {
                        delay(25);
                    }
                }
            } finally {
                subghz.txEnd();
            }
        }
        return "PINPOINT";
    } else if (bitIdx >= seq.length - (n - 1)) {
        beep(1500, 80);
        if (!silentDone) dialog.success("De Bruijn complete!\nAll " + totalCodes + " codes sent.", true);
        return "DONE";
    }
    return "STOP";
}

// ============================================================================
// Mode 4: Super Auto (RU/EU/CN 433, 433+868, ALL 300-868)
// ============================================================================
function runSuperAuto() {
    var profOpts = {};
    profOpts["433.92 MHz (RU/EU/CN ~1m)"] = "p433";
    profOpts["433+868 MHz (EU ~2m)"]      = "p868";
    profOpts["ALL 300-868 (Full ~2.5m)"]  = "pall";
    profOpts["Cancel"]                    = "";

    var prof = dialog.choice(profOpts);
    if (!prof) return;

    // Indices in PROTOCOLS:
    // 0:CAME12, 1:NiceFLO12, 2:Holtek12, 3:Ansonic12, 4:Princeton24, 5:CAME24, 6:GateTX24, 7:Linear10, 8:Chamb9
    var plan = [
        { idx: 0, freq: 433.92, mode: "db"  }, // CAME 12b (4096)
        { idx: 1, freq: 433.92, mode: "db"  }, // Nice FLO 12b (4096)
        { idx: 2, freq: 433.92, mode: "db"  }, // Holtek 12b (4096)
        { idx: 3, freq: 433.92, mode: "db"  }, // Ansonic 12b (4096)
        { idx: 4, freq: 433.92, mode: "dip" }, // Princeton 24b (PT2262/EV1527 dict)
        { idx: 5, freq: 433.92, mode: "dip" }, // CAME 24b dict
        { idx: 6, freq: 433.92, mode: "dip" }  // GateTX 24b dict
    ];
    if (prof === "p868" || prof === "pall") {
        plan.push({ idx: 0, freq: 868.35, mode: "db" });
        plan.push({ idx: 1, freq: 868.35, mode: "db" });
    }
    if (prof === "pall") {
        plan.push({ idx: 4, freq: 315.00, mode: "dip" }); // CN 315MHz Princeton
        plan.push({ idx: 7, freq: 300.00, mode: "db"  }); // Linear 10b
        plan.push({ idx: 8, freq: 390.00, mode: "db"  }); // Chamberlain 9b
        plan.push({ idx: 8, freq: 315.00, mode: "db"  }); // Chamberlain 9b @ 315
    }

    var savedIdx = cfg.protoIdx;
    var savedFreq = cfg.freq;
    var savedTe = cfg.te;
    var savedStart = cfg.startVal;
    var savedBits = cfg.rangeBits;
    var completed = 0;

    for (var i = 0; i < plan.length; i++) {
        var st = plan[i];
        applyPreset(st.idx);
        cfg.freq = st.freq;
        var label = (i + 1) + "/" + plan.length + " " + PROTOCOLS[st.idx].subProto + " " + PROTOCOLS[st.idx].bits + "b";
        var res;
        if (st.mode === "db") {
            res = runDeBruijn(true, label);
        } else {
            res = runInteractiveBrute(0, 0x1000000, label, false, true, true);
        }
        if (res === "DONE") {
            completed++;
        } else {
            break;
        }
    }

    if (completed === plan.length) {
        beep(1500, 100);
        dialog.success("Super Auto complete!\n" + completed + "/" + plan.length + " stages sent.", true);
    }
    cfg.protoIdx = savedIdx;
    cfg.freq = savedFreq;
    cfg.te = savedTe;
    cfg.startVal = savedStart;
    cfg.rangeBits = savedBits;
}

// ============================================================================
// Menus
// ============================================================================
function selectProtocolMenu() {
    var opts = {};
    for (var i = 0; i < PROTOCOLS.length; i++) {
        var p = PROTOCOLS[i];
        opts[((i === cfg.protoIdx) ? "> " : "  ") + p.name + " (" + p.te + "us)"] = "p" + i;
    }
    var c = dialog.choice(opts);
    if (c && c.length >= 2 && c.charAt(0) === "p") {
        applyPreset(parseInt(c.substring(1), 10));
        probeCC1101();
    }
}

function selectFreqMenu() {
    var opts = {};
    for (var i = 0; i < FREQUENCIES.length; i++) {
        opts[FREQUENCIES[i].toFixed(2) + " MHz"] = String(FREQUENCIES[i]);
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
    probeCC1101();
}

function settingsMenu() {
    while (true) {
        var p = PROTOCOLS[cfg.protoIdx];
        var opts = {};
        opts["Order: " + (cfg.smartDip ? "Smart DIP" : "Linear")] = "dip";
        opts["TE Sweep +-15%: " + (cfg.teSweep ? "ON" : "OFF")]   = "sweep";
        opts["Start HEX: 0x" + padHex(cfg.startVal, p.bits)]      = "start";
        opts["Range bits: " + cfg.rangeBits + " (" + (1 << cfg.rangeBits) + ")"] = "bits";
        opts["TE (us): " + cfg.te]       = "te";
        opts["Repeats: " + cfg.repeat]   = "rep";
        opts["Delay (ms): " + cfg.delayMs] = "delay";
        opts["Sound: " + (cfg.sound ? "ON" : "OFF")] = "sound";
        opts["Re-check CC1101"]          = "probe";
        opts["Back"]                     = "";

        var c = dialog.choice(opts);
        if (c === "") break;
        else if (c === "dip")   cfg.smartDip = !cfg.smartDip;
        else if (c === "sweep") cfg.teSweep = !cfg.teSweep;
        else if (c === "probe") {
            var ok = probeCC1101();
            if (ok) { beep(1400, 50); dialog.success("CC1101 OK @ " + cfg.freq.toFixed(2) + " MHz", true); }
            else    { beep(300, 120); dialog.error("CC1101 NOT detected!", true); }
        } else if (c === "start") {
            var hs = keyboard.hexKeyboard(padHex(cfg.startVal, p.bits), 8, "Start HEX:");
            if (hs !== "") { var v = parseInt(hs, 16); if (!isNaN(v)) cfg.startVal = v >>> 0; }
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
probeCC1101();
beep(cc1101Ok ? 1300 : 350, 50);

while (true) {
    var p = PROTOCOLS[cfg.protoIdx];
    var total = 1 << cfg.rangeBits;
    var hwTag = cc1101Ok ? "CC1101:OK" : "CC1101:ERR";
    var modeTag = (cfg.smartDip ? "DIP" : "LIN") + (cfg.teSweep ? "+SWP" : "");
    var menu = {};
    menu[">> Super Auto (All Protocols)"]                = "auto12";
    menu[">> Start Brute (" + total + " " + modeTag + ")"] = "brute";
    menu[">> Fast De Bruijn (" + p.bits + "b)"]            = "debruijn";
    menu[">> Capture -> Buttons/Nbr"]                      = "capture";
    menu["Protocol: " + p.name + " [" + hwTag + "]"]       = "proto";
    menu["Freq: " + cfg.freq.toFixed(2) + " MHz"]          = "freq";
    menu["Settings (0x" + padHex(cfg.startVal, p.bits) + ")"] = "settings";
    menu["Exit"]                                           = "";

    var choice = dialog.choice(menu);
    if (choice === "") break;
    else if (choice === "auto12")   runSuperAuto();
    else if (choice === "brute")    runInteractiveBrute(cfg.startVal, total, p.name, false, false, false);
    else if (choice === "debruijn") runDeBruijn(false, "");
    else if (choice === "capture")  runCaptureAndBrute();
    else if (choice === "proto")    selectProtocolMenu();
    else if (choice === "freq")     selectFreqMenu();
    else if (choice === "settings") settingsMenu();

    display.fill(C_BG);
}
