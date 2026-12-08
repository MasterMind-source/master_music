#include "audio_import.h"
#include "json_util.h"
#include "midi_edit.h"
#include "mix_control.h"
#include "sound_catalog.h"
#include "transport_export.h"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <cmath>
#include <cstdint>
#include <cstring>
#include <ctime>
#include <csignal>
#include <cerrno>
#include <cstdio>
#include <cstdlib>
#include <filesystem>
#include <fcntl.h>
#include <fstream>
#include <iomanip>
#include <limits>
#include <iostream>
#include <map>
#include <memory>
#include <sstream>
#include <stdexcept>
#include <string>
#include <string_view>
#include <thread>
#include <unistd.h>
#include <sys/file.h>
#include <sys/stat.h>
#include <glibmm/main.h>

#include "ardour/ardour.h"
#include "ardour/amp.h"
#include "ardour/audioengine.h"
#include "ardour/audio_track.h"
#include "ardour/audioregion.h"
#include "ardour/midi_region.h"
#include "ardour/midi_source.h"
#include "ardour/playlist.h"
#include "ardour/midi_track.h"
#include "ardour/midi_model.h"
#include "ardour/plugin.h"
#include "ardour/plugin_insert.h"
#include "ardour/plugin_manager.h"
#include "ardour/region_factory.h"
#include "ardour/route.h"
#include "ardour/session.h"
#include "ardour/session_event.h"
#include "ardour/simple_export.h"
#include "ardour/track.h"
#include "ardour/location.h"
#include "ardour/uri_map.h"
#include "ardour/variant.h"
#include "pbd/controllable.h"
#include "temporal/tempo.h"

namespace fs = std::filesystem;
using namespace ARDOUR;
using hme::json_escape;
using hme::json_bool;
using hme::json_number;
using hme::json_raw;
using hme::json_string;

static std::atomic<bool> g_stop{false};
static int g_protocol_fd = STDOUT_FILENO;
static void signal_stop (int) { g_stop.store (true); }
static std::string read_text (fs::path const& p) { std::ifstream in (p); std::ostringstream s; s << in.rdbuf (); return s.str (); }
static void write_text_atomic (fs::path const& p, std::string const& text) {
    fs::path tmp = p; tmp += ".tmp." + std::to_string (static_cast<long> (::getpid ())); int fd = ::open (tmp.c_str (), O_WRONLY | O_CREAT | O_TRUNC, 0644); if (fd < 0) throw std::runtime_error ("atomic_open_failed");
    size_t off = 0; while (off < text.size ()) { ssize_t n = ::write (fd, text.data () + off, text.size () - off); if (n <= 0) { int e = errno; ::close (fd); ::unlink (tmp.c_str ()); errno = e; throw std::runtime_error ("atomic_write_failed"); } off += static_cast<size_t> (n); }
    const int sync_result = ::fsync(fd);
    if (::close(fd) != 0 || sync_result != 0) { ::unlink (tmp.c_str ()); throw std::runtime_error ("atomic_sync_failed"); }
    if (::rename (tmp.c_str (), p.c_str ()) != 0) { ::unlink (tmp.c_str ()); throw std::runtime_error ("atomic_rename_failed"); }
    int dirfd = ::open (p.parent_path ().c_str (), O_RDONLY | O_DIRECTORY); if (dirfd < 0 || ::fsync (dirfd) != 0) { if (dirfd >= 0) ::close (dirfd); throw std::runtime_error ("atomic_dir_sync_failed"); } ::close (dirfd);
}
static std::string token (std::string const& seed) { uint64_t h = 1469598103934665603ULL; for (unsigned char c : seed) { h ^= c; h *= 1099511628211ULL; } std::ostringstream out; out << std::hex << std::setw (16) << std::setfill ('0') << h; return out.str (); }

struct HostDiagnostics {
    bool lv2_path_available = false;
    bool vamp_path_available = false;
    bool dummy_backend_available = false;
    std::string lv2_reason;
    std::string vamp_reason;
    std::string backend_name;
};
static HostDiagnostics g_host;

static bool any_directory (char const* value) {
    if (!value) return false;
    std::string raw (value); size_t start = 0;
    while (start <= raw.size ()) {
        size_t end = raw.find (':', start); std::string item = raw.substr (start, end == std::string::npos ? std::string::npos : end - start);
        if (!item.empty () && fs::is_directory (item)) return true;
        if (end == std::string::npos) break; start = end + 1;
    }
    return false;
}

static std::string host_json () {
    std::ostringstream out;
    out << "{\"lv2_path_available\":" << (g_host.lv2_path_available ? "true" : "false")
        << ",\"vamp_path_available\":" << (g_host.vamp_path_available ? "true" : "false")
        << ",\"dummy_backend_available\":" << (g_host.dummy_backend_available ? "true" : "false")
        << ",\"lv2_reason\":\"" << json_escape (g_host.lv2_reason)
        << "\",\"vamp_reason\":\"" << json_escape (g_host.vamp_reason) << "\"}";
    return out.str ();
}

static std::string public_artifact_path (std::string const& path) {
    if (path.empty ()) return {};
    return fs::path (path).filename ().string ();
}

struct WavMetrics {
    uint32_t sample_rate = 0;
    uint16_t channels = 0;
    uint16_t bits_per_sample = 0;
    uint64_t frames = 0;
    double duration_seconds = 0.0;
    double peak = 0.0;
    double rms = 0.0;
    uint64_t clipped = 0;
    bool non_silent = false;
};

static uint32_t wav_le32 (uint8_t const* p) {
    return static_cast<uint32_t> (p[0]) | (static_cast<uint32_t> (p[1]) << 8) |
           (static_cast<uint32_t> (p[2]) << 16) | (static_cast<uint32_t> (p[3]) << 24);
}
static uint16_t wav_le16 (uint8_t const* p) {
    return static_cast<uint16_t> (p[0]) | (static_cast<uint16_t> (p[1]) << 8);
}

static WavMetrics analyze_wav_file (fs::path const& path) {
    std::ifstream in (path, std::ios::binary);
    if (!in) throw std::runtime_error ("preview_wav_missing");
    std::vector<uint8_t> buf ((std::istreambuf_iterator<char> (in)), std::istreambuf_iterator<char> ());
    if (buf.size () < 12 || std::memcmp (buf.data (), "RIFF", 4) != 0 || std::memcmp (buf.data () + 8, "WAVE", 4) != 0) {
        throw std::runtime_error ("preview_wav_invalid");
    }
    WavMetrics m;
    uint16_t audio_format = 0;
    size_t data_offset = 0;
    uint32_t data_size = 0;
    size_t pos = 12;
    while (pos + 8 <= buf.size ()) {
        uint32_t sz = wav_le32 (buf.data () + pos + 4);
        size_t body = pos + 8;
        if (body + sz > buf.size ()) break;
        if (std::memcmp (buf.data () + pos, "fmt ", 4) == 0 && sz >= 16) {
            audio_format = wav_le16 (buf.data () + body);
            m.channels = wav_le16 (buf.data () + body + 2);
            m.sample_rate = wav_le32 (buf.data () + body + 4);
            m.bits_per_sample = wav_le16 (buf.data () + body + 14);
        } else if (std::memcmp (buf.data () + pos, "data", 4) == 0) {
            data_offset = body;
            data_size = sz;
        }
        pos = body + sz + (sz & 1u);
    }
    if (m.channels == 0 || m.sample_rate == 0 || data_offset == 0 || data_size == 0) {
        throw std::runtime_error ("preview_wav_invalid");
    }
    uint64_t total_samples = 0;
    double sum_sq = 0.0;
    uint8_t const* p = buf.data () + data_offset;
    if (audio_format == 1 && m.bits_per_sample == 16) {
        total_samples = data_size / 2;
        for (uint64_t i = 0; i < total_samples; ++i) {
            int16_t s = static_cast<int16_t> (wav_le16 (p + i * 2));
            if (s <= -32767 || s >= 32767) ++m.clipped;
            double v = static_cast<double> (s) / 32768.0;
            double a = std::fabs (v);
            if (a > m.peak) m.peak = a;
            sum_sq += v * v;
        }
    } else if (audio_format == 1 && m.bits_per_sample == 24) {
        total_samples = data_size / 3;
        for (uint64_t i = 0; i < total_samples; ++i) {
            int32_t s = static_cast<int32_t> (p[i * 3]) | (static_cast<int32_t> (p[i * 3 + 1]) << 8) | (static_cast<int32_t> (p[i * 3 + 2]) << 16);
            if (s & 0x800000) s |= ~0xFFFFFF;
            if (s <= -8388607 || s >= 8388607) ++m.clipped;
            double v = static_cast<double> (s) / 8388608.0;
            double a = std::fabs (v);
            if (a > m.peak) m.peak = a;
            sum_sq += v * v;
        }
    } else if (audio_format == 3 && m.bits_per_sample == 32) {
        total_samples = data_size / 4;
        for (uint64_t i = 0; i < total_samples; ++i) {
            float f = 0.0f;
            std::memcpy (&f, p + i * 4, 4);
            double v = static_cast<double> (f);
            double a = std::fabs (v);
            if (a >= 0.9999) ++m.clipped;
            if (a > m.peak) m.peak = a;
            sum_sq += v * v;
        }
    } else {
        throw std::runtime_error ("preview_wav_unsupported_format");
    }
    m.frames = total_samples / m.channels;
    m.duration_seconds = static_cast<double> (m.frames) / static_cast<double> (m.sample_rate);
    m.rms = total_samples > 0 ? std::sqrt (sum_sq / static_cast<double> (total_samples)) : 0.0;
    m.non_silent = (m.rms > 1e-4 && m.peak > 1e-3);
    return m;
}

static std::string error_category (std::string const& code) {
    if (code == "NO_SESSION" || code == "SESSION_ALREADY_OPEN" || code == "edit_while_playing") return "precondition";
    if (code == "ENGINE_BUSY" || code == "destination_exists" || code == "sound_exists") return "conflict";
    if (code == "realtime_backend_unavailable" || code == "audio_backend_unavailable" || code == "vamp_path_missing" || code == "sound_missing" || code == "sound_unsupported" || code == "sound_id_missing" || code == "plugin_missing" || code == "effect_unavailable" || code == "sf2_missing") return "unavailable";
    if (code == "save_verify_uncertain" || code == "sf2_worker_timeout" || code == "state_uncertain") return "uncertain";
    if (code.rfind ("invalid", 0) == 0 || code.find ("_invalid") != std::string::npos || code == "invalid_steps" || code == "unknown_operation" || code == "invalid_request" || code == "builtin_sound_protected") return "invalid_input";
    return "execution_failed";
}

static bool error_retryable (std::string const& code) {
    return code == "ENGINE_BUSY" || code == "realtime_backend_unavailable" || code == "audio_backend_unavailable" || code == "vamp_path_missing" || code == "save_verify_uncertain" || code == "sf2_worker_timeout" || code == "state_uncertain";
}

