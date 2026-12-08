#pragma once

#include <string>

namespace ARDOUR { class Session; class Track; }

namespace hme {

std::string audio_regions_json (ARDOUR::Track& track);
std::string audio_import (ARDOUR::Session& session, ARDOUR::Track& track, std::string const& body);
std::string audio_edit (ARDOUR::Track& track, std::string const& body, std::string const& operation);

}
