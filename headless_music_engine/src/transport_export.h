#pragma once

#include <string>

namespace ARDOUR { class Session; }

namespace hme {

void export_midi (ARDOUR::Session& session, std::string const& path, double bpm);

}