static std::string recovery_hint (std::string const& code) {
    if (code == "NO_SESSION") return "create_or_open_session_then_retry";
    if (code == "SESSION_ALREADY_OPEN") return "close_or_reuse_current_session";
    if (code == "ENGINE_BUSY") return "wait_for_the_other_engine_process_and_retry";
    if (code == "edit_while_playing") return "pause_or_stop_transport_then_retry";
    if (code == "realtime_backend_unavailable" || code == "audio_backend_unavailable") return "restart_with_dummy_or_a_working_jack_pipewire_backend";
    if (code == "vamp_path_missing") return "configure_vamp_path_or_use_a_supported_export_environment";
    if (code == "save_verify_uncertain" || code == "state_uncertain") return "reopen_and_inspect_disk_state_before_retrying";
    if (code == "sf2_worker_timeout") return "verify_the_logical_sound_resource_then_rebind";
    if (code == "sound_missing" || code == "sound_id_missing" || code == "sound_unsupported" || code == "plugin_missing") return "call_discover_or_sound_catalog_and_choose_an_available_sound";
    if (code == "builtin_sound_protected") return "modify_or_register_a_custom_sound_id_instead_of_builtin";
    if (code == "sound_exists") return "set_overwrite_true_or_use_sound_update_or_choose_a_new_sound_id";
    if (code == "invalid_request" || code == "invalid_input") return "correct_the_request_fields_and_retry";
    return "inspect_the_error_and_retry_only_after_the_precondition_is_resolved";
}

static std::string structured_error (std::string const& status, std::string const& op, std::string const& code) {
    return "{\"status\":\"" + status + "\",\"op\":\"" + json_escape (op) + "\",\"error_code\":\"" + json_escape (code) + "\",\"error_category\":\"" + error_category (code) + "\",\"retryable\":" + (error_retryable (code) ? "true" : "false") + ",\"recovery_hint\":\"" + recovery_hint (code) + "\"}";
}

static std::string operation_error(std::string const& op, std::exception const& error) {
    static constexpr std::string_view public_codes[] = {
        "ENGINE_BUSY", "NO_SESSION", "SESSION_ALREADY_OPEN", "ardour_init", "atomic_dir_sync_failed",
        "atomic_open_failed", "atomic_rename_failed", "atomic_sync_failed", "atomic_write_failed",
        "audio_backend_unavailable", "audio_delete_failed", "audio_import_failed", "audio_missing",
        "audio_region_failed", "audio_source_missing", "destination_exists", "edit_while_playing",
        "effect_already_attached", "effect_attach_failed", "effect_id_invalid", "effect_load_failed",
        "effect_missing", "effect_parameter_invalid", "effect_parameter_range", "effect_remove_failed",
        "effect_unavailable", "engine_start", "export_failed", "fluidsynth_plugin_not_found",
        "gain_unavailable", "instrument_missing", "invalid_audio_crop", "invalid_audio_position",
        "invalid_bpm", "invalid_cc", "invalid_cc_outside_range", "invalid_channel", "invalid_duration", "invalid_gain",
        "invalid_gain_db", "invalid_input", "invalid_loop", "invalid_meter", "invalid_note_action", "invalid_note_id",
        "invalid_notes", "invalid_pitch", "invalid_request", "invalid_velocity",
        "invalid_note_time", "invalid_pan", "invalid_position", "invalid_presets", "invalid_range",
        "invalid_steps", "invalid_track_kind", "invalid_track_name", "manifest_read_failed",
        "manifest_save_failed", "midi_cc_control_missing", "midi_export_failed", "midi_export_open_failed",
        "midi_model_missing", "midi_region", "midi_region_missing", "midi_source", "mute_unavailable",
        "note_id_required", "note_missing", "note_outside_range", "operation_log_open_failed",
        "operation_log_write_failed", "pan_unavailable", "parent_missing", "plugin_bind_failed",
        "plugin_load_failed", "project_lock_failed", "plugin_missing", "preset_id_invalid", "preset_load_failed",
        "preview_tempdir_failed", "preview_wav_invalid", "preview_wav_missing",
        "preview_wav_unsupported_format", "realtime_backend_unavailable", "region_id_required",
        "region_missing", "save_failed", "save_state", "save_verify_uncertain", "session_missing",
        "sf2_missing", "sf2_worker_timeout", "solo_unavailable", "sound_id_missing", "sound_exists", "builtin_sound_protected", "sound_missing",
        "sound_not_bound", "sound_unsupported", "tempo_update", "track_create", "track_missing",
        "track_rename_failed", "unknown_audio_operation", "unknown_operation", "vamp_path_missing",
    };
    std::string_view message(error.what());
    auto code = std::find(std::begin(public_codes), std::end(public_codes), message) == std::end(public_codes)
        ? std::string("execution_failed") : std::string(message);
    const bool rejected = code == "ENGINE_BUSY" || code == "SESSION_ALREADY_OPEN" ||
                          code == "NO_SESSION" || code == "edit_while_playing";
    return structured_error(rejected ? "rejected" : "failed", op, code);
}

static std::string inject_request_id (std::string const& response, std::string const& id) {
    if (id.empty () || response.size () < 2 || response[0] != '{') return response;
    return hme::json_set_string (response, "request_id", id);
}

struct LockFile {
    int fd = -1;
    bool recovered = false;

    bool acquire(fs::path const& project) {
        auto path = project.parent_path() / ("." + project.filename().string() + ".headless_engine.lock");
        auto owner = "pid=" + std::to_string(::getpid()) + "\n";
        fd = ::open(path.c_str(), O_RDWR | O_CREAT | O_CLOEXEC, 0644);
        if (fd < 0) throw std::runtime_error("project_lock_failed");
        if (::flock(fd, LOCK_EX | LOCK_NB) != 0) {
            const int error = errno;
            ::close(fd);
            fd = -1;
            if (error == EWOULDBLOCK) return false;
            throw std::runtime_error("project_lock_failed");
        }
        struct stat state {};
        if (::fstat(fd, &state) != 0) {
            ::close(fd);
            fd = -1;
            throw std::runtime_error("project_lock_failed");
        }
        recovered = state.st_size != 0;
        if (::ftruncate(fd, 0) != 0 ||
            ::pwrite(fd, owner.data(), owner.size(), 0) != static_cast<ssize_t>(owner.size()) || ::fsync(fd) != 0) {
            release();
            throw std::runtime_error("project_lock_failed");
        }
        return true;
    }

    void release() noexcept {
        if (fd < 0) return;
        // The empty file records a clean release and keeps the same lock inode.
        if (::ftruncate(fd, 0) == 0) (void)::fsync(fd);
        ::close(fd);
        fd = -1;
    }

    ~LockFile() { release(); }
};

struct Runtime {
    Runtime () {
        const char* locale = std::getenv ("E02_ARDOUR_LOCALE");
        g_host.lv2_path_available = any_directory (std::getenv ("LV2_PATH")) || fs::is_directory ("/usr/lib64/lv2");
        g_host.vamp_path_available = any_directory (std::getenv ("VAMP_PATH"));
        g_host.lv2_reason = g_host.lv2_path_available ? "configured LV2 search path available" : "LV2_PATH and system LV2 directory are unavailable";
        g_host.vamp_reason = g_host.vamp_path_available ? "configured Vamp search path available" : "VAMP_PATH is unavailable; offline export is disabled";
        g_host.backend_name = (std::getenv("HME_AUDIO_BACKEND") && std::string(std::getenv("HME_AUDIO_BACKEND")) == "jack") ? "JACK/Pipewire" : "None (Dummy)";
        if (g_host.backend_name.find ("JACK") != std::string::npos) {
            const char* runtime_dir = std::getenv ("XDG_RUNTIME_DIR");
            if (!runtime_dir || !fs::exists (fs::path (runtime_dir) / "pipewire-0")) {
                throw std::runtime_error ("realtime_backend_unavailable");
            }
        }
        if (!ARDOUR::init (true, locale ? locale : "")) throw std::runtime_error ("ardour_init");
        SessionEvent::create_per_thread_pool ("e03", 4096);
        AudioEngine* e = AudioEngine::instance ();
        if (!e->set_backend (g_host.backend_name, g_host.backend_name.find("JACK") == std::string::npos ? "E04" : "E05", "")) throw std::runtime_error ("audio_backend_unavailable");
        if (e->set_sample_rate (48000) || e->start () != 0) throw std::runtime_error ("engine_start");
        g_host.dummy_backend_available = g_host.backend_name.find("JACK") == std::string::npos;
    }
    ~Runtime () { AudioEngine::instance ()->stop (); ARDOUR::cleanup (); }
};

class EngineCore {
    struct TrackIdentity { std::string route_id; std::string track_id; };
    struct SoundBinding { std::string sound_id; std::string preset_id; int midi_channel = 0; };
    std::unique_ptr<Session> session_;
    fs::path project_;
    std::string session_id_;
    std::string snapshot_;
    uint64_t revision_ = 0;
    LockFile lock_;
    std::map<std::string, std::string> completed_;
    std::map<std::string, TrackIdentity> identities_;
    std::map<std::string, SoundBinding> sound_bindings_;
    hme::SoundCatalog catalog_;
    int64_t loop_start_ = 0;
    int64_t loop_end_ = 0;
    bool loop_enabled_ = false;
    bool transport_requested_playing_ = false;

