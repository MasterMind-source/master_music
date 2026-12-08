#pragma once

#include <filesystem>
#include <functional>
#include <string>
#include <vector>

namespace hme {

struct SoundPreset {
    std::string preset_id;
    std::string label;
    int bank = 0;
    int program = 0;
    std::string category;
    int midi_channel = 0;
};

struct SoundResource {
    std::string sound_id;
    std::string name;
    std::string format;
    std::string loader;
    std::string plugin_uri;
    std::string category;
    std::string license;
    std::string availability;
    std::string reason;
    std::vector<std::string> tags;
    std::string fallback_sound_id;
    bool builtin = false;
    std::vector<SoundPreset> presets;
    std::filesystem::path internal_path;
};

std::vector<SoundPreset> parse_sf2_presets(std::filesystem::path const& path);
bool is_valid_sf2_file(std::filesystem::path const& path);
bool is_valid_sfz_file(std::filesystem::path const& path);

class SoundCatalog {
public:
    static SoundCatalog discover();

    std::string json() const;
    std::string resource_json(SoundResource const& r) const;
    SoundResource const* find(std::string const& sound_id) const;
    SoundPreset const* find_preset(SoundResource const&, std::string const& preset_id) const;
    std::filesystem::path resolve_path(std::string const& sound_id) const;

    bool register_from_json(std::string const& body, bool overwrite, std::string& out_json, std::string& error_code);
    bool update_from_json(std::string const& sound_id, std::string const& body, std::string& out_json, std::string& error_code);
    bool remove_sound(std::string const& sound_id, std::string& error_code);
    std::string scan_sources(std::filesystem::path const& dir, bool scan_lv2, bool auto_register);
    std::string validate_sound(std::string const& sound_id = {}) const;

private:
    void evaluate_resource(SoundResource& r) const;
    void load_manifest(std::filesystem::path const& path);
    bool save_manifest(std::filesystem::path const& path) const;
    bool mutate_manifest(std::function<bool(std::vector<SoundResource>&)> const& change);
    std::filesystem::path manifest_path() const;
    std::vector<SoundResource> resources_;
};

} // namespace hme
