#include "mix_control.h"

#include "json_util.h"

#include <algorithm>
#include <cmath>
#include <sstream>
#include <cctype>
#include <stdexcept>

#include "ardour/ardour.h"
#include "ardour/plugin.h"
#include "ardour/plugin_insert.h"
#include "ardour/plugin_manager.h"
#include "ardour/route.h"
#include "ardour/session.h"
#include "ardour/automation_control.h"
#include "pbd/controllable.h"
#include "ardour/dB.h"

namespace hme {
using namespace ARDOUR;

static std::string effect_uri (std::string const& id) {
    if (id == "eq") return "urn:ardour:a-eq";
    if (id == "reverb") return "urn:ardour:a-reverb";
    if (id == "compressor" || id == "comp") return "urn:ardour:a-comp";
    throw std::runtime_error ("effect_id_invalid");
}

static std::string effect_id_for (std::string const& uri) {
    if (uri == "urn:ardour:a-eq") return "eq";
    if (uri == "urn:ardour:a-reverb") return "reverb";
    if (uri == "urn:ardour:a-comp" || uri == "urn:ardour:a-comp#stereo") return "compressor";
    return {};
}

std::string route_mix_json (Route& route) {
    auto gain = route.gain_control ();
    auto pan = route.pan_azimuth_control ();
    std::ostringstream out;
    const double linear = gain ? gain->get_value () : 1.0;
    const double db = linear <= 0.0 ? -120.0 : accurate_coefficient_to_dB (linear);
    const double p = pan ? (pan->get_value () * 2.0 - 1.0) : 0.0;
    out << "{\"gain_db\":" << db << ",\"gain_linear\":" << linear
        << ",\"pan\":" << p
        << ",\"mute\":" << (route.muted_by_self () ? "true" : "false")
        << ",\"solo\":" << (route.self_soloed () ? "true" : "false") << "}";
    return out.str ();
}

void set_route_mix (Route& route, bool has_gain_db, double gain_db,
                    bool has_pan, double pan, bool has_mute, bool mute,
                    bool has_solo, bool solo) {
    if (has_gain_db) {
        if (!std::isfinite (gain_db) || gain_db < -120.0 || gain_db > 6.0) throw std::runtime_error ("invalid_gain_db");
        auto c = route.gain_control (); if (!c) throw std::runtime_error ("gain_unavailable");
        c->set_value (dB_to_coefficient (static_cast<float> (gain_db)), PBD::Controllable::NoGroup);
    }
    if (has_pan) {
        if (!std::isfinite (pan) || pan < -1.0 || pan > 1.0) throw std::runtime_error ("invalid_pan");
        auto c = route.pan_azimuth_control (); if (!c) throw std::runtime_error ("pan_unavailable");
        c->set_value ((pan + 1.0) * 0.5, PBD::Controllable::NoGroup);
    }
    if (has_mute) { auto c = route.mute_control (); if (!c) throw std::runtime_error ("mute_unavailable"); c->set_value (mute ? 1.0 : 0.0, PBD::Controllable::NoGroup); }
    if (has_solo) { auto c = route.solo_control (); if (!c) throw std::runtime_error ("solo_unavailable"); c->set_value (solo ? 1.0 : 0.0, PBD::Controllable::NoGroup); }
}

static PluginInfoPtr plugin_info (std::string const& uri) {
    PluginManager::instance ().refresh (false);
    for (auto const& p : PluginManager::instance ().lv2_plugin_info ()) if (p && p->unique_id == uri) return p;
    return {};
}

std::shared_ptr<PluginInsert> find_effect (Route& route, std::string const& effect_id) {
    auto wanted = effect_id.empty () ? std::string () : effect_uri (effect_id);
    std::shared_ptr<PluginInsert> result;
    route.foreach_processor ([&] (std::weak_ptr<Processor> w) {
        auto p = w.lock (); auto pi = std::dynamic_pointer_cast<PluginInsert> (p);
        if (!pi || !pi->plugin ()) return;
        auto id = effect_id_for (pi->plugin ()->unique_id ());
        if (!id.empty () && (wanted.empty () || id == effect_id)) result = pi;
    });
    return result;
}

static std::string semantic_parameter (Plugin& plugin, uint32_t i) {
    std::string label = plugin.parameter_label (i);
    std::string lower; for (char c : label) lower += static_cast<char> (std::tolower (static_cast<unsigned char> (c)));
    if (lower == "blend") return "blend";
    if (lower == "room size") return "room_size";
    if (lower == "threshold") return "threshold";
    if (lower == "ratio") return "ratio";
    if (lower == "makeup") return "makeup";
    if (lower == "attack") return "attack";
    if (lower == "release") return "release";
    if (lower == "master gain") return "master_gain";
    if (lower == "gain l") return "low_gain";
    if (lower == "gain 1") return "band1_gain";
    if (lower == "gain 2") return "band2_gain";
    if (lower == "gain 3") return "band3_gain";
    if (lower == "gain 4") return "band4_gain";
    if (lower == "gain h") return "high_gain";
    if (lower == "enable") return "enable";
    return {};
}

std::string effect_attach (Session& session, Route& route, std::string const& effect_id) {
    if (find_effect (route, effect_id)) throw std::runtime_error ("effect_already_attached");
    auto info = plugin_info (effect_uri (effect_id)); if (!info) throw std::runtime_error ("effect_unavailable");
    auto plugin = info->load (session); if (!plugin) throw std::runtime_error ("effect_load_failed");
    auto insert = std::make_shared<PluginInsert> (session, route, plugin);
    if (route.add_processor (insert, PreFader) != 0) throw std::runtime_error ("effect_attach_failed");
    std::ostringstream out; out << "{\"effect_id\":\"" << json_escape (effect_id)
        << "\",\"uri\":\"" << json_escape (plugin->unique_id ()) << "\",\"bypassed\":false,\"parameters\":{";
    bool first = true;
    for (uint32_t i = 0; i < plugin->parameter_count (); ++i) {
        auto key = semantic_parameter (*plugin, i); if (key.empty ()) continue;
        if (!first) out << ','; first = false;
        out << "\"" << key << "\":" << plugin->get_parameter (i);
    }
    out << "}}"; return out.str ();
}

static uint32_t parameter_for (Plugin& plugin, std::string const& parameter) {
    for (uint32_t i = 0; i < plugin.parameter_count (); ++i) if (semantic_parameter (plugin, i) == parameter) return i;
    throw std::runtime_error ("effect_parameter_invalid");
}

void effect_set (PluginInsert& insert, std::string const& parameter, double value) {
    auto plugin = insert.plugin (); if (!plugin) throw std::runtime_error ("effect_missing");
    auto i = parameter_for (*plugin, parameter); ParameterDescriptor d; if (plugin->get_parameter_descriptor (i, d) != 0) throw std::runtime_error ("effect_parameter_invalid");
    if (!std::isfinite (value) || value < d.lower || value > d.upper) throw std::runtime_error ("effect_parameter_range");
    auto control = insert.automation_control (Evoral::Parameter (PluginAutomation, 0, i));
    if (!control) throw std::runtime_error ("effect_parameter_invalid");
    control->set_value (value, PBD::Controllable::NoGroup);
}

std::string effect_query (Route& route, std::string const& effect_id) {
    auto insert = find_effect (route, effect_id); if (!insert || !insert->plugin ()) throw std::runtime_error ("effect_missing");
    auto plugin = insert->plugin (); const auto id = effect_id_for (plugin->unique_id ());
    std::ostringstream out; out << "{\"effect_id\":\"" << json_escape (id) << "\",\"uri\":\"" << json_escape (plugin->unique_id ())
        << "\",\"bypassed\":" << (insert->enabled () ? "false" : "true") << ",\"parameters\":{";
    bool first = true; for (uint32_t i = 0; i < plugin->parameter_count (); ++i) { auto key = semantic_parameter (*plugin, i); if (key.empty ()) continue; if (!first) out << ','; first = false; out << "\"" << key << "\":" << plugin->get_parameter (i); }
    out << "}}"; return out.str ();
}

void effect_remove (Route& route, std::string const& effect_id) {
    auto insert = find_effect (route, effect_id); if (!insert) throw std::runtime_error ("effect_missing");
    if (route.remove_processor (insert) != 0) throw std::runtime_error ("effect_remove_failed");
}

}
namespace hme {
std::string mix_handle(ARDOUR::Route& route, std::string const& op, std::string const& body) {
    if (op == "mix_get" || op == "mix_query") return std::string("{\"status\":\"succeeded\",\"op\":\"") + op + "\",\"result\":{\"mix\":" + route_mix_json(route) + "}}";
    double gain=0, pan=0; bool mute=false, solo=false; bool hg=json_number(body,"gain_db",gain), hp=json_number(body,"pan",pan), hm=json_bool(body,"mute",mute), hs=json_bool(body,"solo",solo);
    if (hg) { if (!std::isfinite(gain)||gain < -120 || gain > 6) throw std::runtime_error("invalid_gain_db"); auto c=route.gain_control(); if(!c) throw std::runtime_error("gain_unavailable"); c->set_value(dB_to_coefficient(static_cast<float>(gain)), PBD::Controllable::NoGroup); }
    if (hp) { if (!std::isfinite(pan)||pan < -1 || pan > 1) throw std::runtime_error("invalid_pan"); auto c=route.pan_azimuth_control(); if(!c) throw std::runtime_error("pan_unavailable"); c->set_value((pan+1)*0.5, PBD::Controllable::NoGroup); }
    if (hm) { auto c=route.mute_control(); if(!c) throw std::runtime_error("mute_unavailable"); c->set_value(mute?1.0:0.0, PBD::Controllable::NoGroup); }
    if (hs) { auto c=route.solo_control(); if(!c) throw std::runtime_error("solo_unavailable"); c->set_value(solo?1.0:0.0, PBD::Controllable::NoGroup); }
    return std::string("{\"status\":\"succeeded\",\"op\":\"mix_set\",\"result\":{\"mix\":") + route_mix_json(route) + "}}";
}
}
