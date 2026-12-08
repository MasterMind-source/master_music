#include "sound_catalog.h"

#include "json_util.h"

#include <algorithm>
#include <cctype>
#include <cerrno>
#include <cmath>
#include <cstdint>
#include <cstdlib>
#include <cstring>
#include <fcntl.h>
#include <filesystem>
#include <fstream>
#include <set>
#include <sstream>
#include <string_view>
#include <sys/file.h>
#include <unistd.h>

#include "ardour/plugin_manager.h"

namespace fs = std::filesystem;

namespace hme {

static bool has_lv2_plugin(std::string const& uid, std::string const& name = {}) {
    try {
        for (auto const& p : ARDOUR::PluginManager::instance().lv2_plugin_info()) {
            if (!p) continue;
            if ((!uid.empty() && p->unique_id == uid) || (!name.empty() && p->name == name)) return true;
        }
    } catch (...) {
    }
    return false;
}

static fs::path first_existing(std::vector<fs::path> const& paths) {
    for (auto const& p : paths) {
        if (!p.empty() && fs::is_regular_file(p)) return fs::absolute(p);
    }
    return {};
}

static SoundPreset gm(std::string id, std::string label, int bank, int program, std::string category, int channel = 0) {
    return SoundPreset{std::move(id), std::move(label), bank, program, std::move(category), channel};
}

static uint32_t read_le32(uint8_t const* p) {
    return static_cast<uint32_t>(p[0]) | (static_cast<uint32_t>(p[1]) << 8) |
           (static_cast<uint32_t>(p[2]) << 16) | (static_cast<uint32_t>(p[3]) << 24);
}

static uint16_t read_le16(uint8_t const* p) {
    return static_cast<uint16_t>(p[0]) | (static_cast<uint16_t>(p[1]) << 8);
}

static std::string slugify(std::string const& raw) {
    std::string out;
    bool prev_us = false;
    for (unsigned char c : raw) {
        if (std::isalnum(c)) {
            out.push_back(static_cast<char>(std::tolower(c)));
            prev_us = false;
        } else if (!prev_us && !out.empty()) {
            out.push_back('_');
            prev_us = true;
        }
    }
    while (!out.empty() && out.back() == '_') out.pop_back();
    return out.empty() ? "item" : out;
}

bool is_valid_sf2_file(fs::path const& path) {
    if (path.empty() || !fs::is_regular_file(path)) return false;
    std::ifstream in(path, std::ios::binary);
    char hdr[12];
    if (!in.read(hdr, 12)) return false;
    return std::memcmp(hdr, "RIFF", 4) == 0 && std::memcmp(hdr + 8, "sfbk", 4) == 0;
}

bool is_valid_sfz_file(fs::path const& path) {
    if (path.empty() || !fs::is_regular_file(path)) return false;
    std::ifstream in(path, std::ios::binary);
    std::string content(65536, '\0');
    in.read(content.data(), static_cast<std::streamsize>(content.size()));
    content.resize(static_cast<size_t>(in.gcount()));
    std::transform(content.begin(), content.end(), content.begin(), [](unsigned char c) {
        return static_cast<char>(std::tolower(c));
    });
    return content.find("<region>") != std::string::npos ||
           content.find("<group>") != std::string::npos ||
           content.find("<control>") != std::string::npos ||
           content.find("<global>") != std::string::npos;
}

std::vector<SoundPreset> parse_sf2_presets(fs::path const& path) {
    std::vector<SoundPreset> out;
    if (!is_valid_sf2_file(path)) return out;
    std::ifstream in(path, std::ios::binary);
    in.seekg(0, std::ios::end);
    auto total = static_cast<size_t>(in.tellg());
    if (total < 12) return out;

    auto read_bytes = [&](size_t pos, size_t len, std::vector<uint8_t>& buf) -> bool {
        if (pos + len > total) return false;
        buf.resize(len);
        in.seekg(static_cast<std::streamoff>(pos), std::ios::beg);
        return static_cast<bool>(in.read(reinterpret_cast<char*>(buf.data()), static_cast<std::streamsize>(len)));
    };

    std::vector<uint8_t> hdr;
    size_t pos = 12;
    while (pos + 8 <= total) {
        if (!read_bytes(pos, 8, hdr)) break;
        std::string id(reinterpret_cast<char const*>(hdr.data()), 4);
        uint32_t sz = read_le32(hdr.data() + 4);
        size_t body = pos + 8;
        if (id == "LIST" && sz >= 4 && body + 4 <= total) {
            std::vector<uint8_t> list_type;
            if (read_bytes(body, 4, list_type) && std::memcmp(list_type.data(), "pdta", 4) == 0) {
                size_t sub = body + 4;
                size_t list_end = std::min(total, body + sz);
                while (sub + 8 <= list_end) {
                    if (!read_bytes(sub, 8, hdr)) break;
                    std::string sub_id(reinterpret_cast<char const*>(hdr.data()), 4);
                    uint32_t sub_sz = read_le32(hdr.data() + 4);
                    size_t sub_body = sub + 8;
                    if (sub_id == "phdr" && sub_sz >= 38 && sub_sz <= 16u * 1024u * 1024u && sub_body + sub_sz <= list_end) {
                        std::vector<uint8_t> phdr;
                        if (read_bytes(sub_body, sub_sz, phdr)) {
                            size_t count = sub_sz / 38;
                            std::set<std::string> seen;
                            for (size_t i = 0; i + 1 < count; ++i) {
                                uint8_t const* rec = phdr.data() + i * 38;
                                size_t nlen = 0;
                                while (nlen < 20 && rec[nlen] != 0) ++nlen;
                                std::string label(reinterpret_cast<char const*>(rec), nlen);
                                if (label == "EOP") break;
                                int program = static_cast<int>(read_le16(rec + 20));
                                int bank = static_cast<int>(read_le16(rec + 22));
                                if (bank > 16383 || program > 127) continue;
                                int channel = (bank == 128) ? 9 : 0;
                                std::string cat = (bank == 128) ? "drums" : "instrument";
                                std::string pid = "sf2.b" + std::to_string(bank) + ".p" + std::to_string(program);
                                if (seen.insert(pid).second) {
                                    out.push_back(SoundPreset{pid, label.empty() ? pid : label, bank, program, cat, channel});
                                }
                            }
                        }
                        break;
                    }
                    sub = sub_body + sub_sz + (sub_sz & 1u);
                }
                break;
            }
        }
        pos = body + sz + (sz & 1u);
    }
    return out;
}

static std::vector<std::string> parse_json_string_array(std::string const& raw) {
    std::vector<std::string> out;
    size_t i = 0;
    while (i < raw.size()) {
        while (i < raw.size() && raw[i] != '"') ++i;
        if (i >= raw.size()) break;
        ++i;
        std::string cur;
        while (i < raw.size()) {
            char c = raw[i++];
            if (c == '\\' && i < raw.size()) {
                char n = raw[i++];
                if (n == '"' || n == '\\' || n == '/') cur.push_back(n);
                else if (n == 'n') cur.push_back('\n');
                else if (n == 't') cur.push_back('\t');
                else cur.push_back(n);
            } else if (c == '"') {
                break;
            } else {
                cur.push_back(c);
            }
        }
        if (!cur.empty()) out.push_back(cur);
    }
    return out;
}

static int preset_number(std::string const& obj, char const* key, int max) {
    std::string raw;
    if (!json_raw(obj, key, raw)) return 0;
    double value;
    if (!json_number(obj, key, value) || value < 0 || value > max || std::trunc(value) != value)
        throw std::runtime_error("invalid_presets");
    return static_cast<int>(value);
}

static std::vector<SoundPreset> parse_json_presets(std::string const& obj, bool strict = true) {
    std::string raw;
    if (!json_raw(obj, "presets", raw)) return {};
    if (!json_is_array(obj, "presets")) {
        if (strict) throw std::runtime_error("invalid_presets");
        return {};
    }
    std::vector<SoundPreset> out;
    for (auto const& item : json_array_values(raw)) {
        try {
            SoundPreset p;
            if (!json_string(item, "preset_id", p.preset_id) || p.preset_id.empty()) throw std::runtime_error("invalid_presets");
            (void)json_string(item, "label", p.label);
            if (p.label.empty()) p.label = p.preset_id;
            p.bank = preset_number(item, "bank", 16383);
            p.program = preset_number(item, "program", 127);
            p.midi_channel = preset_number(item, "midi_channel", 15);
            (void)json_string(item, "category", p.category);
            if (p.category.empty()) p.category = (p.midi_channel == 9 || p.bank == 128) ? "drums" : "instrument";
            out.push_back(std::move(p));
        } catch (std::runtime_error const&) {
            if (strict) throw;
        }
    }
    return out;
}

fs::path SoundCatalog::manifest_path() const {
    if (char const* env = std::getenv("HME_SOUND_REGISTRY")) {
        if (*env) return fs::path(env);
    }
    return {};
}

void SoundCatalog::evaluate_resource(SoundResource& r) const {
    if (r.format == "sf2") {
        r.loader = "lv2";
        r.plugin_uri = "urn:ardour:a-fluidsynth";
        bool fluid = has_lv2_plugin("urn:ardour:a-fluidsynth", "ACE Fluid Synth");
        if (!fluid) {
            r.availability = "missing";
            r.reason = "a-fluidsynth LV2 loader was not discovered";
        } else if (!is_valid_sf2_file(r.internal_path)) {
            r.availability = "missing";
            r.reason = "SF2 soundfont file missing or invalid RIFF/sfbk header";
        } else {
            r.availability = "available";
            r.reason.clear();
            if (r.presets.empty()) r.presets = parse_sf2_presets(r.internal_path);
        }
    } else if (r.format == "sfz") {
        r.loader = "lv2";
        r.plugin_uri = "http://sfztools.github.io/sfizz";
        bool sfizz = has_lv2_plugin("http://sfztools.github.io/sfizz", "sfizz");
        if (!is_valid_sfz_file(r.internal_path)) {
            r.availability = "missing";
            r.reason = "SFZ file missing or lacks <region>/<group> directives";
        } else if (!sfizz) {
            r.availability = "unavailable";
            r.reason = "sfizz LV2 loader not installed";
        } else {
            r.availability = "available";
            r.reason.clear();
            if (r.presets.empty()) r.presets.push_back(gm("sfz.default", r.name.empty() ? r.sound_id : r.name, 0, 0, r.category.empty() ? "sampler" : r.category));
        }
    } else if (r.format == "lv2") {
        r.loader = "lv2";
        if (r.plugin_uri.empty() || !has_lv2_plugin(r.plugin_uri, r.name)) {
            r.availability = "missing";
            r.reason = "LV2 instrument plugin was not discovered";
        } else {
            r.availability = "available";
            r.reason.clear();
            if (r.presets.empty()) r.presets.push_back(gm("native.default", "Factory Default", 0, 0, r.category.empty() ? "synth" : r.category));
        }
    } else if (r.format == "audio") {
        r.loader = "ardour.audio_import";
        if (!r.internal_path.empty() && !fs::exists(r.internal_path)) {
            r.availability = "missing";
            r.reason = "audio material path does not exist";
        } else {
            r.availability = "available";
            r.reason.clear();
        }
    } else {
        r.availability = "unsupported";
        if (r.reason.empty()) r.reason = "unsupported sound format";
    }
}

void SoundCatalog::load_manifest(fs::path const& mp) {
    if (mp.empty() || !fs::exists(mp)) return;
    if (!fs::is_regular_file(mp)) throw std::runtime_error("manifest_read_failed");
    std::ifstream in(mp);
    if (!in) throw std::runtime_error("manifest_read_failed");
    std::string text((std::istreambuf_iterator<char>(in)), std::istreambuf_iterator<char>());
    std::string raw_entries;
    if (!json_raw(text, "sounds", raw_entries) || !json_is_array(text, "sounds")) throw std::runtime_error("manifest_read_failed");
    for (auto const& obj : json_array_objects(raw_entries)) {
        SoundResource r;
        if (!json_string(obj, "sound_id", r.sound_id) || r.sound_id.empty()) continue;
        (void)json_string(obj, "name", r.name);
        (void)json_string(obj, "format", r.format);
        (void)json_string(obj, "plugin_uri", r.plugin_uri);
        (void)json_string(obj, "category", r.category);
        (void)json_string(obj, "license", r.license);
        (void)json_string(obj, "fallback_sound_id", r.fallback_sound_id);
        std::string p;
        if (json_string(obj, "internal_path", p) && !p.empty()) r.internal_path = fs::path(p);
        std::string raw_tags;
        if (json_raw(obj, "tags", raw_tags)) r.tags = parse_json_string_array(raw_tags);
        r.presets = parse_json_presets(obj, false);
        r.builtin = false;
        evaluate_resource(r);
        auto it = std::find_if(resources_.begin(), resources_.end(), [&](auto const& x) { return x.sound_id == r.sound_id; });
        if (it == resources_.end()) resources_.push_back(std::move(r));
        else if (!it->builtin) *it = std::move(r);
    }
}

bool SoundCatalog::mutate_manifest(std::function<bool(std::vector<SoundResource>&)> const& change) {
    auto mp = manifest_path();
    if (mp.empty()) {
        auto candidate = resources_;
        if (!change(candidate)) return false;
        resources_ = std::move(candidate);
        return true;
    }

    int lock_fd = -1;
    SoundCatalog candidate;
    try {
        mp = fs::weakly_canonical(fs::absolute(mp));
        fs::create_directories(mp.parent_path());
        auto lock_path = mp.string() + ".lock";
        lock_fd = ::open(lock_path.c_str(), O_RDWR | O_CREAT | O_CLOEXEC, 0644);
    } catch (...) {
        throw std::runtime_error("manifest_save_failed");
    }
    struct LockGuard {
        int fd;
        ~LockGuard() { if (fd >= 0) ::close(fd); }
    } lock{lock_fd};
    if (lock_fd < 0 || ::flock(lock_fd, LOCK_EX) != 0) throw std::runtime_error("manifest_save_failed");
    try {
        for (auto const& resource : resources_) if (resource.builtin) candidate.resources_.push_back(resource);
        candidate.load_manifest(mp);
    } catch (...) {
        throw std::runtime_error("manifest_save_failed");
    }
    if (!change(candidate.resources_)) return false;
    if (!candidate.save_manifest(mp)) throw std::runtime_error("manifest_save_failed");
    resources_ = std::move(candidate.resources_);
    return true;
}

bool SoundCatalog::save_manifest(fs::path const& mp) const {
    try {
        std::ostringstream out;
        out << "{\"schema_version\":1,\"sounds\":[";
        bool first = true;
        for (auto const& r : resources_) {
            if (r.builtin) continue;
            if (!first) out << ',';
            first = false;
            out << "{\"sound_id\":\"" << json_escape(r.sound_id)
                << "\",\"name\":\"" << json_escape(r.name)
                << "\",\"format\":\"" << json_escape(r.format)
                << "\",\"plugin_uri\":\"" << json_escape(r.plugin_uri)
                << "\",\"category\":\"" << json_escape(r.category)
                << "\",\"license\":\"" << json_escape(r.license)
                << "\",\"fallback_sound_id\":\"" << json_escape(r.fallback_sound_id)
                << "\",\"internal_path\":\"" << json_escape(r.internal_path.string())
                << "\",\"tags\":" << json_string_array(r.tags)
                << ",\"presets\":[";
            bool fp = true;
            for (auto const& p : r.presets) {
                if (!fp) out << ',';
                fp = false;
                out << "{\"preset_id\":\"" << json_escape(p.preset_id)
                    << "\",\"label\":\"" << json_escape(p.label)
                    << "\",\"bank\":" << p.bank
                    << ",\"program\":" << p.program
                    << ",\"category\":\"" << json_escape(p.category)
                    << "\",\"midi_channel\":" << p.midi_channel << '}';
            }
            out << "]}";
        }
        out << "]}\n";
        std::string payload = out.str();
        fs::path tmp = mp.string() + ".tmp." + std::to_string(static_cast<long>(::getpid()));
        int fd = ::open(tmp.c_str(), O_WRONLY | O_CREAT | O_TRUNC, 0644);
        if (fd < 0) return false;
        size_t off = 0;
        while (off < payload.size()) {
            ssize_t n = ::write(fd, payload.data() + off, payload.size() - off);
            if (n <= 0) { ::close(fd); ::unlink(tmp.c_str()); return false; }
            off += static_cast<size_t>(n);
        }
        const int sync_result = ::fsync(fd);
        if (::close(fd) != 0 || sync_result != 0) { ::unlink(tmp.c_str()); return false; }
        if (::rename(tmp.c_str(), mp.c_str()) != 0) { ::unlink(tmp.c_str()); return false; }
        if (mp.has_parent_path()) {
            int dirfd = ::open(mp.parent_path().c_str(), O_RDONLY | O_DIRECTORY);
            if (dirfd < 0) return false;
            const int directory_sync = ::fsync(dirfd);
            if (::close(dirfd) != 0 || directory_sync != 0) return false;
        }
        return true;
    } catch (...) {
        return false;
    }
}

SoundCatalog SoundCatalog::discover() {
    SoundCatalog out;
    try { ARDOUR::PluginManager::instance().refresh(false); } catch (...) {}

    fs::path sf2 = first_existing({
        std::getenv("HME_FLUIDR3_GM_SF2") ? fs::path(std::getenv("HME_FLUIDR3_GM_SF2")) : fs::path(),
        "/usr/share/soundfonts/FluidR3_GM.sf2",
        "/usr/share/soundfonts/FluidR3_GM.sf3"
    });
    bool fluid = has_lv2_plugin("urn:ardour:a-fluidsynth", "ACE Fluid Synth");
    SoundResource sf2_resource;
    sf2_resource.sound_id = "sf2.fluidr3_gm";
    sf2_resource.name = "FluidR3 GM";
    sf2_resource.format = "sf2";
    sf2_resource.loader = "lv2";
    sf2_resource.plugin_uri = "urn:ardour:a-fluidsynth";
    sf2_resource.category = "gm-soundfont";
    sf2_resource.license = "MIT";
    sf2_resource.tags = {"gm", "general", "keys", "drums", "bass", "strings"};
    sf2_resource.builtin = true;
    sf2_resource.availability = (fluid && !sf2.empty() && sf2.extension() == ".sf2") ? "available" : "missing";
    if (!fluid) sf2_resource.reason = "a-fluidsynth LV2 loader was not discovered";
    else if (sf2.empty() || sf2.extension() != ".sf2") sf2_resource.reason = "MIT FluidR3_GM.sf2 was not found";
    else sf2_resource.internal_path = sf2;
    sf2_resource.presets = {
        gm("gm.piano", "Acoustic Grand Piano", 0, 0, "keys"), gm("gm.bright_piano", "Bright Acoustic Piano", 0, 1, "keys"), gm("gm.electric_piano", "Electric Piano", 0, 4, "keys"), gm("gm.harpsichord", "Harpsichord", 0, 6, "keys"), gm("gm.drawbar_organ", "Drawbar Organ", 0, 16, "keys"),
        gm("gm.nylon_guitar", "Nylon Guitar", 0, 24, "guitar"), gm("gm.steel_guitar", "Steel Guitar", 0, 25, "guitar"), gm("gm.clean_electric_guitar", "Clean Electric Guitar", 0, 27, "guitar"), gm("gm.overdriven_guitar", "Overdriven Guitar", 0, 29, "guitar"),
        gm("gm.acoustic_bass", "Acoustic Bass", 0, 32, "bass"), gm("gm.electric_bass_finger", "Electric Bass Finger", 0, 33, "bass"), gm("gm.electric_bass_pick", "Electric Bass Pick", 0, 34, "bass"), gm("gm.synth_bass", "Synth Bass", 0, 38, "bass"),
        gm("gm.violin", "Violin", 0, 40, "strings"), gm("gm.cello", "Cello", 0, 42, "strings"), gm("gm.pizzicato_strings", "Pizzicato Strings", 0, 45, "strings"), gm("gm.string_ensemble", "String Ensemble", 0, 48, "strings"), gm("gm.slow_strings", "Slow Strings", 0, 49, "strings"),
        gm("gm.trumpet", "Trumpet", 0, 56, "brass"), gm("gm.brass_section", "Brass Section", 0, 61, "brass"), gm("gm.alto_sax", "Alto Sax", 0, 65, "woodwind"), gm("gm.flute", "Flute", 0, 73, "woodwind"),
        gm("gm.synth_lead", "Synth Lead", 0, 80, "synth"), gm("gm.warm_pad", "Warm Pad", 0, 89, "synth"), gm("gm.synth_drum", "Synth Drum", 0, 118, "synth"),
        gm("gm.drums_standard", "Standard Drums", 128, 0, "drums", 9), gm("gm.drums_room", "Room Drums", 128, 8, "drums", 9), gm("gm.drums_electronic", "Electronic Drums", 128, 24, "drums", 9)
    };
    out.resources_.push_back(std::move(sf2_resource));

    SoundResource native;
    native.sound_id = "lv2.reasonablesynth";
    native.name = "ACE Reasonable Synth";
    native.format = "lv2";
    native.loader = "lv2";
    native.plugin_uri = "https://community.ardour.org/node/7596";
    native.category = "synthesizer";
    native.license = "GPL-2.0-or-later";
    native.tags = {"synth", "builtin"};
    native.builtin = true;
    native.availability = has_lv2_plugin(native.plugin_uri, "ACE Reasonable Synth") ? "available" : "missing";
    if (native.availability != "available") native.reason = "bundled reasonablesynth LV2 plugin was not discovered";
    native.presets.push_back(gm("native.default", "Factory Default", 0, 0, "synth"));
    out.resources_.push_back(std::move(native));

    SoundResource audio;
    audio.sound_id = "audio.user_material";
    audio.name = "User WAV/FLAC material";
    audio.format = "audio";
    audio.loader = "ardour.audio_import";
    audio.category = "audio-material";
    audio.license = "caller-owned";
    audio.tags = {"audio"};
    audio.builtin = true;
    audio.availability = "available";
    out.resources_.push_back(std::move(audio));

    SoundResource sf3;
    sf3.sound_id = "sf3.unsupported";
    sf3.name = "SF3 soundfont";
    sf3.format = "sf3";
    sf3.loader = "none";
    sf3.category = "soundfont";
    sf3.license = "unknown";
    sf3.builtin = true;
    sf3.availability = "unsupported";
    sf3.reason = "no SF3-capable host/plugin and no license-cleared SF3 resource discovered";
    out.resources_.push_back(std::move(sf3));

    SoundResource sfz;
    sfz.sound_id = "sfz.unsupported";
    sfz.name = "SFZ instrument";
    sfz.format = "sfz";
    sfz.loader = "none";
    sfz.category = "sampler";
    sfz.license = "unknown";
    sfz.builtin = true;
    sfz.availability = "unsupported";
    sfz.reason = "sfizz LV2 loader and a license-cleared SFZ resource were not discovered";
    out.resources_.push_back(std::move(sfz));

    try { out.load_manifest(out.manifest_path()); } catch (...) {}
    return out;
}

SoundResource const* SoundCatalog::find(std::string const& sound_id) const {
    for (auto const& r : resources_) if (r.sound_id == sound_id) return &r;
    return nullptr;
}

SoundPreset const* SoundCatalog::find_preset(SoundResource const& resource, std::string const& preset_id) const {
    for (auto const& p : resource.presets) if (p.preset_id == preset_id) return &p;
    return nullptr;
}

fs::path SoundCatalog::resolve_path(std::string const& sound_id) const {
    auto r = find(sound_id);
    return r ? r->internal_path : fs::path();
}

bool SoundCatalog::register_from_json(std::string const& body, bool overwrite, std::string& out_json, std::string& error_code) {
    SoundResource r;
    if (!json_string(body, "sound_id", r.sound_id) || r.sound_id.empty()) { error_code = "invalid_input"; return false; }
    if (!json_string(body, "format", r.format) || r.format.empty()) { error_code = "invalid_input"; return false; }
    if (r.format != "sf2" && r.format != "sfz" && r.format != "lv2" && r.format != "audio") { error_code = "sound_unsupported"; return false; }
    (void)json_string(body, "name", r.name);
    if (r.name.empty()) r.name = r.sound_id;
    (void)json_string(body, "plugin_uri", r.plugin_uri);
    (void)json_string(body, "category", r.category);
    if (r.category.empty()) r.category = r.format;
    (void)json_string(body, "license", r.license);
    if (r.license.empty()) r.license = "user-registered";
    (void)json_string(body, "fallback_sound_id", r.fallback_sound_id);
    std::string p;
    if (json_string(body, "path", p) && !p.empty()) r.internal_path = fs::absolute(fs::path(p));
    std::string raw_tags;
    if (json_raw(body, "tags", raw_tags)) r.tags = parse_json_string_array(raw_tags);
    r.presets = parse_json_presets(body);
    r.builtin = false;
    evaluate_resource(r);

    if (!mutate_manifest([&](auto& candidate) {
        auto existing = std::find_if(candidate.begin(), candidate.end(), [&](auto const& x) { return x.sound_id == r.sound_id; });
        if (existing == candidate.end()) candidate.push_back(r);
        else {
            if (existing->builtin) { error_code = "builtin_sound_protected"; return false; }
            if (!overwrite) { error_code = "sound_exists"; return false; }
            *existing = r;
        }
        return true;
    })) return false;
    out_json = resource_json(*find(r.sound_id));
    return true;
}

bool SoundCatalog::update_from_json(std::string const& sound_id, std::string const& body, std::string& out_json, std::string& error_code) {
    if (!mutate_manifest([&](auto& candidate) {
        auto candidate_it = std::find_if(candidate.begin(), candidate.end(), [&](auto const& x) { return x.sound_id == sound_id; });
        if (candidate_it == candidate.end()) { error_code = "sound_id_missing"; return false; }
        if (candidate_it->builtin) { error_code = "builtin_sound_protected"; return false; }
        std::string v;
        if (json_string(body, "name", v) && !v.empty()) candidate_it->name = v;
        if (json_string(body, "category", v)) candidate_it->category = v;
        if (json_string(body, "license", v)) candidate_it->license = v;
        if (json_string(body, "fallback_sound_id", v)) candidate_it->fallback_sound_id = v;
        if (json_string(body, "plugin_uri", v)) candidate_it->plugin_uri = v;
        bool path_changed = false;
        if (json_string(body, "path", v) && !v.empty()) { candidate_it->internal_path = fs::absolute(fs::path(v)); path_changed = true; }
        std::string raw_tags;
        if (json_raw(body, "tags", raw_tags)) candidate_it->tags = parse_json_string_array(raw_tags);
        std::string raw_presets;
        if (json_raw(body, "presets", raw_presets)) candidate_it->presets = parse_json_presets(body);
        else if (path_changed && candidate_it->format == "sf2") candidate_it->presets.clear();
        evaluate_resource(*candidate_it);
        return true;
    })) return false;
    out_json = resource_json(*find(sound_id));
    return true;
}

bool SoundCatalog::remove_sound(std::string const& sound_id, std::string& error_code) {
    return mutate_manifest([&](auto& candidate) {
        auto it = std::find_if(candidate.begin(), candidate.end(), [&](auto const& x) { return x.sound_id == sound_id; });
        if (it == candidate.end()) { error_code = "sound_id_missing"; return false; }
        if (it->builtin) { error_code = "builtin_sound_protected"; return false; }
        candidate.erase(it);
        return true;
    });
}

std::string SoundCatalog::scan_sources(fs::path const& dir, bool scan_lv2, bool auto_register) {
    std::vector<SoundResource> discovered;
    constexpr int kMaxScanDepth = 6;
    constexpr size_t kMaxScanEntries = 2000;
    bool truncated = false;
    std::error_code dir_ec;
    if (!dir.empty() && fs::is_directory(dir, dir_ec) && !dir_ec) {
        size_t visited = 0;
        std::error_code it_ec;
        fs::recursive_directory_iterator it(dir, fs::directory_options::skip_permission_denied, it_ec);
        fs::recursive_directory_iterator end;
        for (; !it_ec && it != end; it.increment(it_ec)) {
            if (++visited > kMaxScanEntries) { truncated = true; break; }
            auto const& entry = *it;
            std::string fname = entry.path().filename().string();
            if (!fname.empty() && fname[0] == '.') {
                if (entry.is_directory(dir_ec)) it.disable_recursion_pending();
                continue;
            }
            if (entry.is_symlink(dir_ec)) {
                if (entry.is_directory(dir_ec)) it.disable_recursion_pending();
                continue;
            }
            if (it.depth() >= kMaxScanDepth) {
                it.disable_recursion_pending();
            }
            if (!entry.is_regular_file(dir_ec) || dir_ec) continue;
            auto ext = entry.path().extension().string();
            std::transform(ext.begin(), ext.end(), ext.begin(), [](unsigned char c) { return static_cast<char>(std::tolower(c)); });
            if (ext != ".sf2" && ext != ".sfz") continue;
            SoundResource r;
            r.format = ext.substr(1);
            std::string stem = slugify(entry.path().stem().string());
            r.sound_id = r.format + ".scan_" + stem;
            r.name = entry.path().stem().string();
            r.category = r.format == "sf2" ? "soundfont" : "sampler";
            r.license = "scanned";
            r.tags = {r.format, "scanned"};
            r.internal_path = fs::absolute(entry.path());
            r.builtin = false;
            evaluate_resource(r);
            discovered.push_back(std::move(r));
        }
    }
    if (scan_lv2) {
        try {
            ARDOUR::PluginManager::instance().refresh(false);
            for (auto const& p : ARDOUR::PluginManager::instance().lv2_plugin_info()) {
                if (!p || !p->is_instrument()) continue;
                SoundResource r;
                r.format = "lv2";
                r.sound_id = "lv2.scan_" + slugify(p->name);
                r.name = p->name;
                r.plugin_uri = p->unique_id;
                r.category = "synthesizer";
                r.license = "lv2-host";
                r.tags = {"lv2", "instrument"};
                r.builtin = false;
                evaluate_resource(r);
                discovered.push_back(std::move(r));
            }
        } catch (...) {
        }
    }

    size_t registered_count = 0;
    if (auto_register && !discovered.empty()) {
        mutate_manifest([&](auto& candidate) {
            for (auto const& sound : discovered) {
                auto existing = std::find_if(candidate.begin(), candidate.end(), [&](auto const& x) {
                    return x.sound_id == sound.sound_id || (!sound.plugin_uri.empty() && x.plugin_uri == sound.plugin_uri && x.format == "lv2");
                });
                if (existing == candidate.end()) {
                    candidate.push_back(sound);
                    ++registered_count;
                }
            }
            return registered_count > 0;
        });
    }

    std::ostringstream out;
    out << "{\"discovered_count\":" << discovered.size()
        << ",\"registered_count\":" << registered_count
        << ",\"truncated\":" << (truncated ? "true" : "false")
        << ",\"discovered\":[";
    for (size_t i = 0; i < discovered.size(); ++i) {
        if (i) out << ',';
        out << resource_json(discovered[i]);
    }
    out << "]}";
    return out.str();
}

std::string SoundCatalog::validate_sound(std::string const& sound_id) const {
    auto one = [&](SoundResource const& r) {
        SoundResource copy = r;
        evaluate_resource(copy);
        bool fb_avail = false;
        if (!copy.fallback_sound_id.empty()) {
            if (auto fb = find(copy.fallback_sound_id)) fb_avail = (fb->availability == "available");
        }
        bool valid = (copy.availability == "available");
        std::ostringstream o;
        o << "{\"sound_id\":\"" << json_escape(copy.sound_id)
          << "\",\"format\":\"" << json_escape(copy.format)
          << "\",\"valid\":" << (valid ? "true" : "false")
          << ",\"availability\":\"" << json_escape(copy.availability)
          << "\",\"preset_count\":" << copy.presets.size()
          << ",\"fallback_sound_id\":\"" << json_escape(copy.fallback_sound_id)
          << "\",\"fallback_available\":" << (fb_avail ? "true" : "false")
          << ",\"reason\":\"" << json_escape(copy.reason) << "\"}";
        return o.str();
    };
    if (!sound_id.empty()) {
        auto r = find(sound_id);
        if (!r) return {};
        return one(*r);
    }
    std::ostringstream out;
    out << "{\"results\":[";
    for (size_t i = 0; i < resources_.size(); ++i) {
        if (i) out << ',';
        out << one(resources_[i]);
    }
    out << "]}";
    return out.str();
}

std::string SoundCatalog::resource_json(SoundResource const& r) const {
    std::ostringstream out;
    out << "{\"sound_id\":\"" << json_escape(r.sound_id)
        << "\",\"name\":\"" << json_escape(r.name)
        << "\",\"format\":\"" << json_escape(r.format)
        << "\",\"loader\":\"" << json_escape(r.loader)
        << "\",\"plugin_uri\":\"" << json_escape(r.plugin_uri)
        << "\",\"category\":\"" << json_escape(r.category)
        << "\",\"license\":\"" << json_escape(r.license)
        << "\",\"availability\":\"" << json_escape(r.availability)
        << "\",\"reason\":\"" << json_escape(r.reason)
        << "\",\"tags\":" << json_string_array(r.tags)
        << ",\"fallback_sound_id\":\"" << json_escape(r.fallback_sound_id)
        << "\",\"builtin\":" << (r.builtin ? "true" : "false")
        << ",\"presets\":[";
    bool first_preset = true;
    for (auto const& p : r.presets) {
        if (!first_preset) out << ',';
        first_preset = false;
        out << "{\"preset_id\":\"" << json_escape(p.preset_id)
            << "\",\"label\":\"" << json_escape(p.label)
            << "\",\"bank\":" << p.bank << ",\"program\":" << p.program
            << ",\"category\":\"" << json_escape(p.category) << "\",\"midi_channel\":" << p.midi_channel << '}';
    }
    out << "]}";
    return out.str();
}

std::string SoundCatalog::json() const {
    std::ostringstream out;
    out << '[';
    for (size_t i = 0; i < resources_.size(); ++i) {
        if (i) out << ',';
        out << resource_json(resources_[i]);
    }
    return out << ']', out.str();
}

} // namespace hme
