#include "rf_hunter.h"

#include "core/display.h"
#include "core/mykeyboard.h"
#include "core/sd_functions.h"
#include "core/utils.h"
#include "modules/others/audio.h"
#include "modules/rf/rf_scan.h"
#include "modules/rf/rf_utils.h"
#include <globals.h>
#include <vector>

namespace {

enum HunterEnc : uint8_t {
    ENC_CAME = 0,      // space-coded: sync [pilot, +te], 0=[-2te,+te], 1=[-te,+2te]
    ENC_NICE = 1,      // space-coded: sync [pilot, +te], 0=[-te,+2te], 1=[-2te,+te]
    ENC_GATETX = 2,    // space-coded: sync [-17150, +2te], 0=[-te,+2te], 1=[-2te,+te]
    ENC_PRINCETON = 3, // high-first:  0=[+te,-3te], 1=[+3te,-te], sync [+syncHi, pilot]
};

enum HunterDict : uint8_t {
    DICT_DIP12 = 0,
    DICT_PRINCETON = 1,
    DICT_CAME24 = 2,
    DICT_GATETX = 3,
};

struct HunterProto {
    const char *name;
    const char *subProto;
    uint8_t bits;
    uint16_t te;
    uint8_t rep;
    float freq;
    HunterEnc enc;
    int32_t pilot;
    uint16_t syncHi;
    bool debruijn;
    HunterDict dict;
};

static constexpr HunterProto kProtos[] = {
    {"CAME 12b (gates)",      "CAME",        12, 320,  4, 433.92f, ENC_CAME,      -11520, 320,  true,  DICT_DIP12    },
    {"Nice FLO 12b (gates)",  "Nice FLO",    12, 700,  4, 433.92f, ENC_NICE,      -25200, 700,  true,  DICT_DIP12    },
    {"Holtek 12b (CN/relay)", "Holtek",      12, 430,  4, 433.92f, ENC_NICE,      -15480, 430,  true,  DICT_DIP12    },
    {"Ansonic 12b (gates)",   "Ansonic",     12, 555,  4, 433.92f, ENC_NICE,      -19425, 555,  true,  DICT_DIP12    },
    {"Princeton 24b (CN)",    "Princeton",   24, 350,  4, 433.92f, ENC_PRINCETON, -10850, 350,  false, DICT_PRINCETON},
    {"CAME 24b (gates)",      "CAME",        24, 320,  4, 433.92f, ENC_CAME,      -11520, 320,  false, DICT_CAME24   },
    {"GateTX 24b (gates)",    "GateTX",      24, 350,  4, 433.92f, ENC_GATETX,    -17150, 700,  false, DICT_GATETX   },
    {"Linear 10b (US)",       "Linear",      10, 500,  4, 300.00f, ENC_PRINCETON, -21000, 1500, true,  DICT_DIP12    },
    {"Chamberlain 9b (US)",   "Chamberlain", 9,  1000, 4, 390.00f, ENC_PRINCETON, -39000, 1000, true,  DICT_DIP12    },
};
static constexpr int kProtoCount = sizeof(kProtos) / sizeof(kProtos[0]);

static constexpr float kFreqs[] = {
    300.00f, 310.00f, 315.00f, 318.00f, 390.00f, 433.42f, 433.92f, 868.35f, 868.80f, 915.00f
};
static constexpr int kFreqCount = sizeof(kFreqs) / sizeof(kFreqs[0]);

struct HunterCfg {
    int protoIdx = 0;
    float freq = 433.92f;
    uint32_t startVal = 0;
    uint8_t rangeBits = 12;
    uint16_t te = 320;
    uint8_t repeat = 4;
    uint16_t delayMs = 20;
    bool smartDip = true;
    bool teSweep = false;
    bool sound = true;
};

static HunterCfg s_cfg;
static bool s_cc1101Ok = false;

static void hunterBeep(uint32_t freq, uint32_t dur) {
    if (!s_cfg.sound || !bruceConfig.soundEnabled) return;
#if defined(HAS_SPEAKER)
    _tone(freq, dur, PLAYBACK_ASYNC);
#endif
}

static int getTxPin() {
    if (bruceConfigPins.rfModule == CC1101_SPI_MODULE) return bruceConfigPins.CC1101_bus.io0;
    return bruceConfigPins.rfTx;
}

static bool probeHardware(float freq) {
    s_cc1101Ok = false;
    if (initRfModule("tx", freq)) {
        s_cc1101Ok = true;
        deinitRfModule();
    }
    return s_cc1101Ok;
}

static void applyPreset(int idx) {
    if (idx < 0 || idx >= kProtoCount) idx = 0;
    const HunterProto &p = kProtos[idx];
    s_cfg.protoIdx = idx;
    s_cfg.freq = p.freq;
    s_cfg.te = p.te;
    s_cfg.repeat = p.rep;
    s_cfg.rangeBits = (p.bits <= 12) ? p.bits : 8;
    s_cfg.startVal = (p.bits <= 12) ? 0 : 0x555550;
}

static String padHex(uint32_t val, uint8_t bits) {
    int digits = (bits + 3) / 4;
    char fmt[12];
    snprintf(fmt, sizeof(fmt), "%%0%dX", digits);
    char buf[16];
    snprintf(buf, sizeof(buf), fmt, (unsigned int)val);
    return String(buf);
}

static String formatSubKey(uint32_t val) {
    char buf[32];
    snprintf(
        buf,
        sizeof(buf),
        "00 00 00 00 %02X %02X %02X %02X",
        (unsigned int)((val >> 24) & 0xFF),
        (unsigned int)((val >> 16) & 0xFF),
        (unsigned int)((val >> 8) & 0xFF),
        (unsigned int)(val & 0xFF)
    );
    return String(buf);
}

static inline void txPulse(int pin, int32_t us) {
    if (us > 0) {
        digitalWrite(pin, HIGH);
        delayMicroseconds((uint32_t)us);
    } else if (us < 0) {
        digitalWrite(pin, LOW);
        delayMicroseconds((uint32_t)(-us));
    }
}

static void txSingleWithTe(int pin, const HunterProto &p, uint32_t val, uint16_t te, uint8_t repeat) {
    uint16_t syncHi = (p.enc == ENC_GATETX)
                          ? (uint16_t)(2 * te)
                          : (uint16_t)((uint32_t)te * p.syncHi / (p.te ? p.te : 1));
    int32_t pilot = (int32_t)((int64_t)p.pilot * te / (p.te ? p.te : 1));

    for (uint8_t r = 0; r < repeat; r++) {
        if (p.enc == ENC_CAME) {
            txPulse(pin, pilot);
            txPulse(pin, te);
            for (int i = p.bits - 1; i >= 0; i--) {
                if ((val >> i) & 1) {
                    txPulse(pin, -(int32_t)te);
                    txPulse(pin, 2 * te);
                } else {
                    txPulse(pin, -(int32_t)(2 * te));
                    txPulse(pin, te);
                }
            }
        } else if (p.enc == ENC_NICE || p.enc == ENC_GATETX) {
            txPulse(pin, pilot);
            txPulse(pin, syncHi);
            for (int i = p.bits - 1; i >= 0; i--) {
                if ((val >> i) & 1) {
                    txPulse(pin, -(int32_t)(2 * te));
                    txPulse(pin, te);
                } else {
                    txPulse(pin, -(int32_t)te);
                    txPulse(pin, 2 * te);
                }
            }
        } else {
            for (int i = p.bits - 1; i >= 0; i--) {
                if ((val >> i) & 1) {
                    txPulse(pin, 3 * te);
                    txPulse(pin, -(int32_t)te);
                } else {
                    txPulse(pin, te);
                    txPulse(pin, -(int32_t)(3 * te));
                }
            }
            txPulse(pin, syncHi);
            txPulse(pin, pilot);
        }
    }
    digitalWrite(pin, LOW);
}

static void txSingleCode(int pin, const HunterProto &p, uint32_t val, uint16_t overrideTe = 0) {
    uint16_t baseTe = overrideTe ? overrideTe : s_cfg.te;
    if (!s_cfg.teSweep || overrideTe) {
        txSingleWithTe(pin, p, val, baseTe, s_cfg.repeat);
        return;
    }
    txSingleWithTe(pin, p, val, baseTe, s_cfg.repeat);
    uint16_t lo = (uint16_t)max(50, (int)(baseTe * 85 / 100));
    uint16_t hi = (uint16_t)(baseTe * 115 / 100);
    txSingleWithTe(pin, p, val, lo, s_cfg.repeat);
    txSingleWithTe(pin, p, val, hi, s_cfg.repeat);
}

static String saveSubFile(const HunterProto &p, uint32_t val, uint16_t teUsed) {
    FS *fs = nullptr;
    if (!getFsStorage(fs)) return "";
    if (!fs->exists("/BruceRF")) fs->mkdir("/BruceRF");

    String safeProto = String(p.subProto);
    safeProto.replace(" ", "_");
    String hex = padHex(val, p.bits);
    String path = "/BruceRF/hunter_" + safeProto + "_" + hex + ".sub";

    File f = fs->open(path, FILE_WRITE);
    if (!f) {
        hunterBeep(300, 120);
        return "";
    }
    uint32_t freqHz = (uint32_t)lroundf(s_cfg.freq * 1000000.0f);
    f.println("Filetype: Flipper SubGhz Key File");
    f.println("Version: 1");
    f.println("Frequency: " + String(freqHz));
    f.println("Preset: FuriHalSubGhzPresetOok650Async");
    f.println("Protocol: " + String(p.subProto));
    f.println("Bit: " + String(p.bits));
    f.println("Key: " + formatSubKey(val));
    f.println("TE: " + String(teUsed ? teUsed : s_cfg.te));
    f.close();

    hunterBeep(1400, 60);
    return path;
}

static void buildSmartList(const HunterProto &p, uint32_t startVal, uint32_t count, std::vector<uint32_t> &out) {
    out.clear();
    uint32_t maxVal = startVal + count - 1;
    uint32_t mask = (p.bits >= 24) ? 0xFFFFFFu : ((1u << p.bits) - 1u);

    auto add = [&](uint32_t v) {
        v &= mask;
        if (v < startVal || v > maxVal) return;
        for (uint32_t x : out) {
            if (x == v) return;
        }
        out.push_back(v);
    };

    static constexpr uint8_t kBtns4[7] = {0x1, 0x2, 0x4, 0x8, 0x3, 0xC, 0xF};

    if (p.dict == DICT_PRINCETON) {
        static constexpr uint32_t kPtBases[] = {
            0x555550, 0x000000, 0xFFFFF0, 0x155550, 0x455550, 0x515550, 0x545550, 0x551550,
            0x554550, 0x555150, 0x555450, 0x055550, 0x505550, 0x550550, 0x555050, 0x005550,
            0x550050, 0x111110, 0x333330, 0x444440, 0xCCCCC0, 0x555500, 0x000550
        };
        for (uint32_t base : kPtBases) {
            for (int j = 0; j < 4; j++) add(base | kBtns4[j]);
        }
        add(0x555555); add(0x555553); add(0x55555C); add(0x55555F);
        add(0x000003); add(0x00000C); add(0x00000F); add(0xFFFFFF);
    } else if (p.dict == DICT_GATETX) {
        static constexpr uint16_t kSerials[] = {
            0x0000, 0x0001, 0x0002, 0x0010, 0x0100, 0x1111, 0x1234, 0x5555, 0xAAAA, 0xFFFF
        };
        static constexpr uint8_t kGBtns[] = {
            0xF0, 0xE0, 0xD0, 0xC0, 0x10, 0x20, 0x40, 0x80, 0x0F, 0x01, 0x02, 0x04
        };
        for (uint16_t s : kSerials) {
            for (uint8_t b : kGBtns) add(((uint32_t)s << 8) | b);
        }
    } else if (p.dict == DICT_CAME24) {
        static constexpr uint32_t kCBases[] = {
            0x000000, 0x000010, 0x000100, 0x001000, 0x010000, 0x100000, 0xC00000,
            0xF00000, 0x555550, 0xAAAAA0, 0x123450, 0xABCDE0, 0xFFFFF0
        };
        for (uint32_t base : kCBases) {
            for (uint8_t b : kBtns4) add(base | b);
        }
    } else {
        static constexpr uint32_t kClassics[] = {
            0x000, 0xFFF, 0x555, 0xAAA, 0x333, 0xCCC, 0x0F0, 0xF0F, 0x00F, 0xFF0,
            0x123, 0x321, 0x111, 0x222, 0x444, 0x777, 0x888, 0xEEE, 0x999, 0x666
        };
        for (uint32_t c : kClassics) add(c);
        for (int i = 0; i < p.bits; i++) {
            add(1u << i);
            add(mask ^ (1u << i));
        }
        for (int i = 0; i < p.bits - 1; i++) {
            add(3u << i);
            add(mask ^ (3u << i));
        }
        int edge = (int)min<uint32_t>(16u, count);
        for (int i = 0; i < edge; i++) add(startVal + i);
        for (int i = 0; i < edge; i++) add(maxVal - i);
    }
}

// ============================================================================
// Cyber Cyan HUD (240x135, flicker-free)
// ============================================================================
static void drawHudFrame(const String &title, const String &sub) {
    tft.fillScreen(bruceConfig.bgColor);
    tft.fillRect(0, 0, tftWidth, 18, bruceConfig.secColor);
    tft.setTextDatum(TL_DATUM);
    tft.setTextSize(1);
    tft.setTextColor(TFT_WHITE, bruceConfig.secColor);
    tft.drawString(title, 6, 5);
    tft.setTextColor(bruceConfig.priColor, bruceConfig.secColor);
    int sw = sub.length() * 6;
    tft.drawString(sub, tftWidth - sw - 6, 5);
    tft.drawRect(0, 0, tftWidth, tftHeight, bruceConfig.priColor);
    tft.drawFastHLine(2, tftHeight - 15, tftWidth - 4, bruceConfig.secColor);
    tft.setTextColor(bruceConfig.priColor, bruceConfig.bgColor);
    tft.drawString("SPC:P ,/:Step ENT:Tx T:TE S:Sav", 5, tftHeight - 11);
}

static void updateHud(
    uint32_t val, uint32_t idx, uint32_t total, const HunterProto &p, bool paused, const String &statusMsg,
    int etaSec, uint16_t teDisp
) {
    tft.setTextDatum(TL_DATUM);
    tft.fillRect(6, 21, tftWidth - 12, 14, bruceConfig.bgColor);
    tft.setTextSize(1);
    if (paused) {
        tft.setTextColor(TFT_YELLOW, bruceConfig.bgColor);
        tft.drawString("[PAUSED]  ESC:Exit", 8, 23);
    } else {
        tft.setTextColor(TFT_GREEN, bruceConfig.bgColor);
        tft.drawString("[TX RUN]  ESC:Stop", 8, 23);
    }
    int pct = total > 0 ? (int)((uint64_t)idx * 100 / total) : 0;
    String pctStr = String(pct) + "%";
    tft.setTextColor(TFT_WHITE, bruceConfig.bgColor);
    tft.drawString(pctStr, tftWidth - pctStr.length() * 6 - 8, 23);

    tft.fillRect(6, 37, tftWidth - 12, 30, bruceConfig.bgColor);
    tft.setTextSize(2);
    tft.setTextColor(bruceConfig.priColor, bruceConfig.bgColor);
    tft.drawString("0x" + padHex(val, p.bits), 10, 43);

    tft.setTextSize(1);
    tft.setTextColor(TFT_WHITE, bruceConfig.bgColor);
    tft.fillRect(6, 69, tftWidth - 12, 14, bruceConfig.bgColor);
    String info = String(idx) + "/" + String(total) + " te:" + String(teDisp ? teDisp : s_cfg.te) +
                  (s_cfg.teSweep ? " SWP " : " ") + String(etaSec) + "s";
    tft.drawString(info, 8, 71);

    int bx = 8, by = 87, bw = tftWidth - 16, bh = 10;
    tft.drawRect(bx, by, bw, bh, bruceConfig.secColor);
    tft.fillRect(bx + 1, by + 1, bw - 2, bh - 2, bruceConfig.bgColor);
    int fillW = total > 0 ? (int)((uint64_t)(bw - 2) * idx / total) : 0;
    if (fillW > 0) tft.fillRect(bx + 1, by + 1, fillW, bh - 2, paused ? TFT_YELLOW : bruceConfig.priColor);

    tft.fillRect(6, 101, tftWidth - 12, 14, bruceConfig.bgColor);
    if (statusMsg.length() > 0) {
        tft.setTextColor(TFT_GREEN, bruceConfig.bgColor);
        tft.drawString(statusMsg, 8, 103);
    }
}

enum HunterKey : uint8_t { HK_NONE = 0, HK_ESC, HK_PAUSE, HK_PREV, HK_NEXT, HK_ENTER, HK_SAVE, HK_TE };

static HunterKey pollKey() {
    if (check(EscPress)) return HK_ESC;
    if (check(SelPress)) return HK_ENTER;
#if defined(HAS_KEYBOARD)
    if (KeyStroke.pressed) {
        char ch = KeyStroke.word.empty() ? 0 : KeyStroke.word[0];
        bool ent = KeyStroke.enter;
        KeyStroke.Clear();
        check(PrevPress);
        check(NextPress);
        check(UpPress);
        check(DownPress);
        if (ent || ch == '\n' || ch == '\r') return HK_ENTER;
        if (ch == ' ') return HK_PAUSE;
        if (ch == ',') return HK_PREV;
        if (ch == '/') return HK_NEXT;
        if (ch == 's' || ch == 'S') return HK_SAVE;
        if (ch == 't' || ch == 'T') return HK_TE;
        if (ch == '`') return HK_ESC;
    }
#endif
    if (check(PrevPress)) return HK_PREV;
    if (check(NextPress)) return HK_NEXT;
    return HK_NONE;
}

// Returns: 0 = stopped/ESC, 1 = completed, -1 = hw error
static int runInteractiveBrute(
    uint32_t startVal, uint32_t count, const String &customTitle, bool forceLinear, bool smartOnly,
    bool silentDone
) {
    const HunterProto &p = kProtos[s_cfg.protoIdx];
    if (!initRfModule("tx", s_cfg.freq)) {
        s_cc1101Ok = false;
        displayError("CC1101 TX init failed!", true);
        return -1;
    }
    s_cc1101Ok = true;
    int txPin = getTxPin();
    pinMode(txPin, OUTPUT);
    digitalWrite(txPin, LOW);

    bool useSmart = smartOnly || (s_cfg.smartDip && !forceLinear && count > 16);
    std::vector<uint32_t> smartList;
    if (useSmart) buildSmartList(p, startVal, count, smartList);

    uint32_t priLen = smartList.size();
    uint32_t total = smartOnly ? priLen : count;

    // For smart + full linear remainder, skip duplicates on the fly to keep RAM tiny
    auto getValAt = [&](uint32_t i) -> uint32_t {
        if (!useSmart) return startVal + i;
        if (i < priLen) return smartList[i];
        return startVal + (i - priLen);
    };
    if (useSmart && !smartOnly) total = priLen + count;

    String title = customTitle.length() ? customTitle : String(p.name);
    if (useSmart && !customTitle.length()) title = "DIP:" + title;
    drawHudFrame(title, String(s_cfg.freq, 2) + "MHz");

    uint32_t idx = 0;
    bool paused = false;
    bool dirty = true;
    String statusMsg = useSmart ? ("Smart (" + String(priLen) + " keys)") : "";
    uint32_t startMs = millis();
    uint32_t sentCount = 0;
    static constexpr uint8_t kTePct[3] = {100, 85, 115};
    uint8_t teStep = 0;

    while (idx < total) {
        uint32_t curVal = getValAt(idx);
        uint16_t activeTe = (uint16_t)max(50, (int)s_cfg.te * kTePct[teStep] / 100);

        if (!paused) {
            float elapsed = (millis() - startMs) / 1000.0f;
            float rate = (sentCount > 2 && elapsed > 0.2f) ? (sentCount / elapsed) : 12.0f;
            int eta = (int)max(0.0f, (total - idx) / rate);
            String msg = (useSmart && idx < priLen) ? ("Smart " + String(idx + 1) + "/" + String(priLen))
                                                    : statusMsg;
            updateHud(curVal, idx + 1, total, p, false, msg, eta, activeTe);

            txSingleCode(txPin, p, curVal, teStep != 0 ? activeTe : 0);
            sentCount++;

            uint32_t waitEnd = millis() + s_cfg.delayMs;
            HunterKey act = HK_NONE;
            do {
                act = pollKey();
                if (act != HK_NONE) break;
                vTaskDelay(pdMS_TO_TICKS(5));
            } while (millis() < waitEnd);

            if (act == HK_ESC) break;
            if (act == HK_PAUSE) {
                paused = true;
                dirty = true;
                statusMsg = "Paused at 0x" + padHex(curVal, p.bits);
                hunterBeep(900, 35);
                vTaskDelay(pdMS_TO_TICKS(180));
                continue;
            }
            if (act == HK_SAVE) {
                paused = true;
                dirty = true;
                String sp = saveSubFile(p, curVal, activeTe);
                statusMsg = sp.length() ? ("Saved: " + sp.substring(9)) : "Save failed!";
                vTaskDelay(pdMS_TO_TICKS(200));
                continue;
            }
            if (act == HK_PREV) {
                paused = true;
                dirty = true;
                if (idx > 0) idx--;
                statusMsg = "Stepped back (paused)";
                vTaskDelay(pdMS_TO_TICKS(150));
                continue;
            }
            if (act == HK_ENTER) {
                txSingleCode(txPin, p, curVal, activeTe);
                statusMsg = "Re-sent 0x" + padHex(curVal, p.bits);
                vTaskDelay(pdMS_TO_TICKS(150));
                continue;
            }
            idx++;
        } else {
            if (dirty) {
                updateHud(curVal, idx + 1, total, p, true, statusMsg, 0, activeTe);
                dirty = false;
            }
            HunterKey pa = pollKey();
            if (pa == HK_ESC) break;
            if (pa == HK_PAUSE) {
                paused = false;
                teStep = 0;
                dirty = true;
                statusMsg = "Resumed";
                startMs = millis();
                sentCount = 0;
                hunterBeep(1100, 35);
                vTaskDelay(pdMS_TO_TICKS(180));
            } else if (pa == HK_PREV) {
                if (idx > 0) idx--;
                curVal = getValAt(idx);
                txSingleCode(txPin, p, curVal, activeTe);
                statusMsg = "Back -> 0x" + padHex(curVal, p.bits);
                dirty = true;
                hunterBeep(700, 20);
                vTaskDelay(pdMS_TO_TICKS(140));
            } else if (pa == HK_NEXT) {
                if (idx + 1 < total) idx++;
                curVal = getValAt(idx);
                txSingleCode(txPin, p, curVal, activeTe);
                statusMsg = "Next -> 0x" + padHex(curVal, p.bits);
                dirty = true;
                hunterBeep(850, 20);
                vTaskDelay(pdMS_TO_TICKS(140));
            } else if (pa == HK_TE) {
                teStep = (teStep + 1) % 3;
                activeTe = (uint16_t)max(50, (int)s_cfg.te * kTePct[teStep] / 100);
                txSingleCode(txPin, p, curVal, activeTe);
                statusMsg = "TE=" + String(activeTe) + "us -> TX";
                dirty = true;
                hunterBeep(950, 20);
                vTaskDelay(pdMS_TO_TICKS(160));
            } else if (pa == HK_ENTER) {
                txSingleCode(txPin, p, curVal, activeTe);
                statusMsg = "Sent 0x" + padHex(curVal, p.bits);
                dirty = true;
                hunterBeep(1000, 25);
                vTaskDelay(pdMS_TO_TICKS(160));
            } else if (pa == HK_SAVE) {
                String sv = saveSubFile(p, curVal, activeTe);
                statusMsg = sv.length() ? ("Saved: " + sv.substring(9)) : "Save failed!";
                dirty = true;
                vTaskDelay(pdMS_TO_TICKS(220));
            } else {
                vTaskDelay(pdMS_TO_TICKS(20));
            }
        }
    }

    digitalWrite(txPin, LOW);
    deinitRfModule();

    if (idx >= total) {
        hunterBeep(1500, 80);
        if (!silentDone) displaySuccess("Done! Sent " + String(total) + " codes", true);
        return 1;
    }
    return 0;
}

// ============================================================================
// Mode 2: Fast De Bruijn B(2, n) for 9..12-bit protocols
// ============================================================================
struct DeBruijnSeq {
    uint8_t bytes[520];
    uint32_t length = 0;
    inline uint8_t getBit(uint32_t idx) const { return (bytes[idx >> 3] >> (idx & 7)) & 1; }
    inline uint32_t window(uint32_t pos, uint8_t n) const {
        uint32_t v = 0;
        for (uint8_t b = 0; b < n && (pos + b) < length; b++) v = (v << 1) | getBit(pos + b);
        return v;
    }
};

static void generateDeBruijn(uint8_t n, DeBruijnSeq &seq) {
    memset(seq.bytes, 0, sizeof(seq.bytes));
    seq.length = 0;
    uint8_t a[32] = {0};

    auto pushBit = [&](uint8_t b) {
        if (b) seq.bytes[seq.length >> 3] |= (uint8_t)(1u << (seq.length & 7));
        seq.length++;
    };

    // Recursive FKM (max depth n <= 12)
    struct Fkm {
        uint8_t n;
        uint8_t *a;
        decltype(pushBit) &push;
        void run(uint8_t t, uint8_t p) {
            if (t > n) {
                if (n % p == 0) {
                    for (uint8_t j = 1; j <= p; j++) push(a[j]);
                }
            } else {
                a[t] = a[t - p];
                run(t + 1, p);
                for (uint8_t v = a[t - p] + 1; v < 2; v++) {
                    a[t] = v;
                    run(t + 1, t);
                }
            }
        }
    } fkm{n, a, pushBit};

    fkm.run(1, 1);
    for (uint8_t k = 0; k < n - 1; k++) pushBit(seq.getBit(k));
}

static void txDeBruijnBurst(
    int pin, const HunterProto &p, const DeBruijnSeq &seq, uint32_t bitIdx, uint32_t chunkBits, uint16_t te
) {
    uint32_t endBit = min(seq.length, bitIdx + chunkBits);
    uint16_t syncHi = (uint16_t)((uint32_t)te * p.syncHi / (p.te ? p.te : 1));
    int32_t pilot = (int32_t)((int64_t)p.pilot * te / (p.te ? p.te : 1));

    if (p.enc == ENC_CAME) {
        txPulse(pin, pilot);
        txPulse(pin, te);
        for (uint32_t i = bitIdx; i < endBit; i++) {
            if (seq.getBit(i)) {
                txPulse(pin, -(int32_t)te);
                txPulse(pin, 2 * te);
            } else {
                txPulse(pin, -(int32_t)(2 * te));
                txPulse(pin, te);
            }
        }
    } else if (p.enc == ENC_NICE) {
        txPulse(pin, pilot);
        txPulse(pin, te);
        for (uint32_t i = bitIdx; i < endBit; i++) {
            if (seq.getBit(i)) {
                txPulse(pin, -(int32_t)(2 * te));
                txPulse(pin, te);
            } else {
                txPulse(pin, -(int32_t)te);
                txPulse(pin, 2 * te);
            }
        }
    } else {
        for (uint32_t i = bitIdx; i < endBit; i++) {
            if (seq.getBit(i)) {
                txPulse(pin, 3 * te);
                txPulse(pin, -(int32_t)te);
            } else {
                txPulse(pin, te);
                txPulse(pin, -(int32_t)(3 * te));
            }
        }
        txPulse(pin, syncHi);
        txPulse(pin, pilot);
    }
    digitalWrite(pin, LOW);
}

// Returns: 1 = completed, 2 = pinpoint used, 0 = stopped, -1 = error
static int runDeBruijn(bool silentDone, const String &customTitle) {
    const HunterProto &p = kProtos[s_cfg.protoIdx];
    if (!p.debruijn) {
        displayWarning("De Bruijn is for 9..12-bit protocols", true);
        return -1;
    }

    uint8_t n = p.bits;
    uint16_t te = s_cfg.te;
    drawHudFrame(customTitle.length() ? customTitle : ("DeBruijn " + String(p.subProto)), String(s_cfg.freq, 2) + "MHz");

    DeBruijnSeq seq;
    generateDeBruijn(n, seq);

    if (!initRfModule("tx", s_cfg.freq)) {
        s_cc1101Ok = false;
        displayError("CC1101 TX init failed!", true);
        return -1;
    }
    s_cc1101Ok = true;
    int txPin = getTxPin();
    pinMode(txPin, OUTPUT);
    digitalWrite(txPin, LOW);

    const uint32_t chunkBits = 64;
    const uint32_t totalCodes = 1u << n;
    uint32_t bitIdx = 0;
    bool paused = false;
    bool dirty = true;
    bool narrowed = false;
    uint32_t narrowStart = 0;
    uint32_t startMs = millis();

    while (bitIdx < seq.length) {
        uint32_t winVal = seq.window(bitIdx, n);
        if (!paused) {
            float elapsed = (millis() - startMs) / 1000.0f;
            float rate = (bitIdx > chunkBits && elapsed > 0.2f) ? (bitIdx / elapsed) : 250.0f;
            int eta = (int)max(0.0f, (seq.length - bitIdx) / rate);
            updateHud(
                winVal,
                min(bitIdx, totalCodes),
                totalCodes,
                p,
                false,
                s_cfg.teSweep ? "De Bruijn + TE Sweep" : "De Bruijn (64b/burst)",
                eta,
                te
            );

            txDeBruijnBurst(txPin, p, seq, bitIdx, chunkBits, te);
            if (s_cfg.teSweep) {
                txDeBruijnBurst(txPin, p, seq, bitIdx, chunkBits, (uint16_t)max(50, (int)(te * 85 / 100)));
                txDeBruijnBurst(txPin, p, seq, bitIdx, chunkBits, (uint16_t)(te * 115 / 100));
            }
            vTaskDelay(1); // feed watchdog

            HunterKey act = pollKey();
            if (act == HK_ESC) break;
            if (act == HK_PAUSE) {
                paused = true;
                dirty = true;
                hunterBeep(900, 40);
                vTaskDelay(pdMS_TO_TICKS(180));
                continue;
            }
            bitIdx += (chunkBits - (n - 1));
            if (bitIdx >= seq.length - (n - 1)) break;
        } else {
            if (dirty) {
                updateHud(winVal, min(bitIdx, totalCodes), totalCodes, p, true, "SPC:Run ENT:Pinpoint ESC:Exit", 0, te);
                dirty = false;
            }
            HunterKey pa = pollKey();
            if (pa == HK_ESC) break;
            if (pa == HK_PAUSE) {
                paused = false;
                dirty = true;
                hunterBeep(1100, 35);
                vTaskDelay(pdMS_TO_TICKS(180));
            } else if (pa == HK_ENTER) {
                narrowed = true;
                narrowStart = (bitIdx > 128) ? (bitIdx - 128) : 0;
                break;
            } else {
                vTaskDelay(pdMS_TO_TICKS(20));
            }
        }
    }

    if (narrowed) {
        uint32_t winCount = min<uint32_t>(160u, seq.length - n - narrowStart);
        if (winCount > 0) {
            drawHudFrame("Pinpoint " + String(p.subProto), String(s_cfg.freq, 2) + "MHz");
            uint32_t wi = 0;
            bool pDirty = true;
            uint8_t teStep = 0;
            static constexpr uint8_t kTePct[3] = {100, 85, 115};
            String pMsg = ",/:Step T:TE ENT:Tx S:Save";
            while (true) {
                uint32_t wv = seq.window(narrowStart + wi, n);
                uint16_t aTe = (uint16_t)max(50, (int)s_cfg.te * kTePct[teStep] / 100);
                if (pDirty) {
                    updateHud(wv, wi + 1, winCount, p, true, pMsg, 0, aTe);
                    pDirty = false;
                }
                HunterKey ka = pollKey();
                if (ka == HK_ESC) break;
                if (ka == HK_PREV) {
                    if (wi > 0) wi--;
                    wv = seq.window(narrowStart + wi, n);
                    txSingleCode(txPin, p, wv, aTe);
                    pMsg = "TX 0x" + padHex(wv, n);
                    pDirty = true;
                    hunterBeep(700, 20);
                    vTaskDelay(pdMS_TO_TICKS(140));
                } else if (ka == HK_NEXT) {
                    if (wi + 1 < winCount) wi++;
                    wv = seq.window(narrowStart + wi, n);
                    txSingleCode(txPin, p, wv, aTe);
                    pMsg = "TX 0x" + padHex(wv, n);
                    pDirty = true;
                    hunterBeep(850, 20);
                    vTaskDelay(pdMS_TO_TICKS(140));
                } else if (ka == HK_TE) {
                    teStep = (teStep + 1) % 3;
                    aTe = (uint16_t)max(50, (int)s_cfg.te * kTePct[teStep] / 100);
                    txSingleCode(txPin, p, wv, aTe);
                    pMsg = "TE=" + String(aTe) + "us -> TX";
                    pDirty = true;
                    hunterBeep(950, 20);
                    vTaskDelay(pdMS_TO_TICKS(160));
                } else if (ka == HK_ENTER) {
                    txSingleCode(txPin, p, wv, aTe);
                    pMsg = "Sent 0x" + padHex(wv, n);
                    pDirty = true;
                    hunterBeep(1000, 25);
                    vTaskDelay(pdMS_TO_TICKS(160));
                } else if (ka == HK_SAVE) {
                    String sp = saveSubFile(p, wv, aTe);
                    pMsg = sp.length() ? ("Saved: " + sp.substring(9)) : "Save failed!";
                    pDirty = true;
                    vTaskDelay(pdMS_TO_TICKS(220));
                } else {
                    vTaskDelay(pdMS_TO_TICKS(20));
                }
            }
        }
        digitalWrite(txPin, LOW);
        deinitRfModule();
        return 2;
    }

    digitalWrite(txPin, LOW);
    deinitRfModule();

    if (bitIdx >= seq.length - (n - 1)) {
        hunterBeep(1500, 80);
        if (!silentDone) displaySuccess("De Bruijn done! " + String(totalCodes) + " codes", true);
        return 1;
    }
    return 0;
}

// ============================================================================
// Mode 3: Super Auto (RU/EU/CN 433, 433+868, ALL 300-868)
// ============================================================================
static void runSuperAuto() {
    int prof = -1;
    options = {
        {"433.92 MHz (RU/EU/CN ~1m)", [&]() { prof = 0; }},
        {"433+868 MHz (EU ~2m)",      [&]() { prof = 1; }},
        {"ALL 300-868 (Full ~2.5m)",  [&]() { prof = 2; }},
        {"Cancel",                    [&]() { prof = -1; }},
    };
    int sel = loopOptions(options, MENU_TYPE_SUBMENU, "Super Auto Profile");
    if (sel < 0 || prof < 0) return;

    struct Step {
        int idx;
        float freq;
        bool isDb;
    };
    std::vector<Step> plan = {
        {0, 433.92f, true }, // CAME 12b
        {1, 433.92f, true }, // Nice FLO 12b
        {2, 433.92f, true }, // Holtek 12b
        {3, 433.92f, true }, // Ansonic 12b
        {4, 433.92f, false}, // Princeton 24b Smart dict
        {5, 433.92f, false}, // CAME 24b Smart dict
        {6, 433.92f, false}, // GateTX 24b Smart dict
    };
    if (prof >= 1) {
        plan.push_back({0, 868.35f, true});
        plan.push_back({1, 868.35f, true});
    }
    if (prof >= 2) {
        plan.push_back({4, 315.00f, false}); // CN 315MHz Princeton
        plan.push_back({7, 300.00f, true }); // Linear 10b
        plan.push_back({8, 390.00f, true }); // Chamberlain 9b
        plan.push_back({8, 315.00f, true }); // Chamberlain 9b @ 315
    }

    HunterCfg saved = s_cfg;
    int completed = 0;
    for (size_t i = 0; i < plan.size(); i++) {
        applyPreset(plan[i].idx);
        s_cfg.freq = plan[i].freq;
        s_cfg.teSweep = saved.teSweep;
        s_cfg.sound = saved.sound;
        String label = String(i + 1) + "/" + String(plan.size()) + " " + kProtos[plan[i].idx].subProto + " " +
                       String(kProtos[plan[i].idx].bits) + "b";
        int r = plan[i].isDb ? runDeBruijn(true, label)
                             : runInteractiveBrute(0, 0x1000000u, label, false, true, true);
        if (r == 1) completed++;
        else break;
    }

    if (completed == (int)plan.size()) {
        hunterBeep(1500, 100);
        displaySuccess("Super Auto complete! " + String(completed) + "/" + String(plan.size()), true);
    }
    s_cfg = saved;
}

// ============================================================================
// Mode 4: Capture -> Buttons (16) or Neighbor Brute
// ============================================================================
static String parseField(const String &text, const char *name) {
    String prefix = String(name) + ":";
    int pos = 0;
    while (pos < (int)text.length()) {
        int nl = text.indexOf('\n', pos);
        if (nl < 0) nl = text.length();
        String line = text.substring(pos, nl);
        if (line.startsWith(prefix)) {
            String v = line.substring(prefix.length());
            v.trim();
            return v;
        }
        pos = nl + 1;
    }
    return "";
}

static void runCaptureAndBrute() {
    drawMainBorderWithTitle("Capture -> Btns/Nbr");
    padprintln("");
    padprintln("Freq: " + String(s_cfg.freq, 2) + " MHz");
    padprintln("Press remote button now...");
    padprintln("(Waiting up to 10s)");

    String raw = rfReceiveSignal(s_cfg.freq, 10, false, true);
    if (raw.isEmpty()) {
        displayWarning("No signal captured", true);
        return;
    }

    String pName = parseField(raw, "Protocol");
    String fStr = parseField(raw, "Frequency");
    String bStr = parseField(raw, "Bit");
    String kStr = parseField(raw, "Key");
    String teStr = parseField(raw, "TE");

    if (kStr.isEmpty()) {
        displayWarning("Captured RAW (use ProtoPirate)", true);
        return;
    }

    kStr.replace(" ", "");
    if (kStr.length() > 8) kStr = kStr.substring(kStr.length() - 8);
    uint32_t capVal = (uint32_t)strtoul(kStr.c_str(), nullptr, 16);
    float capFreq = fStr.length() ? (fStr.toFloat() / 1000000.0f) : s_cfg.freq;
    int capBits = bStr.toInt();
    int capTe = teStr.toInt();

    for (int i = 0; i < kProtoCount; i++) {
        String subL = String(kProtos[i].subProto);
        subL.toLowerCase();
        String pnL = pName;
        pnL.toLowerCase();
        if (pnL.indexOf(subL) >= 0 && (!capBits || kProtos[i].bits == capBits)) {
            s_cfg.protoIdx = i;
            break;
        }
    }
    s_cfg.freq = capFreq;
    if (capTe > 50 && capTe < 5000) s_cfg.te = (uint16_t)capTe;
    hunterBeep(1300, 60);

    displayInfo(
        pName + " 0x" + padHex(capVal, kProtos[s_cfg.protoIdx].bits) + " " + String(s_cfg.freq, 2) + "MHz",
        true
    );

    int mode = -1;
    options = {
        {"Buttons only (16 codes)", [&]() { mode = 0; }},
        {"Neighbor +/- 16 (33)",    [&]() { mode = 16; }},
        {"Neighbor +/- 64 (129)",   [&]() { mode = 64; }},
        {"Neighbor +/- 256 (513)",  [&]() { mode = 256; }},
        {"Neighbor +/- 1024",       [&]() { mode = 1024; }},
        {"Cancel",                  [&]() { mode = -1; }},
    };
    int sel = loopOptions(options, MENU_TYPE_SUBMENU, "Captured Action");
    if (sel < 0 || mode < 0) return;

    if (mode == 0) {
        uint32_t baseId = capVal & 0xFFFFFFF0u;
        runInteractiveBrute(baseId, 16, "Btns:" + String(kProtos[s_cfg.protoIdx].subProto), true, false, false);
    } else {
        uint32_t startV = (capVal >= (uint32_t)mode) ? (capVal - (uint32_t)mode) : 0;
        runInteractiveBrute(
            startV, (uint32_t)mode * 2 + 1, "Nbr:" + String(kProtos[s_cfg.protoIdx].subProto), true, false, false
        );
    }
}

static void selectProtocolMenu() {
    options.clear();
    for (int i = 0; i < kProtoCount; i++) {
        String lbl = String(kProtos[i].name) + " (" + String(kProtos[i].te) + "us)";
        options.push_back(
            {lbl,
             [i]() {
                 applyPreset(i);
                 probeHardware(s_cfg.freq);
             },
             i == s_cfg.protoIdx}
        );
    }
    loopOptions(options, MENU_TYPE_SUBMENU, "Protocol", s_cfg.protoIdx);
}

static void selectFreqMenu() {
    options.clear();
    int curIdx = 6;
    for (int i = 0; i < kFreqCount; i++) {
        if (fabsf(kFreqs[i] - s_cfg.freq) < 0.05f) curIdx = i;
        float f = kFreqs[i];
        options.push_back(
            {String(f, 2) + " MHz",
             [f]() {
                 s_cfg.freq = f;
                 probeHardware(s_cfg.freq);
             },
             fabsf(f - s_cfg.freq) < 0.05f}
        );
    }
    options.push_back({"Custom MHz...", []() {
        String inp = keyboard(String(s_cfg.freq, 2), 10, "Freq (MHz):");
        if (inp == "\x1B" || inp.isEmpty()) return;
        float fv = inp.toFloat();
        if (fv >= 280.0f && fv <= 930.0f) {
            s_cfg.freq = fv;
            probeHardware(s_cfg.freq);
        } else {
            displayError("Range: 280..930 MHz", true);
        }
    }});
    loopOptions(options, MENU_TYPE_SUBMENU, "Frequency", curIdx);
}

static void settingsMenu() {
    int idx = 0;
    while (true) {
        const HunterProto &p = kProtos[s_cfg.protoIdx];
        int act = -1;
        options = {
            {"Order: " + String(s_cfg.smartDip ? "Smart DIP" : "Linear"),  [&]() { act = 0; }},
            {"TE Sweep +-15%: " + String(s_cfg.teSweep ? "ON" : "OFF"),    [&]() { act = 1; }},
            {"Start HEX: 0x" + padHex(s_cfg.startVal, p.bits),             [&]() { act = 2; }},
            {"Range bits: " + String(s_cfg.rangeBits),                     [&]() { act = 3; }},
            {"TE (us): " + String(s_cfg.te),                               [&]() { act = 4; }},
            {"Repeats: " + String(s_cfg.repeat),                           [&]() { act = 5; }},
            {"Delay (ms): " + String(s_cfg.delayMs),                       [&]() { act = 6; }},
            {"Sound: " + String(s_cfg.sound ? "ON" : "OFF"),               [&]() { act = 7; }},
            {"Re-check CC1101",                                            [&]() { act = 8; }},
            {"Back",                                                       [&]() { act = -1; }},
        };
        int sel = loopOptions(options, MENU_TYPE_SUBMENU, "RF Hunter Settings", idx);
        if (sel < 0 || act < 0) break;
        idx = sel;
        if (act == 0) s_cfg.smartDip = !s_cfg.smartDip;
        else if (act == 1) s_cfg.teSweep = !s_cfg.teSweep;
        else if (act == 2) {
            String hs = hex_keyboard(padHex(s_cfg.startVal, p.bits), 8, "Start HEX:");
            if (hs != "\x1B" && hs.length()) s_cfg.startVal = (uint32_t)strtoul(hs.c_str(), nullptr, 16);
        } else if (act == 3) {
            String bs = num_keyboard(String(s_cfg.rangeBits), 2, "Range bits (1..16):");
            int bv = bs.toInt();
            if (bv >= 1 && bv <= 16) s_cfg.rangeBits = (uint8_t)bv;
        } else if (act == 4) {
            String ts = num_keyboard(String(s_cfg.te), 5, "TE (us):");
            int tv = ts.toInt();
            if (tv >= 50 && tv <= 5000) s_cfg.te = (uint16_t)tv;
        } else if (act == 5) {
            String rs = num_keyboard(String(s_cfg.repeat), 2, "Repeats (1..15):");
            int rv = rs.toInt();
            if (rv >= 1 && rv <= 15) s_cfg.repeat = (uint8_t)rv;
        } else if (act == 6) {
            String ds = num_keyboard(String(s_cfg.delayMs), 4, "Delay ms (0..2000):");
            int dv = ds.toInt();
            if (dv >= 0 && dv <= 2000) s_cfg.delayMs = (uint16_t)dv;
        } else if (act == 7) {
            s_cfg.sound = !s_cfg.sound;
            if (s_cfg.sound) hunterBeep(1200, 40);
        } else if (act == 8) {
            if (probeHardware(s_cfg.freq)) {
                hunterBeep(1400, 50);
                displaySuccess("CC1101 OK @ " + String(s_cfg.freq, 2) + "MHz", true);
            } else {
                hunterBeep(300, 120);
                displayError("CC1101 NOT detected!", true);
            }
        }
    }
}

} // namespace

