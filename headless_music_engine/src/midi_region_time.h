#pragma once

#include <algorithm>
#include <cstdint>

#include "ardour/midi_region.h"

namespace hme {

struct MidiRegionTime {
    explicit MidiRegionTime(ARDOUR::MidiRegion const& region)
        : position(region.position().beats().to_ticks()),
          source_start(region.start().beats().to_ticks()),
          length(region.length().beats().to_ticks()) {}

    int64_t to_timeline(int64_t tick) const { return position + (tick - source_start); }
    int64_t to_source(int64_t tick) const { return source_start + (tick - position); }

    bool contains(int64_t tick) const { return tick >= source_start && tick < source_start + length; }

    bool project(int64_t start, int64_t end, int64_t& visible_start, int64_t& visible_end) const {
        visible_start = to_timeline(std::max(start, source_start));
        visible_end = to_timeline(std::min(end, source_start + length));
        return visible_start < visible_end;
    }

    int64_t position;
    int64_t source_start;
    int64_t length;
};

}