    fs::path ardour_file () const { return project_ / snapshot_; }
    fs::path identity_file () const { return project_ / ".headless_identity.json"; }
    fs::path active_file () const { return project_ / ".headless_active_op.json"; }
    fs::path sound_binding_file () const { return project_ / ".headless_sound_bindings.json"; }
    void persist_identity () {
        std::ostringstream out; out << "{\"session_id\":\"" << json_escape (session_id_) << "\",\"revision\":" << revision_ << ",\"tracks\":[";
        bool first = true; for (auto const& [rid, i] : identities_) { if (!first) out << ','; first = false; out << "{\"route_pbd_id\":\"" << json_escape (rid) << "\",\"track_id\":\"" << json_escape (i.track_id) << "\"}"; }
        out << "]}\n"; write_text_atomic (identity_file (), out.str ());
    }
    void load_identity () {
        identities_.clear (); session_id_.clear (); revision_ = 0;
        if (fs::is_regular_file (identity_file ())) {
            std::string text = read_text (identity_file ()); double n = 0; (void)json_string (text, "session_id", session_id_); if (json_number (text, "revision", n) && n >= 0 && n < std::ldexp(1.0, 64) && std::trunc(n) == n) revision_ = static_cast<uint64_t> (n);
            std::string raw; if (json_raw (text, "tracks", raw)) for (auto const& item : hme::json_array_objects (raw)) { TrackIdentity ti; if (json_string (item, "route_pbd_id", ti.route_id) && json_string (item, "track_id", ti.track_id)) identities_[ti.route_id] = ti; }
        }
        if (session_id_.empty ()) session_id_ = "sess-" + token (project_.string ()).substr (0, 16);
        sound_bindings_.clear ();
        if (fs::is_regular_file (sound_binding_file ())) {
            std::string text = read_text (sound_binding_file ()); std::string raw;
            if (json_raw (text, "bindings", raw)) for (auto const& item : hme::json_array_objects (raw)) {
                std::string track_id, sound_id, preset_id;
                if (json_string (item, "track_id", track_id) && json_string (item, "sound_id", sound_id)) {
                    (void) json_string (item, "preset_id", preset_id); double ch = 0; (void) json_number(item, "midi_channel", ch); if (ch >= 0 && ch <= 15 && std::trunc(ch) == ch) sound_bindings_[track_id] = SoundBinding{sound_id, preset_id, static_cast<int>(ch)};
                }
            }
        }
    }
    void persist_sound_bindings () {
        std::ostringstream out; out << "{\"bindings\":["; bool first = true;
        for (auto const& [track_id, binding] : sound_bindings_) {
            if (!first) out << ','; first = false;
            out << "{\"track_id\":\"" << json_escape (track_id) << "\",\"sound_id\":\"" << json_escape (binding.sound_id)
                << "\",\"preset_id\":\"" << json_escape (binding.preset_id) << "\",\"midi_channel\":" << binding.midi_channel << "}";
        }
        out << "]}\n"; write_text_atomic (sound_binding_file (), out.str ());
    }
    std::string ensure_track_identity (std::shared_ptr<Route> const& route) {
        if (!route) return {};
        std::string rid = route->id ().to_s (); auto it = identities_.find (rid);
        if (it == identities_.end ()) { identities_[rid] = TrackIdentity{rid, "trk-" + token (session_id_ + ":" + rid).substr (0, 16)}; }
        return identities_[rid].track_id;
    }
    std::shared_ptr<Track> track_by_id (std::string const& id) {
        if (!session_) return {};
        auto routes = session_->get_tracks (); for (auto const& route : *routes) { auto track = std::dynamic_pointer_cast<Track> (route); if (track && ensure_track_identity (route) == id) return track; }
        return {};
    }
    static std::string track_type (Route const& route) { return route.data_type () == DataType::MIDI ? "midi" : "audio"; }
    static PluginInfoPtr find_fluidsynth () { PluginManager::instance ().refresh (false); for (auto const& p : PluginManager::instance ().lv2_plugin_info ()) if (p->unique_id == "urn:ardour:a-fluidsynth" || p->name == "ACE Fluid Synth") return p; return {}; }
    static void write_phrase (Session& s, std::shared_ptr<MidiTrack> const& track) {
        auto source = s.create_midi_source_for_session (track->name ()); if (!source) throw std::runtime_error ("midi_source");
        auto region = std::dynamic_pointer_cast<MidiRegion> (RegionFactory::create (source, PBD::PropertyList (), true)); if (!region) throw std::runtime_error ("midi_region");
        region->set_length (Temporal::timecnt_t (Temporal::Beats (8, 0))); auto model = region->model (); auto* cmd = model->new_note_diff_command ("E02 phrase");
        const uint8_t notes[] = {60,64,67,72,67,64,60,55}; for (unsigned i = 0; i < 8; ++i) cmd->add (std::make_shared<Evoral::Note<Temporal::Beats>> (0, Temporal::Beats (i, 0), Temporal::Beats (1, 0), notes[i], 104));
        model->apply_diff_command_as_commit (s, cmd); track->playlist ()->add_region (region, Temporal::timepos_t (Temporal::Beats (0, 0)), 1.0, false); model.reset (); region.reset (); source.reset ();
    }
    static bool wait_sf2 (std::shared_ptr<PluginInsert> const& pi, uint32_t key, std::string const& sf2) {
        auto until = std::chrono::steady_clock::now() + std::chrono::seconds(3);
        while (std::chrono::steady_clock::now() < until) {
            std::string loaded;
            {
                PBD::Mutex::Lock process_lock(AudioEngine::instance()->process_lock());
                auto value = pi->plugin()->get_property_value(key);
                if (value.type() == Variant::PATH) loaded = value.get_path();
            }
            // Restored LV2 state can name a symlink in the Session's plugin directory.
            std::error_code error;
            if (!loaded.empty() && fs::equivalent(loaded, sf2, error) && !error) return true;
            std::this_thread::sleep_for(std::chrono::milliseconds(25));
        }
        return false;
    }
    static bool state_contains (fs::path const& dir, std::string const& needle) { std::error_code ec; for (auto const& e : fs::recursive_directory_iterator (dir, ec)) if (e.is_regular_file () && (e.path ().filename () == "state.ttl" || e.path ().filename () == "e02_session.ardour")) if (read_text (e.path ()).find (needle) != std::string::npos) return true; return false; }
    PluginInfoPtr plugin_info_for (hme::SoundResource const& resource) const {
        try {
            for (auto const& p : PluginManager::instance ().lv2_plugin_info ()) {
                if (!p) continue;
                if ((!resource.plugin_uri.empty () && p->unique_id == resource.plugin_uri) || p->name == resource.name) return p;
            }
        } catch (...) {}
        return {};
    }
    static void add_patch_change (Session& session, std::shared_ptr<Track> const& track, int bank, int program, int channel = 0) {
        if (!track || track->data_type () != DataType::MIDI) throw std::runtime_error ("track_missing");
        auto playlist = track->playlist (); if (!playlist) throw std::runtime_error ("midi_region_missing");
        std::shared_ptr<MidiRegion> region;
        playlist->foreach_region ([&] (std::shared_ptr<Region> r) { if (!region) region = std::dynamic_pointer_cast<MidiRegion> (r); });
        /* Patch changes are deferred until a first MIDI region exists.  This
         * keeps binding atomic for a newly-created empty track. */
        if (!region) return;
        auto model = region->model (); if (!model) throw std::runtime_error ("midi_model_missing");
        auto* cmd = model->new_patch_change_diff_command ("sound preset");
        bool changed = false;
        for (auto const& patch : model->patch_changes ()) {
            if (patch && patch->time () == Temporal::Beats (0, 0)) {
                cmd->change_bank (patch, bank); cmd->change_program (patch, static_cast<uint8_t> (program)); cmd->change_channel(patch, static_cast<uint8_t>(channel)); changed = true; break;
            }
        }
        if (!changed) cmd->add (std::make_shared<Evoral::PatchChange<Temporal::Beats>> (Temporal::Beats (0, 0), static_cast<uint8_t>(channel), static_cast<uint8_t> (program), bank));
        model->apply_diff_command_as_commit (session, cmd);
    }
    std::string binding_json (std::string const& track_id) const {
        auto it = sound_bindings_.find (track_id); if (it == sound_bindings_.end ()) return {};
        auto resource = catalog_.find (it->second.sound_id); std::string availability = resource ? resource->availability : "missing";
        std::ostringstream out; out << "{\"sound_id\":\"" << json_escape (it->second.sound_id) << "\",\"preset_id\":\"" << json_escape (it->second.preset_id)
            << "\",\"midi_channel\":" << it->second.midi_channel << ",\"availability\":\"" << json_escape (availability) << "\"}"; return out.str ();
    }
    std::string resource_diagnostics_json () {
        std::ostringstream out; out << '['; bool first = true;
        auto tracks = session_->get_tracks ();
        for (auto const& route : *tracks) {
            if (!route || route->data_type () != DataType::MIDI) continue;
            auto track = std::dynamic_pointer_cast<Track> (route); if (!track) continue;
            std::string track_id = ensure_track_identity (route);
            auto instrument = std::dynamic_pointer_cast<PluginInsert> (track->the_instrument ());
            if (!instrument || !instrument->plugin ()) {
                if (!first) out << ','; first = false;
                out << "{\"track_id\":\"" << json_escape (track_id) << "\",\"code\":\"missing_instrument\",\"availability\":\"missing\",\"reason\":\"MIDI track has no loadable instrument plugin\"}";
                continue;
            }
            if (instrument->plugin ()->unique_id () == "urn:ardour:a-fluidsynth") {
                uint32_t key = URIMap::instance ().uri_to_id ("urn:ardour:a-fluidsynth:sf2file"); bool missing = true;
                try { auto value = instrument->plugin ()->get_property_value (key); if (value.type () == Variant::PATH) missing = !fs::is_regular_file (value.get_path ()); } catch (...) {}
                if (missing) {
                    if (!first) out << ','; first = false;
                    auto bit = sound_bindings_.find (track_id);
                    std::string sid = (bit != sound_bindings_.end () && !bit->second.sound_id.empty ()) ? bit->second.sound_id : "sf2.fluidr3_gm";
                    out << "{\"track_id\":\"" << json_escape (track_id) << "\",\"code\":\"missing_soundfont\",\"sound_id\":\"" << json_escape (sid) << "\",\"availability\":\"missing\",\"reason\":\"a-fluidsynth is present but its SF2 resource is unavailable\"}";
                }
            }
        }
        return out << ']', out.str ();
    }
    std::string bind_sound (std::string const& track_id, std::string sound_id, std::string preset_id, bool allow_fallback = false, bool* fallback_used = nullptr) {
        auto resource = catalog_.find (sound_id);
        if (!resource) throw std::runtime_error ("sound_id_missing");
        bool fell_back = false;
        if (resource->availability != "available") {
            if (allow_fallback && !resource->fallback_sound_id.empty ()) {
                auto fb = catalog_.find (resource->fallback_sound_id);
                if (fb && fb->availability == "available") {
                    sound_id = resource->fallback_sound_id;
                    resource = fb;
                    fell_back = true;
                    if (fallback_used) *fallback_used = true;
                }
            }
            if (resource->availability != "available") {
                throw std::runtime_error (resource->availability == "unsupported" ? "sound_unsupported" : "sound_missing");
            }
        }
        auto track = track_by_id (track_id); if (!track || track->data_type () != DataType::MIDI) throw std::runtime_error ("track_missing");
        auto preset = preset_id.empty () ? (resource->presets.empty () ? nullptr : &resource->presets.front ()) : catalog_.find_preset (*resource, preset_id);
        if (!preset && !preset_id.empty ()) {
            if (fell_back && !resource->presets.empty ()) {
                preset = &resource->presets.front ();
            } else {
                throw std::runtime_error ("preset_id_invalid");
            }
        }
        if (preset) preset_id = preset->preset_id;
        auto info = plugin_info_for (*resource); if (!info) throw std::runtime_error ("plugin_missing");
        auto plugin = info->load (*session_); if (!plugin) throw std::runtime_error ("plugin_load_failed");
        auto replacement = std::make_shared<PluginInsert> (*session_, *track, plugin);
        auto existing = track->the_instrument ();
        int rc = existing ? track->replace_processor (existing, replacement) : track->add_processor (replacement, PreFader);
        if (rc != 0) throw std::runtime_error ("plugin_bind_failed");
        try {
            if (resource->format == "sf2") {
                auto path = catalog_.resolve_path (sound_id); uint32_t key = URIMap::instance ().uri_to_id ("urn:ardour:a-fluidsynth:sf2file");
                plugin->set_property (key, Variant (Variant::PATH, path.string ())); if (!wait_sf2 (replacement, key, path.string ())) throw std::runtime_error ("sf2_worker_timeout");
                if (preset) add_patch_change (*session_, track, preset->bank, preset->program, preset->midi_channel);
            } else if (resource->format == "sfz") {
                auto path = catalog_.resolve_path (sound_id);
                if (!path.empty ()) {
                    uint32_t key = URIMap::instance ().uri_to_id ("http://sfztools.github.io/sfizz:sfzfile");
                    plugin->set_property (key, Variant (Variant::PATH, path.string ()));
                }
            } else if (resource->format == "lv2" && preset && preset->preset_id != "native.default") {
                load_lv2_preset(*plugin, *preset);
            }
        } catch (...) { if (existing) { track->replace_processor (replacement, existing); } else { track->remove_processor (replacement); } throw; }
        sound_bindings_[track_id] = SoundBinding{sound_id, preset_id, preset ? preset->midi_channel : 0}; persist_sound_bindings (); ++revision_; persist_identity ();
        return binding_json (track_id);
    }
    static void load_lv2_preset(Plugin& plugin, hme::SoundPreset const& preset) {
        if (preset.preset_id == "native.default") return;
        for (auto const& record : plugin.get_presets()) {
            if (record.uri == preset.preset_id || record.label == preset.label) {
                if (plugin.load_preset(record)) return;
                throw std::runtime_error("preset_load_failed");
            }
        }
        throw std::runtime_error("preset_id_invalid");
    }