void rf_hunter() {
    applyPreset(0);
    probeHardware(s_cfg.freq);
    hunterBeep(s_cc1101Ok ? 1300 : 350, 50);

    int menuIdx = 0;
    while (true) {
        const HunterProto &p = kProtos[s_cfg.protoIdx];
        uint32_t total = 1u << s_cfg.rangeBits;
        String hwTag = s_cc1101Ok ? "OK" : "ERR";
        String modeTag = String(s_cfg.smartDip ? "DIP" : "LIN") + (s_cfg.teSweep ? "+SWP" : "");
        int act = -1;

        options = {
            {">> Super Auto (All)",                           [&]() { act = 0; }},
            {">> Start Brute (" + String(total) + " " + modeTag + ")", [&]() { act = 1; }},
            {">> Fast De Bruijn (" + String(p.bits) + "b)",   [&]() { act = 2; }},
            {">> Capture -> Btns/Nbr",                        [&]() { act = 3; }},
            {"Proto: " + String(p.subProto) + " " + String(p.bits) + "b [" + hwTag + "]", [&]() { act = 4; }},
            {"Freq: " + String(s_cfg.freq, 2) + " MHz",       [&]() { act = 5; }},
            {"Settings (0x" + padHex(s_cfg.startVal, p.bits) + ")", [&]() { act = 6; }},
            {"Back",                                          [&]() { act = -1; }},
        };
        int sel = loopOptions(options, MENU_TYPE_SUBMENU, "RF Hunter (C++)", menuIdx);
        if (sel < 0 || act < 0) break;
        menuIdx = sel;

        if (act == 0) runSuperAuto();
        else if (act == 1) runInteractiveBrute(s_cfg.startVal, total, p.name, false, false, false);
        else if (act == 2) runDeBruijn(false, "");
        else if (act == 3) runCaptureAndBrute();
        else if (act == 4) selectProtocolMenu();
        else if (act == 5) selectFreqMenu();
        else if (act == 6) settingsMenu();
    }
}
