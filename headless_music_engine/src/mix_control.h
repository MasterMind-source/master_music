#pragma once

#include <memory>
#include <string>

namespace ARDOUR {
class Route;
class Session;
class PluginInsert;
}

namespace hme {

/* Public mix semantics use dB and pan -1..+1. Ardour's gain is linear and
 * its azimuth control is 0..1, so the conversion is kept behind this module. */
std::string route_mix_json (ARDOUR::Route& route);
void set_route_mix (ARDOUR::Route& route, bool has_gain_db, double gain_db,
                    bool has_pan, double pan, bool has_mute, bool mute,
                    bool has_solo, bool solo);

std::shared_ptr<ARDOUR::PluginInsert> find_effect (ARDOUR::Route& route,
                                                   std::string const& effect_id);
std::string effect_attach (ARDOUR::Session& session, ARDOUR::Route& route,
                           std::string const& effect_id);
std::string effect_query (ARDOUR::Route& route, std::string const& effect_id = {});
void effect_set (ARDOUR::PluginInsert& insert, std::string const& parameter,
                 double value);
void effect_remove (ARDOUR::Route& route, std::string const& effect_id);

}
namespace hme { std::string mix_handle(ARDOUR::Route&, std::string const&, std::string const&); }