    void render_wav(fs::path const& destination, samplepos_t start, samplepos_t end, bool retry_silent = false) {
        auto path = fs::absolute(destination);
        auto folder = path.parent_path();
        std::error_code error;
        fs::create_directories(folder, error);
        if (error) throw std::runtime_error("export_failed");
        auto pattern = (folder / ".hme-render-XXXXXX").string();
        if (!::mkdtemp(pattern.data())) throw std::runtime_error("export_failed");
        struct RenderDirectory {
            fs::path path;
            ~RenderDirectory() { std::error_code ec; fs::remove_all(path, ec); }
        } staging{pattern};
        auto rendered = staging.path / "render.wav";
        auto run = [&] {
            SimpleExport export_job;
            export_job.set_session(session_.get());
            if (!export_job.set_preset("75969a1c-3133-4694-864b-a1fa50e43348")) throw std::runtime_error("export_failed");
            export_job.set_folder(staging.path.string());
            export_job.set_name("render");
            export_job.set_range(start, end);
            if (!export_job.run_export() || !fs::is_regular_file(rendered) || fs::file_size(rendered) == 0)
                throw std::runtime_error("export_failed");
        };
        run();
        if (retry_silent && !analyze_wav_file(rendered).non_silent) {
            if (!fs::remove(rendered)) throw std::runtime_error("export_failed");
            run();
        }
        fs::rename(rendered, path, error);
        if (error || !fs::is_regular_file(path) || fs::file_size(path) == 0)
            throw std::runtime_error("export_failed");
    }

    samplepos_t sample_field(std::string const& body, char const* key, char const* error,
                             samplepos_t fallback = -1) const {
        std::string raw;
        if (!json_raw(body, key, raw) && fallback >= 0) return fallback;
        double value;
        const auto limit = Temporal::timepos_t::max(Temporal::AudioTime).samples();
        if (!json_number(body, key, value) || value < 0 || value >= static_cast<double>(limit) ||
            std::trunc(value) != value) throw std::runtime_error(error);
        return static_cast<samplepos_t>(value);
    }

