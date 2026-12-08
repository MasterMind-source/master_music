#pragma once

#include <memory>
#include <string>
#include <vector>

namespace ARDOUR { class Session; class Track; }

namespace hme {

struct MidiEditResult {
    size_t added = 0;
    size_t updated = 0;
    size_t removed = 0;
    std::string notes_json;
};

std::string midi_regions_json (ARDOUR::Track& track);
std::string midi_cc_json (ARDOUR::Track& track);
std::string midi_summary_fields(ARDOUR::Track& track);
MidiEditResult midi_edit (ARDOUR::Session& session, ARDOUR::Track& track,
                          std::string const& body, bool range_replace, int default_channel = 0);

}