    std::string preview_sound (std::string const& body) {
        if (open ()) throw std::runtime_error ("SESSION_ALREADY_OPEN");
        if (!g_host.vamp_path_available) throw std::runtime_error ("vamp_path_missing");
        std::string sound_id, preset_id, path;
        if (!json_string (body, "sound_id", sound_id) || sound_id.empty ()) throw std::runtime_error ("invalid_input");
        if (!json_string (body, "path", path) || path.empty ()) throw std::runtime_error ("invalid_input");
        (void) json_string (body, "preset_id", preset_id);
        double duration_seconds = 2.0;
        std::string raw_duration;
        if (json_raw(body, "duration_seconds", raw_duration) && !json_number(body, "duration_seconds", duration_seconds))
            throw std::runtime_error("invalid_duration");
        if (duration_seconds < 0.25 || duration_seconds > 10.0) throw std::runtime_error ("invalid_duration");
        bool allow_fallback = false;
        (void) json_bool (body, "allow_fallback", allow_fallback);

        auto res = catalog_.find (sound_id);
        if (!res) throw std::runtime_error ("sound_id_missing");
        if (res->availability != "available") {
            bool can_fb = false;
            if (allow_fallback && !res->fallback_sound_id.empty ()) {
                if (auto fb = catalog_.find (res->fallback_sound_id)) can_fb = (fb->availability == "available");
            }
            if (!can_fb) throw std::runtime_error (res->availability == "unsupported" ? "sound_unsupported" : "sound_missing");
        }
        if (res->format == "audio") throw std::runtime_error ("sound_unsupported");

        fs::path out_path = fs::absolute (fs::path (path));
        if (out_path.extension () != ".wav") throw std::runtime_error ("invalid_input");
        if (out_path.has_parent_path () && !fs::exists (out_path.parent_path ())) {
            fs::create_directories (out_path.parent_path ());
        }
        char tmpl[] = "/tmp/hme-preview-XXXXXX";
        char* tmp_c = ::mkdtemp (tmpl);
        if (!tmp_c) throw std::runtime_error ("preview_tempdir_failed");
        fs::path tmp_root (tmp_c);
        struct PreviewCleanup {
            EngineCore* self;
            fs::path dir;
            ~PreviewCleanup () {
                self->close_impl ();
                std::error_code ec;
                fs::remove_all (dir, ec);
            }
        } cleanup{this, tmp_root};

        bool fallback_used = false;
        std::string binding_str;
        std::string resolved_sound_id = sound_id;
        {
            bool recovered = false;
            open_impl (tmp_root / "preview_session", true, "", recovered);
            auto tracks = session_->new_midi_track (ChanCount (DataType::MIDI, 1), ChanCount (DataType::AUDIO, 2), true, {}, nullptr, {}, 1, "Preview", PresentationInfo::max_order, Normal, true);
            if (tracks.empty ()) throw std::runtime_error ("track_create");
            auto route = std::dynamic_pointer_cast<Route> (tracks.front ());
            auto track = std::dynamic_pointer_cast<Track> (tracks.front ());
            std::string track_id = ensure_track_identity (route);
            binding_str = bind_sound (track_id, sound_id, preset_id, allow_fallback, &fallback_used);
            auto bit = sound_bindings_.find (track_id);
            int ch = (bit != sound_bindings_.end ()) ? bit->second.midi_channel : 0;
            if (bit != sound_bindings_.end ()) resolved_sound_id = bit->second.sound_id;

            std::string notes_body;
            if (ch == 9) {
                notes_body = "{\"notes\":["
                    "{\"pitch\":36,\"start\":0.0,\"length\":0.4,\"velocity\":108},"
                    "{\"pitch\":42,\"start\":0.5,\"length\":0.25,\"velocity\":80},"
                    "{\"pitch\":38,\"start\":1.0,\"length\":0.4,\"velocity\":100},"
                    "{\"pitch\":42,\"start\":1.5,\"length\":0.25,\"velocity\":78},"
                    "{\"pitch\":36,\"start\":2.0,\"length\":0.4,\"velocity\":106},"
                    "{\"pitch\":42,\"start\":2.5,\"length\":0.25,\"velocity\":80},"
                    "{\"pitch\":38,\"start\":3.0,\"length\":0.4,\"velocity\":102},"
                    "{\"pitch\":42,\"start\":3.5,\"length\":0.25,\"velocity\":82}]}";
            } else {
                notes_body = "{\"notes\":["
                    "{\"pitch\":60,\"start\":0.0,\"length\":0.75,\"velocity\":98},"
                    "{\"pitch\":64,\"start\":0.75,\"length\":0.75,\"velocity\":96},"
                    "{\"pitch\":67,\"start\":1.5,\"length\":0.75,\"velocity\":98},"
                    "{\"pitch\":72,\"start\":2.25,\"length\":1.25,\"velocity\":102}]}";
            }
            (void) hme::midi_edit (*session_, *track, notes_body, false, ch);
            auto bound_res = catalog_.find (resolved_sound_id);
            if (bound_res && bound_res->format == "sf2" && bit != sound_bindings_.end ()) {
                auto bound_preset = catalog_.find_preset (*bound_res, bit->second.preset_id);
                if (bound_preset) add_patch_change (*session_, track, bound_preset->bank, bound_preset->program, bound_preset->midi_channel);
            }
            samplepos_t end_samples = static_cast<samplepos_t> (duration_seconds * static_cast<double> (session_->sample_rate ()));
            render_wav(out_path, 0, end_samples);
        }
        close_impl ();

        WavMetrics m = analyze_wav_file (out_path);
        std::ostringstream out;
        out << "{\"artifact\":\"" << json_escape (public_artifact_path (out_path.string ()))
            << "\",\"sound_id\":\"" << json_escape (resolved_sound_id) << "\"";
        if (fallback_used) {
            out << ",\"requested_sound_id\":\"" << json_escape (sound_id) << "\"";
        }
        out << ",\"fallback_used\":" << (fallback_used ? "true" : "false")
            << ",\"binding\":" << binding_str
            << ",\"sample_rate\":" << m.sample_rate
            << ",\"channels\":" << m.channels
            << ",\"frames\":" << m.frames
            << ",\"duration_seconds\":" << m.duration_seconds
            << ",\"peak\":" << m.peak
            << ",\"rms\":" << m.rms
            << ",\"clipped\":" << m.clipped
            << ",\"non_silent\":" << (m.non_silent ? "true" : "false") << '}';
        return out.str ();
    }
    void restore_sound_bindings () {
        for (auto const& [track_id, binding] : sound_bindings_) {
            auto resource = catalog_.find (binding.sound_id); if (!resource || resource->availability != "available") continue;
            auto track = track_by_id (track_id); if (!track || track->data_type () != DataType::MIDI) continue;
            auto existing = std::dynamic_pointer_cast<PluginInsert> (track->the_instrument ());
            if (resource->format == "sf2" && existing && existing->plugin () && existing->plugin ()->unique_id () == "urn:ardour:a-fluidsynth") {
                auto path = catalog_.resolve_path (binding.sound_id); uint32_t key = URIMap::instance ().uri_to_id ("urn:ardour:a-fluidsynth:sf2file");
                bool needs_path = true; try { auto current = existing->plugin ()->get_property_value (key); needs_path = current.type () != Variant::PATH || current.get_path () != path.string (); } catch (...) {}
                if (needs_path) {
                    existing->plugin()->set_property(key, Variant(Variant::PATH, path.string()));
                    if (!wait_sf2(existing, key, path.string())) throw std::runtime_error("sf2_worker_timeout");
                }
                auto preset = catalog_.find_preset (*resource, binding.preset_id); if (preset) add_patch_change(*session_, track, preset->bank, preset->program, preset->midi_channel);
            } else if (resource->format == "sfz" && existing && existing->plugin ()) {
                auto path = catalog_.resolve_path (binding.sound_id);
                if (!path.empty ()) {
                    uint32_t key = URIMap::instance ().uri_to_id ("http://sfztools.github.io/sfizz:sfzfile");
                    existing->plugin ()->set_property (key, Variant (Variant::PATH, path.string ()));
                }
            }
        }
    }
    void mark_active (std::string const& id, std::string const& op) { write_text_atomic (active_file (), "{\"request_id\":\"" + json_escape (id) + "\",\"op\":\"" + json_escape (op) + "\"}\n"); }
    void clear_active () { if (project_.empty ()) return; std::error_code ec; fs::remove (active_file (), ec); }
    void append_operation_log (fs::path const& project, std::string const& id, std::string const& op, std::string const& response) { if (project.empty ()) return; std::ofstream out (project / ".headless_operations.jsonl", std::ios::app); if (!out) throw std::runtime_error ("operation_log_open_failed"); out << "{\"request_id\":\"" << json_escape (id) << "\",\"op\":\"" << json_escape (op) << "\",\"response\":" << response << "}\n"; out.flush (); if (!out) throw std::runtime_error ("operation_log_write_failed"); }
    void close_impl () { session_.reset (); lock_.release (); project_.clear (); session_id_.clear (); snapshot_.clear (); revision_ = 0; identities_.clear (); sound_bindings_.clear (); loop_start_ = loop_end_ = 0; loop_enabled_ = false; transport_requested_playing_ = false; }
    void open_impl (fs::path const& path, bool creating, std::string const& sf2, bool& recovered, std::string const& request_id = "", std::string const& op = "", std::string const& sound_id = "") {
        fs::path canonical = fs::weakly_canonical (path);
        if (!lock_.acquire(canonical)) throw std::runtime_error("ENGINE_BUSY");
        bool marked = false;
        try {
            project_ = std::move(canonical);
            if (!creating && !fs::is_regular_file(project_ / "e01_slice.ardour") &&
                !fs::is_regular_file(project_ / "e02_session.ardour")) throw std::runtime_error("session_missing");
            recovered = lock_.recovered || fs::is_regular_file(active_file());
            if (!creating && !request_id.empty()) {
                mark_active(request_id, op);
                marked = true;
            }
            if (!creating) load_identity ();
            if (creating) {
                snapshot_ = "e02_session.ardour"; BusProfile profile; profile.master_out_channels = 2; session_ = std::make_unique<Session> (*AudioEngine::instance (), project_.string (), "e02_session", &profile);
                /* A bare create is deliberately empty.  The legacy demo is
                 * opt-in via sound_id/sf2/template=e02_demo. */
                if (!sf2.empty ()) {
                    auto info = find_fluidsynth (); if (!info) throw std::runtime_error ("fluidsynth_plugin_not_found"); auto tracks = session_->new_midi_track (ChanCount (DataType::MIDI, 1), ChanCount (DataType::AUDIO, 2), true, info, nullptr, {}, 1, "E02 MIDI", PresentationInfo::max_order, Normal, true); if (tracks.empty ()) throw std::runtime_error ("track_create");
                    auto track = tracks.front (); auto pi = std::dynamic_pointer_cast<PluginInsert> (track->the_instrument ()); if (!pi || !pi->plugin ()) throw std::runtime_error ("instrument_missing"); uint32_t key = URIMap::instance ().uri_to_id ("urn:ardour:a-fluidsynth:sf2file"); pi->plugin ()->set_property (key, Variant (Variant::PATH, sf2)); if (!wait_sf2 (pi, key, sf2)) throw std::runtime_error ("sf2_worker_timeout"); write_phrase (*session_, track); track->amp ()->gain_control ()->set_value (0.5, PBD::Controllable::NoGroup); track.reset (); pi.reset (); info.reset ();
                    if (session_->save_state ("") != 0) throw std::runtime_error ("save_state"); if (!fs::is_regular_file (ardour_file ()) || !state_contains (project_, fs::path (sf2).filename ().string ())) throw std::runtime_error ("save_verify_uncertain");
                } else if (session_->save_state ("") != 0) throw std::runtime_error ("save_state");
            } else { snapshot_ = fs::is_regular_file (project_ / "e02_session.ardour") ? "e02_session.ardour" : "e01_slice.ardour"; session_ = std::make_unique<Session> (*AudioEngine::instance (), project_.string (), fs::path (snapshot_).stem ().string ()); }
            if (g_host.backend_name.find ("JACK") != std::string::npos && session_) AudioEngine::instance ()->reconnect_ports (session_.get ());
            if (session_id_.empty ()) session_id_ = "sess-" + token (project_.string ()).substr (0, 16);
            auto loaded_tracks = session_->get_tracks ();
            for (auto const& route : *loaded_tracks) if (route) ensure_track_identity (route);
            if (creating && !sound_id.empty() && !loaded_tracks->empty()) {
                auto route = std::dynamic_pointer_cast<Route>(loaded_tracks->front());
                if (route) sound_bindings_[ensure_track_identity(route)] = {sound_id, "gm.piano", 0};
            }
            if (!creating && !sound_bindings_.empty ()) { restore_sound_bindings (); session_->unset_dirty (); }
            persist_identity (); if (!sound_bindings_.empty ()) persist_sound_bindings ();
            if (marked) clear_active();
        } catch (...) {
            if (marked) clear_active();
            close_impl();
            throw;
        }
    }
    std::string timeline_json () const {
        auto map = Temporal::TempoMap::use (); auto metric = map->metric_at (Temporal::Beats (0, 0)); std::ostringstream o; o << "{\"bpm\":" << metric.tempo ().quarter_notes_per_minute () << ",\"numerator\":" << metric.divisions_per_bar () << ",\"denominator\":" << metric.meter ().note_value () << ",\"musical_time\":\"beats (quarter-note ticks, PPQN=" << Temporal::Beats::PPQN << ")\",\"audio_time\":\"samples at session sample rate\"}"; return o.str ();
    }
    void set_timeline (std::string const& body) {
        double bpm = 0; if (!json_number (body, "bpm", bpm) || bpm <= 0 || bpm > 1000) throw std::runtime_error ("invalid_bpm"); double numerator = 4, denominator = 4; (void)json_number (body, "numerator", numerator); (void)json_number (body, "denominator", denominator); std::string meter; if (json_string (body, "meter", meter)) { auto slash = meter.find ('/'); if (slash == std::string::npos) throw std::runtime_error ("invalid_meter"); try { numerator = std::stod (meter.substr (0, slash)); denominator = std::stod (meter.substr (slash + 1)); } catch (...) { throw std::runtime_error ("invalid_meter"); } } if (!std::isfinite(numerator) || !std::isfinite(denominator) || std::trunc(numerator) != numerator || std::trunc(denominator) != denominator || numerator < 1 || numerator > 32 || denominator < 1 || denominator > 32) throw std::runtime_error ("invalid_meter");
        auto map = Temporal::TempoMap::write_copy (); map->set_tempo (Temporal::Tempo (bpm, 4), Temporal::BBT_Argument (1, 1, 0)); map->set_meter (Temporal::Meter (static_cast<int8_t> (numerator), static_cast<int8_t> (denominator)), Temporal::BBT_Argument (1, 1, 0)); if (Temporal::TempoMap::update (map) != 0) throw std::runtime_error ("tempo_update");
    }
    std::string inspect_json () {
        std::ostringstream out; out << "{\"session_id\":\"" << json_escape (session_id_) << "\",\"revision\":" << revision_ << ",\"dirty\":" << (session_->dirty () ? "true" : "false") << ",\"host\":" << host_json () << ",\"resource_diagnostics\":" << resource_diagnostics_json () << ",\"timeline\":" << timeline_json () << ",\"tracks\":["; bool first = true;
        auto inspect_tracks = session_->get_tracks ();
        for (auto const& route : *inspect_tracks) { auto track = std::dynamic_pointer_cast<Track> (route); if (!track) continue; if (!first) out << ','; first = false; std::string id = ensure_track_identity (route); out << "{\"track_id\":\"" << id << "\",\"name\":\"" << json_escape (route->name ()) << "\",\"kind\":\"" << track_type (*route) << "\",\"mix\":" << hme::route_mix_json (*route) << ",\"effects\":["; bool ef = true; route->foreach_processor ([&] (std::weak_ptr<Processor> w) { auto p = w.lock (); auto pi = std::dynamic_pointer_cast<PluginInsert> (p); if (!pi || !pi->plugin ()) return; std::string uri; try { uri = pi->plugin ()->unique_id (); } catch (...) {} std::string eid = uri == "urn:ardour:a-eq" ? "eq" : (uri == "urn:ardour:a-reverb" ? "reverb" : ((uri == "urn:ardour:a-comp" || uri == "urn:ardour:a-comp#stereo") ? "compressor" : "")); if (eid.empty ()) return; if (!ef) out << ','; ef = false; try { out << hme::effect_query (*route, eid); } catch (...) {} }); out << ']'; if (route->data_type () == DataType::MIDI) { out << ",\"notes\":" << hme::midi_regions_json (*track) << ",\"cc\":" << hme::midi_cc_json (*track); auto binding = binding_json (id); if (!binding.empty ()) out << ",\"sound_binding\":" << binding; } else out << ",\"audio_regions\":" << hme::audio_regions_json (*track); out << '}'; }
        out << "] ,\"routing\":{\"master_bus\":\"Master\",\"track_outputs\":["; first = true; for (auto const& route : *inspect_tracks) { if (!route) continue; if (!first) out << ','; first = false; out << "{\"track_id\":\"" << json_escape (ensure_track_identity (route)) << "\",\"destination\":\"Master\"}"; } out << "]},\"transport\":{"; out << "\"backend\":\"" << json_escape (g_host.backend_name) << "\",\"state\":\"" << (session_->transport_rolling () ? "playing" : "stopped") << "\",\"position_samples\":" << session_->transport_sample () << ",\"loop_enabled\":" << (session_->get_play_loop () ? "true" : "false") << ",\"loop_start_samples\":" << loop_start_ << ",\"loop_end_samples\":" << loop_end_ << "},\"lock\":\"held\"}"; return out.str ();
    }
    std::string session_summary_json () {
        std::ostringstream out;
        out << "{\"session_id\":\"" << json_escape (session_id_) << "\",\"revision\":" << revision_
            << ",\"dirty\":" << (session_->dirty () ? "true" : "false") << ",\"timeline\":" << timeline_json ()
            << ",\"transport\":{\"backend\":\"" << json_escape (g_host.backend_name) << "\",\"realtime_available\":"
            << (g_host.backend_name.find ("JACK") != std::string::npos ? "true" : "false") << ",\"state\":\""
            << (session_->transport_rolling () ? "playing" : "stopped") << "\",\"position_samples\":" << session_->transport_sample ()
            << ",\"loop_enabled\":" << (session_->get_play_loop () ? "true" : "false") << "},\"tracks\":[";
        bool first = true;
        auto summary_tracks = session_->get_tracks ();
        for (auto const& route : *summary_tracks) {
            auto track = std::dynamic_pointer_cast<Track> (route); if (!track) continue;
            if (!first) out << ','; first = false;
            auto id = ensure_track_identity (route);
            out << "{\"track_id\":\"" << json_escape (id) << "\",\"name\":\"" << json_escape (route->name ()) << "\",\"kind\":\"" << track_type (*route) << "\",\"mix\":" << hme::route_mix_json (*route);
            if (route->data_type () == DataType::MIDI) {
                auto binding = binding_json(id);
                out << ",\"sound_binding\":" << (binding.empty() ? "null" : binding) << hme::midi_summary_fields(*track);
            } else {
                size_t count = 0; samplepos_t min_sample = std::numeric_limits<samplepos_t>::max (), max_sample = 0; auto pl=track->playlist(); if(pl) pl->foreach_region([&](std::shared_ptr<Region> rr){auto ar=std::dynamic_pointer_cast<AudioRegion>(rr);if(!ar)return; ++count; min_sample=std::min(min_sample,ar->position_sample()); max_sample=std::max(max_sample,ar->position_sample()+ar->length_samples());}); out << ",\"audio_region_count\":" << count << ",\"sample_range\":"; if(!count) out << "null"; else out << "{\"start\":" << min_sample << ",\"end\":" << max_sample << "}";
            }
            out << '}';
        }
        out << "]}"; return out.str ();
    }
    std::string discover_json () const {
        std::ostringstream out;
        out << "{\"engine_version\":\"headless-music-engine-v2.2\",\"protocol\":{\"name\":\"stdio-jsonl\",\"draft_version\":\"0.1\"},\"backend\":{\"mode\":\"" << (g_host.backend_name.find ("JACK") != std::string::npos ? "JACK/PipeWire" : "Dummy") << "\",\"realtime_audition\":{\"availability\":\"" << (g_host.backend_name.find ("JACK") != std::string::npos ? "available" : "unavailable") << "\",\"reason\":\"" << (g_host.backend_name.find ("JACK") != std::string::npos ? "explicit JACK/PipeWire backend selected" : "Dummy backend selected; realtime audition is disabled") << "\"},\"offline_export\":{\"availability\":\"" << (g_host.vamp_path_available ? "available" : "unavailable") << "\",\"reason\":\"" << json_escape (g_host.vamp_reason) << "\"}},\"capabilities\":[";
        const char* ids[] = {"engine.session.lifecycle","engine.session.recovery","engine.timeline.tempo_meter","engine.track.crud","engine.midi.edit","engine.audio.import","engine.sound.catalog_bind","engine.mix.control","engine.transport.audition","engine.export.render","engine.meta.discover_batch"};
        for (size_t i=0;i<11;++i) { if (i) out << ','; std::string avail = (std::string(ids[i]) == "engine.transport.audition" ? (g_host.backend_name.find("JACK") != std::string::npos ? "available" : "unavailable") : (std::string(ids[i]) == "engine.export.render" ? (g_host.vamp_path_available ? "available" : "unavailable") : "available")); out << "{\"capability_id\":\"" << ids[i] << "\",\"availability\":\"" << avail << "\",\"limitations\":[\"single writer\",\"playback protects writes\"]}"; }
        out << "],\"sound_catalog\":" << catalog_.json () << ",\"error_model\":{\"categories\":[\"precondition\",\"unavailable\",\"invalid_input\",\"conflict\",\"execution_failed\",\"uncertain\"],\"fields\":[\"error_code\",\"error_category\",\"retryable\",\"recovery_hint\"]},\"limitations\":[\"backend is selected at process start\",\"editing while playing is rejected\",\"advanced tempo maps are out of scope\"]}";
        return out.str ();
    }
    std::string create_track (std::string const& body) {
        std::string kind = "midi", name = ""; (void)json_string (body, "kind", kind); if (!json_string (body, "name", name) || name.empty ()) throw std::runtime_error ("invalid_track_name"); std::shared_ptr<Route> route;
        if (kind == "audio") { auto tracks = session_->new_audio_track (2, 2, {}, 1, name, PresentationInfo::max_order, Normal, true); if (tracks.empty ()) throw std::runtime_error ("track_create"); route = tracks.front (); }
        else if (kind == "midi") { auto tracks = session_->new_midi_track (ChanCount (DataType::MIDI, 1), ChanCount (DataType::AUDIO, 2), true, {}, nullptr, {}, 1, name, PresentationInfo::max_order, Normal, true); if (tracks.empty ()) throw std::runtime_error ("track_create"); route = tracks.front (); }
        else throw std::runtime_error ("invalid_track_kind");
        std::string id = ensure_track_identity (route); ++revision_; persist_identity (); return "{\"track_id\":\"" + id + "\",\"name\":\"" + json_escape (route->name ()) + "\",\"kind\":\"" + track_type (*route) + "\"}";
    }
    void save_or_throw () { mark_active ("internal", "save"); fs::path backup = project_ / ".headless_backup.ardour"; std::error_code ec; fs::copy_file (ardour_file (), backup, fs::copy_options::overwrite_existing, ec); if (session_->save_state ("") != 0) throw std::runtime_error ("save_failed"); if (!fs::is_regular_file (ardour_file ()) || fs::file_size (ardour_file ()) == 0) throw std::runtime_error ("save_verify_uncertain"); ++revision_; persist_identity (); clear_active (); }
    static bool playback_guarded (std::string const& op) {
        return op == "timeline_set" || op == "set_tempo" || op == "set_tempo_meter" || op == "tempo_set" || op == "track_create" || op == "create_track" || op == "track_rename" || op == "rename_track" || op == "track_delete" || op == "delete_track" || op == "midi_edit" || op == "midi_batch" || op == "midi_range_replace" || op == "audio_import" || op == "audio_move" || op == "audio_crop" || op == "audio_delete" || op == "sound_bind" || op == "bind_sound" || op == "instrument_bind" || op == "sound_preset_set" || op == "preset_set" || op == "instrument_preset_set" || op == "mix_set" || op == "effect_attach" || op == "effect_set" || op == "effect_remove" || op == "modify" || op == "save" || op == "save_as" || op == "snapshot" || op == "export_wav" || op == "render_wav" || op == "export_stem" || op == "export_midi";
    }
    std::string handle_e05 (std::string const&, std::string const& op, std::string const& body) {
        try {
            if (!session_) throw std::runtime_error ("NO_SESSION");
            if (op == "export_stem") {
                if (!g_host.vamp_path_available) throw std::runtime_error ("vamp_path_missing");
                std::string path; if (!json_string (body, "path", path) || path.empty()) throw std::runtime_error ("invalid_input");
                std::string idv; if (!json_string (body, "track_id", idv)) throw std::runtime_error ("invalid_input");
                bool is_master = (idv == "master" || idv == "master_bus");
                auto sel = is_master ? session_->master_out () : std::dynamic_pointer_cast<Route> (track_by_id (idv));
                if (!sel) throw std::runtime_error ("track_missing");
                auto a = sample_field(body, "start_samples", "invalid_range", 0);
                auto b = sample_field(body, "end_samples", "invalid_range", 192000);
                if (b <= a) throw std::runtime_error("invalid_range");
                std::vector<std::pair<std::shared_ptr<Route>, bool>> solos;
                std::vector<std::pair<std::shared_ptr<Route>, bool>> mutes;
                if (!is_master) {
                    auto tracks = session_->get_tracks ();
                    for (auto const& r : *tracks) {
                        auto t = std::dynamic_pointer_cast<Route> (r);
                        if (t) { solos.push_back ({t, t->self_soloed ()}); mutes.push_back ({t, t->muted_by_self ()}); }
                    }
                }
                struct Restore {
                    std::vector<std::pair<std::shared_ptr<Route>, bool>>& s;
                    std::vector<std::pair<std::shared_ptr<Route>, bool>>& m;
                    ~Restore () {
                        for (auto const& x : s) { auto c = x.first->solo_control (); if (c) c->set_value (x.second ? 1.0 : 0.0, PBD::Controllable::NoGroup); }
                        for (auto const& x : m) { auto c = x.first->mute_control (); if (c) c->set_value (x.second ? 1.0 : 0.0, PBD::Controllable::NoGroup); }
                    }
                } restore{solos, mutes};
                if (!is_master) {
                    for (auto const& x : solos) { auto c = x.first->solo_control (); if (c) c->set_value (0.0, PBD::Controllable::NoGroup); }
                    auto mc = sel->mute_control (); if (mc) mc->set_value (0.0, PBD::Controllable::NoGroup);
                    auto sc = sel->solo_control (); if (!sc) throw std::runtime_error ("solo_unavailable");
                    sc->set_value (1.0, PBD::Controllable::NoGroup);
                    session_->request_locate (a, MustStop);
                    std::this_thread::sleep_for (std::chrono::milliseconds (20));
                }
                bool retry_silent = false;
                if (!is_master && sel->data_type() == DataType::MIDI) {
                    auto track = std::dynamic_pointer_cast<Track>(sel);
                    if (track && track->playlist()) track->playlist()->foreach_region([&](std::shared_ptr<Region> region) {
                        auto midi = std::dynamic_pointer_cast<MidiRegion>(region);
                        if (midi && midi->model() && !midi->model()->notes().empty()) retry_silent = true;
                    });
                }
                render_wav(path, a, b, retry_silent);
                return "{\"status\":\"succeeded\",\"op\":\"export_stem\",\"result\":{\"artifact\":\"" + json_escape (public_artifact_path (path)) + "\"}}";
            }
            if (op == "transport_get" || op == "playback_status") { std::ostringstream o; o << "{\"status\":\"succeeded\",\"op\":\"" << op << "\",\"result\":{\"backend\":\"" << json_escape(g_host.backend_name) << "\",\"state\":\"" << (session_->transport_rolling() ? "playing" : "stopped") << "\",\"position_samples\":" << session_->transport_sample() << "}}"; return o.str(); }
            if (op == "play" || op == "pause" || op == "stop" || op == "seek" || op == "loop") {
                if (g_host.backend_name.find("JACK") == std::string::npos) throw std::runtime_error("realtime_backend_unavailable");
                if (op == "play") {
                    session_->request_roll();
                    transport_requested_playing_ = true;
                } else if (op == "pause" || op == "stop") {
                    session_->request_stop();
                    transport_requested_playing_ = false;
                } else if (op == "seek") {
                    session_->request_locate(sample_field(body, "position_samples", "invalid_position"), MustStop);
                } else {
                    bool enabled = false;
                    (void)json_bool(body, "enabled", enabled);
                    if (enabled) {
                        auto start = sample_field(body, "start_samples", "invalid_loop", 0);
                        auto end = sample_field(body, "end_samples", "invalid_loop");
                        if (end <= start) throw std::runtime_error("invalid_loop");
                        {
                            PBD::Mutex::Lock process_lock(AudioEngine::instance()->process_lock());
                            auto location = session_->locations()->auto_loop_location();
                            if (!location) {
                                location = new Location(*session_, Temporal::timepos_t(start), Temporal::timepos_t(end), "Loop", Location::IsAutoLoop);
                                session_->locations()->add(location, true);
                                session_->set_auto_loop_location(location);
                            } else {
                                location->set(Temporal::timepos_t(start), Temporal::timepos_t(end));
                            }
                        }
                        session_->request_play_loop(true, true);
                        loop_start_ = start;
                        loop_end_ = end;
                    } else {
                        session_->request_play_loop(false, false);
                        loop_start_ = loop_end_ = 0;
                    }
                    loop_enabled_ = enabled;
                }
                return "{\"status\":\"succeeded\",\"op\":\""+op+"\",\"result\":{\"state\":\""+(session_->transport_rolling()?"playing":"stopped")+"\",\"position_samples\":"+std::to_string(session_->transport_sample())+"}}";
            }
            if (op == "export_midi") { std::string path; if(!json_string(body,"path",path)) throw std::runtime_error("invalid_input"); double bpm=Temporal::TempoMap::use()->metric_at(Temporal::Beats(0,0)).tempo().quarter_notes_per_minute(); hme::export_midi(*session_,path,bpm); return "{\"status\":\"succeeded\",\"op\":\"export_midi\",\"result\":{\"artifact\":\""+json_escape(public_artifact_path(path))+"\"}}"; }
            std::string idv; if (!json_string(body,"track_id",idv)) throw std::runtime_error("invalid_input"); std::shared_ptr<Route> r=(idv=="master"||idv=="master_bus")?session_->master_out():std::dynamic_pointer_cast<Route>(track_by_id(idv)); if(!r) throw std::runtime_error("track_missing");
            if (op == "mix_get" || op == "mix_query" || op == "mix_set") { if(op=="mix_set") { ++revision_; persist_identity (); } return hme::mix_handle(*r,op,body); }
            std::string eid; if (!json_string(body,"effect_id",eid)) throw std::runtime_error("invalid_input");
            if (op == "effect_attach") { if((session_->transport_rolling() || transport_requested_playing_)) throw std::runtime_error("edit_while_playing"); auto e=hme::effect_attach(*session_,*r,eid); ++revision_; persist_identity (); return "{\"status\":\"succeeded\",\"op\":\"effect_attach\",\"result\":{\"effect\":"+e+"}}"; }
            if (op == "effect_query") return "{\"status\":\"succeeded\",\"op\":\"effect_query\",\"result\":{\"effect\":"+hme::effect_query(*r,eid)+"}}";
            if (op == "effect_remove") { if((session_->transport_rolling() || transport_requested_playing_)) throw std::runtime_error("edit_while_playing"); hme::effect_remove(*r,eid); ++revision_; persist_identity (); return "{\"status\":\"succeeded\",\"op\":\"effect_remove\",\"result\":{\"removed\":true}}"; }
            if (op == "effect_set") { if((session_->transport_rolling() || transport_requested_playing_)) throw std::runtime_error("edit_while_playing"); auto ins=hme::find_effect(*r,eid); if(!ins) throw std::runtime_error("effect_missing"); bool by=false; if(json_bool(body,"bypass",by)) ins->enable(!by); std::string par; if(json_string(body,"parameter",par)){double v=0; if(!json_number(body,"value",v)) throw std::runtime_error("invalid_input"); hme::effect_set(*ins,par,v);} ++revision_; persist_identity (); return "{\"status\":\"succeeded\",\"op\":\"effect_set\",\"result\":{\"effect\":"+hme::effect_query(*r,eid)+"}}"; }
            throw std::runtime_error("unknown_operation");
        } catch (std::exception const& e) { return operation_error(op, e); }
    }
public:
    EngineCore () : catalog_ (hme::SoundCatalog::discover ()) {}
    ~EngineCore () { close_impl (); }
    bool open () const { return static_cast<bool> (session_); }
    std::string handle (std::string const& id, std::string const& op, std::string const& body) {
        if (id.empty()) return structured_error("failed", op, "invalid_request");
        auto completed = completed_.find(id);
        if (completed != completed_.end()) return completed->second;
        std::string response; fs::path log_project = project_;
        try {
            if (op.empty()) throw std::runtime_error("invalid_request");
            if (open () && playback_guarded (op) && (transport_requested_playing_ || session_->transport_rolling ())) throw std::runtime_error ("edit_while_playing");
            if (op == "ping") response = "{\"status\":\"succeeded\",\"op\":\"ping\",\"result\":{\"healthy\":true,\"host\":" + host_json () + "}}";
            else if (op == "discover" || op == "capabilities") response = "{\"status\":\"succeeded\",\"op\":\"" + op + "\",\"result\":" + discover_json () + "}";
            else if (op == "sound_catalog" || op == "catalog_list" || op == "discover_sounds") response = "{\"status\":\"succeeded\",\"op\":\"" + op + "\",\"result\":{\"resources\":" + catalog_.json () + ",\"host\":" + host_json () + "}}";
            else if (op == "sound_register") { bool overwrite = false; (void) json_bool (body, "overwrite", overwrite); std::string out_json, err; if (!catalog_.register_from_json (body, overwrite, out_json, err)) throw std::runtime_error (err); response = "{\"status\":\"succeeded\",\"op\":\"sound_register\",\"result\":{\"resource\":" + out_json + "}}"; }
            else if (op == "sound_update") { std::string sid; if (!json_string (body, "sound_id", sid) || sid.empty ()) throw std::runtime_error ("invalid_input"); std::string out_json, err; if (!catalog_.update_from_json (sid, body, out_json, err)) throw std::runtime_error (err); response = "{\"status\":\"succeeded\",\"op\":\"sound_update\",\"result\":{\"resource\":" + out_json + "}}"; }
            else if (op == "sound_remove") { std::string sid; if (!json_string (body, "sound_id", sid) || sid.empty ()) throw std::runtime_error ("invalid_input"); std::string err; if (!catalog_.remove_sound (sid, err)) throw std::runtime_error (err); response = "{\"status\":\"succeeded\",\"op\":\"sound_remove\",\"result\":{\"removed\":true,\"sound_id\":\"" + json_escape (sid) + "\"}}"; }
            else if (op == "sound_scan") { std::string dir; if (!json_string (body, "dir", dir)) (void) json_string (body, "path", dir); bool scan_lv2 = true; (void) json_bool (body, "scan_lv2", scan_lv2); bool auto_register = false; (void) json_bool (body, "auto_register", auto_register); response = "{\"status\":\"succeeded\",\"op\":\"sound_scan\",\"result\":" + catalog_.scan_sources (dir.empty () ? fs::path () : fs::path (dir), scan_lv2, auto_register) + "}"; }
            else if (op == "sound_validate") { std::string sid; (void) json_string (body, "sound_id", sid); auto vjson = catalog_.validate_sound (sid); if (vjson.empty ()) throw std::runtime_error ("sound_id_missing"); response = "{\"status\":\"succeeded\",\"op\":\"sound_validate\",\"result\":" + vjson + "}"; }
            else if (op == "sound_preview") { response = "{\"status\":\"succeeded\",\"op\":\"sound_preview\",\"result\":" + preview_sound (body) + "}"; }
            else if (op == "mix_get" || op == "mix_query" || op == "mix_set" || op == "effect_attach" || op == "effect_query" || op == "effect_set" || op == "effect_remove" || op == "export_midi" || op == "export_stem" || op == "transport_get" || op == "playback_status" || op == "play" || op == "pause" || op == "stop" || op == "seek" || op == "loop") response = handle_e05 (id, op, body);
            else if (op == "session_summary") { if (!open ()) throw std::runtime_error ("NO_SESSION"); response = "{\"status\":\"succeeded\",\"op\":\"session_summary\",\"result\":" + session_summary_json () + "}"; }
            else if (op == "batch") {
                std::string raw;
                if (!hme::json_is_array(body, "steps") || !json_raw(body, "steps", raw))
                    throw std::runtime_error("invalid_steps");
                bool stop_on_error = true;
                (void)json_bool(body, "stop_on_error", stop_on_error);
                auto steps = hme::json_array_values(raw);
                if (steps.empty()) throw std::runtime_error("invalid_steps");
                std::ostringstream b;
                b << "{\"status\":\"succeeded\",\"op\":\"batch\",\"result\":{\"stop_on_error\":"
                  << (stop_on_error ? "true" : "false") << ",\"steps\":[";
                bool failed = false;
                size_t failed_index = 0;
                for (size_t i = 0; i < steps.size(); ++i) {
                    std::string step_op, step_id;
                    if (!json_string(steps[i], "request_id", step_id) || step_id.empty()) step_id = id + ":" + std::to_string(i);
                    std::string step_response;
                    if (!hme::json_valid_object(steps[i]))
                        step_response = inject_request_id(structured_error("failed", "", "invalid_request"), step_id);
                    else {
                        (void)json_string(steps[i], "op", step_op);
                        step_response = handle(step_id, step_op, steps[i]);
                    }
                    if (i) b << ',';
                    b << "{\"index\":" << i << ",\"request_id\":\"" << json_escape(step_id)
                      << "\",\"response\":" << step_response << "}";
                    std::string status;
                    if (!json_string(step_response, "status", status) || status != "succeeded") {
                        if (!failed) failed_index = i;
                        failed = true;
                        if (stop_on_error) break;
                    }
                }
                b << "],\"partial_failure\":" << (failed ? "true" : "false");
                if (failed) b << ",\"failed_step_index\":" << failed_index << ",\"recovery_hint\":\"review_completed_steps_and_resume_from_the_failed_step\"";
                b << "}}";
                response = b.str ();
            }
            else if (op == "create") { if (open ()) throw std::runtime_error ("SESSION_ALREADY_OPEN"); std::string path, sf2, sound_id, templ; if (!json_string (body, "path", path)) throw std::runtime_error ("invalid_input"); (void)json_string(body,"template",templ); if (json_string (body, "sound_id", sound_id)) sf2 = catalog_.resolve_path (sound_id).string (); else (void) json_string (body, "sf2", sf2); if (templ == "e02_demo" && sf2.empty ()) sf2 = catalog_.resolve_path("sf2.fluidr3_gm").string (); if (!sf2.empty() && !fs::is_regular_file (sf2)) throw std::runtime_error ("sf2_missing"); fs::path p = fs::absolute (path); if (!p.parent_path ().empty () && !fs::is_directory (p.parent_path ())) throw std::runtime_error ("parent_missing"); bool recovered = false; open_impl (p, true, sf2, recovered, id, op, sound_id); response = "{\"status\":\"succeeded\",\"op\":\"create\",\"result\":{\"session_id\":\"" + json_escape (session_id_) + "\",\"recovered\":" + (recovered ? "true" : "false") + "}}"; }
            else if (op == "open") { if (open ()) throw std::runtime_error ("SESSION_ALREADY_OPEN"); std::string path; if (!json_string (body, "path", path)) throw std::runtime_error ("invalid_input"); fs::path p = fs::absolute (path); if (!fs::is_directory (p)) throw std::runtime_error ("session_missing"); bool recovered = false; open_impl (p, false, "", recovered, id, op); response = "{\"status\":\"succeeded\",\"op\":\"open\",\"result\":{\"session_id\":\"" + json_escape (session_id_) + "\",\"recovered\":" + (recovered ? "true" : "false") + "}}"; }
            else if (op == "inspect") { if (!open ()) throw std::runtime_error ("NO_SESSION"); response = "{\"status\":\"succeeded\",\"op\":\"inspect\",\"result\":" + inspect_json () + "}"; }
            else if (op == "timeline_get") { if (!open ()) throw std::runtime_error ("NO_SESSION"); response = "{\"status\":\"succeeded\",\"op\":\"timeline_get\",\"result\":" + timeline_json () + "}"; }
            else if (op == "timeline_set" || op == "set_tempo" || op == "set_tempo_meter" || op == "tempo_set") { if (!open ()) throw std::runtime_error ("NO_SESSION"); mark_active (id, op); set_timeline (body); ++revision_; persist_identity (); clear_active (); response = "{\"status\":\"succeeded\",\"op\":\"" + op + "\",\"result\":" + timeline_json () + "}"; }
            else if (op == "track_create" || op == "create_track") { if (!open ()) throw std::runtime_error ("NO_SESSION"); mark_active (id, op); response = "{\"status\":\"succeeded\",\"op\":\"" + op + "\",\"result\":" + create_track (body) + "}"; clear_active (); }
            else if (op == "track_rename" || op == "rename_track") { if (!open ()) throw std::runtime_error ("NO_SESSION"); std::string idv, name; if (!json_string (body, "track_id", idv) || !json_string (body, "name", name) || name.empty ()) throw std::runtime_error ("invalid_input"); auto track = track_by_id (idv); if (!track) throw std::runtime_error ("track_missing"); if (!track->set_name (name)) throw std::runtime_error ("track_rename_failed"); ++revision_; persist_identity (); response = "{\"status\":\"succeeded\",\"op\":\"" + op + "\",\"result\":{\"track_id\":\"" + idv + "\",\"name\":\"" + json_escape (name) + "\"}}"; }
            else if (op == "track_delete" || op == "delete_track") { if (!open ()) throw std::runtime_error ("NO_SESSION"); std::string idv; if (!json_string (body, "track_id", idv)) throw std::runtime_error ("invalid_input"); auto track = track_by_id (idv); if (!track) throw std::runtime_error ("track_missing"); std::string rid = track->id ().to_s (); session_->remove_route (track); identities_.erase (rid); sound_bindings_.erase (idv); persist_sound_bindings (); ++revision_; persist_identity (); response = "{\"status\":\"succeeded\",\"op\":\"" + op + "\",\"result\":{\"deleted\":true}}"; }
            else if (op == "midi_edit" || op == "midi_batch" || op == "midi_range_replace") { if (!open ()) throw std::runtime_error ("NO_SESSION"); if (transport_requested_playing_ || session_->transport_rolling ()) throw std::runtime_error ("edit_while_playing"); std::string idv; if (!json_string (body, "track_id", idv)) throw std::runtime_error ("invalid_input"); auto track = track_by_id (idv); if (!track || track->data_type () != DataType::MIDI) throw std::runtime_error ("track_missing"); mark_active (id, op); auto b = sound_bindings_.find (idv); int ch = b == sound_bindings_.end () ? 0 : b->second.midi_channel; auto result = hme::midi_edit (*session_, *track, body, op == "midi_range_replace", ch); if (b != sound_bindings_.end () && catalog_.find (b->second.sound_id) && catalog_.find (b->second.sound_id)->format == "sf2") { auto resource = catalog_.find (b->second.sound_id); auto preset = resource ? catalog_.find_preset (*resource, b->second.preset_id) : nullptr; if (preset) add_patch_change (*session_, track, preset->bank, preset->program, preset->midi_channel); } ++revision_; persist_identity (); clear_active (); response = "{\"status\":\"succeeded\",\"op\":\"" + op + "\",\"result\":{\"added\":" + std::to_string (result.added) + ",\"updated\":" + std::to_string (result.updated) + ",\"removed\":" + std::to_string (result.removed) + ",\"notes\":" + result.notes_json + ",\"cc\":" + hme::midi_cc_json (*track) + "}}"; }
            else if (op == "midi_query") { if (!open ()) throw std::runtime_error ("NO_SESSION"); std::string idv; if (!json_string (body, "track_id", idv)) throw std::runtime_error ("invalid_input"); auto track = track_by_id (idv); if (!track || track->data_type () != DataType::MIDI) throw std::runtime_error ("track_missing"); response = "{\"status\":\"succeeded\",\"op\":\"midi_query\",\"result\":{\"notes\":" + hme::midi_regions_json (*track) + ",\"cc\":" + hme::midi_cc_json (*track) + "}}"; }
            else if (op == "audio_import") { if (!open ()) throw std::runtime_error ("NO_SESSION"); std::string idv; if (!json_string (body, "track_id", idv)) throw std::runtime_error ("invalid_input"); auto track = track_by_id (idv); if (!track || track->data_type () != DataType::AUDIO) throw std::runtime_error ("track_missing"); (void)sample_field(body, "position_samples", "invalid_audio_position", 0); mark_active (id, op); auto r = hme::audio_import (*session_, *track, body); ++revision_; persist_identity (); clear_active (); response = "{\"status\":\"succeeded\",\"op\":\"audio_import\",\"result\":" + r + "}"; }
            else if (op == "audio_query" || op == "audio_move" || op == "audio_crop" || op == "audio_delete") { if (!open ()) throw std::runtime_error ("NO_SESSION"); std::string idv; if (!json_string (body, "track_id", idv)) throw std::runtime_error ("invalid_input"); auto track = track_by_id (idv); if (!track || track->data_type () != DataType::AUDIO) throw std::runtime_error ("track_missing"); if (op == "audio_move") (void)sample_field(body, "position_samples", "invalid_audio_position");
                if (op == "audio_crop") {
                    auto start = sample_field(body, "start_samples", "invalid_audio_crop");
                    auto length = sample_field(body, "length_samples", "invalid_audio_crop");
                    if (length == 0 || start > Temporal::timepos_t::max(Temporal::AudioTime).samples() - length)
                        throw std::runtime_error("invalid_audio_crop");
                }
                std::string r = op == "audio_query" ? ("{\"regions\":" + hme::audio_regions_json (*track) + "}") : hme::audio_edit (*track, body, op); if (op != "audio_query") { ++revision_; persist_identity (); } response = "{\"status\":\"succeeded\",\"op\":\"" + op + "\",\"result\":" + r + "}"; }
            else if (op == "export_wav" || op == "render_wav") {
                if (!open()) throw std::runtime_error("NO_SESSION");
                if (!g_host.vamp_path_available) throw std::runtime_error("vamp_path_missing");
                std::string path;
                if (!json_string(body, "path", path) || path.empty()) throw std::runtime_error("invalid_input");
                auto start = sample_field(body, "start_samples", "invalid_range", 0);
                if (start > Temporal::timepos_t::max(Temporal::AudioTime).samples() - 192000) throw std::runtime_error("invalid_range");
                auto end = sample_field(body, "end_samples", "invalid_range", start + 192000);
                if (end <= start) throw std::runtime_error("invalid_range");
                render_wav(path, start, end);
                response = "{\"status\":\"succeeded\",\"op\":\"" + op +
                    "\",\"result\":{\"artifact\":\"" + json_escape(public_artifact_path(path)) +
                    "\",\"start_samples\":" + std::to_string(start) + ",\"end_samples\":" + std::to_string(end) + "}}";
            }
            else if (op == "sound_bind" || op == "bind_sound" || op == "instrument_bind") { if (!open ()) throw std::runtime_error ("NO_SESSION"); std::string track_id, sound_id, preset_id; bool allow_fallback=false; if (!json_string (body, "track_id", track_id) || !json_string (body, "sound_id", sound_id)) throw std::runtime_error ("invalid_input"); (void) json_string (body, "preset_id", preset_id); (void) json_bool(body, "allow_fallback", allow_fallback); bool fallback_used=false; std::string requested=sound_id; mark_active (id, op); auto binding = bind_sound (track_id, sound_id, preset_id, allow_fallback, &fallback_used); auto bit = sound_bindings_.find (track_id); std::string resolved_sid = (bit != sound_bindings_.end ()) ? bit->second.sound_id : sound_id; clear_active (); response = "{\"status\":\"succeeded\",\"op\":\"" + op + "\",\"result\":{\"track_id\":\"" + json_escape (track_id) + "\",\"sound_id\":\"" + json_escape (resolved_sid) + "\",\"binding\":" + binding + ",\"fallback_used\":" + (fallback_used?"true":"false") + (fallback_used ? ",\"requested_sound_id\":\""+json_escape(requested)+"\"" : "") + "}}"; }
            else if (op == "sound_preset_set" || op == "preset_set" || op == "instrument_preset_set") { if (!open ()) throw std::runtime_error ("NO_SESSION"); std::string track_id, preset_id; if (!json_string (body, "track_id", track_id) || !json_string (body, "preset_id", preset_id)) throw std::runtime_error ("invalid_input"); auto it = sound_bindings_.find (track_id); if (it == sound_bindings_.end ()) throw std::runtime_error ("sound_not_bound"); auto resource = catalog_.find (it->second.sound_id); if (!resource || resource->availability != "available") throw std::runtime_error ("sound_missing"); auto preset = catalog_.find_preset (*resource, preset_id); if (!preset) throw std::runtime_error ("preset_id_invalid"); mark_active (id, op); auto track = track_by_id (track_id); if (!track) throw std::runtime_error ("track_missing"); if (resource->format == "sf2") add_patch_change (*session_, track, preset->bank, preset->program, preset->midi_channel); else if (resource->format == "lv2") {
                auto inst = std::dynamic_pointer_cast<PluginInsert>(track->the_instrument());
                if (!inst || !inst->plugin()) throw std::runtime_error("instrument_missing");
                load_lv2_preset(*inst->plugin(), *preset);
            } it->second.preset_id = preset_id; it->second.midi_channel = preset->midi_channel; persist_sound_bindings (); ++revision_; persist_identity (); clear_active (); response = "{\"status\":\"succeeded\",\"op\":\"" + op + "\",\"result\":{\"track_id\":\"" + json_escape (track_id) + "\",\"binding\":" + binding_json (track_id) + "}}"; }
            else if (op == "sound_binding_get" || op == "binding_get" || op == "instrument_get") { if (!open ()) throw std::runtime_error ("NO_SESSION"); std::string track_id; if (!json_string (body, "track_id", track_id)) throw std::runtime_error ("invalid_input"); auto binding = binding_json (track_id); if (binding.empty ()) throw std::runtime_error ("sound_not_bound"); response = "{\"status\":\"succeeded\",\"op\":\"" + op + "\",\"result\":{\"track_id\":\"" + json_escape (track_id) + "\",\"binding\":" + binding + "}}"; }
            else if (op == "modify") { if (!open ()) throw std::runtime_error ("NO_SESSION"); double gain = 0; if (!json_number (body, "gain", gain) || gain < 0 || gain > 2) throw std::runtime_error ("invalid_gain"); std::string name = "E02 MIDI"; (void)json_string (body, "track", name); auto route = session_->route_by_name (name); if (!route) throw std::runtime_error ("track_missing"); route->amp ()->gain_control ()->set_value (gain, PBD::Controllable::NoGroup); ++revision_; persist_identity (); response = "{\"status\":\"succeeded\",\"op\":\"modify\",\"result\":{\"revision\":" + std::to_string (revision_) + "}}"; }
            else if (op == "save") { if (!open ()) throw std::runtime_error ("NO_SESSION"); if (transport_requested_playing_ || session_->transport_rolling ()) throw std::runtime_error ("edit_while_playing"); save_or_throw (); response = "{\"status\":\"succeeded\",\"op\":\"save\",\"result\":{\"revision\":" + std::to_string (revision_) + "}}"; }
            else if (op == "save_as") { if (!open ()) throw std::runtime_error ("NO_SESSION"); std::string destination; if (!json_string (body, "path", destination)) throw std::runtime_error ("invalid_input"); fs::path dst = fs::absolute (destination); if (fs::exists (dst)) throw std::runtime_error ("destination_exists"); save_or_throw (); fs::copy (project_, dst, fs::copy_options::recursive); close_impl (); bool recovered = false; open_impl (dst, false, "", recovered); response = "{\"status\":\"succeeded\",\"op\":\"save_as\",\"result\":{\"session_id\":\"" + json_escape (session_id_) + "\"}}"; }
            else if (op == "snapshot") { if (!open ()) throw std::runtime_error ("NO_SESSION"); std::string sid = "snapshot-" + std::to_string (std::chrono::duration_cast<std::chrono::milliseconds> (std::chrono::system_clock::now ().time_since_epoch ()).count ()); fs::path dst = project_.parent_path () / (project_.filename ().string () + "." + sid); fs::copy (project_, dst, fs::copy_options::recursive); response = "{\"status\":\"succeeded\",\"op\":\"snapshot\",\"result\":{\"snapshot_id\":\"" + sid + "\"}}"; }
            else if (op == "close") { if (!open ()) throw std::runtime_error ("NO_SESSION"); close_impl (); response = "{\"status\":\"succeeded\",\"op\":\"close\",\"result\":{\"closed\":true}}"; }
            else if (op == "reopen") { if (!open ()) throw std::runtime_error ("NO_SESSION"); fs::path p = project_; close_impl (); bool recovered = false; open_impl (p, false, "", recovered); response = "{\"status\":\"succeeded\",\"op\":\"reopen\",\"result\":{\"session_id\":\"" + json_escape (session_id_) + "\",\"recovered\":" + (recovered ? "true" : "false") + "}}"; }
            else if (op == "shutdown") { if (open ()) close_impl (); g_stop.store (true); response = "{\"status\":\"succeeded\",\"op\":\"shutdown\",\"result\":{\"stopped\":true}}"; }
            else throw std::runtime_error ("unknown_operation");
        } catch (std::exception const& e) { response = operation_error(op, e); clear_active(); }
        catch (...) { response = structured_error("failed", op, "execution_failed"); clear_active(); }
        response = inject_request_id (response, id);
        if (!id.empty ()) {
            completed_[id] = response;
            if (log_project.empty ()) log_project = project_;
            try {
                append_operation_log(log_project, id, op, response);
            } catch (...) {
                // Logging is best effort after the operation has reached its terminal state.
            }
        }
        return response;
    }
};

int main () {
    std::signal (SIGTERM, signal_stop); std::signal (SIGINT, signal_stop);
    try {
        g_protocol_fd = ::dup (STDOUT_FILENO); int devnull = ::open ("/dev/null", O_WRONLY); if (devnull >= 0) { ::dup2 (devnull, STDOUT_FILENO); ::close (devnull); }
        Runtime runtime; EngineCore core; std::string line;
        std::jthread event_pump ([](std::stop_token stop) {
            auto context = Glib::MainContext::get_default();
            while (!stop.stop_requested() && !g_stop.load()) {
                while (context->pending()) context->iteration(false);
                ::usleep(1000);
            }
        });
        while (!g_stop.load() && std::getline(std::cin, line)) {
            if (line.empty()) continue;
            std::string id, op;
            std::string response;
            if (json_string(line, "request_id", id) && !id.empty()) {
                (void)json_string(line, "op", op);
                response = core.handle(id, op, line);
            } else {
                response = structured_error("failed", "", "invalid_request");
            }
            dprintf(g_protocol_fd, "%s\n", response.c_str());
        }
    } catch (std::exception const& e) { std::cerr << "E03_FATAL=" << e.what () << "\n"; return 2; }
    return 0;
}
